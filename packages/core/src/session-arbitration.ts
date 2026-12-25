import type { CompiledGesturePlan } from './algebra.js';
import type {
  DirectContact,
  GestureEmitState,
  Recognizer,
  RecognizerState,
} from './types.js';

/** Queued emission recorded while a recognizer waits for a higher-priority exclusive() sibling to settle. */
export type QueuedEvent = [state: GestureEmitState, payload: unknown, timeStamp: number, isTrusted: boolean];

export const isLive = (state: RecognizerState | undefined): boolean => state === 'began' || state === 'changed';
export const isWinning = (state: RecognizerState | undefined): state is GestureEmitState => isLive(state) || state === 'ended';
export const isPossible = (state: RecognizerState | undefined): boolean => state === 'possible';
export const isPendingOrLive = (state: RecognizerState | undefined): boolean => isPossible(state) || isLive(state);
export const isTerminal = (state: RecognizerState | undefined): state is 'failed' | 'cancelled' =>
  state === 'failed' || state === 'cancelled';
export const isDone = (state: RecognizerState | undefined): boolean => state === 'ended' || isTerminal(state);
export const hasEnded = (queue: readonly QueuedEvent[] | undefined): boolean => Boolean(queue?.some((ev) => ev[0] === 'ended'));

export function allTrusted(list: readonly DirectContact[]): boolean {
  for (let i = 0; i < list.length; i++) {
    if (!(list[i] as DirectContact).isTrusted) return false;
  }
  return true;
}

export function sameAdjacency(a: readonly ReadonlySet<number>[], b: readonly ReadonlySet<number>[]): boolean {
  return a.every((set, i) => {
    const other = b[i] as ReadonlySet<number>;
    return set.size === other.size && [...set].every((v) => other.has(v));
  });
}

export function hasSequenceAncestor(
  sequencePredecessors: readonly ReadonlySet<number>[],
  node: number,
  target: number,
  seen?: Set<number>,
): boolean {
  const preds = sequencePredecessors[node] as ReadonlySet<number>;
  if (preds.size === 0) return false;
  if (preds.has(target)) return true;
  // Allocate the visited set lazily only when recursing to depth >= 2 (DAGs without sequence() stay zero-alloc)
  const visited = seen ?? new Set<number>();
  for (const pred of preds) {
    if (!visited.has(pred)) {
      visited.add(pred);
      if (hasSequenceAncestor(sequencePredecessors, pred, target, visited)) return true;
    }
  }
  return false;
}

export function isCompetingSlots(
  simultaneousWith: readonly ReadonlySet<number>[],
  sequencePredecessors: readonly ReadonlySet<number>[],
  a: number,
  b: number,
): boolean {
  return (
    a !== b &&
    !(simultaneousWith[a] as ReadonlySet<number>).has(b) &&
    !hasSequenceAncestor(sequencePredecessors, a, b) &&
    !hasSequenceAncestor(sequencePredecessors, b, a)
  );
}

export function hasBlockerState(
  blockedBy: readonly ReadonlySet<number>[],
  states: readonly RecognizerState[],
  slot: number,
  predicate: (state: RecognizerState | undefined) => boolean,
): boolean {
  for (const blockerSlot of blockedBy[slot] as ReadonlySet<number>) {
    if (predicate(states[blockerSlot])) return true;
  }
  return false;
}

export function isPeerBlockedSlot(
  simultaneousWith: readonly ReadonlySet<number>[],
  sequencePredecessors: readonly ReadonlySet<number>[],
  blockedBy: readonly ReadonlySet<number>[],
  states: readonly RecognizerState[],
  leafMinContacts: readonly number[],
  slot: number,
  contactCount: number,
  matchPeer: (state: RecognizerState | undefined) => boolean,
): boolean {
  const minContacts = leafMinContacts[slot] ?? 1;
  const blockers = blockedBy[slot] as ReadonlySet<number>;
  for (let peerSlot = 0; peerSlot < states.length; peerSlot++) {
    if (
      matchPeer(states[peerSlot]) &&
      isCompetingSlots(simultaneousWith, sequencePredecessors, slot, peerSlot) &&
      (minContacts < 2 ||
        contactCount < minContacts ||
        (leafMinContacts[peerSlot] ?? 1) >= minContacts ||
        blockers.has(peerSlot))
    ) {
      return true;
    }
  }
  return false;
}

export function isSameTopologyPlan(current: CompiledGesturePlan, nextPlan: CompiledGesturePlan): boolean {
  return (
    nextPlan.leaves.length === current.leaves.length &&
    sameAdjacency(current.simultaneousWith, nextPlan.simultaneousWith) &&
    sameAdjacency(current.blockedBy, nextPlan.blockedBy) &&
    sameAdjacency(current.sequencePredecessors, nextPlan.sequencePredecessors) &&
    current.leaves.every((existing, i) => {
      const incoming = nextPlan.leaves[i] as Recognizer<unknown>;
      const matchesIdentity =
        existing.kind === incoming.kind &&
        (existing.id === incoming.id || (!existing.explicitId && !incoming.explicitId));
      const supportsInPlaceUpdate = existing === incoming || Boolean(existing.updateOptions && incoming.config);
      return matchesIdentity && supportsInPlaceUpdate;
    })
  );
}
