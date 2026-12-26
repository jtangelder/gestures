import { compileGestureTree, type CompiledGesturePlan } from './algebra.js';
import { createRuntimeClock, type ClockScheduler } from './clock.js';
import { projectLogicalAxes } from './geometry.js';
import {
  allTrusted,
  hasBlockerState,
  hasEnded,
  hasSequenceAncestor,
  isCompetingSlots,
  isDone,
  isLive,
  isPeerBlockedSlot,
  isPendingOrLive,
  isPossible,
  isSameTopologyPlan,
  isTerminal,
  isWinning,
  type QueuedEvent,
} from './session-arbitration.js';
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

interface SessionCallbacks {
  deferChange?: ChangeDeferrer | undefined;
  projectLogical?: GestureSessionOptions['projectLogical'] | undefined;
  onEmit?: GestureSessionOptions['onEmit'] | undefined;
  onYieldBoundary?: GestureSessionOptions['onYieldBoundary'] | undefined;
  onRequestCapture?: GestureSessionOptions['onRequestCapture'] | undefined;
  onPolicyChange?: GestureSessionOptions['onPolicyChange'] | undefined;
}

type CallbackKey = keyof SessionCallbacks;

const CALLBACK_KEYS: readonly CallbackKey[] = [
  'deferChange',
  'projectLogical',
  'onEmit',
  'onYieldBoundary',
  'onRequestCapture',
  'onPolicyChange',
];

let sessionSurfaceSeq = 0;
const MAX_DEFERRED_EVENTS = 256;

/** Pure headless gesture session with topological arbitration, timers, and re-entrant dispose(). */
export class GestureSession {
  readonly surfaceId: SurfaceId;

  // Configuration & runtime services
  readonly #clock: ClockScheduler;
  readonly #ownsClock: boolean;
  readonly #invokeHandlers: boolean;
  #callbacks: SessionCallbacks = {};
  #metrics: SurfaceMetrics;
  #mergedPolicy: SurfacePolicyRequirements = {};

  // Compiled gesture graph (parallel arrays indexed by recognizer slot)
  #leaves: readonly Recognizer<unknown>[] = [];
  #simultaneousWith: readonly ReadonlySet<number>[] = [];
  #blockedBy: readonly ReadonlySet<number>[] = [];
  #sequencePredecessors: readonly ReadonlySet<number>[] = [];
  #sequenceAncestors: readonly ReadonlySet<number>[] = [];
  #sequenceComponents: readonly (readonly number[])[] = [];
  #hasSequence = false;
  #contexts: RecognizerContext[] = [];
  #leafMinContacts: number[] = [];

  // Per-slot runtime state
  #states: RecognizerState[] = [];
  #unlocked: boolean[] = [];
  #untrusted: boolean[] = [];
  #deferredQueues: (QueuedEvent[] | undefined)[] = [];
  #pendingCaptures: (ContactEpoch[] | undefined)[] = [];
  readonly #deferredEpoch: number[] = [];
  readonly #activeTimers = new Map<TimerId, number>();

  // Stroke & lifecycle bookkeeping
  #activeContacts: readonly DirectContact[] = [];
  #dispatchDepth = 0;
  #disposed = false;
  #pendingDispose = false;
  #semanticDispatch = false;
  #frameCommitted = false;
  #frameEnded = false;
  #suppressPolicyNotify = false;
  #committingBeganSlot = -1;
  #dispatchSlot = -1;
  /** Incremented whenever the recognizer list is replaced or the session stops/disposes to invalidate stale callbacks. */
  #generation = 0;
  /** Incremented on every gesture-tree updateOptions() call to abort stale outer calls after re-entrant updates. */
  #reconfigGen = 0;
  /** Monotonic stroke counter so historical deferred flushes cancel only older deferred rivals, not a new live gesture. */
  #strokeEpoch = 0;
  #lastTime = 0;
  #clockOffset = 0;
  #lastTrusted = true;
  /** Preserves unlocked sequence successors per component across the idle gap after a discrete predecessor ends. */
  #pendingUnlockSlots = new Set<number>();
  #hasUnlockedSuccessor = false;

  constructor(options: GestureSessionOptions) {
    this.#applyCallbacks(options);
    this.#ownsClock = !options.clock;
    this.#clock = options.clock ?? createRuntimeClock();
    this.surfaceId = options.surfaceId ?? (++sessionSurfaceSeq as SurfaceId);
    sessionSurfaceSeq = Math.max(sessionSurfaceSeq, this.surfaceId as number);
    this.#invokeHandlers = options.invokeHandlers ?? true;
    this.#metrics = {
      width: 0,
      height: 0,
      visualScale: 1,
      safeInsets: { top: 0, right: 0, bottom: 0, left: 0 },
      reducedMotion: false,
      writingMode: 'horizontal-tb',
      direction: 'ltr',
      ...options.metrics,
    };

