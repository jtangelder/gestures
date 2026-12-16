import { compileGestureTree, type CompiledGesturePlan } from './algebra.js';
import { createRuntimeClock, type ClockScheduler } from './clock.js';
import { projectLogicalAxes } from './geometry.js';
import {
  DEFAULT_SURFACE_METRICS,
  mergePolicies,
  type CancelReason,
  type ContactEpoch,
  type DirectContact,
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

export interface GestureEmitEvent {
  readonly recognizerId: RecognizerId;
  readonly kind: string;
  readonly state: RecognizerState;
  readonly payload: unknown;
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

/** Optional hook allowing scheduling plugins (e.g., rAF coalescing) to defer continuous onMove calls. */
export type MoveDeferrer = (recognizerId: RecognizerId, payload: unknown, invoke: (payload: unknown) => void) => boolean;

export interface GestureSessionOptions {
  readonly gestures: GestureNode | readonly GestureNode[];
  readonly clock?: ClockScheduler;
  readonly surfaceId?: SurfaceId;
  readonly metrics?: Partial<SurfaceMetrics>;
  readonly invokeHandlers?: boolean;
  readonly deferMove?: MoveDeferrer;
  readonly projectLogical?: (dx: number, dy: number, writingMode: WritingMode, direction: TextDirection) => LogicalDeltas;
  readonly onEmit?: (event: GestureEmitEvent) => void;
  readonly onYieldBoundary?: (
    unconsumedDx: number,
    unconsumedDy: number,
    timeStamp?: number,
    isTrusted?: boolean,
  ) => boolean;
  readonly onRequestCapture?: (epoch: ContactEpoch) => void;
}

/** Queued emission recorded while a recognizer waits for a higher-priority exclusive() sibling to settle. */
type QueuedEvent = [state: RecognizerState, payload: unknown, timeStamp: number, isTrusted: boolean];

const isLive = (state: RecognizerState | undefined): boolean => state === 'began' || state === 'changed';
const isWinning = (state: RecognizerState | undefined): boolean => isLive(state) || state === 'ended';
const isPossible = (state: RecognizerState | undefined): boolean => state === 'possible';
const isTerminal = (state: RecognizerState | undefined): boolean => state === 'failed' || state === 'cancelled';
const isDone = (state: RecognizerState | undefined): boolean => state === 'ended' || isTerminal(state);
const hasDeferredEnd = (queue: QueuedEvent[] | undefined): boolean => queue?.at(-1)?.[0] === 'ended';

/** Returns true iff n is finite and within safe CSS coordinate/delta bounds (< 1e9). */
const isBounded = (n: number): boolean => Math.abs(n) < 1e9;
const isFiniteCoord = (c: DirectContact): boolean => isBounded(c.x) && isBounded(c.y);

/** Rejects hostile NaN/Infinity/out-of-bounds numbers on all frames except cancel. */
function isValidFrame(frame: InputFrame): boolean {
  if (!Number.isFinite(frame.timeStamp)) return false;
  if (frame.kind === 'direct') {
    return (frame.phase === 'cancel' || frame.changed.every(isFiniteCoord)) && frame.active.every(isFiniteCoord);
  }
  if (frame.kind === 'indirect' && frame.phase === 'cancel') return true;
  for (const [k, v] of Object.entries(frame)) {
    if (typeof v === 'number' && k !== 'timeStamp' && !isBounded(v)) return false;
  }
  return true;
}

const sameAdj = (a: readonly ReadonlySet<number>[], b: readonly ReadonlySet<number>[]): boolean =>
  a.every((set, i) => {
    const other = b[i] as ReadonlySet<number>;
    return set.size === other.size && [...set].every((v) => other.has(v));
  });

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
  declare readonly getRecognizer: (id: RecognizerId) => Recognizer<unknown> | undefined;
  declare readonly updateMetrics: (patch: Partial<SurfaceMetrics>) => void;
  declare readonly updateOptions: (patch: {
    readonly gestures?: GestureNode | readonly GestureNode[];
    readonly deferMove?: MoveDeferrer | undefined;
    readonly projectLogical?: GestureSessionOptions['projectLogical'];
    readonly onEmit?: (event: GestureEmitEvent) => void;
    readonly onYieldBoundary?: (dx: number, dy: number, timeStamp?: number, isTrusted?: boolean) => boolean;
    readonly onRequestCapture?: (epoch: ContactEpoch) => void;
  }) => void;
  declare readonly shouldInterceptWheel: (frame: IndirectScrollFrame | IndirectPinchFrame) => 'intercept' | 'passthrough';
  declare readonly dispatch: (frame: InputFrame) => void;
  declare readonly cancelAll: (reason: CancelReason) => void;
  declare readonly dispose: () => void;

  constructor(options: GestureSessionOptions) {
    // Mutable callback bag updated in-place by updateOptions(); cleared to {} on dispose so discarded closures GC
    let callbacks: {
      gestures?: unknown;
      deferMove?: MoveDeferrer | undefined;
      projectLogical?: GestureSessionOptions['projectLogical'];
      onEmit?: GestureSessionOptions['onEmit'];
      onYieldBoundary?: GestureSessionOptions['onYieldBoundary'];
      onRequestCapture?: GestureSessionOptions['onRequestCapture'];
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
    let metrics: SurfaceMetrics = { ...DEFAULT_SURFACE_METRICS, ...options.metrics };

    // Compiled DAG tables flattened into slot-indexed arrays for O(leaves) arbitration
    let mergedPolicy!: SurfacePolicyRequirements;
    let leaves!: readonly Recognizer<unknown>[];
    let edges!: readonly (readonly ReadonlySet<number>[])[];
    let simultaneousWith!: readonly ReadonlySet<number>[];
    let blockedBy!: readonly ReadonlySet<number>[];
    let seqPreds!: readonly ReadonlySet<number>[];
    let contexts: RecognizerContext[] = [];

    let states: RecognizerState[] = [];
    let unlocked: boolean[] = [];
    // Sparse monotonic trust flags: absent/false means trusted, true means tainted by an untrusted frame
    let untrusted: boolean[] = [];
    // Per-slot queue of deferred winning events while an earlier exclusive() sibling is still possible
    let deferredQueues: (QueuedEvent[] | undefined)[] = [];
    const deferredEpoch: number[] = [];
    const activeTimers = new Map<TimerId, number>();
    let activeContacts: readonly DirectContact[] = [];

    // Re-entrancy + monotonic timeline guards. Every stop/dispose/topology change bumps `gen`,
    // so `gen !== g` catches cancelAll(), dispose(), and updateOptions() topology swaps uniformly.
    let dispatchDepth = 0;
    let disposed = false;
    let pendingDispose = false;
    let gen = 0;
    let strokeEpoch = 0;
    let lastTime = 0;
    let clockOffset = 0;
    let lastTrusted = true;
    let pendingStepUnlock = false;

    const isStopped = () => disposed || pendingDispose;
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

    const cancelTimer = (timerId: TimerId) => {
      activeTimers.delete(timerId);
      clock.cancel(timerId);
    };

    const clearTimers = (ownerSlot?: number) => {
      for (const [timerId, slot] of activeTimers) {
        if (ownerSlot === undefined || slot === ownerSlot) cancelTimer(timerId);
      }
    };

    const projectLogical = (dx: number, dy: number): LogicalDeltas => {
      const { writingMode, direction } = metrics;
      return (callbacks.projectLogical ?? projectLogicalAxes)(dx, dy, writingMode, direction);
    };

    // Pre-allocated per-slot context avoids per-pointermove object/closure churn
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
          if (isStopped() || gen !== g || !onTimer || !unlocked[slot] || isDone(states[slot])) return;
          runReentrantSafe(() => {
            const now = currentTime();
            applyResult(slot, onTimer(timerId, now, contexts[slot] as RecognizerContext), now, !untrusted[slot]);
            if (gen === g && !activeContacts.length) maybeResetIdle();
          });
        });
        activeTimers.set(timerId, slot);
        return timerId;
      },
      cancelTimer,
      yieldBoundary: (dx, dy) => callbacks.onYieldBoundary?.(dx, dy, lastTime, lastTrusted) ?? false,
      requestCapture: (epoch) => callbacks.onRequestCapture?.(epoch),
      projectLogical,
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
      mergedPolicy = preserveLeaves ? mergePolicies(leaves.map((leaf) => leaf.policy)) : plan.mergedPolicy;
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
      pendingStepUnlock = false;
      if (finalizeDispose) {
        states = [];
        callbacks = {};
        if (ownsClock) clock.dispose();
      } else {
        resetAllSlots();
      }
    };

    const runReentrantSafe = (work: () => void) => {
      dispatchDepth++;
      try {
        work();
      } finally {
        if (--dispatchDepth === 0 && pendingDispose) stopAll('disposed', true);
      }
    };

    const maybeResetIdle = () => {
      if (!activeTimers.size && !states.some(isLive)) resetAllSlots(true);
    };

    const unlockSuccessors = (slot: number, timeStamp: number, isDiscreteEnd: boolean) => {
      const g = gen;
      leaves.forEach((recognizer, s) => {
        if (gen !== g || !(seqPreds[s] as ReadonlySet<number>).has(slot) || unlocked[s]) return;
        unlocked[s] = true;
        if (isDiscreteEnd && !activeContacts.length) pendingStepUnlock = true;
        recognizer.onActivate?.({ activeContacts, timeStamp }, contexts[s] as RecognizerContext);
      });
    };

    const commit = (slot: number, state: RecognizerState, payload: unknown, timeStamp: number, isTrusted: boolean) => {
      const g = gen;
      states[slot] = state;
      if (state === 'ended') clearTimers(slot);
      if (state === 'changed' && payload === undefined) return;
      const recognizer = leaves[slot] as Recognizer<unknown>;
      // Notify session observer before recognizer handlers so re-entrant cancelAll() vetoes cleanly
      callbacks.onEmit?.({ recognizerId: recognizer.id, kind: recognizer.kind, state, payload, timeStamp, isTrusted });

      const handlers = recognizer.handlers;
      if (handlers && invokeHandlers && gen === g && states[slot] === state) {
        if (isWinning(state)) handlers.onSync?.(payload, state);
        if (gen === g && states[slot] === state) {
          if (state === 'began') handlers.onStart?.(payload);
          else if (state === 'changed') {
            if (handlers.onMove && !callbacks.deferMove?.(recognizer.id, payload, handlers.onMove)) handlers.onMove(payload);
          } else if (state === 'ended') {
            handlers.onEnd?.(payload);
            if (gen === g) handlers.onRecognize?.(payload);
          } else {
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
      if (!disposed && isLive(previousState)) {
        commit(slot, 'cancelled', { reason }, currentTime(), !untrusted[slot]);
      }
    };

    /** Cancels competing possible/live/deferred recognizers (leaving idle 2+ finger peers & sequence pairs untouched). */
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

    /** Resolves deferred exclusive() recognizers once all higher-priority blockers have settled. */
    const flushDeferred = () => {
      const g = gen;
      deferredQueues.forEach((queue, slot) => {
        if (gen !== g || !queue || hasBlocker(slot, isPossible)) return;
        deferredQueues[slot] = undefined;
        if (hasBlocker(slot, isWinning)) {
          cancelSlot(slot, 'arbitration-denied');
        } else {
          // A deferred ended event from a prior stroke confirms retrospectively without stealing the new stroke
          const historicalEnd = (deferredEpoch[slot] as number) < strokeEpoch && hasDeferredEnd(queue);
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
      const g = gen;
      const prevState = states[slot];
      const nextState = result.state;
      const payload = result.payload;

      if (isWinning(nextState)) {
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
        const effectiveState: RecognizerState = nextState === 'changed' && queued ? 'began' : nextState;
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
          return states.some(isLive);
        },
        getRecognizer: (id: RecognizerId) => leaves.find((leaf) => leaf.id === id),
        updateMetrics(patch: Partial<SurfaceMetrics>) {
          metrics = { ...metrics, ...patch };
        },
        updateOptions(patch: Parameters<GestureSession['updateOptions']>[0]) {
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
                (existing === incoming || Boolean(existing.updateOptions && incoming.config))
              );
            });
          if (sameTopology) {
            leaves.forEach((existing, i) => {
              const incoming = nextLeaves[i] as Recognizer<unknown>;
              if (existing !== incoming && incoming.config) existing.updateOptions?.(incoming.config);
            });
          } else {
            stopAll('disposed');
          }
          bindPlan(nextPlan, sameTopology);
        },
        shouldInterceptWheel: (frame: IndirectScrollFrame | IndirectPinchFrame): 'intercept' | 'passthrough' =>
          !isStopped() &&
          leaves.some((r, slot) => r.shouldInterceptWheel?.(frame, contexts[slot] as RecognizerContext) === 'intercept')
            ? 'intercept'
            : 'passthrough',
        dispatch(frame: InputFrame) {
          if (isStopped()) return;
          const kind = frame.kind;
          const isDirect = kind === 'direct';
          const isSemantic = kind === 'semantic';
          const phase = isDirect || kind === 'indirect' ? frame.phase : '';
          if (!isValidFrame(frame)) {
            if (phase === 'up' || phase === 'end' || phase === 'cancel') stopAll('platform-cancel');
            return;
          }
          if (frame.timeStamp >= lastTime) {
            lastTime = frame.timeStamp;
            clockOffset = lastTime - clock.now();
          }

          const frameTrusted = frame.isTrusted && (!isDirect || frame.active.every((c) => c.isTrusted));
          lastTrusted = frameTrusted;

          if (isSemantic && frame.action === 'cancel') {
            stopAll('platform-cancel');
            return;
          }

          if (isDirect && phase !== 'hover') activeContacts = frame.active;

          const freshDirect = isDirect && phase === 'down' && frame.active.length === frame.changed.length;
          if (freshDirect || (phase === 'start' && !activeContacts.length)) strokeEpoch++;

          if (!states.some(isLive) && (isSemantic || kind === 'custom' || freshDirect || phase === 'start')) {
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

          runReentrantSafe(() => {
            const contactCount = isDirect ? frame.active.length : 1;
            leaves.forEach((recognizer, slot) => {
              const currentState = states[slot];
              if (gen !== g || !unlockedBefore[slot] || isDone(currentState) || hasDeferredEnd(deferredQueues[slot])) {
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

            if (
              gen !== g ||
              !(
                isSemantic ||
                (isDirect
                  ? (phase === 'up' || phase === 'cancel') && !frame.active.length
                  : phase === 'end' || phase === 'cancel')
              )
            ) {
              return;
            }

            prevStates?.forEach((prev, slot) => {
              if (!isLive(prev) && isLive(states[slot])) states[slot] = prev;
            });
            if (!activeContacts.length) maybeResetIdle();
          });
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
