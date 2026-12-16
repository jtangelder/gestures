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
  const visiting = new Set<GestureNode>();
  const registered = new Set<unknown>();
  const simultaneousWith: Set<number>[] = [];
  const blockedBy: Set<number>[] = [];
  const sequencePredecessors: Set<number>[] = [];

  const visit = (node: GestureNode): number[] => {
    if (!('combinator' in node)) {
      if (registered.has(node) || registered.has(node.id)) {
        throw new DuplicateRecognizerError(`Duplicate: ${node.id}`);
      }
      registered.add(node).add(node.id);
      simultaneousWith.push(new Set());
      blockedBy.push(new Set());
      sequencePredecessors.push(new Set());
      return [leaves.push(node) - 1];
    }
    if (visiting.has(node)) throw new GestureGraphCycleError('Cycle');

    visiting.add(node);
    const childGroups = node.children.map(visit);
    const combinator = node.combinator;

    if (combinator !== 'race') {
      let prevNonEmpty: number[] | undefined;
      for (let indexA = 0; indexA < childGroups.length; indexA++) {
        const groupA = childGroups[indexA] as number[];
        if (combinator === 'sequence') {
          if (prevNonEmpty) {
            for (const leafIndex of groupA) {
              const preds = sequencePredecessors[leafIndex] as Set<number>;
              // Never overwrite a deeper nested sequence()'s inner predecessor
              if (preds.size === 0) {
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

  visit(Array.isArray(root) ? { combinator: 'race', children: root } : (root as GestureNode));
  return { leaves, simultaneousWith, blockedBy, sequencePredecessors };
}
