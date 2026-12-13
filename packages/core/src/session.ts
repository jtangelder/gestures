import { compileGestureTree, type CompiledGesturePlan } from './algebra.js';
import { createRuntimeClock, type ClockScheduler } from './clock.js';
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
  readonly onYieldBoundary?: (unconsumedDx: number, unconsumedDy: number) => boolean;
  readonly onRequestCapture?: (epoch: ContactEpoch) => void;
}

/** Queued emission recorded while a recognizer waits for a higher-priority exclusive() sibling to settle. */
type QueuedEvent = [state: RecognizerState, payload: unknown, timeStamp: number, isTrusted: boolean];

const isLiveState = (state: RecognizerState | undefined): boolean => state === 'began' || state === 'changed';
const isWinningState = (state: RecognizerState | undefined): boolean => isLiveState(state) || state === 'ended';
const isPendingState = (state: RecognizerState | undefined): boolean => state === 'idle' || state === 'possible';
const isTerminalState = (state: RecognizerState | undefined): boolean => state === 'failed' || state === 'cancelled';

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
    readonly onYieldBoundary?: (dx: number, dy: number) => boolean;
    readonly onRequestCapture?: (epoch: ContactEpoch) => void;
  }) => void;
  declare readonly shouldInterceptWheel: (frame: IndirectScrollFrame | IndirectPinchFrame) => 'intercept' | 'passthrough';
  declare readonly dispatch: (frame: InputFrame) => void;
  declare readonly cancelAll: (reason: CancelReason) => void;
  declare readonly dispose: () => void;

  constructor(options: GestureSessionOptions) {
    // Mutable callback snapshot updated in-place by updateOptions() without tearing down live drags
    const callbacks = { ...options } as {
      deferMove?: MoveDeferrer | undefined;
      projectLogical?: GestureSessionOptions['projectLogical'];
      onEmit?: GestureSessionOptions['onEmit'];
      onYieldBoundary?: GestureSessionOptions['onYieldBoundary'];
      onRequestCapture?: GestureSessionOptions['onRequestCapture'];
    };
    const clock = options.clock ?? createRuntimeClock();
    const surfaceId = options.surfaceId ?? (++sessionSurfaceSeq as SurfaceId);
    const invokeHandlers = options.invokeHandlers ?? true;
    let metrics: SurfaceMetrics = { ...DEFAULT_SURFACE_METRICS, ...options.metrics };

    // Compiled DAG tables flattened into slot-indexed arrays for O(leaves) arbitration
    let mergedPolicy!: SurfacePolicyRequirements;
    let leaves!: readonly Recognizer<unknown>[];
    let simultaneousWith!: readonly ReadonlySet<number>[];
    let blockedBy!: readonly ReadonlySet<number>[];
    let sequencePredecessor!: readonly number[];

    let states: RecognizerState[] = [];
    let unlocked: boolean[] = [];
    // Per-slot queue of deferred winning events while an earlier exclusive() sibling is still idle/possible
    let deferredQueues: (QueuedEvent[] | undefined)[] = [];
    const activeTimers = new Map<TimerId, number>();
    let activeContacts: readonly DirectContact[] = [];

    // Re-entrancy guard: if dispose() is invoked inside a callback, defer teardown until the outer frame unwinds
    let dispatchDepth = 0;
    let disposed = false;
    let pendingDispose = false;

    const isStopped = () => disposed || pendingDispose;
    const minContactsOf = (slot: number) => (leaves[slot] as Recognizer<unknown>).policy.minContacts ?? 1;

    const hasBlockerMatching = (slot: number, predicate: (state: RecognizerState | undefined) => boolean) => {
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

    const createContext = (slot: number): RecognizerContext => ({
      surfaceId,
      metrics,
      scheduleTimer(delayMs) {
        const timerId = clock.schedule(delayMs, () => {
          activeTimers.delete(timerId);
          const onTimer = leaves[slot]?.onTimer;
          if (!isStopped() && onTimer) {
            runReentrantSafe(() => {
              const now = clock.now();
              applyResult(slot, onTimer(timerId, now, createContext(slot)), now, true);
              if (!isStopped() && !activeContacts.length) maybeResetIdle();
            });
          }
        });
        activeTimers.set(timerId, slot);
        return timerId;
      },
      cancelTimer,
      yieldBoundary: (dx, dy) => callbacks.onYieldBoundary?.(dx, dy) ?? false,
      requestCapture: (epoch) => callbacks.onRequestCapture?.(epoch),
      projectLogical(dx, dy) {
        const { writingMode, direction } = metrics;
        if (callbacks.projectLogical) return callbacks.projectLogical(dx, dy, writingMode, direction);
        const inlineDelta = direction === 'rtl' ? -dx : dx;
        return {
          inlineHandle: inlineDelta,
          blockHandle: dy,
          inlineAdvance: -inlineDelta,
          blockAdvance: -dy,
          writingMode,
          direction,
        };
      },
    });

    const resetAllSlots = (resetRecognizers?: boolean) => {
      states = leaves.map((recognizer) => {
        if (resetRecognizers) recognizer.reset();
        return 'idle';
      });
      unlocked = sequencePredecessor.map((pred) => pred < 0);
      deferredQueues = [];
    };

    const bindPlan = (plan: CompiledGesturePlan, preserveLeaves?: boolean) => {
      simultaneousWith = plan.simultaneousWith;
      blockedBy = plan.blockedBy;
      sequencePredecessor = plan.sequencePredecessor;
      if (!preserveLeaves) {
        leaves = plan.leaves;
        resetAllSlots();
      }
      mergedPolicy = preserveLeaves ? mergePolicies(leaves.map((leaf) => leaf.policy)) : plan.mergedPolicy;
    };

    const stopAll = (reason: CancelReason, finalizeDispose?: boolean) => {
      if (disposed) return;
      if (finalizeDispose) disposed = true;
      leaves.forEach((recognizer, slot) => {
        if (states[slot] === 'possible' || isLiveState(states[slot])) cancelSlot(slot, reason);
        if (finalizeDispose) recognizer.reset();
      });
      clearTimers();
      if (finalizeDispose) {
        states = [];
        clock.dispose();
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
      if (!activeTimers.size && !states.some(isLiveState)) resetAllSlots(true);
    };

    const commit = (slot: number, state: RecognizerState, payload: unknown, timeStamp: number, isTrusted: boolean) => {
      states[slot] = state;
      if (state === 'changed' && payload === undefined) return;
      const recognizer = leaves[slot] as Recognizer<unknown>;
      // Notify session observer before recognizer handlers so re-entrant cancelAll() preserves ordering
      callbacks.onEmit?.({ recognizerId: recognizer.id, kind: recognizer.kind, state, payload, timeStamp, isTrusted });

      const handlers = recognizer.handlers;
      if (
        !handlers ||
        !invokeHandlers ||
        isStopped() ||
        (state !== 'ended' && state !== 'cancelled' && states[slot] !== state)
      ) {
        return;
      }

      if (isWinningState(state)) handlers.onSync?.(payload, state);
      if (state === 'began') handlers.onStart?.(payload);
      else if (state === 'changed') {
        if (handlers.onMove && !callbacks.deferMove?.(recognizer.id, payload, handlers.onMove)) handlers.onMove(payload);
      } else if (state === 'ended') {
        handlers.onEnd?.(payload);
        handlers.onRecognize?.(payload);
      } else {
        handlers.onCancel?.(payload as { readonly reason: CancelReason });
      }
    };

    const cancelSlot = (slot: number, reason: CancelReason) => {
      const previousState = states[slot];
      states[slot] = 'cancelled';
      deferredQueues[slot] = undefined;
      clearTimers(slot);
      (leaves[slot] as Recognizer<unknown>).onCancel(reason, createContext(slot));
      if (!disposed && isLiveState(previousState)) commit(slot, 'cancelled', { reason }, clock.now(), true);
    };

    /** Cancels competing possible/live/deferred recognizers (leaving idle 2+ finger peers untouched for 1F -> 2F escalation). */
    const claimWinner = (winnerSlot: number) => {
      const winnerMin = minContactsOf(winnerSlot);
      const winnerSim = simultaneousWith[winnerSlot] as ReadonlySet<number>;
      leaves.forEach((_, peerSlot) => {
        if (peerSlot === winnerSlot || winnerSim.has(peerSlot) || sequencePredecessor[peerSlot] === winnerSlot) return;
        const peerState = states[peerSlot];
        if (peerState === 'possible' || isLiveState(peerState) || deferredQueues[peerSlot]) {
          cancelSlot(peerSlot, winnerMin >= 2 && minContactsOf(peerSlot) === 1 ? 'escalated' : 'arbitration-denied');
        }
      });
    };

    /** Resolves deferred exclusive() recognizers once all higher-priority blockers have settled. */
    const flushDeferred = () => {
      deferredQueues.forEach((queue, slot) => {
        if (isStopped() || !queue || hasBlockerMatching(slot, isPendingState)) return;
        deferredQueues[slot] = undefined;
        if (hasBlockerMatching(slot, isWinningState)) {
          cancelSlot(slot, 'arbitration-denied');
        } else {
          claimWinner(slot);
          queue.forEach((ev) => !isStopped() && commit(slot, ...ev));
        }
      });
    };

    const applyResult = (slot: number, result: RecognizerResult<unknown>, timeStamp: number, isTrusted: boolean) => {
      const prevState = states[slot];
      const nextState = result.state;
      const payload = result.payload;

      if (isWinningState(nextState)) {
        const queued = deferredQueues[slot];
        // While a higher-priority exclusive() sibling is still idle/possible, buffer winning transitions
        // without marking this slot live so denial never emits a spurious cancelled event.
        if (hasBlockerMatching(slot, isPendingState)) {
          states[slot] = 'possible';
          if (nextState === 'changed') {
            if (queued) queued[0] = ['began', payload ?? (queued[0] as QueuedEvent)[1], timeStamp, isTrusted];
          } else {
            const ev: QueuedEvent = [nextState, payload, timeStamp, isTrusted];
            deferredQueues[slot] = nextState === 'ended' && queued ? [queued[0] as QueuedEvent, ev] : [ev];
          }
          return;
        }

        deferredQueues[slot] = undefined;
        // Promote buffered continuous recognizer to began once its higher-priority blocker fails
        const effectiveState: RecognizerState = nextState === 'changed' && queued ? 'began' : nextState;
        if (effectiveState === 'began' || (effectiveState === 'ended' && !isLiveState(prevState))) claimWinner(slot);
        commit(slot, effectiveState, payload, timeStamp, isTrusted);

        // Unlock sequence() successors on began/ended and seed them with currently active contacts
        if (!isStopped() && effectiveState !== 'changed') {
          leaves.forEach((successor, successorSlot) => {
            if (sequencePredecessor[successorSlot] === slot && !unlocked[successorSlot]) {
              unlocked[successorSlot] = true;
              successor.onActivate?.({ activeContacts, timeStamp }, createContext(successorSlot));
            }
          });
        }
        return;
      }

      states[slot] = nextState;
      if (isTerminalState(nextState)) {
        deferredQueues[slot] = undefined;
        if (nextState === 'cancelled' && isLiveState(prevState)) {
          commit(slot, 'cancelled', { reason: result.cancelReason ?? 'platform-cancel' }, timeStamp, isTrusted);
        }
        flushDeferred();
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
          return disposed;
        },
        get isActive() {
          return states.some(isLiveState);
        },
        getRecognizer: (id: RecognizerId) => leaves.find((leaf) => leaf.id === id),
        updateMetrics(patch: Partial<SurfaceMetrics>) {
          metrics = { ...metrics, ...patch };
        },
        updateOptions(patch: Parameters<GestureSession['updateOptions']>[0]) {
          if (disposed) return;
          Object.assign(callbacks, patch);
          if (!patch.gestures) return;
          const nextPlan = compileGestureTree(patch.gestures);
          const nextLeaves = nextPlan.leaves;
          // Preserve live recognizer state across framework re-renders when recognizer topology is unchanged
          const sameTopology =
            nextLeaves.length === leaves.length &&
            leaves.every((existing, index) => {
              const incoming = nextLeaves[index] as Recognizer<unknown>;
              return (
                existing.id === incoming.id ||
                (!existing.explicitId && !incoming.explicitId && existing.kind === incoming.kind)
              );
            });
          if (sameTopology) {
            leaves.forEach((existing, index) => {
              const incoming = nextLeaves[index] as Recognizer<unknown>;
              if (existing !== incoming && incoming.config) existing.updateOptions?.(incoming.config);
            });
          } else {
            stopAll('disposed');
          }
          bindPlan(nextPlan, sameTopology);
        },
        shouldInterceptWheel: (frame: IndirectScrollFrame | IndirectPinchFrame): 'intercept' | 'passthrough' =>
          !disposed &&
          leaves.some((recognizer, slot) => recognizer.shouldInterceptWheel?.(frame, createContext(slot)) === 'intercept')
            ? 'intercept'
            : 'passthrough',
        dispatch(frame: InputFrame) {
          if (isStopped()) return;
          const kind = frame.kind;
          const isDirect = kind === 'direct';
          const isSemantic = kind === 'semantic';
          const phase = isDirect || kind === 'indirect' ? frame.phase : '';
          if (isDirect) activeContacts = frame.active;

          // Re-arm failed/cancelled peers on fresh stroke start when no gesture is currently active
          if (!states.some(isLiveState) && (isSemantic || phase === 'down' || phase === 'start')) {
            leaves.forEach((recognizer, slot) => {
              if (isTerminalState(states[slot])) {
                recognizer.reset();
                states[slot] = 'idle';
              }
            });
          }

          // Snapshot live slots before semantic actions so one-shot semantic nudges don't clobber active drags
          const liveBeforeSemantic = isSemantic ? states.map(isLiveState) : null;
          runReentrantSafe(() => {
            const contactCount = isDirect ? frame.active.length : 1;
            leaves.forEach((recognizer, slot) => {
              const currentState = states[slot];
              if (isStopped() || !unlocked[slot] || isTerminalState(currentState) || currentState === 'ended') return;
              const minContacts = minContactsOf(slot);
              const slotSim = simultaneousWith[slot] as ReadonlySet<number>;
              if (
                !isLiveState(currentState) &&
                (minContacts < 2 || contactCount < minContacts) &&
                states.some(
                  (peerState, peerSlot) =>
                    isLiveState(peerState) && !slotSim.has(peerSlot) && sequencePredecessor[slot] !== peerSlot,
                )
              ) {
                return;
              }
              applyResult(slot, recognizer.onFrame(frame, createContext(slot)), frame.timeStamp, frame.isTrusted);
            });

            if (
              isStopped() ||
              !(
                isSemantic ||
                (isDirect
                  ? (phase === 'up' || phase === 'cancel') && !frame.active.length
                  : phase === 'end' || phase === 'cancel')
              )
            ) {
              return;
            }

            if (liveBeforeSemantic) {
              leaves.forEach((recognizer, slot) => {
                if (!liveBeforeSemantic[slot] && isLiveState(states[slot])) {
                  recognizer.reset();
                  states[slot] = 'idle';
                }
              });
            }
            if (!liveBeforeSemantic || !activeContacts.length) maybeResetIdle();
          });
        },
        cancelAll: stopAll,
        dispose() {
          if (dispatchDepth > 0) pendingDispose = !disposed;
          else stopAll('disposed', true);
        },
      },
      new.target.prototype,
    ) as GestureSession;
  }
}