    this.#bindPlan(compileGestureTree(options.gestures));
  }

  get policy(): SurfacePolicyRequirements {
    return this.#mergedPolicy;
  }

  get isDisposed(): boolean {
    return this.#isStopped();
  }

  get isActive(): boolean {
    return this.#hasLive();
  }

  getRecognizer(id: RecognizerId | string): Recognizer<unknown> | undefined {
    return this.#leaves.find((leaf) => (leaf.id as string) === (id as string));
  }

  updateMetrics(patch: Partial<SurfaceMetrics>): void {
    if (this.#isStopped()) return;
    const generation = this.#generation;
    const prevWritingMode = this.#metrics.writingMode;
    this.#metrics = { ...this.#metrics, ...patch };
    let notified = false;
    for (const leaf of this.#leaves) {
      if (this.#isStopped() || this.#generation !== generation) return;
      if (leaf.onMetricsChange) {
        leaf.onMetricsChange(this.#metrics);
        notified = true;
      }
    }
    if (
      notified &&
      !this.#isStopped() &&
      this.#generation === generation &&
      this.#metrics.writingMode !== prevWritingMode
    ) {
      this.#syncPolicy(true);
    }
  }

  updateOptions(patch: GestureSessionUpdateOptions): void {
    if (this.#isStopped()) return;
    this.#applyCallbacks(patch);
    if (!patch.gestures) return;

    const reconfigGen = ++this.#reconfigGen;
    const isStale = () => this.#isStopped() || this.#reconfigGen !== reconfigGen;
    const nextPlan = compileGestureTree(patch.gestures);
    const preserve = isSameTopologyPlan(
      {
        leaves: this.#leaves,
        simultaneousWith: this.#simultaneousWith,
        blockedBy: this.#blockedBy,
        sequencePredecessors: this.#sequencePredecessors,
        sequenceAncestors: this.#sequenceAncestors,
        sequenceComponents: this.#sequenceComponents,
      },
      nextPlan,
    );
    if (preserve) {
      // Phase 1: push option updates to ALL slots before cancelling/flushing so disabling both peers
      // in exclusive(A, B) never flushes B before B receives enabled: false.
      for (let slot = 0; slot < this.#leaves.length; slot++) {
        if (isStale()) return;
        const existing = this.#leaves[slot] as Recognizer<unknown>;
        const incoming = nextPlan.leaves[slot] as Recognizer<unknown>;
        if (existing !== incoming) {
          existing.updateOptions?.(incoming.config as Readonly<Record<string, unknown>>);
        }
      }
      // Phase 2: cancel newly disabled slots (including queued ones), then flush remaining deferred slots
      let cancelledAny = false;
      const prevSuppress = this.#suppressPolicyNotify;
      this.#suppressPolicyNotify = true;
      try {
        for (let slot = 0; slot < this.#leaves.length; slot++) {
          if (isStale()) return;
          if (!this.#isSlotEnabled(slot) && (isPendingOrLive(this.#states[slot]) || this.#deferredQueues[slot])) {
            this.#cancelSlot(slot, 'reconfigured');
            if (isStale()) return;
            this.#states[slot] = 'idle';
            this.#untrusted[slot] = false;
            cancelledAny = true;
          }
        }
      } finally {
        this.#suppressPolicyNotify = prevSuppress;
      }
      if (cancelledAny && !isStale()) {
        this.#leafMinContacts = this.#leaves.map((r) => r.policy.minContacts ?? 1);
        this.#flushDeferred();
      }
    } else {
      this.#stopAll('reconfigured', false, -1, true);
    }

    if (!isStale()) {
      this.#bindPlan(nextPlan, preserve, true);
    }
  }

  shouldInterceptWheel(frame: IndirectScrollFrame | IndirectPinchFrame): 'intercept' | 'passthrough' {
    if (this.#isStopped()) return 'passthrough';
    const isStart = frame.phase === 'start';
    const blockPred = isStart ? isLive : isWinning;
    const hasLive = this.#hasLive();
    const wantsIntercept = this.#leaves.some(
      (recognizer, slot) =>
        this.#canRunSlot(slot, isStart && (!hasLive || !this.#hasLiveSequenceSuccessor(slot)), blockPred) &&
        !hasEnded(this.#deferredQueues[slot]) &&
        (isLive(this.#states[slot]) || !this.#isPeerBlocked(slot, 1, blockPred)) &&
        recognizer.shouldInterceptWheel?.(frame, this.#contexts[slot] as RecognizerContext) === 'intercept',
    );
    return wantsIntercept ? 'intercept' : 'passthrough';
  }

  dispatch(frame: InputFrame): boolean {
    if (this.#isStopped()) return false;

    const isDirect = frame.kind === 'direct';
    const isSemantic = frame.kind === 'semantic';
    const phase = 'phase' in frame ? frame.phase : '';
    const isEndPhase = phase === 'up' || phase === 'end' || phase === 'cancel';

    if (Number.isFinite(frame.timeStamp) && frame.timeStamp >= this.#lastTime) {
      this.#lastTime = frame.timeStamp;
      this.#clockOffset = frame.timeStamp - this.#clock.now();
    }

    const frameTrusted = frame.isTrusted && (!isDirect || (allTrusted(frame.active) && allTrusted(frame.changed)));
    this.#lastTrusted = frameTrusted;

    if (isSemantic && frame.action === 'cancel') {
      const hadActive = this.#hasLive();
      this.#stopAll('platform-cancel');
      return hadActive;
    }

    if (isDirect && phase !== 'hover') {
      this.#activeContacts = frame.active;
    }

    const contactCount = isDirect ? frame.active.length : 1;
    const freshDirect = isDirect && phase === 'down' && contactCount === frame.changed.length;
    const isIndirectStart = !isDirect && phase === 'start';
    if (freshDirect || (isIndirectStart && this.#activeContacts.length === 0)) {
      this.#strokeEpoch++;
      this.#pendingUnlockSlots.clear();
    }

    // Reset finished slots on a fresh stroke or semantic action (even when a simultaneous hover/wheel recognizer
    // is live), or revive unlocked multi-touch recognizers on 1F -> 2F+ re-entry.
    const resetPhaseless = isSemantic || (!phase && this.#activeContacts.length === 0);
    const resetAllDone = (resetPhaseless || freshDirect || isIndirectStart) && !this.#hasLive();
    const resetUnblockedDone = resetPhaseless || freshDirect || isIndirectStart;
    if (resetUnblockedDone || (isDirect && phase === 'down')) {
      this.#resetEligibleDoneSlots(resetAllDone, resetUnblockedDone, contactCount, isSemantic);
    }

    const generation = this.#generation;
    const unlockedBefore = this.#hasSequence ? this.#unlocked.slice() : this.#unlocked;
    const prevStates = isSemantic ? this.#states.slice() : null;
    const frameCancelReason = isDirect ? frame.cancelReason : undefined;
    const prevSemantic = this.#semanticDispatch;
    const prevCommitted = this.#frameCommitted;
    const prevEnded = this.#frameEnded;
    this.#semanticDispatch = isSemantic;
    this.#frameCommitted = false;
    this.#frameEnded = false;
    this.#dispatchDepth++;

    try {
      for (let slot = 0; slot < this.#leaves.length; slot++) {
        const currentState = this.#states[slot];
        if (
          this.#generation !== generation ||
          !this.#isSlotEnabled(slot) ||
          (!isSemantic && !unlockedBefore[slot]) ||
          isDone(currentState) ||
          hasEnded(this.#deferredQueues[slot]) ||
          (!isLive(currentState) && this.#isPeerBlocked(slot, contactCount, isWinning))
        ) {
          continue;
        }
        const recognizer = this.#leaves[slot] as Recognizer<unknown>;
        const prevDispatchSlot = this.#dispatchSlot;
        this.#dispatchSlot = slot;
        try {
          const result = recognizer.onFrame(frame, this.#contexts[slot] as RecognizerContext);
          if (this.#generation !== generation || !this.#isSlotEnabled(slot)) continue;
          // Do not taint an idle slot when an untrusted hover/custom frame leaves it idle
          if (!frameTrusted && (currentState !== 'idle' || (result.state !== 'idle' && result.state !== 'unchanged'))) {
            this.#untrusted[slot] = true;
          }
          this.#applyResult(
            slot,
            result,
            frame.timeStamp,
            !this.#untrusted[slot],
            frameCancelReason,
          );
        } finally {
          this.#dispatchSlot = prevDispatchSlot;
        }
      }

      if (this.#generation === generation) {
        prevStates?.forEach((prev, slot) => {
          if (!isLive(prev) && isLive(this.#states[slot])) {
            this.#states[slot] = prev;
          }
        });
        if (isSemantic && this.#activeContacts.length === 0) {
          if (this.#activeTimers.size === 0 && !this.#states.some(isPendingOrLive)) {
            this.#resetNonIdleSlots();
          }
        } else if ((isEndPhase || this.#frameEnded || frame.kind === 'custom') && this.#activeContacts.length === 0) {
          this.#maybeResetIdle();
        }
      }
      return this.#frameCommitted;
    } finally {
      this.#semanticDispatch = prevSemantic;
      this.#frameCommitted = prevCommitted;
      this.#frameEnded = prevEnded;
      this.#exitDispatch();
    }
  }

  cancelAll(reason: CancelReason, options?: { readonly suppressUncommittedBegan?: boolean }): void {
    this.#stopAll(reason, false, options?.suppressUncommittedBegan ? this.#committingBeganSlot : -1);
  }

  dispose(): void {
    if (this.#dispatchDepth === 0) {
      this.#stopAll('disposed', true);
    } else if (!this.#disposed) {
      this.#pendingDispose = true;
      this.#generation++;
    }
  }

  // --- Configuration & lifecycle helpers ---

  #applyCallbacks(patch: GestureSessionOptions | GestureSessionUpdateOptions): void {
    const target = this.#callbacks as Record<CallbackKey, unknown>;
    const source = patch as Record<CallbackKey, unknown>;
    for (const key of CALLBACK_KEYS) {
      if (key in patch) target[key] = source[key];
    }
  }

  #isStopped(): boolean {
    return this.#disposed || this.#pendingDispose;
  }

  #hasLive(): boolean {
    return this.#states.some(isLive);
  }

  #currentTime(): number {
    this.#lastTime = Math.max(this.#lastTime, this.#clock.now() + this.#clockOffset);
    return this.#lastTime;
  }

  #exitDispatch(): void {
    if (--this.#dispatchDepth === 0 && this.#pendingDispose && !this.#disposed) {
      this.#stopAll('disposed', true);
    }
  }

  #runReentrantSafe(work: () => void): void {
    this.#dispatchDepth++;
    try {
      work();
    } finally {
      this.#exitDispatch();
    }
  }

  #stopAll(reason: CancelReason, finalizeDispose?: boolean, suppressSlot = -1, suppressPolicyNotify?: boolean): void {
    if (this.#disposed || (!finalizeDispose && this.#pendingDispose)) return;
    const generation = ++this.#generation;
    if (finalizeDispose) this.#disposed = true;
    const prevSuppress = this.#suppressPolicyNotify;
    if (suppressPolicyNotify) this.#suppressPolicyNotify = true;

    try {
      for (let slot = 0; slot < this.#leaves.length; slot++) {
        if (this.#generation !== generation) return;
        const slotState = this.#states[slot];
        if (isPendingOrLive(slotState)) {
          this.#cancelSlot(slot, reason, slot === suppressSlot);
          if (this.#generation !== generation) return;
        } else if (!finalizeDispose && isDone(slotState)) {
          (this.#leaves[slot] as Recognizer<unknown>).reset();
        }
        if (finalizeDispose) {
          const recognizer = this.#leaves[slot] as Recognizer<unknown>;
          recognizer.reset();
          recognizer.onDispose?.();
          if (this.#generation !== generation) return;
        }
      }
    } finally {
      this.#suppressPolicyNotify = prevSuppress;
      if (this.#generation === generation) {
        this.#clearTimers();
        this.#activeContacts = [];
        if (finalizeDispose) {
          this.#leaves = [];
          this.#contexts = [];
          this.#deferredQueues = [];
          this.#pendingCaptures = [];
          this.#states = [];
          this.#callbacks = {};
          if (this.#ownsClock) this.#clock.dispose();
        } else {
          this.#resetAllSlots(false, suppressPolicyNotify);
        }
      }
    }
  }

  #maybeResetIdle(): void {
    if (this.#pendingUnlockSlots.size > 0) {
      let lockedPred = false;
      for (const succSlot of this.#pendingUnlockSlots) {
        for (const predSlot of this.#sequencePredecessors[succSlot] as ReadonlySet<number>) {
          if (this.#unlocked[predSlot] && !isPendingOrLive(this.#states[predSlot])) {
            this.#unlocked[predSlot] = false;
            lockedPred = true;
          }
        }
      }
      if (lockedPred) this.#syncPolicy(true);
    }
    if (this.#activeTimers.size === 0 && !this.#hasLive()) {
      this.#resetAllSlots(true);
    } else if (this.#hasSequence && this.#hasUnlockedSuccessor) {
      this.#relockIdleSequences();
    }
  }

  // --- Graph, slot eligibility & policy helpers ---

  #minContactsOf(slot: number): number {
    return this.#leafMinContacts[slot] ?? 1;
  }

  #isSlotEnabled(slot: number): boolean {
    return this.#leaves[slot]?.config?.['enabled'] !== false;
  }

  #hasBlocker(slot: number, predicate: (state: RecognizerState | undefined) => boolean): boolean {
    return hasBlockerState(this.#blockedBy, this.#states, slot, predicate);
  }

  #canRunSlot(
    slot: number,
    allowDone?: boolean,
    blockerPred: (state: RecognizerState | undefined) => boolean = isWinning,
  ): boolean {
    return (
      this.#isSlotEnabled(slot) &&
      Boolean(this.#unlocked[slot]) &&
      (Boolean(allowDone) || !isDone(this.#states[slot])) &&
      !this.#hasBlocker(slot, blockerPred)
    );
  }

  #isPeerBlocked(
    slot: number,
    contactCount: number,
    matchPeer: (state: RecognizerState | undefined) => boolean,
  ): boolean {
    return isPeerBlockedSlot(
      this.#simultaneousWith,
      this.#sequenceAncestors,
      this.#blockedBy,
      this.#states,
      this.#leafMinContacts,
      slot,
      contactCount,
      matchPeer,
    );
  }

  #cancelTimer(timerId: TimerId): void {
    this.#activeTimers.delete(timerId);
    this.#clock.cancel(timerId);
  }

  #clearTimers(ownerSlot?: number): void {
    this.#activeTimers.forEach((slot, timerId) => {
      if (ownerSlot === undefined || slot === ownerSlot) {
        this.#cancelTimer(timerId);
      }
    });
  }

  #syncPolicy(notify?: boolean): void {
    const nextMinContacts: number[] = [];
    this.#mergedPolicy = mergePolicies(
      this.#leaves.map((leaf, slot) => {
        if (!this.#isSlotEnabled(slot)) return {};
        const policy = leaf.policy;
        nextMinContacts[slot] = policy.minContacts ?? 1;
        if (this.#unlocked[slot]) return policy;
        return (this.#sequencePredecessors[slot] as ReadonlySet<number>).size > 0 ? { deferTouch: true } : {};
      }),
    );
    this.#leafMinContacts = nextMinContacts;
    if (notify && !this.#isStopped()) {
      this.#callbacks.onPolicyChange?.(this.#mergedPolicy);
    }
  }

  #makeContext(slot: number): RecognizerContext {
    const getMetrics = () => this.#metrics;
    const boundRecognizer = this.#leaves[slot];
    return {
      surfaceId: this.surfaceId,
      get metrics() {
        return getMetrics();
      },
      scheduleTimer: (delayMs) => {
        const generation = this.#generation;
        let fired = false;
        let timerId = 0 as TimerId;
        timerId = this.#clock.schedule(delayMs, () => {
          fired = true;
          this.#activeTimers.delete(timerId);
          const onTimer = this.#leaves[slot]?.onTimer;
          if (
            this.#isStopped() ||
            this.#generation !== generation ||
            !onTimer ||
            !this.#canRunSlot(slot) ||
            hasEnded(this.#deferredQueues[slot])
          ) {
            return;
          }
          this.#runReentrantSafe(() => {
            const now = this.#currentTime();
            const result = onTimer(timerId, now, this.#contexts[slot] as RecognizerContext);
            if (this.#generation === generation) {
              this.#applyResult(slot, result, now, !this.#untrusted[slot]);
            }
            if (this.#generation === generation && this.#activeContacts.length === 0) {
              this.#maybeResetIdle();
            }
          });
        });
        if (!fired && Number.isFinite(delayMs)) this.#activeTimers.set(timerId, slot);
        return timerId;
      },
      cancelTimer: (timerId) => this.#cancelTimer(timerId),
      yieldBoundary: (dx, dy) => this.#callbacks.onYieldBoundary?.(dx, dy, this.#lastTime, this.#lastTrusted) ?? false,
      requestCapture: (epoch) => {
        if (isLive(this.#states[slot])) {
          this.#callbacks.onRequestCapture?.(epoch);
        } else {
          (this.#pendingCaptures[slot] ??= []).push(epoch);
        }
      },
      projectLogical: (dx, dy) =>
        (this.#callbacks.projectLogical ?? projectLogicalAxes)(
          dx,
          dy,
          this.#metrics.writingMode,
          this.#metrics.direction,
        ),
      emit: (payload, isTrusted = true) => {
        if (
          boundRecognizer &&
          !this.#isStopped() &&
          this.#leaves[slot] === boundRecognizer &&
          this.#isSlotEnabled(slot) &&
          !this.#hasBlocker(slot, isPossible) &&
          !this.#hasBlocker(slot, isWinning)
        ) {
          const generation = this.#generation;
          const outOfBand =
            this.#dispatchDepth > 0 ||
            this.#activeContacts.length > 0 ||
            this.#hasLive() ||
            isPossible(this.#states[slot]) ||
            !this.#unlocked[slot] ||
            this.#isPeerBlocked(slot, 1, isPendingOrLive);
          this.#runReentrantSafe(() => {
            if (outOfBand) {
              // Avoid corrupting live-stroke/indirect/race arbitration or unlocking sequence successors mid-gesture
              this.#callbacks.onEmit?.({
                recognizerId: boundRecognizer.id,
                kind: boundRecognizer.kind,
                state: 'ended',
                payload,
                timeStamp: this.#currentTime(),
                isTrusted,
              } as GestureSnapshot);
              const canInvoke = () =>
                this.#invokeHandlers &&
                !this.#isStopped() &&
                this.#generation === generation &&
                this.#isSlotEnabled(slot);
              const handlers = canInvoke() ? boundRecognizer.handlers : undefined;
              if (handlers) {
                handlers.onSync?.(payload, 'ended');
                if (canInvoke()) handlers.onEnd?.(payload);
                if (canInvoke()) handlers.onRecognize?.(payload);
              }
              return;
            }
            this.#commit(slot, 'ended', payload, this.#currentTime(), isTrusted);
            if (this.#generation === generation && this.#activeContacts.length === 0) {
              this.#maybeResetIdle();
            }
          });
        }
      },
      syncPolicy: () => {
        if (!this.#suppressPolicyNotify) this.#syncPolicy(true);
      },
    };
  }

  #pendingComponentSlots(): Set<number> | null {
    if (this.#pendingUnlockSlots.size === 0) return null;
    const keep = new Set<number>();
    for (const comp of this.#sequenceComponents) {
      if (comp.some((k) => this.#pendingUnlockSlots.has(k))) {
        for (const k of comp) keep.add(k);
      }
    }
    return keep.size > 0 ? keep : null;
  }

  #resetNonIdleSlots(): void {
    const keepUnlocked = this.#pendingComponentSlots();
    let relocked = false;
    for (let slot = 0; slot < this.#leaves.length; slot++) {
      if (this.#states[slot] !== 'idle') {
        (this.#leaves[slot] as Recognizer<unknown>).reset();
        this.#states[slot] = 'idle';
      }
      this.#untrusted[slot] = false;
      this.#deferredQueues[slot] = undefined;
      this.#pendingCaptures[slot] = undefined;
      if (!keepUnlocked?.has(slot)) {
        const expected = (this.#sequencePredecessors[slot] as ReadonlySet<number>).size === 0;
        if (this.#unlocked[slot] !== expected) {
          this.#unlocked[slot] = expected;
          relocked = true;
        }
      }
    }
    if (relocked) {
      this.#hasUnlockedSuccessor = this.#sequencePredecessors.some(
        (p, i) => p.size > 0 && Boolean(this.#unlocked[i]),
      );
      this.#syncPolicy(true);
    } else if (!keepUnlocked && this.#hasUnlockedSuccessor) {
      this.#hasUnlockedSuccessor = false;
      this.#syncPolicy(true);
    }
  }

  #resetAllSlots(resetRecognizers?: boolean, suppressPolicyNotify?: boolean): void {
    const len = this.#leaves.length;
    if (this.#states.length === len) {
      this.#states.fill('idle');
    } else {
      this.#states = new Array<RecognizerState>(len).fill('idle');
    }
    if (resetRecognizers) {
      for (let slot = 0; slot < len; slot++) {
        (this.#leaves[slot] as Recognizer<unknown>).reset();
      }
    }
    if (this.#untrusted.length === len) {
      this.#untrusted.fill(false);
    } else {
      this.#untrusted = new Array<boolean>(len).fill(false);
    }
    const keepUnlocked = resetRecognizers ? this.#pendingComponentSlots() : null;
    if (!resetRecognizers) {
      this.#pendingUnlockSlots.clear();
    }
    if (this.#unlocked.length !== len) this.#unlocked = new Array<boolean>(len);
    let relocked = false;
    for (let slot = 0; slot < len; slot++) {
      if (keepUnlocked?.has(slot)) continue;
      const expected = (this.#sequencePredecessors[slot] as ReadonlySet<number>).size === 0;
      if (this.#unlocked[slot] !== expected) {
        this.#unlocked[slot] = expected;
        relocked = true;
      }
    }
    const hadUnlocked = this.#hasUnlockedSuccessor;
    this.#hasUnlockedSuccessor =
      keepUnlocked !== null &&
      this.#sequencePredecessors.some((p, i) => p.size > 0 && Boolean(this.#unlocked[i]));
    if (!suppressPolicyNotify && (relocked || (hadUnlocked && !this.#hasUnlockedSuccessor))) {
      this.#syncPolicy(true);
    }
    if (this.#deferredQueues.length === len) {
      this.#deferredQueues.fill(undefined);
    } else {
      this.#deferredQueues = new Array<QueuedEvent[] | undefined>(len);
    }
    if (this.#pendingCaptures.length === len) {
      this.#pendingCaptures.fill(undefined);
    } else {
      this.#pendingCaptures = new Array<ContactEpoch[] | undefined>(len);
    }
  }

  #relockIdleSequences(): void {
    if (this.#sequenceComponents.length === 0) return;
    const preds = this.#sequencePredecessors;
    const busyTimers = this.#activeTimers.size > 0 ? new Set(this.#activeTimers.values()) : null;
    let changed = false;
    for (const comp of this.#sequenceComponents) {
      if (comp.some((k) => this.#pendingUnlockSlots.has(k))) continue;
      let hasUnlockedSucc = false;
      let busy = false;
      for (const k of comp) {
        if ((preds[k] as ReadonlySet<number>).size > 0 && this.#unlocked[k]) hasUnlockedSucc = true;
        if (isPendingOrLive(this.#states[k]) || Boolean(this.#deferredQueues[k]) || busyTimers?.has(k)) {
          busy = true;
          break;
        }
      }
      if (!hasUnlockedSucc || busy) continue;
      for (const k of comp) {
        this.#unlocked[k] = (preds[k] as ReadonlySet<number>).size === 0;
        if (this.#states[k] !== 'idle') {
          (this.#leaves[k] as Recognizer<unknown>).reset();
          this.#states[k] = 'idle';
          this.#untrusted[k] = false;
        }
      }
      changed = true;
    }
    if (changed) {
      this.#hasUnlockedSuccessor = preds.some((p, i) => p.size > 0 && Boolean(this.#unlocked[i]));
      this.#syncPolicy(true);
    }
  }

  #hasLiveSequenceSuccessor(slot: number): boolean {
    if (!this.#hasSequence) return false;
    for (let i = 0; i < this.#leaves.length; i++) {
      if (isLive(this.#states[i]) && hasSequenceAncestor(this.#sequenceAncestors, i, slot)) return true;
    }
    return false;
  }

  #resetEligibleDoneSlots(
    resetAllDone: boolean,
    resetUnblockedDone: boolean,
    contactCount: number,
    isSemantic: boolean,
  ): void {
    for (let slot = 0; slot < this.#leaves.length; slot++) {
      if (!isDone(this.#states[slot])) {
        if (resetUnblockedDone && this.#states[slot] === 'idle') this.#untrusted[slot] = false;
        continue;
      }
      const minContacts = this.#minContactsOf(slot);
      const canReviveSimultaneous =
        resetUnblockedDone &&
        (this.#unlocked[slot] || isSemantic) &&
        !this.#isPeerBlocked(slot, contactCount, isLive) &&
        !this.#hasLiveSequenceSuccessor(slot);
      const canReenterMultiTouch =
        this.#unlocked[slot] &&
        minContacts > 1 &&
        contactCount >= minContacts &&
        !this.#isPeerBlocked(slot, contactCount, isLive);
      if (resetAllDone || canReviveSimultaneous || canReenterMultiTouch) {
        (this.#leaves[slot] as Recognizer<unknown>).reset();
        this.#states[slot] = 'idle';
        this.#untrusted[slot] = false;
      }
    }
  }

  #bindPlan(plan: CompiledGesturePlan, preserveLeaves?: boolean, notifyPolicy?: boolean): void {
    const generation = preserveLeaves ? this.#generation : ++this.#generation;
    this.#simultaneousWith = plan.simultaneousWith;
    this.#blockedBy = plan.blockedBy;
    this.#sequencePredecessors = plan.sequencePredecessors;
    this.#sequenceAncestors = plan.sequenceAncestors;
    this.#sequenceComponents = plan.sequenceComponents;
    this.#hasSequence = plan.sequenceComponents.length > 0;
    if (!preserveLeaves) {
      const prevLeaves = this.#leaves;
      this.#leaves = plan.leaves;
      this.#contexts = this.#leaves.map((_, slot) => this.#makeContext(slot));
      this.#hasUnlockedSuccessor = false;
      this.#resetAllSlots(false, true);
      if (prevLeaves.length > 0) {
        const nextSet = new Set(plan.leaves);
        for (const oldLeaf of prevLeaves) {
          if (!nextSet.has(oldLeaf)) {
            oldLeaf.onDispose?.();
            if (this.#isStopped() || this.#generation !== generation) return;
          }
        }
      }
    }
    for (const leaf of this.#leaves) {
      leaf.onMetricsChange?.(this.#metrics);
      if (this.#isStopped() || this.#generation !== generation) return;
    }
    if (!this.#isStopped() && this.#generation === generation) {
      this.#syncPolicy(notifyPolicy);
    }
  }

  // --- Arbitration, deferred queues & commit pipeline ---

  #unlockSuccessors(slot: number, timeStamp: number, isDiscreteEnd: boolean): void {
    const generation = this.#generation;
    let changed = false;
    for (let successorSlot = 0; successorSlot < this.#leaves.length; successorSlot++) {
      if (
        this.#generation !== generation ||
        !(this.#sequencePredecessors[successorSlot] as ReadonlySet<number>).has(slot) ||
        this.#unlocked[successorSlot]
      ) {
        continue;
      }
      this.#unlocked[successorSlot] = true;
      changed = true;
      this.#hasUnlockedSuccessor = true;
      if (isDiscreteEnd && this.#activeContacts.length === 0) {
        this.#pendingUnlockSlots.add(successorSlot);
        for (const predSlot of this.#sequencePredecessors[successorSlot] as ReadonlySet<number>) {
          if (
            !isPendingOrLive(this.#states[predSlot]) &&
            !(this.#dispatchSlot >= 0 && predSlot > this.#dispatchSlot && predSlot !== slot)
          ) {
            this.#unlocked[predSlot] = false;
          }
        }
      }
      const recognizer = this.#leaves[successorSlot] as Recognizer<unknown>;
      recognizer.onActivate?.(
        { activeContacts: this.#activeContacts, timeStamp },
        this.#contexts[successorSlot] as RecognizerContext,
      );
    }
    if (changed && this.#generation === generation) {
      this.#syncPolicy(true);
    }
  }

  #isStillCurrent(slot: number, generation: number, state: GestureEmitState | 'cancelled'): boolean {
    return this.#generation === generation && this.#states[slot] === state;
  }

  #commit(
    slot: number,
    state: GestureEmitState | 'cancelled',
    payload: unknown,
    timeStamp: number,
    isTrusted: boolean,
  ): void {
    const generation = this.#generation;
    this.#frameCommitted = true;
    this.#pendingUnlockSlots.delete(slot);
    this.#states[slot] = state;
    if (state === 'ended') {
      this.#frameEnded = true;
      this.#clearTimers(slot);
      this.#pendingCaptures[slot] = undefined;
    }

    const recognizer = this.#leaves[slot] as Recognizer<unknown>;
    const prevBeganSlot = this.#committingBeganSlot;
    if (state === 'began') this.#committingBeganSlot = slot;
    try {
      this.#callbacks.onEmit?.({
        recognizerId: recognizer.id,
        kind: recognizer.kind,
        state,
        payload,
        timeStamp,
        isTrusted,
      } as GestureSnapshot);
    } finally {
      this.#committingBeganSlot = prevBeganSlot;
    }

    if (this.#isStillCurrent(slot, generation, state) && isLive(state)) {
      const pending = this.#pendingCaptures[slot];
      if (pending) {
        this.#pendingCaptures[slot] = undefined;
        for (const epoch of pending) {
          if (!this.#isStillCurrent(slot, generation, state)) break;
          this.#callbacks.onRequestCapture?.(epoch);
        }
      }
    }

    const handlers = this.#invokeHandlers && this.#isStillCurrent(slot, generation, state) ? recognizer.handlers : undefined;
    if (handlers) {
      if (state !== 'cancelled') handlers.onSync?.(payload, state);
      if (this.#isStillCurrent(slot, generation, state)) {
        if (isLive(state)) {
          if (state === 'began') handlers.onStart?.(payload);
          const onChange = handlers.onChange;
          if (
            this.#isStillCurrent(slot, generation, state) &&
            onChange &&
            (state === 'began' ||
              this.#semanticDispatch ||
              !this.#callbacks.deferChange?.(recognizer.id, payload, onChange))
          ) {
            onChange(payload);
          }
        } else if (state === 'ended') {
          handlers.onEnd?.(payload);
          if (this.#isStillCurrent(slot, generation, state)) handlers.onRecognize?.(payload);
        } else {
          handlers.onCancel?.(payload as { readonly reason: CancelReason });
        }
      }
    }

    if (
      this.#generation === generation &&
      ((state === 'began' && isLive(this.#states[slot])) || (state === 'ended' && this.#states[slot] === 'ended'))
    ) {
      this.#unlockSuccessors(slot, timeStamp, state === 'ended');
    }
  }

  #cancelSlot(slot: number, reason: CancelReason, suppressEmit?: boolean): void {
    const generation = this.#generation;
    const previousState = this.#states[slot];
    this.#states[slot] = 'cancelled';
    this.#deferredQueues[slot] = undefined;
    this.#pendingCaptures[slot] = undefined;
    this.#clearTimers(slot);
    (this.#leaves[slot] as Recognizer<unknown>).onCancel(reason, this.#contexts[slot] as RecognizerContext);
    if (isLive(previousState) && !suppressEmit && this.#generation === generation && this.#states[slot] === 'cancelled') {
      this.#commit(slot, 'cancelled', { reason }, this.#currentTime(), !this.#untrusted[slot]);
    }
  }

  #claimWinner(winnerSlot: number, queue: readonly QueuedEvent[], historical?: boolean): boolean {
    const generation = this.#generation;
    const winnerMinContacts = this.#minContactsOf(winnerSlot);
    let cancelledPossible = false;
    for (let peerSlot = 0; peerSlot < this.#leaves.length; peerSlot++) {
      if (this.#generation !== generation) return false;
      if (
        !this.#isSlotEnabled(winnerSlot) ||
        !isPossible(this.#states[winnerSlot]) ||
        this.#deferredQueues[winnerSlot] !== queue ||
        this.#hasBlocker(winnerSlot, isPossible) ||
        this.#hasBlocker(winnerSlot, isWinning)
      ) {
        return cancelledPossible;
      }
      if (!isCompetingSlots(this.#simultaneousWith, this.#sequenceAncestors, winnerSlot, peerSlot)) continue;
      const peerState = this.#states[peerSlot];
      const peerQueue = this.#deferredQueues[peerSlot];
      const isHistoricalEnd =
        Boolean(peerQueue) && (this.#deferredEpoch[peerSlot] as number) < this.#strokeEpoch && hasEnded(peerQueue);
      const shouldCancel = historical
        ? isHistoricalEnd
        : isPendingOrLive(peerState) || Boolean(peerQueue);
      // Do not destroy an already-completed historical stroke (e.g. Stroke-1 singleTap deferred behind doubleTap)
      // when an unrelated Stroke-2 peer (e.g. pan/pinch) wins before doubleTap fails.
      if (!shouldCancel || (!historical && isHistoricalEnd && !(this.#blockedBy[peerSlot] as ReadonlySet<number>).has(winnerSlot))) {
        continue;
      }
      if (isPossible(peerState)) cancelledPossible = true;
      const reason: CancelReason =
        winnerMinContacts >= 2 && this.#minContactsOf(peerSlot) < winnerMinContacts ? 'escalated' : 'arbitration-denied';
      this.#cancelSlot(peerSlot, reason);
    }
    return cancelledPossible;
  }

  #commitQueue(slot: number, queue: readonly QueuedEvent[], generation: number, historicalEnd?: boolean): void {
    for (let i = 0; i < queue.length; i++) {
      const event = queue[i] as QueuedEvent;
      if (this.#generation !== generation || !this.#isSlotEnabled(slot)) return;
      if (i === 0 ? isDone(this.#states[slot]) || isLive(this.#states[slot]) : !isLive(this.#states[slot])) break;
      this.#commit(slot, ...event);
      if (historicalEnd !== undefined && event[0] === 'ended' && this.#isStillCurrent(slot, generation, 'ended')) {
        (this.#leaves[slot] as Recognizer<unknown>).reset();
        if (historicalEnd) {
          this.#states[slot] = 'idle';
          this.#untrusted[slot] = false;
        }
      }
    }
  }

  #flushDeferred(onlyHistorical?: boolean): void {
    const generation = this.#generation;
    let cancelledAny = false;
    do {
      cancelledAny = false;
      for (let slot = 0; slot < this.#deferredQueues.length; slot++) {
        if (this.#generation !== generation) return;
        const queue = this.#deferredQueues[slot];
        if (!queue || this.#hasBlocker(slot, isPossible)) continue;
        const historicalEnd = (this.#deferredEpoch[slot] as number) < this.#strokeEpoch && hasEnded(queue);
        if (onlyHistorical && !historicalEnd) continue;

        if (!this.#isSlotEnabled(slot) || this.#hasBlocker(slot, isWinning)) {
          if (isPossible(this.#states[slot])) cancelledAny = true;
          this.#cancelSlot(slot, this.#isSlotEnabled(slot) ? 'arbitration-denied' : 'reconfigured');
        } else {
          const cancelledPossible = this.#claimWinner(slot, queue, historicalEnd);
          if (this.#generation !== generation) return;
          if (!this.#prepareCommit(slot, queue, generation, !historicalEnd)) {
            if (cancelledPossible || isTerminal(this.#states[slot])) cancelledAny = true;
            continue;
          }
          this.#commitQueue(slot, queue, generation, historicalEnd);
          if (cancelledPossible) cancelledAny = true;
        }
      }
    } while (cancelledAny && this.#generation === generation);
  }

  #prepareCommit(slot: number, queue: QueuedEvent[], generation: number, flushHistorical: boolean): boolean {
    if (flushHistorical) this.#flushDeferred(true);
    if (
      this.#generation !== generation ||
      !this.#isSlotEnabled(slot) ||
      !isPossible(this.#states[slot]) ||
      this.#deferredQueues[slot] !== queue
    ) {
      return false;
    }
    if (this.#hasBlocker(slot, isWinning)) {
      this.#cancelSlot(slot, 'arbitration-denied');
      return false;
    }
    if (this.#hasBlocker(slot, isPossible)) {
      if (hasEnded(queue)) {
        this.#clearTimers(slot);
        this.#pendingCaptures[slot] = undefined;
      }
      return false;
    }
    this.#deferredQueues[slot] = undefined;
    return true;
  }

  #applyResult(
    slot: number,
    result: RecognizerResult<unknown>,
    timeStamp: number,
    isTrusted: boolean,
    frameCancelReason?: CancelReason,
  ): void {
    const nextState = result.state;
    if (nextState === 'unchanged' || !this.#isSlotEnabled(slot)) return;

    const generation = this.#generation;
    const prevState = this.#states[slot];

    if (isWinning(nextState)) {
      const payload = (result as { readonly payload: unknown }).payload;
      if (this.#hasBlocker(slot, isWinning)) {
        this.#cancelSlot(slot, 'arbitration-denied');
        return;
      }

      const queued = this.#deferredQueues[slot];
      if (!queued && isLive(prevState)) {
        this.#commit(slot, nextState, payload, timeStamp, isTrusted);
        return;
      }

      const event: QueuedEvent = [nextState, payload, timeStamp, isTrusted];
      if (queued) {
        queued[queued.length < MAX_DEFERRED_EVENTS || nextState === 'ended' ? queued.length : queued.length - 1] = event;
      }

      if (!isLive(prevState) && !(this.#semanticDispatch && nextState === 'changed' && !queued) && this.#hasBlocker(slot, isPossible)) {
        this.#states[slot] = 'possible';
        if (nextState === 'ended') {
          this.#clearTimers(slot);
          this.#pendingCaptures[slot] = undefined;
        }
        if (!queued && nextState !== 'changed') {
          this.#deferredQueues[slot] = [event];
          this.#deferredEpoch[slot] = this.#strokeEpoch;
        }
        return;
      }

      let cancelledPossible = false;
      const toCommit = queued ?? [event];
      if (!isLive(prevState) && (queued || nextState !== 'changed')) {
        this.#states[slot] = 'possible';
        if (!queued) {
          this.#deferredQueues[slot] = toCommit;
          this.#deferredEpoch[slot] = this.#strokeEpoch;
        }
        cancelledPossible = this.#claimWinner(slot, toCommit);
        if (this.#generation !== generation) return;
        if (!this.#prepareCommit(slot, toCommit, generation, cancelledPossible)) {
          if ((cancelledPossible || isTerminal(this.#states[slot])) && this.#generation === generation) {
            this.#flushDeferred();
          }
          return;
        }
      }
      this.#commitQueue(slot, toCommit, generation);
      if (cancelledPossible && this.#generation === generation) {
        this.#flushDeferred();
      }
      return;
    }

    this.#states[slot] = nextState;
    if (nextState !== 'possible') this.#pendingCaptures[slot] = undefined;
    if (isTerminal(nextState)) {
      this.#deferredQueues[slot] = undefined;
      this.#clearTimers(slot);
      if (nextState === 'cancelled' && isLive(prevState)) {
        this.#commit(
          slot,
          'cancelled',
          { reason: result.cancelReason ?? frameCancelReason ?? 'platform-cancel' },
          timeStamp,
          isTrusted,
        );
      }
      if (this.#generation === generation) {
        this.#flushDeferred();
      }
    } else if (isPossible(prevState) && nextState === 'idle') {
      this.#deferredQueues[slot] = undefined;
      this.#clearTimers(slot);
      this.#untrusted[slot] = false;
      if (this.#generation === generation) this.#flushDeferred();
    }
  }
}
