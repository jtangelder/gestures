import { compileGestureTree, type CompiledGesturePlan } from './algebra.js';
import { createRuntimeClock, type ClockScheduler } from './clock.js';
import { projectLogicalAxes } from './geometry.js';
import {
  mergePolicies,
  type CancelReason,
  type ContactEpoch,
  type DirectContact,
  type GestureEmitState,
  type GestureNode,
  type IndirectPinchFrame,
  type IndirectScrollFrame,
  type InputFrame,
  type LogicalDeltas,
  type Recognizer,
  type RecognizerContext,
  type RecognizerId,
  type RecognizerResult,
  type RecognizerState,
  type SurfaceId,
  type SurfaceMetrics,
  type SurfacePolicyRequirements,
  type TextDirection,
  type TimerId,
  type WritingMode,
} from './types.js';

export type GestureSnapshot =
  | {
      readonly recognizerId: RecognizerId;
      readonly kind: string;
      readonly state: GestureEmitState;
      readonly payload: unknown;
      readonly timeStamp: number;
      readonly isTrusted: boolean;
    }
  | {
      readonly recognizerId: RecognizerId;
      readonly kind: string;
      readonly state: 'cancelled';
      readonly payload: { readonly reason: CancelReason };
      readonly timeStamp: number;
      readonly isTrusted: boolean;
    };

/** Optional hook allowing scheduling plugins (e.g., rAF coalescing) to defer continuous onChange calls. */
export type ChangeDeferrer = (
  recognizerId: RecognizerId,
  payload: unknown,
  invoke: (payload: unknown) => void,
) => boolean;

export interface GestureSessionOptions {
  readonly gestures: GestureNode | readonly GestureNode[];
  readonly clock?: ClockScheduler;
  readonly surfaceId?: SurfaceId;
  readonly metrics?: Partial<SurfaceMetrics>;
  readonly invokeHandlers?: boolean;
  readonly deferChange?: ChangeDeferrer;
  readonly projectLogical?: (dx: number, dy: number, writingMode: WritingMode, direction: TextDirection) => LogicalDeltas;
  readonly onEmit?: (snapshot: GestureSnapshot) => void;
  readonly onYieldBoundary?: (
    unconsumedDx: number,
    unconsumedDy: number,
    timeStamp?: number,
    isTrusted?: boolean,
  ) => boolean;
  readonly onRequestCapture?: (epoch: ContactEpoch) => void;
  readonly onPolicyChange?: (policy: SurfacePolicyRequirements) => void;
}

export interface GestureSessionUpdateOptions {
  readonly gestures?: GestureNode | readonly GestureNode[];
  readonly deferChange?: ChangeDeferrer | undefined;
  readonly projectLogical?: GestureSessionOptions['projectLogical'] | undefined;
  readonly onEmit?: ((snapshot: GestureSnapshot) => void) | undefined;
  readonly onYieldBoundary?: GestureSessionOptions['onYieldBoundary'] | undefined;
  readonly onRequestCapture?: ((epoch: ContactEpoch) => void) | undefined;
  readonly onPolicyChange?: ((policy: SurfacePolicyRequirements) => void) | undefined;
}

/** Queued emission recorded while a recognizer waits for a higher-priority exclusive() sibling to settle. */
type QueuedEvent = [state: GestureEmitState, payload: unknown, timeStamp: number, isTrusted: boolean];

const isLive = (state: RecognizerState | undefined): boolean => state === 'began' || state === 'changed';
const isWinning = (state: RecognizerState | undefined): state is GestureEmitState => isLive(state) || state === 'ended';
const isPossible = (state: RecognizerState | undefined): boolean => state === 'possible';
const isTerminal = (state: RecognizerState | undefined): boolean => state === 'failed' || state === 'cancelled';
const isDone = (state: RecognizerState | undefined): boolean => state === 'ended' || isTerminal(state);

/** Returns true iff n is finite and within safe CSS coordinate/delta bounds (< 1e9). */
const isBounded = (n: number): boolean => Math.abs(n) < 1e9;
const isValidContact = (c: DirectContact): boolean =>
  isBounded(c.x) && isBounded(c.y) && Number.isFinite(c.width + c.height + c.pressure);
const allValid = (list: readonly DirectContact[]): boolean => list.every(isValidContact);
const allTrusted = (list: readonly DirectContact[]): boolean => list.every((c) => c.isTrusted);

