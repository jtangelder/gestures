import type { CombinatorKind, GestureCombinatorNode, GestureNode, Recognizer, RecognizerId } from './types.js';

export class GestureGraphCycleError extends Error {
  override name = 'GestureGraphCycleError';
}

export class DuplicateRecognizerError extends Error {
  override name = 'DuplicateRecognizerError';
}

const makeCombinator =
  (combinator: CombinatorKind) =>
  (...children: [GestureNode, ...GestureNode[]]): GestureCombinatorNode => ({ combinator, children });

/** Runs all child gestures concurrently without mutual blocking. */
export const simultaneous = makeCombinator('simultaneous');
/** Gives earlier children blocking priority over later children while possible or active. */
export const exclusive = makeCombinator('exclusive');
/** Unlocks each child step once its predecessor begins (continuous) or ends (discrete). */
export const sequence = makeCombinator('sequence');
/** Runs children concurrently; the first to begin or end cancels the others. */
export const race = makeCombinator('race');

/** Type guard distinguishing a combinator node (`simultaneous`, `exclusive`, `sequence`, `race`) from a leaf `Recognizer`. */
export function isCombinatorNode(node: GestureNode): node is GestureCombinatorNode {
  return 'combinator' in node && Array.isArray(node.children);
}

/**
 * Recursively maps every leaf `Recognizer` in a gesture node or combinator tree while preserving
 * combinator topology and throwing `GestureGraphCycleError` on combinator cycles.
 */
export function mapGestureTree<TPayload>(
  node: Recognizer<TPayload>,
  mapLeaf: (recognizer: Recognizer<TPayload>) => Recognizer<TPayload>,
): Recognizer<TPayload>;
export function mapGestureTree<TNode extends GestureCombinatorNode>(
  node: TNode,
  mapLeaf: (recognizer: Recognizer<unknown>) => Recognizer<unknown>,
): TNode;
export function mapGestureTree(
  node: GestureNode,
  mapLeaf: (recognizer: Recognizer<unknown>) => Recognizer<unknown>,
): GestureNode;
export function mapGestureTree(
  node: GestureNode,
  mapLeaf: (recognizer: Recognizer<unknown>) => Recognizer<unknown>,
): GestureNode {
  const seen = new Set<GestureCombinatorNode>();
  const walk = (n: GestureNode): GestureNode => {
    if (!isCombinatorNode(n)) return mapLeaf(n);
    if (seen.has(n)) throw new GestureGraphCycleError(`Cycle detected in gesture combinator graph at "${n.combinator}"`);
    seen.add(n);
    const children = n.children.map(walk);
    seen.delete(n);
    return { combinator: n.combinator, children };
  };
  return walk(node);
}

export interface CompiledGesturePlan {
  readonly leaves: readonly Recognizer<unknown>[];
  readonly simultaneousWith: readonly ReadonlySet<number>[];
  readonly blockedBy: readonly ReadonlySet<number>[];
  readonly sequencePredecessors: readonly ReadonlySet<number>[];
  readonly sequenceAncestors: readonly ReadonlySet<number>[];
  readonly sequenceComponents: readonly (readonly number[])[];
}

function buildSequenceClosureAndComponents(
  leafCount: number,
  sequencePredecessors: readonly ReadonlySet<number>[],
): { readonly sequenceAncestors: Set<number>[]; readonly sequenceComponents: number[][] } {
  const sequenceAncestors: Set<number>[] = Array.from({ length: leafCount }, () => new Set<number>());
  const sequenceSuccessors: number[][] = Array.from({ length: leafCount }, () => []);
  let hasAnyEdge = false;
  for (let i = 0; i < leafCount; i++) {
    const preds = sequencePredecessors[i] as ReadonlySet<number>;
    if (preds.size === 0) continue;
    hasAnyEdge = true;
    for (const p of preds) (sequenceSuccessors[p] as number[]).push(i);
  }
  if (!hasAnyEdge) return { sequenceAncestors, sequenceComponents: [] };

  const collectAncestors = (slot: number, out: Set<number>): void => {
    for (const p of sequencePredecessors[slot] as ReadonlySet<number>) {
      if (!out.has(p)) {
        out.add(p);
        collectAncestors(p, out);
      }
    }
  };
  for (let i = 0; i < leafCount; i++) {
    collectAncestors(i, sequenceAncestors[i] as Set<number>);
  }

  const seen = new Uint8Array(leafCount);
  const sequenceComponents: number[][] = [];
  for (let i = 0; i < leafCount; i++) {
    const preds = sequencePredecessors[i] as ReadonlySet<number>;
    const succs = sequenceSuccessors[i] as number[];
    if (seen[i] || (preds.size === 0 && succs.length === 0)) continue;
    const comp: number[] = [i];
    seen[i] = 1;
    for (let idx = 0; idx < comp.length; idx++) {
      const cur = comp[idx] as number;
      for (const p of sequencePredecessors[cur] as ReadonlySet<number>) {
        if (!seen[p]) { seen[p] = 1; comp.push(p); }
      }
      for (const s of sequenceSuccessors[cur] as number[]) {
        if (!seen[s]) { seen[s] = 1; comp.push(s); }
      }
    }
    sequenceComponents.push(comp);
  }
  return { sequenceAncestors, sequenceComponents };
}

