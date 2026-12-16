import {
  mergePolicies,
  type CombinatorKind,
  type GestureCombinatorNode,
  type GestureNode,
  type Recognizer,
  type SurfacePolicyRequirements,
} from './types.js';

export { mergePolicies };

export class GestureGraphCycleError extends Error {
  override name = 'GestureGraphCycleError';
}

export const isCombinatorNode = (node: GestureNode): node is GestureCombinatorNode => 'combinator' in node;

const makeCombinator =
  (combinator: CombinatorKind) =>
  (...children: GestureNode[]): GestureCombinatorNode => ({ combinator, children });

export const simultaneous = makeCombinator('simultaneous');
export const exclusive = makeCombinator('exclusive');
export const sequence = makeCombinator('sequence');
export const race = makeCombinator('race');

export interface CompiledGesturePlan {
  readonly leaves: readonly Recognizer<unknown>[];
  readonly simultaneousWith: readonly ReadonlySet<number>[];
  readonly blockedBy: readonly ReadonlySet<number>[];
  readonly sequencePredecessor: readonly number[];
  readonly sequencePredecessors: readonly ReadonlySet<number>[];
  readonly mergedPolicy: SurfacePolicyRequirements;
}

/**
 * Compiles a declarative gesture combinator DAG into flat adjacency tables for O(leaves) dispatch.
 * Throws GestureGraphCycleError if a combinator cycle or duplicate recognizer instance/id is found.
 */
export function compileGestureTree(root: GestureNode | readonly GestureNode[]): CompiledGesturePlan {
  const leaves: Recognizer<unknown>[] = [];
  const visiting = new Set<GestureNode>();
  const registered = new Set<unknown>();
  const simultaneousWith: Set<number>[] = [];
  const blockedBy: Set<number>[] = [];
  const sequencePredecessor: number[] = [];
  const sequencePredecessors: Set<number>[] = [];

  const visit = (node: GestureNode): number[] => {
    const isCombinator = isCombinatorNode(node);

    // Reject combinator cycles (currently on DFS stack) and duplicate recognizer instances or explicit IDs
    if (visiting.has(node) || (!isCombinator && (registered.has(node) || registered.has(node.id)))) {
      throw new GestureGraphCycleError(isCombinator ? 'Cycle' : node.id);
    }

    if (!isCombinator) {
      registered.add(node).add(node.id);
      simultaneousWith.push(new Set());
      blockedBy.push(new Set());
      sequencePredecessor.push(-1);
      sequencePredecessors.push(new Set());
      return [leaves.push(node) - 1];
    }

    visiting.add(node);
    const childGroups = node.children.map(visit);
    const combinator = node.combinator;

    if (combinator !== 'race') {
      let prevNonEmpty: number[] | undefined;
      for (let indexA = 0; indexA < childGroups.length; indexA++) {
        const groupA = childGroups[indexA] as number[];
        if (combinator === 'sequence') {
          if (prevNonEmpty) {
            const tail = prevNonEmpty[prevNonEmpty.length - 1] as number;
            for (const leafIndex of groupA) {
              const preds = sequencePredecessors[leafIndex] as Set<number>;
              // Never overwrite a deeper nested sequence()'s inner predecessor
              if (preds.size === 0) {
                sequencePredecessor[leafIndex] = tail;
                for (const p of prevNonEmpty) preds.add(p);
              }
            }
          }
          if (groupA.length > 0) prevNonEmpty = groupA;
        } else {
          // Pairwise relation across sibling subtrees: symmetric for simultaneous, priority-ordered for exclusive
          for (let indexB = indexA + 1; indexB < childGroups.length; indexB++) {
            for (const leftIdx of groupA) {
              for (const rightIdx of childGroups[indexB] as number[]) {
                if (combinator === 'simultaneous') {
                  (simultaneousWith[leftIdx] as Set<number>).add(rightIdx);
                  (simultaneousWith[rightIdx] as Set<number>).add(leftIdx);
                } else {
                  // Later child in exclusive(...) is blocked until every earlier sibling fails/cancels
                  (blockedBy[rightIdx] as Set<number>).add(leftIdx);
                }
              }
            }
          }
        }
      }
    }

    visiting.delete(node);
    return childGroups.flat();
  };

  visit(Array.isArray(root) ? race(...root) : (root as GestureNode));
  return {
    leaves,
    simultaneousWith,
    blockedBy,
    sequencePredecessor,
    sequencePredecessors,
    mergedPolicy: mergePolicies(leaves.map((leaf) => leaf.policy)),
  };
}