/** Rejects hostile NaN/Infinity/out-of-bounds numbers on all frames except cancel. */
function isValidFrame(frame: InputFrame): boolean {
  if (!Number.isFinite(frame.timeStamp)) return false;
  if (frame.kind === 'direct') {
    return (
      allValid(frame.active) &&
      (frame.phase === 'cancel' || (allValid(frame.changed) && allValid(frame.coalesced) && allValid(frame.predicted)))
    );
  }
  return (
    (frame.kind === 'indirect' && frame.phase === 'cancel') ||
    Object.entries(frame).every(([k, v]) => typeof v !== 'number' || k === 'timeStamp' || isBounded(v))
  );
}

const sameAdj = (a: readonly ReadonlySet<number>[], b: readonly ReadonlySet<number>[]): boolean =>
  a.every((set, i) => set.size === b[i]?.size && [...set].every((v) => b[i]?.has(v)));

const planEdges = (plan: CompiledGesturePlan): readonly (readonly ReadonlySet<number>[])[] => [
  plan.simultaneousWith,
  plan.blockedBy,
  plan.sequencePredecessors,
];

let sessionSurfaceSeq = 0;

/** Pure headless gesture session with topological arbitration, timers, and re-entrant dispose(). */
export class GestureSession {
  declare readonly surfaceId: SurfaceId;
  declare readonly policy: SurfacePolicyRequirements;
  declare readonly isDisposed: boolean;
  declare readonly isActive: boolean;
  declare readonly getRecognizer: (id: RecognizerId | string) => Recognizer<unknown> | undefined;
  declare readonly updateMetrics: (patch: Partial<SurfaceMetrics>) => void;
  declare readonly updateOptions: (patch: GestureSessionUpdateOptions) => void;
  declare readonly shouldInterceptWheel: (frame: IndirectScrollFrame | IndirectPinchFrame) => 'intercept' | 'passthrough';
  declare readonly dispatch: (frame: InputFrame) => boolean;
  declare readonly cancelAll: (reason: CancelReason) => void;
  declare readonly dispose: () => void;

