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

export const simultaneous = makeCombinator('simultaneous');
export const exclusive = makeCombinator('exclusive');
export const sequence = makeCombinator('sequence');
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
    if (seen.has(n)) throw new GestureGraphCycleError('Cycle');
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
        throw new DuplicateRecognizerError(`Duplicate: ${node.id}`);
      }
      seenRecognizers.add(node);
      seenIds.add(node.id);
      simultaneousWith.push(new Set());
      blockedBy.push(new Set());
      sequencePredecessors.push(new Set());
      return [leaves.push(node) - 1];
    }

    if (activeAncestors.has(node)) {
      throw new GestureGraphCycleError('Cycle');
    }

    activeAncestors.add(node);
    const childGroups = node.children.map(visit);
    activeAncestors.delete(node);

    if (node.combinator === 'sequence') {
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
    } else if (node.combinator === 'simultaneous') {
      for (let i = 0; i < childGroups.length; i++) {
        const leftGroup = childGroups[i] as number[];
        for (let j = i + 1; j < childGroups.length; j++) {
          const rightGroup = childGroups[j] as number[];
          for (const leftIndex of leftGroup) {
            for (const rightIndex of rightGroup) {
              (simultaneousWith[leftIndex] as Set<number>).add(rightIndex);
              (simultaneousWith[rightIndex] as Set<number>).add(leftIndex);
            }
          }
        }
      }
    } else if (node.combinator === 'exclusive') {
      // Earlier children have priority over later children (later leaves are blocked by earlier leaves)
      for (let i = 0; i < childGroups.length; i++) {
        const higherPriorityGroup = childGroups[i] as number[];
        for (let j = i + 1; j < childGroups.length; j++) {
          const lowerPriorityGroup = childGroups[j] as number[];
          for (const blockerIndex of higherPriorityGroup) {
            for (const blockedIndex of lowerPriorityGroup) {
              (blockedBy[blockedIndex] as Set<number>).add(blockerIndex);
            }
          }
        }
      }
    }
    // 'race' needs no adjacency edges: unrelated leaves compete first-winner-takes-all by default.

    return childGroups.flat();
  };

  if (Array.isArray(root)) {
    for (const node of root) visit(node);
  } else {
    visit(root as GestureNode);
  }

  return { leaves, simultaneousWith, blockedBy, sequencePredecessors };
}
