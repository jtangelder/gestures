import type { CompiledGesturePlan } from './algebra.js';
import type {
  ContactEpoch,
  DirectContact,
  GestureEmitState,
  Recognizer,
  RecognizerContext,
  RecognizerState,
} from './types.js';

/** Queued emission recorded while a recognizer waits for a higher-priority exclusive() sibling to settle. */
export type QueuedEvent = [state: GestureEmitState, payload: unknown, timeStamp: number, isTrusted: boolean];

/** Unified per-recognizer slot owned by GestureSession (replaces parallel slot arrays). */
export interface SessionSlot {
  readonly index: number;
  readonly recognizer: Recognizer<unknown>;
  readonly context: RecognizerContext;
  minContacts: number;
  state: RecognizerState;
  unlocked: boolean;
  activated: boolean;
  untrusted: boolean;
  deferred: QueuedEvent[] | undefined;
  deferredEpoch: number;
  pendingCaptures: ContactEpoch[] | undefined;
}

export function createSessionSlot(
  index: number,
  recognizer: Recognizer<unknown>,
  context: RecognizerContext,
  unlocked: boolean,
): SessionSlot {
  return {
    index,
    recognizer,
    context,
    minContacts: recognizer.policy.minContacts ?? 1,
    state: 'idle',
    unlocked,
    activated: false,
    untrusted: false,
    deferred: undefined,
    deferredEpoch: 0,
    pendingCaptures: undefined,
  };
}

export function clearSlotRuntime(slot: SessionSlot): void {
  slot.state = 'idle';
  slot.activated = false;
  slot.untrusted = false;
  slot.deferred = undefined;
  slot.pendingCaptures = undefined;
}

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
  sequenceAncestors: readonly ReadonlySet<number>[],
  node: number,
  target: number,
): boolean {
  return (sequenceAncestors[node] as ReadonlySet<number>).has(target);
}

export function isCompetingSlots(
  simultaneousWith: readonly ReadonlySet<number>[],
  sequenceAncestors: readonly ReadonlySet<number>[],
  a: number,
  b: number,
): boolean {
  return (
    a !== b &&
    !(simultaneousWith[a] as ReadonlySet<number>).has(b) &&
    !(sequenceAncestors[a] as ReadonlySet<number>).has(b) &&
    !(sequenceAncestors[b] as ReadonlySet<number>).has(a)
  );
}

export function hasBlockerState(
  blockedBy: readonly ReadonlySet<number>[],
  slots: readonly SessionSlot[],
  slotIndex: number,
  predicate: (state: RecognizerState | undefined) => boolean,
): boolean {
  for (const blockerIndex of blockedBy[slotIndex] as ReadonlySet<number>) {
    if (predicate(slots[blockerIndex]?.state)) return true;
  }
  return false;
}

export function isPeerBlockedSlot(
  plan: CompiledGesturePlan,
  slots: readonly SessionSlot[],
  slotIndex: number,
  contactCount: number,
  matchPeer: (state: RecognizerState | undefined) => boolean,
): boolean {
  const minContacts = slots[slotIndex]?.minContacts ?? 1;
  const blockers = plan.blockedBy[slotIndex] as ReadonlySet<number>;
  for (let peerIndex = 0; peerIndex < slots.length; peerIndex++) {
    const peer = slots[peerIndex] as SessionSlot;
    if (
      matchPeer(peer.state) &&
      isCompetingSlots(plan.simultaneousWith, plan.sequenceAncestors, slotIndex, peerIndex) &&
      (peer.state === 'ended' ||
        minContacts < 2 ||
        contactCount < minContacts ||
        peer.minContacts >= minContacts ||
        blockers.has(peerIndex))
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

export function pendingComponentSlots(
  sequenceComponents: readonly (readonly number[])[],
  pendingUnlockSlots: ReadonlySet<number>,
): Set<number> | null {
  if (pendingUnlockSlots.size === 0) return null;
  const keep = new Set<number>();
  for (const comp of sequenceComponents) {
    if (comp.some((k) => pendingUnlockSlots.has(k))) {
      for (const k of comp) keep.add(k);
    }
  }
  return keep.size > 0 ? keep : null;
}

export function hasUnlockedSequenceSuccessor(
  sequencePredecessors: readonly ReadonlySet<number>[],
  slots: readonly SessionSlot[],
): boolean {
  return sequencePredecessors.some((preds, i) => preds.size > 0 && Boolean(slots[i]?.unlocked));
}