  constructor(options: GestureSessionOptions) {
    let callbacks: {
      gestures?: unknown;
      deferChange?: ChangeDeferrer | undefined;
      projectLogical?: GestureSessionOptions['projectLogical'] | undefined;
      onEmit?: GestureSessionOptions['onEmit'] | undefined;
      onYieldBoundary?: GestureSessionOptions['onYieldBoundary'] | undefined;
      onRequestCapture?: GestureSessionOptions['onRequestCapture'] | undefined;
      onPolicyChange?: GestureSessionOptions['onPolicyChange'] | undefined;
    } = {};
    const setCallbacks = (src: object) => {
      Object.assign(callbacks, src);
      callbacks.gestures = undefined;
    };
    setCallbacks(options);

    const ownsClock = !options.clock;
    const clock = options.clock ?? createRuntimeClock();
    const surfaceId = options.surfaceId ?? (++sessionSurfaceSeq as SurfaceId);
    if ((surfaceId as number) > sessionSurfaceSeq) sessionSurfaceSeq = surfaceId as number;
    const invokeHandlers = options.invokeHandlers ?? true;
    let metrics: SurfaceMetrics = {
      width: 0,
      height: 0,
      visualScale: 1,
      safeInsets: { top: 0, right: 0, bottom: 0, left: 0 },
      reducedMotion: false,
      writingMode: 'horizontal-tb',
      direction: 'ltr',
      ...options.metrics,
    };

    let mergedPolicy!: SurfacePolicyRequirements;
    let leaves!: readonly Recognizer<unknown>[];
    let edges!: readonly (readonly ReadonlySet<number>[])[];
    let simultaneousWith!: readonly ReadonlySet<number>[];
    let blockedBy!: readonly ReadonlySet<number>[];
    let seqPreds!: readonly ReadonlySet<number>[];
    let contexts: RecognizerContext[] = [];

    let states: RecognizerState[] = [];
    let unlocked: boolean[] = [];
    let untrusted: boolean[] = [];
    let deferredQueues: (QueuedEvent[] | undefined)[] = [];
    const deferredEpoch: number[] = [];
    const activeTimers = new Map<TimerId, number>();
    let activeContacts: readonly DirectContact[] = [];

    let dispatchDepth = 0;
    let disposed = false;
    let pendingDispose = false;
    let semanticDispatch = false;
    let frameCommitted = false;
    let gen = 0;
    let strokeEpoch = 0;
    let lastTime = 0;
    let clockOffset = 0;
    let lastTrusted = true;
    let pendingStepUnlock = false;

    const isStopped = () => disposed || pendingDispose;
    const hasLive = () => states.some(isLive);
    const currentTime = () => (lastTime = Math.max(lastTime, clock.now() + clockOffset));
    const minContactsOf = (slot: number) => (leaves[slot] as Recognizer<unknown>).policy.minContacts ?? 1;
    const isSeqEdge = (a: number, b: number) =>
      (seqPreds[a] as ReadonlySet<number>).has(b) || (seqPreds[b] as ReadonlySet<number>).has(a);

    const hasBlocker = (slot: number, predicate: (state: RecognizerState | undefined) => boolean) => {
      for (const blockerSlot of blockedBy[slot] as ReadonlySet<number>) {
        if (predicate(states[blockerSlot])) return true;
      }
      return false;
    };

    const canRunSlot = (slot: number, allowDone?: boolean) =>
      unlocked[slot] && (allowDone || !isDone(states[slot])) && !hasBlocker(slot, isWinning);

    const cancelTimer = (timerId: TimerId) => {
      activeTimers.delete(timerId);
      clock.cancel(timerId);
    };

    const clearTimers = (ownerSlot?: number) => {
      activeTimers.forEach((slot, timerId) => {
        if (ownerSlot === undefined || slot === ownerSlot) cancelTimer(timerId);
      });
    };

    const syncPolicy = (notify?: boolean) => {
      mergedPolicy = mergePolicies(leaves.map((leaf) => leaf.policy));
      if (notify && !isStopped()) callbacks.onPolicyChange?.(mergedPolicy);
    };

    const makeContext = (slot: number): RecognizerContext => ({
      surfaceId,
      get metrics() {
        return metrics;
      },
      scheduleTimer(delayMs) {
        const g = gen;
        const timerId = clock.schedule(delayMs, () => {
          activeTimers.delete(timerId);
          const onTimer = leaves[slot]?.onTimer;
          if (isStopped() || gen !== g || !onTimer || !canRunSlot(slot)) return;
          runReentrantSafe(() => {
            const now = currentTime();
            const res = onTimer(timerId, now, contexts[slot] as RecognizerContext);
            if (gen === g) applyResult(slot, res, now, !untrusted[slot]);
            if (gen === g && !activeContacts.length) maybeResetIdle();
          });
        });
        activeTimers.set(timerId, slot);
        return timerId;
      },
      cancelTimer,
      yieldBoundary: (dx, dy) => callbacks.onYieldBoundary?.(dx, dy, lastTime, lastTrusted) ?? false,
      requestCapture: (epoch) => callbacks.onRequestCapture?.(epoch),
      projectLogical: (dx, dy) => (callbacks.projectLogical ?? projectLogicalAxes)(dx, dy, metrics.writingMode, metrics.direction),
      emit(payload, isTrusted = true) {
        if (!isStopped()) runReentrantSafe(() => commit(slot, 'ended', payload, currentTime(), isTrusted));
      },
      syncPolicy: () => syncPolicy(true),
    });

    const resetAllSlots = (resetRecognizers?: boolean) => {
      states = leaves.map((r) => {
        if (resetRecognizers) r.reset();
        return 'idle';
      });
      untrusted = [];
      if (!pendingStepUnlock) unlocked = seqPreds.map((preds) => !preds.size);
      pendingStepUnlock = false;
      deferredQueues = [];
    };

    const bindPlan = (plan: CompiledGesturePlan, preserveLeaves?: boolean) => {
      edges = planEdges(plan);
      [simultaneousWith, blockedBy, seqPreds] = edges as [
        readonly ReadonlySet<number>[],
        readonly ReadonlySet<number>[],
        readonly ReadonlySet<number>[],
      ];
      if (!preserveLeaves) {
        gen++;
        leaves = plan.leaves;
        contexts = leaves.map((_, slot) => makeContext(slot));
        pendingStepUnlock = false;
        resetAllSlots();
      }
      syncPolicy();
    };

    const stopAll = (reason: CancelReason, finalizeDispose?: boolean) => {
      if (disposed || (!finalizeDispose && pendingDispose)) return;
      gen++;
      if (finalizeDispose) disposed = true;
      leaves.forEach((recognizer, slot) => {
        if (isPossible(states[slot]) || isLive(states[slot])) cancelSlot(slot, reason);
        if (finalizeDispose) recognizer.reset();
      });
      clearTimers();
      activeContacts = [];
      if (finalizeDispose) {
        states = [];
        callbacks = {};
        if (ownsClock) clock.dispose();
      } else {
        pendingStepUnlock = false;
        resetAllSlots();
      }
    };

    const runReentrantSafe = (work: () => void) => {
      dispatchDepth++;
      try {
        work();
      } finally {
        if (--dispatchDepth === 0 && pendingDispose && !disposed) stopAll('disposed', true);
      }
    };

    const maybeResetIdle = () => {
      if (!activeTimers.size && !hasLive()) resetAllSlots(true);
    };

    const unlockSuccessors = (slot: number, timeStamp: number, isDiscreteEnd: boolean) => {
      const g = gen;
      leaves.forEach((recognizer, s) => {
        if (gen !== g || !(seqPreds[s] as ReadonlySet<number>).has(slot) || unlocked[s]) return;
        unlocked[s] = true;
        if (isDiscreteEnd && !activeContacts.length) {
          pendingStepUnlock = true;
          unlocked[slot] = false;
        }
        recognizer.onActivate?.({ activeContacts, timeStamp }, contexts[s] as RecognizerContext);
      });
    };

    const commit = (
      slot: number,
      state: GestureEmitState | 'cancelled',
      payload: unknown,
      timeStamp: number,
      isTrusted: boolean,
    ) => {
      const g = gen;
      const stillCurrent = () => gen === g && states[slot] === state;
      frameCommitted = true;
      states[slot] = state;
      if (state === 'ended') clearTimers(slot);
      const recognizer = leaves[slot] as Recognizer<unknown>;
      callbacks.onEmit?.({
        recognizerId: recognizer.id,
        kind: recognizer.kind,
        state,
        payload,
        timeStamp,
        isTrusted,
      } as GestureSnapshot);

      const handlers = invokeHandlers && stillCurrent() ? recognizer.handlers : undefined;
      if (handlers) {
        if (state !== 'cancelled') handlers.onSync?.(payload, state);
        if (stillCurrent()) {
          if (state === 'began') handlers.onStart?.(payload);
          const onChange = handlers.onChange;
          if (
            stillCurrent() &&
            isLive(state) &&
            onChange &&
            (state === 'began' || semanticDispatch || !callbacks.deferChange?.(recognizer.id, payload, onChange))
          ) {
            onChange(payload);
          } else if (state === 'ended') {
            handlers.onEnd?.(payload);
            if (gen === g) handlers.onRecognize?.(payload);
          } else if (state === 'cancelled') {
            handlers.onCancel?.(payload as { readonly reason: CancelReason });
          }
        }
      }
      if (gen === g && (state === 'began' || state === 'ended')) {
        unlockSuccessors(slot, timeStamp, state === 'ended');
      }
    };

    const cancelSlot = (slot: number, reason: CancelReason) => {
      const previousState = states[slot];
      states[slot] = 'cancelled';
      deferredQueues[slot] = undefined;
      clearTimers(slot);
      (leaves[slot] as Recognizer<unknown>).onCancel(reason, contexts[slot] as RecognizerContext);
      if (isLive(previousState)) {
        commit(slot, 'cancelled', { reason }, currentTime(), !untrusted[slot]);
      }
    };

    const claimWinner = (winnerSlot: number) => {
      const g = gen;
      const winnerMin = minContactsOf(winnerSlot);
      const winnerSim = simultaneousWith[winnerSlot] as ReadonlySet<number>;
      leaves.forEach((_, peerSlot) => {
        if (gen !== g || peerSlot === winnerSlot || winnerSim.has(peerSlot) || isSeqEdge(winnerSlot, peerSlot)) return;
        const peerState = states[peerSlot];
        if (isPossible(peerState) || isLive(peerState) || deferredQueues[peerSlot]) {
          cancelSlot(peerSlot, winnerMin >= 2 && minContactsOf(peerSlot) === 1 ? 'escalated' : 'arbitration-denied');
        }
      });
    };

    const flushDeferred = () => {
      const g = gen;
      deferredQueues.forEach((queue, slot) => {
        if (gen !== g || !queue || hasBlocker(slot, isPossible)) return;
        deferredQueues[slot] = undefined;
        if (hasBlocker(slot, isWinning)) {
          cancelSlot(slot, 'arbitration-denied');
        } else {
          const historicalEnd = (deferredEpoch[slot] as number) < strokeEpoch && queue.at(-1)?.[0] === 'ended';
          if (!historicalEnd) claimWinner(slot);
          for (const ev of queue) {
            if (gen !== g) return;
            commit(slot, ...ev);
            if (ev[0] === 'ended' && gen === g) {
              (leaves[slot] as Recognizer<unknown>).reset();
              if (historicalEnd) states[slot] = 'idle';
            }
          }
        }
      });
    };

    const applyResult = (
      slot: number,
      result: RecognizerResult<unknown>,
      timeStamp: number,
      isTrusted: boolean,
      frameCancelReason?: CancelReason,
    ) => {
      if (result.state === 'unchanged') return;
      const g = gen;
      const prevState = states[slot];
      const nextState = result.state;

      if (isWinning(nextState)) {
        const payload = (result as { readonly payload: unknown }).payload;
        if (hasBlocker(slot, isWinning)) {
          cancelSlot(slot, 'arbitration-denied');
          return;
        }
        const queued = deferredQueues[slot];
        if (!isLive(prevState) && hasBlocker(slot, isPossible)) {
          states[slot] = 'possible';
          if (nextState === 'changed') {
            if (queued) queued[0] = ['began', payload ?? (queued[0] as QueuedEvent)[1], timeStamp, isTrusted];
          } else {
            const ev: QueuedEvent = [nextState, payload, timeStamp, isTrusted];
            deferredQueues[slot] = nextState === 'ended' && queued ? [queued[0] as QueuedEvent, ev] : [ev];
            deferredEpoch[slot] = strokeEpoch;
          }
          return;
        }

        deferredQueues[slot] = undefined;
        const effectiveState: GestureEmitState = nextState === 'changed' && queued ? 'began' : nextState;
        if (effectiveState === 'began' || (effectiveState === 'ended' && !isLive(prevState))) {
          claimWinner(slot);
          if (gen !== g) return;
        }
        if (nextState === 'ended' && queued && queued[0]?.[0] === 'began') {
          commit(slot, ...(queued[0] as QueuedEvent));
          if (gen !== g) return;
        }
        commit(slot, effectiveState, payload, timeStamp, isTrusted);
        return;
      }

      states[slot] = nextState;
      if (isTerminal(nextState)) {
        deferredQueues[slot] = undefined;
        clearTimers(slot);
        if (nextState === 'cancelled' && isLive(prevState)) {
          commit(
            slot,
            'cancelled',
            { reason: result.cancelReason ?? frameCancelReason ?? 'platform-cancel' },
            timeStamp,
            isTrusted,
          );
        }
        if (gen === g) flushDeferred();
      }
    };

    bindPlan(compileGestureTree(options.gestures));

    return Object.setPrototypeOf(
      {
        surfaceId,
        get policy() {
          return mergedPolicy;
        },
        get isDisposed() {
          return isStopped();
        },
        get isActive() {
          return hasLive();
        },
        getRecognizer: (id: RecognizerId | string) => leaves.find((leaf) => (leaf.id as string) === (id as string)),
        updateMetrics(patch: Partial<SurfaceMetrics>) {
          metrics = { ...metrics, ...patch };
        },
        updateOptions(patch: GestureSessionUpdateOptions) {
          if (isStopped()) return;
          setCallbacks(patch);
          if (!patch.gestures) return;
          const nextPlan = compileGestureTree(patch.gestures);
          const nextLeaves = nextPlan.leaves;
          const sameTopology =
            nextLeaves.length === leaves.length &&
            planEdges(nextPlan).every((table, i) => sameAdj(edges[i] as readonly ReadonlySet<number>[], table)) &&
            leaves.every((existing, i) => {
              const incoming = nextLeaves[i] as Recognizer<unknown>;
              return (
                (existing.id === incoming.id ||
                  (!existing.explicitId && !incoming.explicitId && existing.kind === incoming.kind)) &&
                (existing === incoming || (existing.updateOptions && incoming.config))
              );
            });
          if (sameTopology) {
            leaves.forEach((existing, i) => {
              const incoming = nextLeaves[i] as Recognizer<unknown>;
              if (existing !== incoming && incoming.config) existing.updateOptions?.(incoming.config);
            });
          } else {
            stopAll('reconfigured');
          }
          bindPlan(nextPlan, sameTopology);
        },
        shouldInterceptWheel: (frame: IndirectScrollFrame | IndirectPinchFrame): 'intercept' | 'passthrough' =>
          !isStopped() &&
          leaves.some(
            (r, slot) =>
              canRunSlot(slot, frame.phase === 'start' && !hasLive()) &&
              r.shouldInterceptWheel?.(frame, contexts[slot] as RecognizerContext) === 'intercept',
          )
            ? 'intercept'
            : 'passthrough',
        dispatch(frame: InputFrame): boolean {
          if (isStopped()) return false;
          const isDirect = frame.kind === 'direct';
          const isSemantic = frame.kind === 'semantic';
          const phase = 'phase' in frame ? frame.phase : '';
          const isEndPhase = phase === 'up' || phase === 'end' || phase === 'cancel';
          if (!isValidFrame(frame)) {
            if (isEndPhase) stopAll('platform-cancel');
            return false;
          }
          if (frame.timeStamp >= lastTime) {
            lastTime = frame.timeStamp;
            clockOffset = lastTime - clock.now();
          }

          const frameTrusted =
            frame.isTrusted && (!isDirect || (allTrusted(frame.active) && allTrusted(frame.changed)));
          lastTrusted = frameTrusted;

          if (isSemantic && frame.action === 'cancel') {
            stopAll('platform-cancel');
            return true;
          }

          if (isDirect && phase !== 'hover') activeContacts = frame.active;

          const anyLive = hasLive();
          const freshDirect = isDirect && phase === 'down' && frame.active.length === frame.changed.length;
          if (freshDirect || (phase === 'start' && !activeContacts.length)) strokeEpoch++;

          if (!anyLive && (!phase || freshDirect || phase === 'start')) {
            leaves.forEach((r, slot) => {
              if (isDone(states[slot])) {
                r.reset();
                states[slot] = 'idle';
                untrusted[slot] = false;
              }
            });
          }

          const g = gen;
          const unlockedBefore = unlocked.slice();
          const prevStates = isSemantic ? states.slice() : null;
          const frameCancelReason = isDirect ? frame.cancelReason : undefined;
          const prevSemantic = semanticDispatch;
          semanticDispatch = isSemantic;
          frameCommitted = false;

          runReentrantSafe(() => {
            const contactCount = isDirect ? frame.active.length : 1;
            leaves.forEach((recognizer, slot) => {
              const currentState = states[slot];
              if (
                gen !== g ||
                (!isSemantic && !unlockedBefore[slot]) ||
                isDone(currentState) ||
                deferredQueues[slot]?.at(-1)?.[0] === 'ended'
              ) {
                return;
              }
              const minContacts = minContactsOf(slot);
              const slotSim = simultaneousWith[slot] as ReadonlySet<number>;
              const slotBlocked = blockedBy[slot] as ReadonlySet<number>;
              if (
                !isLive(currentState) &&
                states.some(
                  (peerState, peerSlot) =>
                    isWinning(peerState) &&
                    !slotSim.has(peerSlot) &&
                    !isSeqEdge(slot, peerSlot) &&
                    (minContacts < 2 ||
                      contactCount < minContacts ||
                      minContactsOf(peerSlot) >= minContacts ||
                      slotBlocked.has(peerSlot)),
                )
              ) {
                return;
              }
              if (!frameTrusted) untrusted[slot] = true;
              applyResult(
                slot,
                recognizer.onFrame(frame, contexts[slot] as RecognizerContext),
                frame.timeStamp,
                !untrusted[slot],
                frameCancelReason,
              );
            });

            if (gen !== g) return;
            prevStates?.forEach((prev, slot) => {
              if (!isLive(prev) && isLive(states[slot])) states[slot] = prev;
            });
            if ((isSemantic || isEndPhase) && !activeContacts.length) maybeResetIdle();
          });
          semanticDispatch = prevSemantic;
          return frameCommitted;
        },
        cancelAll: (reason: CancelReason) => stopAll(reason),
        dispose() {
          if (dispatchDepth > 0) {
            if (!disposed) {
              pendingDispose = true;
              gen++;
            }
          } else {
            stopAll('disposed', true);
          }
        },
      },
      new.target.prototype,
    ) as GestureSession;
  }
}
