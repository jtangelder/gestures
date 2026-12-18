import type { CombinatorKind, GestureCombinatorNode, GestureNode, Recognizer } from './types.js';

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
  // Tracks active combinator ancestors (objects, deleted on exit), registered leaves/IDs (objects/strings), and sequenced leaf indices (numbers)
  const seen = new Set<unknown>();
  const simultaneousWith: Set<number>[] = [];
  const blockedBy: Set<number>[] = [];
  const sequencePredecessors: Set<number>[] = [];

  const visit = (node: GestureNode): number[] => {
    if (!('combinator' in node)) {
      if (seen.has(node) || seen.has(node.id)) {
        throw new DuplicateRecognizerError(`Duplicate: ${node.id}`);
      }
      seen.add(node).add(node.id);
      simultaneousWith.push(new Set());
      blockedBy.push(new Set());
      sequencePredecessors.push(new Set());
      return [leaves.push(node) - 1];
    }
    if (seen.has(node)) throw new GestureGraphCycleError('Cycle');

    seen.add(node);
    const childGroups = node.children.map(visit);
    const combinator = node.combinator;

    if (combinator === 'sequence') {
      let prevExits: number[] | undefined;
      for (const group of childGroups) {
        if (prevExits) {
          for (const leafIndex of group) {
            const preds = sequencePredecessors[leafIndex] as Set<number>;
            // Wire only terminal exits of the previous step into entry leaves (never overwriting inner sequences)
            if (!preds.size) {
              for (const p of prevExits) {
                preds.add(p);
                seen.add(p);
              }
            }
          }
        }
        // Exit leaves of a subtree are precisely those with no outgoing sequence edge inside it
        if (group.length) prevExits = group.filter((i) => !seen.has(i));
      }
    } else if (combinator !== 'race') {
      // Pairwise relation across sibling subtrees: symmetric for simultaneous, priority-ordered for exclusive
      const isSim = combinator === 'simultaneous';
      childGroups.forEach((groupA, indexA) => {
        for (let indexB = indexA + 1; indexB < childGroups.length; indexB++) {
          for (const leftIdx of groupA) {
            for (const rightIdx of childGroups[indexB] as number[]) {
              if (isSim) (simultaneousWith[leftIdx] as Set<number>).add(rightIdx);
              ((isSim ? simultaneousWith : blockedBy)[rightIdx] as Set<number>).add(leftIdx);
            }
          }
        }
      });
    }

    seen.delete(node);
    return childGroups.flat();
  };

  if (Array.isArray(root)) root.forEach(visit);
  else visit(root as GestureNode);
  return { leaves, simultaneousWith, blockedBy, sequencePredecessors };
}
