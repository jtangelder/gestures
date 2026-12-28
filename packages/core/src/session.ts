import { compileGestureTree, type CompiledGesturePlan } from './algebra.js';
import { createRuntimeClock, type ClockScheduler } from './clock.js';
import {
  allTrusted,
  clearSlotRuntime,
  createSessionSlot,
  hasBlockerState,
  hasEnded,
  hasSequenceAncestor,
  hasUnlockedSequenceSuccessor,
  isCompetingSlots,
  isDone,
  isLive,
  isPeerBlockedSlot,
  isPendingOrLive,
  isPossible,
  isSameTopologyPlan,
  isTerminal,
  isWinning,
  pendingComponentSlots,
  type QueuedEvent,
  type SessionSlot,
} from './session-arbitration.js';
import {
  mergePolicies,
  type CancelReason,
  type ContactEpoch,
  type DirectContact,
  type DirectContactFrame,
  type GestureEmitState,
  type GestureNode,
  type IndirectPinchFrame,
  type IndirectScrollFrame,
  type InputFrame,
  type Recognizer,
  type RecognizerContext,
  type RecognizerId,
  type RecognizerResult,
  type RecognizerState,
  type SurfaceId,
  type SurfaceMetrics,
  type SurfacePolicyRequirements,
  type TimerId,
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

export interface GestureSessionOptions {
  readonly gestures: GestureNode | readonly GestureNode[];
  readonly clock?: ClockScheduler;
  readonly surfaceId?: SurfaceId;
  readonly metrics?: Partial<SurfaceMetrics>;
  readonly invokeHandlers?: boolean;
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
  readonly onEmit?: ((snapshot: GestureSnapshot) => void) | undefined;
  readonly onYieldBoundary?: GestureSessionOptions['onYieldBoundary'] | undefined;
  readonly onRequestCapture?: ((epoch: ContactEpoch) => void) | undefined;
  readonly onPolicyChange?: ((policy: SurfacePolicyRequirements) => void) | undefined;
}

interface SessionCallbacks {
  onEmit?: GestureSessionOptions['onEmit'] | undefined;
  onYieldBoundary?: GestureSessionOptions['onYieldBoundary'] | undefined;
  onRequestCapture?: GestureSessionOptions['onRequestCapture'] | undefined;
  onPolicyChange?: GestureSessionOptions['onPolicyChange'] | undefined;
}

type CallbackKey = keyof SessionCallbacks;

const CALLBACK_KEYS: readonly CallbackKey[] = [
  'onEmit',
  'onYieldBoundary',
  'onRequestCapture',
  'onPolicyChange',
];

const EMPTY_PLAN: CompiledGesturePlan = {
  leaves: [],
  simultaneousWith: [],
  blockedBy: [],
  sequencePredecessors: [],
  sequenceAncestors: [],
  sequenceComponents: [],
};

const SURFACE_SEQ_KEY = Symbol.for('@gestures/surface-seq:v1');
const surfaceSeqHost = globalThis as unknown as Record<symbol, { value: number } | undefined>;
const sessionSurfaceSeq = (surfaceSeqHost[SURFACE_SEQ_KEY] ??= { value: 0 });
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

  // Compiled gesture graph and unified per-recognizer slots
  #plan: CompiledGesturePlan = EMPTY_PLAN;
  #slots: SessionSlot[] = [];
  #hasSequence = false;
  #unlockedScratch: boolean[] = [];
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
    this.surfaceId = options.surfaceId ?? (++sessionSurfaceSeq.value as SurfaceId);
    sessionSurfaceSeq.value = Math.max(sessionSurfaceSeq.value, this.surfaceId as number);
    this.#invokeHandlers = options.invokeHandlers ?? true;
    this.#metrics = {
      width: 0,
      height: 0,
      visualScale: 1,
      reducedMotion: false,
      direction: 'ltr',
      ...options.metrics,
    };

    this.#bindPlan(compileGestureTree(options.gestures));
  }

  get policy(): SurfacePolicyRequirements {
    return this.#mergedPolicy;
  }

  get metrics(): SurfaceMetrics {
    return this.#metrics;
  }

  get isDisposed(): boolean {
    return this.#isStopped();
  }

  get isActive(): boolean {
    return this.#hasLive();
  }

  get isPending(): boolean {
    return this.#activeTimers.size > 0 || this.#slots.some((slot) => Boolean(slot.deferred));
  }

  getRecognizer(id: RecognizerId | string): Recognizer<unknown> | undefined {
    return this.#slots.find((slot) => (slot.recognizer.id as string) === (id as string))?.recognizer;
  }

  updateMetrics(patch: Partial<SurfaceMetrics>): void {
    if (this.#isStopped()) return;
    this.#runReentrantSafe(() => {
      const generation = this.#generation;
      this.#metrics = { ...this.#metrics, ...patch };
      for (const slot of this.#slots) {
        if (this.#isStopped() || this.#generation !== generation) return;
        slot.recognizer.onMetricsChange?.(this.#metrics);
      }
    });
  }

  updateOptions(patch: GestureSessionUpdateOptions): void {
    if (this.#isStopped()) return;
    this.#runReentrantSafe(() => {
      this.#applyCallbacks(patch);
      if (!patch.gestures) return;

      const reconfigGen = ++this.#reconfigGen;
      const isStale = () => this.#isStopped() || this.#reconfigGen !== reconfigGen;
      const nextPlan = compileGestureTree(patch.gestures);
      const preserve = isSameTopologyPlan(this.#plan, nextPlan);
      if (preserve) {
        // Phase 1: push option updates to ALL slots before cancelling/flushing so disabling both peers
        // in exclusive(A, B) never flushes B before B receives enabled: false.
        for (let i = 0; i < this.#slots.length; i++) {
          if (isStale()) return;
          const slot = this.#slots[i] as SessionSlot;
          const incoming = nextPlan.leaves[i] as Recognizer<unknown>;
          if (slot.recognizer !== incoming) {
            slot.recognizer.updateOptions?.(incoming.config as Readonly<Record<string, unknown>>);
          }
        }
        // Phase 2: cancel newly disabled slots (including queued ones), then flush remaining deferred slots
        let cancelledAny = false;
        const prevSuppress = this.#suppressPolicyNotify;
        this.#suppressPolicyNotify = true;
        try {
          for (const slot of this.#slots) {
            if (isStale()) return;
            if (!this.#isSlotEnabled(slot) && (isPendingOrLive(slot.state) || slot.deferred || slot.activated)) {
              this.#cancelSlot(slot, 'reconfigured');
              if (isStale()) return;
              slot.state = 'idle';
              slot.activated = false;
              slot.untrusted = false;
              cancelledAny = true;
            }
          }
        } finally {
          this.#suppressPolicyNotify = prevSuppress;
        }
        if (!isStale()) {
          for (const slot of this.#slots) slot.minContacts = slot.recognizer.policy.minContacts ?? 1;
          if (cancelledAny) {
            this.#flushDeferred();
            if (!isStale() && this.#activeContacts.length === 0) this.#maybeResetIdle('all', true);
          }
        }
      } else {
        this.#stopAll('reconfigured', false, -1, true, reconfigGen);
      }

      if (!isStale()) {
        this.#bindPlan(nextPlan, preserve, true, reconfigGen);
      }
    });
  }

  shouldInterceptWheel(frame: IndirectScrollFrame | IndirectPinchFrame): 'intercept' | 'passthrough' {
    if (this.#isStopped()) return 'passthrough';
    const isStart = frame.phase === 'start';
    const blockPred = isStart ? isLive : isWinning;
    const hasLive = this.#hasLive();
    const wantsIntercept = this.#slots.some(
      (slot) =>
        this.#canRunSlot(slot, isStart && (!hasLive || !this.#hasLiveSequenceSuccessor(slot.index)), blockPred) &&
        !hasEnded(slot.deferred) &&
        (isLive(slot.state) || !this.#isPeerBlocked(slot.index, 1, blockPred)) &&
        slot.recognizer.shouldInterceptWheel?.(frame, slot.context) === 'intercept',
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
      this.#runReentrantSafe(() => this.#stopAll(frame.reason ?? 'platform-cancel'));
      return hadActive;
    }

    if (isDirect && phase !== 'hover') {
      this.#activeContacts = frame.active;
    }

    const contactCount = isDirect ? (phase === 'hover' ? this.#activeContacts.length : frame.active.length) : 1;
    const directDownFrame = isDirect && phase === 'down' ? frame : undefined;
    const freshDirect = Boolean(directDownFrame && contactCount === directDownFrame.changed.length);
    const isIndirectStart = !isDirect && phase === 'start';
    if (freshDirect || (isIndirectStart && this.#activeContacts.length === 0)) {
      this.#strokeEpoch++;
      this.#pendingUnlockSlots.clear();
    }

    // Reset finished slots on a fresh stroke or semantic action (even when a simultaneous hover/wheel recognizer
    // is live), or revive unlocked multi-touch recognizers on 1F -> 2F+ re-entry.
    const resetUnblockedDone = isSemantic || freshDirect || isIndirectStart;
    if (resetUnblockedDone || directDownFrame) {
      this.#resetEligibleDoneSlots(
        resetUnblockedDone,
        contactCount,
        isSemantic,
        freshDirect ? undefined : directDownFrame,
      );
    }

    const generation = this.#generation;
    const unlockedBefore = this.#snapshotUnlocked();
    const prevStates = isSemantic ? this.#slots.map((slot) => slot.state) : null;
    const prevUntrusted = isSemantic ? this.#slots.map((slot) => slot.untrusted) : null;
    const frameCancelReason = isDirect ? frame.cancelReason : undefined;
    const prevSemantic = this.#semanticDispatch;
    const prevCommitted = this.#frameCommitted;
    const prevEnded = this.#frameEnded;
    this.#semanticDispatch = isSemantic;
    this.#frameCommitted = false;
    this.#frameEnded = false;
    this.#dispatchDepth++;

    try {
      let preemptedFreshDown = false;
      for (let i = 0; i < this.#slots.length; i++) {
        const slot = this.#slots[i] as SessionSlot;
        const currentState = slot.state;
        const isUnlocked = unlockedBefore ? unlockedBefore[i] : slot.unlocked;
        if (
          this.#generation !== generation ||
          !this.#isSlotEnabled(slot) ||
          (!isSemantic && !isUnlocked) ||
          isDone(currentState) ||
          hasEnded(slot.deferred)
        ) {
          continue;
        }
        if (!isLive(currentState) && this.#slots.length > 1 && this.#isPeerBlocked(i, contactCount, isWinning)) {
          if (isDirect && phase !== 'hover' && isPossible(currentState)) {
            this.#cancelSlot(slot, 'arbitration-denied');
            if (this.#generation === generation) this.#flushDeferred();
          }
          continue;
        }
        const prevDispatchSlot = this.#dispatchSlot;
        this.#dispatchSlot = i;
        try {
          const result = slot.recognizer.onFrame(frame, slot.context);
          if (this.#generation !== generation || !this.#isSlotEnabled(slot)) continue;
          const ignored =
            result.state === 'idle' ||
            result.state === 'unchanged' ||
            ((isSemantic || (isDirect && phase === 'hover')) &&
              currentState === 'possible' &&
              result.state === 'possible');
          if (!frameTrusted && !ignored) {
            slot.untrusted = true;
          }
          this.#applyResult(slot, result, frame.timeStamp, !slot.untrusted, frameCancelReason);
          // Record when a filtering wrapper (e.g. withPalmGuard) cancelled an active touch stroke because
          // a pen just landed, so all newly-unblocked siblings can start the fresh pen stroke in topological order.
          if (
            result.state === 'cancelled' &&
            directDownFrame &&
            this.#generation === generation &&
            slot.state === 'cancelled' &&
            this.#isSlotEnabled(slot) &&
            slot.recognizer.isFreshStroke?.(directDownFrame)
          ) {
            preemptedFreshDown = true;
          }
        } finally {
          this.#dispatchSlot = prevDispatchSlot;
        }
      }

      if (preemptedFreshDown && directDownFrame && this.#generation === generation) {
        if (this.#hasSequence && this.#hasUnlockedSuccessor && !this.#hasLive()) {
          this.#relockIdleSequences();
        }
        const retryIndices = this.#resetEligibleDoneSlots(false, contactCount, false, directDownFrame, true);
        if (retryIndices) {
          for (let k = 0; k < retryIndices.length; k++) {
            const idx = retryIndices[k] as number;
            const slot = this.#slots[idx] as SessionSlot;
            if (
              this.#generation !== generation ||
              !this.#isSlotEnabled(slot) ||
              !slot.unlocked ||
              isDone(slot.state) ||
              hasEnded(slot.deferred) ||
              (this.#slots.length > 1 && this.#isPeerBlocked(idx, contactCount, isWinning))
            ) {
              continue;
            }
            const prevDispatchSlot = this.#dispatchSlot;
            this.#dispatchSlot = idx;
            try {
              const retryResult = slot.recognizer.onFrame(frame, slot.context);
              if (this.#generation !== generation || !this.#isSlotEnabled(slot)) continue;
              const retryIgnored = retryResult.state === 'idle' || retryResult.state === 'unchanged';
              if (!frameTrusted && !retryIgnored) {
                slot.untrusted = true;
              }
              this.#applyResult(slot, retryResult, frame.timeStamp, !slot.untrusted, frameCancelReason);
            } finally {
              this.#dispatchSlot = prevDispatchSlot;
            }
          }
        }
      }

      if (this.#generation === generation) {
        if (prevStates) {
          for (let i = 0; i < prevStates.length; i++) {
            const slot = this.#slots[i] as SessionSlot;
            const prev = prevStates[i] as RecognizerState;
            if (!isLive(prev) && isLive(slot.state)) {
              slot.state = prev;
              slot.untrusted = prevUntrusted?.[i] ?? false;
            }
          }
        }
        if (this.#activeContacts.length === 0) {
          if (isSemantic) this.#maybeResetIdle('non-idle');
          else if (isEndPhase || this.#frameEnded) this.#maybeResetIdle('all');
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
    this.#runReentrantSafe(() => {
      this.#stopAll(reason, false, options?.suppressUncommittedBegan ? this.#committingBeganSlot : -1);
    });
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
    for (const slot of this.#slots) {
      if (isLive(slot.state)) return true;
    }
    return false;
  }

  #snapshotUnlocked(): readonly boolean[] | null {
    if (!this.#hasSequence) return null;
    const len = this.#slots.length;
    if (this.#dispatchDepth === 0) {
      this.#unlockedScratch.length = len;
      for (let i = 0; i < len; i++) this.#unlockedScratch[i] = (this.#slots[i] as SessionSlot).unlocked;
      return this.#unlockedScratch;
    }
    // Nested re-entrant dispatch must not clobber outer call's snapshot
    return this.#slots.map((slot) => slot.unlocked);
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

  #stopAll(
    reason: CancelReason,
    finalizeDispose?: boolean,
    suppressSlot = -1,
    suppressPolicyNotify?: boolean,
    expectedReconfigGen?: number,
  ): void {
    if (this.#disposed || (!finalizeDispose && this.#pendingDispose)) return;
    const generation = ++this.#generation;
    const isAborted = () =>
      this.#generation !== generation ||
      (expectedReconfigGen !== undefined && this.#reconfigGen !== expectedReconfigGen);
    if (finalizeDispose) this.#disposed = true;
    const prevSuppress = this.#suppressPolicyNotify;
    if (suppressPolicyNotify) this.#suppressPolicyNotify = true;

    let firstErr: unknown;
    let hasErr = false;
    try {
      for (const slot of this.#slots) {
        if (isAborted()) break;
        if (isPendingOrLive(slot.state) || slot.activated) {
          try {
            this.#cancelSlot(slot, reason, slot.index === suppressSlot);
          } catch (err) {
            if (!hasErr) {
              firstErr = err;
              hasErr = true;
            }
          }
          if (isAborted()) {
            // If a re-entrant same-topology updateOptions() took over during onCancel, reset slots
            // already cancelled/reset by this loop back to 'idle' without touching unvisited siblings.
            if (!finalizeDispose && !this.#isStopped() && this.#generation === generation) {
              for (const visited of this.#slots) {
                if (isDone(visited.state)) clearSlotRuntime(visited);
                if (visited === slot) break;
              }
            }
            break;
          }
        } else if (!finalizeDispose && isDone(slot.state)) {
          try {
            slot.recognizer.reset();
          } catch (err) {
            if (!hasErr) {
              firstErr = err;
              hasErr = true;
            }
          }
        }
        if (finalizeDispose) {
          try {
            slot.recognizer.reset();
            slot.recognizer.onDispose?.();
          } catch (err) {
            if (!hasErr) {
              firstErr = err;
              hasErr = true;
            }
          }
          if (isAborted()) break;
        }
      }
    } finally {
      this.#suppressPolicyNotify = prevSuppress;
      if (!isAborted()) {
        this.#clearTimers();
        this.#activeContacts = [];
        if (finalizeDispose) {
          this.#plan = EMPTY_PLAN;
          this.#slots = [];
          this.#unlockedScratch = [];
          this.#callbacks = {};
          if (this.#ownsClock) this.#clock.dispose();
        } else {
          this.#resetSlots('none', suppressPolicyNotify);
        }
      }
    }
    if (hasErr) throw firstErr;
  }

  #maybeResetIdle(resetMode: 'all' | 'non-idle' = 'all', suppressPolicyNotify = false): void {
    const prevSuppress = this.#suppressPolicyNotify;
    if (suppressPolicyNotify) this.#suppressPolicyNotify = true;
    try {
      if (this.#pendingUnlockSlots.size > 0) {
        let lockedPred = false;
        for (const succIndex of this.#pendingUnlockSlots) {
          for (const predIndex of this.#plan.sequencePredecessors[succIndex] as ReadonlySet<number>) {
            const pred = this.#slots[predIndex] as SessionSlot;
            if (pred.unlocked && !isPendingOrLive(pred.state)) {
              pred.unlocked = false;
              lockedPred = true;
            }
          }
        }
        if (lockedPred) this.#syncPolicy(true);
      }
      const canReset =
        this.#activeTimers.size === 0 &&
        (resetMode === 'non-idle' ? !this.#slots.some((slot) => isPendingOrLive(slot.state)) : !this.#hasLive());
      if (canReset) {
        this.#resetSlots(resetMode, suppressPolicyNotify);
      } else if (this.#hasSequence && this.#hasUnlockedSuccessor) {
        this.#relockIdleSequences();
      }
    } finally {
      this.#suppressPolicyNotify = prevSuppress;
    }
  }

  // --- Graph, slot eligibility & policy helpers ---

  #isSlotEnabled(slot: SessionSlot): boolean {
    return slot.recognizer.config?.['enabled'] !== false;
  }

  #hasBlocker(slotIndex: number, predicate: (state: RecognizerState | undefined) => boolean): boolean {
    return hasBlockerState(this.#plan.blockedBy, this.#slots, slotIndex, predicate);
  }

  #canRunSlot(
    slot: SessionSlot,
    allowDone?: boolean,
    blockerPred: (state: RecognizerState | undefined) => boolean = isWinning,
  ): boolean {
    return (
      this.#isSlotEnabled(slot) &&
      slot.unlocked &&
      (Boolean(allowDone) || !isDone(slot.state)) &&
      !this.#hasBlocker(slot.index, blockerPred)
    );
  }

  #isPeerBlocked(
    slotIndex: number,
    contactCount: number,
    matchPeer: (state: RecognizerState | undefined) => boolean,
  ): boolean {
    return isPeerBlockedSlot(this.#plan, this.#slots, slotIndex, contactCount, matchPeer);
  }

  #cancelTimer(timerId: TimerId): void {
    this.#activeTimers.delete(timerId);
    this.#clock.cancel(timerId);
  }

  #clearTimers(ownerSlot?: number): void {
    this.#activeTimers.forEach((slotIndex, timerId) => {
      if (ownerSlot === undefined || slotIndex === ownerSlot) {
        this.#cancelTimer(timerId);
      }
    });
  }

  #syncPolicy(notify?: boolean): void {
    this.#mergedPolicy = mergePolicies(
      this.#slots.map((slot) => {
        if (!this.#isSlotEnabled(slot)) return {};
        const policy = slot.recognizer.policy;
        slot.minContacts = policy.minContacts ?? 1;
        if (slot.unlocked) return policy;
        return (this.#plan.sequencePredecessors[slot.index] as ReadonlySet<number>).size > 0 &&
          (policy.claimPanX || policy.claimPanY || policy.claimPinchZoom)
          ? { deferTouch: true }
          : {};
      }),
    );
    if (notify && !this.#isStopped()) {
      this.#callbacks.onPolicyChange?.(this.#mergedPolicy);
    }
  }

  #makeContext(slotIndex: number): RecognizerContext {
    const getMetrics = () => this.#metrics;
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
          const slot = this.#slots[slotIndex];
          const onTimer = slot?.recognizer.onTimer;
          if (
            this.#isStopped() ||
            this.#generation !== generation ||
            !slot ||
            !onTimer ||
            !this.#canRunSlot(slot) ||
            hasEnded(slot.deferred) ||
            (!isLive(slot.state) &&
              this.#slots.length > 1 &&
              this.#isPeerBlocked(slotIndex, this.#activeContacts.length, isWinning))
          ) {
            if (!this.#isStopped() && this.#generation === generation && this.#activeContacts.length === 0) {
              this.#runReentrantSafe(() => this.#maybeResetIdle());
            }
            return;
          }
          this.#runReentrantSafe(() => {
            const now = this.#currentTime();
            const result = onTimer(timerId, now, slot.context);
            if (this.#generation === generation) {
              this.#applyResult(slot, result, now, !slot.untrusted);
            }
            if (this.#generation === generation && this.#activeContacts.length === 0) {
              this.#maybeResetIdle();
            }
          });
        });
        if (!fired && (Number.isFinite(delayMs) || delayMs === Infinity)) this.#activeTimers.set(timerId, slotIndex);
        return timerId;
      },
      cancelTimer: (timerId) => this.#cancelTimer(timerId),
      yieldBoundary: (dx, dy) => this.#callbacks.onYieldBoundary?.(dx, dy, this.#lastTime, this.#lastTrusted) ?? false,
      requestCapture: (epoch) => {
        const slot = this.#slots[slotIndex];
        if (!slot) return;
        if (isLive(slot.state)) {
          this.#callbacks.onRequestCapture?.(epoch);
        } else {
          (slot.pendingCaptures ??= []).push(epoch);
        }
      },
      syncPolicy: () => {
        if (!this.#suppressPolicyNotify) this.#syncPolicy(true);
      },
    };
  }

  #resetSlots(mode: 'all' | 'non-idle' | 'none', suppressPolicyNotify?: boolean): void {
    if (mode === 'none') {
      this.#pendingUnlockSlots.clear();
    }
    const keepUnlocked =
      mode === 'none' ? null : pendingComponentSlots(this.#plan.sequenceComponents, this.#pendingUnlockSlots);

    let relocked = false;
    for (const slot of this.#slots) {
      if (mode === 'non-idle') {
        if (slot.state !== 'idle' || slot.activated) slot.recognizer.reset();
      } else if (mode === 'all') {
        slot.recognizer.reset();
      }
      clearSlotRuntime(slot);
      if (keepUnlocked?.has(slot.index)) continue;
      const expected = (this.#plan.sequencePredecessors[slot.index] as ReadonlySet<number>).size === 0;
      if (slot.unlocked !== expected) {
        slot.unlocked = expected;
        relocked = true;
      }
    }

    const hadUnlocked = this.#hasUnlockedSuccessor;
    this.#hasUnlockedSuccessor =
      keepUnlocked !== null && hasUnlockedSequenceSuccessor(this.#plan.sequencePredecessors, this.#slots);
    if (!suppressPolicyNotify && (relocked || (hadUnlocked && !this.#hasUnlockedSuccessor))) {
      this.#syncPolicy(true);
    }
  }

  #relockIdleSequences(): void {
    const comps = this.#plan.sequenceComponents;
    if (comps.length === 0) return;
    const preds = this.#plan.sequencePredecessors;
    const busyTimers = this.#activeTimers.size > 0 ? new Set(this.#activeTimers.values()) : null;
    let changed = false;
    for (const comp of comps) {
      if (comp.some((k) => this.#pendingUnlockSlots.has(k))) continue;
      let hasUnlockedSucc = false;
      let busy = false;
      for (const k of comp) {
        const slot = this.#slots[k] as SessionSlot;
        if ((preds[k] as ReadonlySet<number>).size > 0 && slot.unlocked) hasUnlockedSucc = true;
        if (isPendingOrLive(slot.state) || Boolean(slot.deferred) || busyTimers?.has(k)) {
          busy = true;
          break;
        }
      }
      if (!hasUnlockedSucc || busy) continue;
      for (const k of comp) {
        const slot = this.#slots[k] as SessionSlot;
        slot.unlocked = (preds[k] as ReadonlySet<number>).size === 0;
        if (slot.state !== 'idle' || slot.activated) {
          slot.recognizer.reset();
          slot.state = 'idle';
          slot.activated = false;
          slot.untrusted = false;
        }
      }
      changed = true;
    }
    if (changed) {
      this.#hasUnlockedSuccessor = hasUnlockedSequenceSuccessor(preds, this.#slots);
      this.#syncPolicy(true);
    }
  }

  #hasLiveSequenceSuccessor(slotIndex: number): boolean {
    if (!this.#hasSequence) return false;
    for (const slot of this.#slots) {
      if (isLive(slot.state) && hasSequenceAncestor(this.#plan.sequenceAncestors, slot.index, slotIndex)) return true;
    }
    return false;
  }

  #resetEligibleDoneSlots(
    resetUnblockedDone: boolean,
    contactCount: number,
    isSemantic: boolean,
    nonFreshDirectDownFrame?: DirectContactFrame,
    collectReset?: boolean,
  ): number[] | undefined {
    let bumpedEpoch = false;
    const hasLive = this.#hasLive();
    const resetIndices = collectReset ? ([] as number[]) : undefined;
    for (const slot of this.#slots) {
      const slotFreshDirect = Boolean(
        nonFreshDirectDownFrame &&
          this.#isSlotEnabled(slot) &&
          slot.unlocked &&
          slot.recognizer.isFreshStroke?.(nonFreshDirectDownFrame),
      );
      if (slotFreshDirect && !hasLive && !bumpedEpoch) {
        this.#strokeEpoch++;
        this.#pendingUnlockSlots.clear();
        bumpedEpoch = true;
      }
      const slotDone = isDone(slot.state);
      if (!slotDone && slot.state !== 'idle') continue;
      const slotResetUnblocked = resetUnblockedDone || slotFreshDirect;
      if (!slotDone) {
        if (slotResetUnblocked) slot.untrusted = false;
        continue;
      }
      const slotResetAll = slotResetUnblocked && !hasLive;
      const canReviveSimultaneous =
        slotResetUnblocked &&
        (slot.unlocked || isSemantic) &&
        !this.#isPeerBlocked(slot.index, contactCount, isLive) &&
        !this.#hasLiveSequenceSuccessor(slot.index);
      const canReenterMultiTouch =
        slot.unlocked &&
        slot.minContacts > 1 &&
        contactCount >= slot.minContacts &&
        !this.#isPeerBlocked(slot.index, contactCount, isLive) &&
        !this.#hasLiveSequenceSuccessor(slot.index);
      if (slotResetAll || canReviveSimultaneous || canReenterMultiTouch) {
        slot.recognizer.reset();
        slot.state = 'idle';
        slot.untrusted = false;
        resetIndices?.push(slot.index);
      }
    }
    return resetIndices;
  }

  #bindPlan(
    plan: CompiledGesturePlan,
    preserveLeaves?: boolean,
    notifyPolicy?: boolean,
    expectedReconfigGen?: number,
  ): void {
    if (!preserveLeaves) this.#generation++;
    const isSuperseded = () =>
      this.#isStopped() || (expectedReconfigGen !== undefined && this.#reconfigGen !== expectedReconfigGen);
    if (!preserveLeaves) {
      this.#plan = plan;
      this.#hasSequence = plan.sequenceComponents.length > 0;
      const prevLeaves = this.#slots.map((slot) => slot.recognizer);
      this.#slots = plan.leaves.map((leaf, i) =>
        createSessionSlot(
          i,
          leaf,
          this.#makeContext(i),
          (plan.sequencePredecessors[i] as ReadonlySet<number>).size === 0,
        ),
      );
      this.#hasUnlockedSuccessor = false;
      this.#resetSlots('none', true);
      if (prevLeaves.length > 0) {
        const nextSet = new Set(plan.leaves);
        for (const oldLeaf of prevLeaves) {
          if (!nextSet.has(oldLeaf) && !this.#slots.some((s) => s.recognizer === oldLeaf)) {
            oldLeaf.onDispose?.();
          }
        }
      }
      if (isSuperseded()) return;
    }
    for (const slot of this.#slots) {
      if (isSuperseded()) return;
      slot.recognizer.onMetricsChange?.(this.#metrics);
      if (isSuperseded()) return;
    }
    if (!isSuperseded()) {
      this.#syncPolicy(notifyPolicy);
    }
  }

  // --- Arbitration, deferred queues & commit pipeline ---

  #unlockSuccessors(slot: SessionSlot, timeStamp: number, isDiscreteEnd: boolean): void {
    const generation = this.#generation;
    let changed = false;
    for (const successor of this.#slots) {
      if (
        this.#generation !== generation ||
        !(this.#plan.sequencePredecessors[successor.index] as ReadonlySet<number>).has(slot.index) ||
        successor.unlocked
      ) {
        continue;
      }
      successor.unlocked = true;
      changed = true;
      this.#hasUnlockedSuccessor = true;
      if (isDiscreteEnd && this.#activeContacts.length === 0) {
        this.#pendingUnlockSlots.add(successor.index);
        for (const predIndex of this.#plan.sequencePredecessors[successor.index] as ReadonlySet<number>) {
          const pred = this.#slots[predIndex] as SessionSlot;
          if (
            !isPendingOrLive(pred.state) &&
            !(this.#dispatchSlot >= 0 && predIndex > this.#dispatchSlot && predIndex !== slot.index)
          ) {
            pred.unlocked = false;
          }
        }
      }
      if (successor.recognizer.onActivate) {
        successor.activated = true;
        const seedTime = this.#activeContacts.length > 0 ? Math.max(timeStamp, this.#lastTime) : timeStamp;
        successor.recognizer.onActivate({ activeContacts: this.#activeContacts, timeStamp: seedTime }, successor.context);
      }
    }
    if (changed && this.#generation === generation) {
      this.#syncPolicy(true);
    }
  }

  #isStillCurrent(slot: SessionSlot, generation: number, state: GestureEmitState | 'cancelled'): boolean {
    return this.#generation === generation && slot.state === state;
  }

  #commit(
    slot: SessionSlot,
    state: GestureEmitState | 'cancelled',
    payload: unknown,
    timeStamp: number,
    isTrusted: boolean,
  ): void {
    const generation = this.#generation;
    this.#frameCommitted = true;
    this.#pendingUnlockSlots.delete(slot.index);
    slot.state = state;
    slot.activated = false;
    if (state === 'ended') {
      this.#frameEnded = true;
      this.#clearTimers(slot.index);
      slot.pendingCaptures = undefined;
    }

    const prevBeganSlot = this.#committingBeganSlot;
    if (state === 'began') this.#committingBeganSlot = slot.index;
    try {
      this.#callbacks.onEmit?.({
        recognizerId: slot.recognizer.id,
        kind: slot.recognizer.kind,
        state,
        payload,
        timeStamp,
        isTrusted,
      } as GestureSnapshot);
    } finally {
      this.#committingBeganSlot = prevBeganSlot;
    }

    if (this.#isStillCurrent(slot, generation, state) && isLive(state)) {
      const pending = slot.pendingCaptures;
      if (pending) {
        slot.pendingCaptures = undefined;
        for (const epoch of pending) {
          if (!this.#isStillCurrent(slot, generation, state)) break;
          this.#callbacks.onRequestCapture?.(epoch);
        }
      }
    }

    const handlers = this.#invokeHandlers && this.#isStillCurrent(slot, generation, state) ? slot.recognizer.handlers : undefined;
    if (handlers) {
      if (state !== 'cancelled') handlers.onSync?.(payload, state);
      if (this.#isStillCurrent(slot, generation, state)) {
        if (isLive(state)) {
          if (state === 'began') handlers.onStart?.(payload);
          if (this.#isStillCurrent(slot, generation, state)) handlers.onChange?.(payload);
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
      ((state === 'began' && isLive(slot.state)) || (state === 'ended' && slot.state === 'ended'))
    ) {
      this.#unlockSuccessors(slot, timeStamp, state === 'ended');
    }
  }

  #cancelSlot(slot: SessionSlot, reason: CancelReason, suppressEmit?: boolean): void {
    const generation = this.#generation;
    const previousState = slot.state;
    slot.state = 'cancelled';
    slot.activated = false;
    slot.deferred = undefined;
    slot.pendingCaptures = undefined;
    this.#clearTimers(slot.index);
    slot.recognizer.onCancel(reason, slot.context);
    if (isLive(previousState) && !suppressEmit && this.#generation === generation && slot.state === 'cancelled') {
      this.#commit(slot, 'cancelled', { reason }, this.#currentTime(), !slot.untrusted);
    }
  }

  #claimWinner(winner: SessionSlot, queue: readonly QueuedEvent[], historical?: boolean): boolean {
    const generation = this.#generation;
    const winnerMinContacts = winner.minContacts;
    let cancelledPossible = false;
    for (const peer of this.#slots) {
      if (this.#generation !== generation) return false;
      if (
        !this.#isSlotEnabled(winner) ||
        !isPossible(winner.state) ||
        winner.deferred !== queue ||
        this.#hasBlocker(winner.index, isPossible) ||
        this.#hasBlocker(winner.index, isWinning)
      ) {
        return cancelledPossible;
      }
      if (!isCompetingSlots(this.#plan.simultaneousWith, this.#plan.sequenceAncestors, winner.index, peer.index)) {
        continue;
      }
      const isHistoricalEnd = Boolean(peer.deferred) && peer.deferredEpoch < this.#strokeEpoch && hasEnded(peer.deferred);
      const shouldCancel = historical
        ? isHistoricalEnd
        : isPendingOrLive(peer.state) || Boolean(peer.deferred) || peer.activated;
      // Do not destroy an already-completed historical stroke (e.g. Stroke-1 singleTap deferred behind doubleTap)
      // when an unrelated Stroke-2 peer (e.g. pan/pinch) wins before doubleTap fails.
      if (
        !shouldCancel ||
        (!historical && isHistoricalEnd && !(this.#plan.blockedBy[peer.index] as ReadonlySet<number>).has(winner.index))
      ) {
        continue;
      }
      if (isPossible(peer.state)) cancelledPossible = true;
      const reason: CancelReason =
        winnerMinContacts >= 2 && peer.minContacts < winnerMinContacts ? 'escalated' : 'arbitration-denied';
      this.#cancelSlot(peer, reason);
    }
    return cancelledPossible;
  }

  #commitQueue(slot: SessionSlot, queue: readonly QueuedEvent[], generation: number, historicalEnd?: boolean): void {
    for (let i = 0; i < queue.length; i++) {
      const event = queue[i] as QueuedEvent;
      if (this.#generation !== generation || !this.#isSlotEnabled(slot)) return;
      if (i === 0 ? isDone(slot.state) || isLive(slot.state) : !isLive(slot.state)) break;
      this.#commit(slot, ...event);
      if (historicalEnd !== undefined && event[0] === 'ended' && this.#isStillCurrent(slot, generation, 'ended')) {
        slot.recognizer.reset();
        if (historicalEnd) {
          slot.state = 'idle';
          slot.untrusted = false;
        }
      }
    }
  }

  #flushDeferred(onlyHistorical?: boolean): void {
    const generation = this.#generation;
    let cancelledAny = false;
    do {
      cancelledAny = false;
      for (const slot of this.#slots) {
        if (this.#generation !== generation) return;
        const queue = slot.deferred;
        if (!queue || this.#hasBlocker(slot.index, isPossible)) continue;
        const historicalEnd = slot.deferredEpoch < this.#strokeEpoch && hasEnded(queue);
        if (onlyHistorical && !historicalEnd) continue;

        if (
          !this.#isSlotEnabled(slot) ||
          this.#hasBlocker(slot.index, isWinning) ||
          (!historicalEnd && this.#slots.length > 1 && this.#isPeerBlocked(slot.index, this.#activeContacts.length, isWinning))
        ) {
          if (isPossible(slot.state)) cancelledAny = true;
          this.#cancelSlot(slot, this.#isSlotEnabled(slot) ? 'arbitration-denied' : 'reconfigured');
        } else {
          const cancelledPossible = this.#claimWinner(slot, queue, historicalEnd);
          if (this.#generation !== generation) return;
          if (!this.#prepareCommit(slot, queue, generation, !historicalEnd)) {
            if (cancelledPossible || isTerminal(slot.state)) cancelledAny = true;
            continue;
          }
          this.#commitQueue(slot, queue, generation, historicalEnd);
          if (cancelledPossible) cancelledAny = true;
        }
      }
    } while (cancelledAny && this.#generation === generation);
  }

  #prepareCommit(slot: SessionSlot, queue: QueuedEvent[], generation: number, flushHistorical: boolean): boolean {
    const canProceed = (): boolean | null => {
      if (
        this.#generation !== generation ||
        !this.#isSlotEnabled(slot) ||
        !isPossible(slot.state) ||
        slot.deferred !== queue
      ) {
        return false;
      }
      if (this.#hasBlocker(slot.index, isWinning)) {
        this.#cancelSlot(slot, 'arbitration-denied');
        return false;
      }
      if (this.#hasBlocker(slot.index, isPossible)) {
        if (hasEnded(queue)) {
          this.#clearTimers(slot.index);
          slot.pendingCaptures = undefined;
        }
        return false;
      }
      return null;
    };

    if (flushHistorical) {
      this.#flushDeferred(true);
      if (canProceed() === false) return false;
      // Re-run claimWinner so any competing successor activated during the historical flush is cancelled before commit.
      this.#claimWinner(slot, queue);
    }
    if (canProceed() === false) return false;
    slot.deferred = undefined;
    return true;
  }

  #applyResult(
    slot: SessionSlot,
    result: RecognizerResult<unknown>,
    timeStamp: number,
    isTrusted: boolean,
    frameCancelReason?: CancelReason,
  ): void {
    const nextState = result.state;
    if (nextState === 'unchanged' || !this.#isSlotEnabled(slot)) return;

    const generation = this.#generation;
    const prevState = slot.state;

    if (isWinning(nextState)) {
      const payload = (result as { readonly payload: unknown }).payload;
      if (this.#hasBlocker(slot.index, isWinning)) {
        this.#cancelSlot(slot, 'arbitration-denied');
        return;
      }

      const queued = slot.deferred;
      if (!queued && isLive(prevState)) {
        this.#commit(slot, nextState, payload, timeStamp, isTrusted);
        return;
      }

      const event: QueuedEvent = [nextState, payload, timeStamp, isTrusted];
      if (queued) {
        queued[queued.length < MAX_DEFERRED_EVENTS || nextState === 'ended' ? queued.length : queued.length - 1] = event;
      }

      if (!isLive(prevState) && !(this.#semanticDispatch && nextState === 'changed' && !queued) && this.#hasBlocker(slot.index, isPossible)) {
        slot.state = 'possible';
        slot.activated = false;
        if (nextState === 'ended') {
          this.#clearTimers(slot.index);
          slot.pendingCaptures = undefined;
        }
        if (!queued && nextState !== 'changed') {
          slot.deferred = [event];
          slot.deferredEpoch = this.#strokeEpoch;
        }
        return;
      }

      let cancelledPossible = false;
      const toCommit = queued ?? [event];
      if (!isLive(prevState) && (queued || nextState !== 'changed')) {
        slot.state = 'possible';
        slot.activated = false;
        if (!queued) {
          slot.deferred = toCommit;
          slot.deferredEpoch = this.#strokeEpoch;
        }
        cancelledPossible = this.#claimWinner(slot, toCommit);
        if (this.#generation !== generation) return;
        if (!this.#prepareCommit(slot, toCommit, generation, cancelledPossible)) {
          if ((cancelledPossible || isTerminal(slot.state)) && this.#generation === generation) {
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

    slot.state = nextState;
    if (nextState !== 'idle') slot.activated = false;
    if (nextState !== 'possible') slot.pendingCaptures = undefined;
    if (isTerminal(nextState)) {
      slot.deferred = undefined;
      this.#clearTimers(slot.index);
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
      slot.deferred = undefined;
      this.#clearTimers(slot.index);
      slot.untrusted = false;
      if (this.#generation === generation) this.#flushDeferred();
    }
  }
}