function wireSequence(
  childGroups: readonly number[][],
  sequencePredecessors: Set<number>[],
  hasSequenceSuccessor: Set<number>,
): void {
  let previousExitLeaves: number[] | undefined;
  for (const group of childGroups) {
    if (previousExitLeaves) {
      for (const leafIndex of group) {
        const predecessors = sequencePredecessors[leafIndex] as Set<number>;
        // Only wire entry leaves of this step; leaves deeper in a nested sequence already have predecessors
        if (predecessors.size === 0) {
          for (const predecessorIndex of previousExitLeaves) {
            predecessors.add(predecessorIndex);
            hasSequenceSuccessor.add(predecessorIndex);
          }
        }
      }
    }
    if (group.length > 0) {
      // Only leaves with no outgoing sequence edge serve as exits into the next step
      previousExitLeaves = group.filter((leafIndex) => !hasSequenceSuccessor.has(leafIndex));
    }
  }
}

function wirePairwiseGroups(
  childGroups: readonly number[][],
  connect: (earlierLeaf: number, laterLeaf: number) => void,
): void {
  for (let i = 0; i < childGroups.length; i++) {
    const earlier = childGroups[i] as number[];
    for (let j = i + 1; j < childGroups.length; j++) {
      const later = childGroups[j] as number[];
      for (const earlierIndex of earlier) {
        for (const laterIndex of later) connect(earlierIndex, laterIndex);
      }
    }
  }
}

/**
 * Compiles a declarative gesture combinator DAG into flat adjacency tables for O(leaves) dispatch.
 * Throws GestureGraphCycleError on combinator cycles and DuplicateRecognizerError on duplicate instances/IDs.
 */
export function compileGestureTree(root: GestureNode | readonly GestureNode[]): CompiledGesturePlan {
  const leaves: Recognizer<unknown>[] = [];
  const activeAncestors = new Set<GestureCombinatorNode>();
  const seenRecognizers = new Set<Recognizer<unknown>>();
  const seenIds = new Set<RecognizerId>();
  const hasSequenceSuccessor = new Set<number>();
  const simultaneousWith: Set<number>[] = [];
  const blockedBy: Set<number>[] = [];
  const sequencePredecessors: Set<number>[] = [];

  const visit = (node: GestureNode): number[] => {
    if (!isCombinatorNode(node)) {
      if (seenRecognizers.has(node) || seenIds.has(node.id)) {
        throw new DuplicateRecognizerError(`Duplicate recognizer instance or id "${node.id}" in gesture graph`);
      }
      seenRecognizers.add(node);
      seenIds.add(node.id);
      simultaneousWith.push(new Set());
      blockedBy.push(new Set());
      sequencePredecessors.push(new Set());
      return [leaves.push(node) - 1];
    }

    if (activeAncestors.has(node)) {
      throw new GestureGraphCycleError(`Cycle detected in gesture combinator graph at "${node.combinator}"`);
    }

    activeAncestors.add(node);
    const childGroups = node.children.map(visit);
    activeAncestors.delete(node);

    if (node.combinator === 'sequence') {
      wireSequence(childGroups, sequencePredecessors, hasSequenceSuccessor);
    } else if (node.combinator === 'simultaneous') {
      wirePairwiseGroups(childGroups, (left, right) => {
        (simultaneousWith[left] as Set<number>).add(right);
        (simultaneousWith[right] as Set<number>).add(left);
      });
    } else if (node.combinator === 'exclusive') {
      // Earlier children have priority over later children (later leaves are blocked by earlier leaves)
      wirePairwiseGroups(childGroups, (blocker, blocked) => {
        (blockedBy[blocked] as Set<number>).add(blocker);
      });
    }
    // 'race' needs no adjacency edges: unrelated leaves compete first-winner-takes-all by default.

    return childGroups.flat();
  };

  if (Array.isArray(root)) {
    for (const node of root) visit(node);
  } else {
    visit(root as GestureNode);
  }

  const { sequenceAncestors, sequenceComponents } = buildSequenceClosureAndComponents(leaves.length, sequencePredecessors);
  return { leaves, simultaneousWith, blockedBy, sequencePredecessors, sequenceAncestors, sequenceComponents };
}
