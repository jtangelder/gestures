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

/** Queued emission recorded while a recognizer waits for a higher-priority exclusive() sibling to settle. */
type QueuedEvent = [state: GestureEmitState, payload: unknown, timeStamp: number, isTrusted: boolean];

const isLive = (state: RecognizerState | undefined): boolean => state === 'began' || state === 'changed';
const isWinning = (state: RecognizerState | undefined): state is GestureEmitState => isLive(state) || state === 'ended';
const isPossible = (state: RecognizerState | undefined): boolean => state === 'possible';
const isPendingOrLive = (state: RecognizerState | undefined): boolean => isPossible(state) || isLive(state);
const isTerminal = (state: RecognizerState | undefined): state is 'failed' | 'cancelled' =>
  state === 'failed' || state === 'cancelled';
const isDone = (state: RecognizerState | undefined): boolean => state === 'ended' || isTerminal(state);
const hasEnded = (queue: readonly QueuedEvent[] | undefined): boolean => Boolean(queue?.some((ev) => ev[0] === 'ended'));

const allTrusted = (list: readonly DirectContact[]): boolean => list.every((c) => c.isTrusted);

const sameAdjacency = (a: readonly ReadonlySet<number>[], b: readonly ReadonlySet<number>[]): boolean =>
  a.every((set, i) => {
    const other = b[i] as ReadonlySet<number>;
    return set.size === other.size && [...set].every((v) => other.has(v));
  });

let sessionSurfaceSeq = 0;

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
  #contexts: RecognizerContext[] = [];
  #leafMinContacts: number[] = [];

  // Per-slot runtime state
  #states: RecognizerState[] = [];
  #unlocked: boolean[] = [];
  #untrusted: boolean[] = [];
  #deferredQueues: (QueuedEvent[] | undefined)[] = [];
  readonly #deferredEpoch: number[] = [];
  readonly #activeTimers = new Map<TimerId, number>();

  // Stroke & lifecycle bookkeeping
  #activeContacts: readonly DirectContact[] = [];
  #dispatchDepth = 0;
  #disposed = false;
  #pendingDispose = false;
  #semanticDispatch = false;
  #frameCommitted = false;
  /** Incremented whenever the recognizer list is replaced or the session stops/disposes to invalidate stale callbacks. */
  #generation = 0;
  /** Incremented on every gesture-tree updateOptions() call to abort stale outer calls after re-entrant updates. */
  #reconfigGen = 0;
  /** Monotonic stroke counter so historical deferred flushes cancel only older deferred rivals, not a new live gesture. */
  #strokeEpoch = 0;
  #lastTime = 0;
  #clockOffset = 0;
  #lastTrusted = true;
  /** Preserves an unlocked sequence successor across the idle gap after a discrete predecessor ends (e.g. tap -> pan). */
  #pendingStepUnlock = false;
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
    const prevWritingMode = this.#metrics.writingMode;
    this.#metrics = { ...this.#metrics, ...patch };
    let notified = false;
    for (const leaf of this.#leaves) {
      if (leaf.onMetricsChange) {
        leaf.onMetricsChange(this.#metrics);
        notified = true;
      }
    }
    if (notified && this.#metrics.writingMode !== prevWritingMode) {
      this.#syncPolicy(true);
    }
  }

  updateOptions(patch: GestureSessionUpdateOptions): void {
    if (this.#isStopped()) return;
    this.#applyCallbacks(patch);
    if (!patch.gestures) return;

    const reconfigGen = ++this.#reconfigGen;
    const nextPlan = compileGestureTree(patch.gestures);
    const preserve = this.#isSameTopology(nextPlan);
    if (preserve) {
      // Phase 1: push option updates to ALL slots before cancelling/flushing so disabling both peers
      // in exclusive(A, B) never flushes B before B receives enabled: false.
      for (let slot = 0; slot < this.#leaves.length; slot++) {
        if (this.#isStopped() || this.#reconfigGen !== reconfigGen) return;
        const existing = this.#leaves[slot] as Recognizer<unknown>;
        const incoming = nextPlan.leaves[slot] as Recognizer<unknown>;
        if (existing !== incoming) {
          existing.updateOptions?.(incoming.config as Readonly<Record<string, unknown>>);
        }
      }
      // Phase 2: cancel newly disabled slots (including queued ones), then flush remaining deferred slots
      let cancelledAny = false;
      for (let slot = 0; slot < this.#leaves.length; slot++) {
        if (this.#isStopped() || this.#reconfigGen !== reconfigGen) return;
        if (!this.#isSlotEnabled(slot) && (isPendingOrLive(this.#states[slot]) || this.#deferredQueues[slot])) {
          this.#cancelSlot(slot, 'reconfigured');
          if (this.#isStopped() || this.#reconfigGen !== reconfigGen) return;
          this.#states[slot] = 'idle';
          cancelledAny = true;
        }
      }
      if (cancelledAny && !this.#isStopped() && this.#reconfigGen === reconfigGen) {
        this.#flushDeferred();
      }
    } else {
      this.#stopAll('reconfigured');
    }

    if (!this.#isStopped() && this.#reconfigGen === reconfigGen) {
      this.#bindPlan(nextPlan, preserve);
    }
  }

  shouldInterceptWheel(frame: IndirectScrollFrame | IndirectPinchFrame): 'intercept' | 'passthrough' {
    if (this.#isStopped()) return 'passthrough';
    const allowDone = frame.phase === 'start' && !this.#hasLive();
    const wantsIntercept = this.#leaves.some(
      (recognizer, slot) =>
        this.#canRunSlot(slot, allowDone) &&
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

    if (frame.timeStamp >= this.#lastTime) {
      this.#lastTime = frame.timeStamp;
      this.#clockOffset = frame.timeStamp - this.#clock.now();
    }

    const frameTrusted = frame.isTrusted && (!isDirect || (allTrusted(frame.active) && allTrusted(frame.changed)));
    this.#lastTrusted = frameTrusted;

    if (isSemantic && frame.action === 'cancel') {
      this.#stopAll('platform-cancel');
      return true;
    }

    if (isDirect && phase !== 'hover') {
      this.#activeContacts = frame.active;
    }

    const contactCount = isDirect ? frame.active.length : 1;
    const freshDirect = isDirect && phase === 'down' && contactCount === frame.changed.length;
    if (freshDirect || (phase === 'start' && this.#activeContacts.length === 0)) {
      this.#strokeEpoch++;
      this.#pendingStepUnlock = false;
    }

    // Reset finished slots on a fresh stroke, or revive unlocked multi-touch recognizers on 1F -> 2F+ re-entry
    // (e.g. 2F pinch/rotate -> 1F pan -> 2F pinch/rotate without lifting all contacts).
    const resetAllDone = !this.#hasLive() && (!phase || freshDirect || phase === 'start');
    if (resetAllDone || (isDirect && phase === 'down')) {
      this.#resetEligibleDoneSlots(resetAllDone, contactCount);
    }

    const generation = this.#generation;
    const unlockedBefore = this.#unlocked.slice();
    const prevStates = isSemantic ? this.#states.slice() : null;
    const frameCancelReason = isDirect ? frame.cancelReason : undefined;
    const prevSemantic = this.#semanticDispatch;
    const prevCommitted = this.#frameCommitted;
    this.#semanticDispatch = isSemantic;
    this.#frameCommitted = false;

    try {
      this.#runReentrantSafe(() => {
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
          const result = recognizer.onFrame(frame, this.#contexts[slot] as RecognizerContext);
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
        }

        if (this.#generation !== generation) return;
        prevStates?.forEach((prev, slot) => {
          if (!isLive(prev) && isLive(this.#states[slot])) {
            this.#states[slot] = prev;
          }
        });
        if (isSemantic && this.#activeContacts.length === 0) {
          if (this.#activeTimers.size === 0 && !this.#states.some(isPendingOrLive)) {
            this.#resetAllSlots(true);
          }
        } else if (isEndPhase && this.#activeContacts.length === 0) {
          this.#maybeResetIdle();
        }
      });
      return this.#frameCommitted;
    } finally {
      this.#semanticDispatch = prevSemantic;
      this.#frameCommitted = prevCommitted;
    }
  }

  cancelAll(reason: CancelReason): void {
    this.#stopAll(reason);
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

  #runReentrantSafe(work: () => void): void {
    this.#dispatchDepth++;
    try {
      work();
    } finally {
      if (--this.#dispatchDepth === 0 && this.#pendingDispose && !this.#disposed) {
        this.#stopAll('disposed', true);
      }
    }
  }

  #stopAll(reason: CancelReason, finalizeDispose?: boolean): void {
    if (this.#disposed || (!finalizeDispose && this.#pendingDispose)) return;
    const generation = ++this.#generation;
    if (finalizeDispose) this.#disposed = true;

    for (let slot = 0; slot < this.#leaves.length; slot++) {
      if (this.#generation !== generation) return;
      if (isPendingOrLive(this.#states[slot])) {
        this.#cancelSlot(slot, reason);
        if (this.#generation !== generation) return;
      }
      if (finalizeDispose) {
        const recognizer = this.#leaves[slot] as Recognizer<unknown>;
        recognizer.reset();
        recognizer.onDispose?.();
        if (this.#generation !== generation) return;
      }
    }

    this.#clearTimers();
    this.#activeContacts = [];
    if (finalizeDispose) {
      this.#states = [];
      this.#callbacks = {};
      if (this.#ownsClock) this.#clock.dispose();
    } else {
      this.#resetAllSlots();
    }
  }

  #maybeResetIdle(): void {
    if (this.#activeTimers.size === 0 && !this.#hasLive()) {
      this.#resetAllSlots(true);
    }
  }

  // --- Graph, slot eligibility & policy helpers ---

  #minContactsOf(slot: number): number {
    return this.#leafMinContacts[slot] ?? 1;
  }

  #isSlotEnabled(slot: number): boolean {
    return this.#leaves[slot]?.config?.['enabled'] !== false;
  }

  #hasSequenceAncestor(node: number, target: number): boolean {
    for (const pred of this.#sequencePredecessors[node] as ReadonlySet<number>) {
      if (pred === target || this.#hasSequenceAncestor(pred, target)) return true;
    }
    return false;
  }

  #isCompeting(a: number, b: number): boolean {
    return (
      a !== b &&
      !(this.#simultaneousWith[a] as ReadonlySet<number>).has(b) &&
      !this.#hasSequenceAncestor(a, b) &&
      !this.#hasSequenceAncestor(b, a)
    );
  }

  #hasBlocker(slot: number, predicate: (state: RecognizerState | undefined) => boolean): boolean {
    for (const blockerSlot of this.#blockedBy[slot] as ReadonlySet<number>) {
      if (predicate(this.#states[blockerSlot])) return true;
    }
    return false;
  }

  #canRunSlot(slot: number, allowDone?: boolean): boolean {
    return (
      this.#isSlotEnabled(slot) &&
      Boolean(this.#unlocked[slot]) &&
      (Boolean(allowDone) || !isDone(this.#states[slot])) &&
      !this.#hasBlocker(slot, isWinning)
    );
  }

  #isPeerBlocked(
    slot: number,
    contactCount: number,
    matchPeer: (state: RecognizerState | undefined) => boolean,
  ): boolean {
    const minContacts = this.#minContactsOf(slot);
    return this.#states.some(
      (peerState, peerSlot) =>
        matchPeer(peerState) &&
        this.#isCompeting(slot, peerSlot) &&
        (minContacts < 2 ||
          contactCount < minContacts ||
          this.#minContactsOf(peerSlot) >= minContacts ||
          (this.#blockedBy[slot] as ReadonlySet<number>).has(peerSlot)),
    );
  }

  #isSameTopology(nextPlan: CompiledGesturePlan): boolean {
    return (
      nextPlan.leaves.length === this.#leaves.length &&
      sameAdjacency(this.#simultaneousWith, nextPlan.simultaneousWith) &&
      sameAdjacency(this.#blockedBy, nextPlan.blockedBy) &&
      sameAdjacency(this.#sequencePredecessors, nextPlan.sequencePredecessors) &&
      this.#leaves.every((existing, i) => {
        const incoming = nextPlan.leaves[i] as Recognizer<unknown>;
        const matchesIdentity =
          existing.id === incoming.id || (!existing.explicitId && !incoming.explicitId && existing.kind === incoming.kind);
        const supportsInPlaceUpdate = existing === incoming || Boolean(existing.updateOptions && incoming.config);
        return matchesIdentity && supportsInPlaceUpdate;
      })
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
        const timerId = this.#clock.schedule(delayMs, () => {
          this.#activeTimers.delete(timerId);
          const onTimer = this.#leaves[slot]?.onTimer;
          if (this.#isStopped() || this.#generation !== generation || !onTimer || !this.#canRunSlot(slot)) return;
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
        if (Number.isFinite(delayMs)) this.#activeTimers.set(timerId, slot);
        return timerId;
      },
      cancelTimer: (timerId) => this.#cancelTimer(timerId),
      yieldBoundary: (dx, dy) => this.#callbacks.onYieldBoundary?.(dx, dy, this.#lastTime, this.#lastTrusted) ?? false,
      requestCapture: (epoch) => this.#callbacks.onRequestCapture?.(epoch),
      projectLogical: (dx, dy) =>
        (this.#callbacks.projectLogical ?? projectLogicalAxes)(
          dx,
          dy,
          this.#metrics.writingMode,
          this.#metrics.direction,
        ),
      emit: (payload, isTrusted = true) => {
        if (!this.#isStopped() && this.#leaves[slot] === boundRecognizer && this.#isSlotEnabled(slot)) {
          this.#runReentrantSafe(() => this.#commit(slot, 'ended', payload, this.#currentTime(), isTrusted));
        }
      },
      syncPolicy: () => this.#syncPolicy(true),
    };
  }

  #resetAllSlots(resetRecognizers?: boolean): void {
    this.#states = this.#leaves.map((recognizer) => {
      if (resetRecognizers) recognizer.reset();
      return 'idle';
    });
    this.#untrusted = [];
    if (!resetRecognizers || !this.#pendingStepUnlock) {
      this.#unlocked = this.#sequencePredecessors.map((preds) => preds.size === 0);
      if (this.#hasUnlockedSuccessor) {
        this.#hasUnlockedSuccessor = false;
        this.#syncPolicy(true);
      }
    }
    this.#pendingStepUnlock = false;
    this.#deferredQueues = [];
  }

  #resetEligibleDoneSlots(resetAllDone: boolean, contactCount: number): void {
    for (let slot = 0; slot < this.#leaves.length; slot++) {
      if (!isDone(this.#states[slot])) {
        if (resetAllDone && this.#states[slot] === 'idle') this.#untrusted[slot] = false;
        continue;
      }
      const minContacts = this.#minContactsOf(slot);
      const canReenterMultiTouch =
        this.#unlocked[slot] &&
        minContacts > 1 &&
        contactCount >= minContacts &&
        !this.#isPeerBlocked(slot, contactCount, isLive);
      if (resetAllDone || canReenterMultiTouch) {
        (this.#leaves[slot] as Recognizer<unknown>).reset();
        this.#states[slot] = 'idle';
        this.#untrusted[slot] = false;
      }
    }
  }

  #bindPlan(plan: CompiledGesturePlan, preserveLeaves?: boolean): void {
    this.#simultaneousWith = plan.simultaneousWith;
    this.#blockedBy = plan.blockedBy;
    this.#sequencePredecessors = plan.sequencePredecessors;
    if (!preserveLeaves) {
      const prevLeaves = this.#leaves;
      this.#generation++;
      this.#leaves = plan.leaves;
      this.#contexts = this.#leaves.map((_, slot) => this.#makeContext(slot));
      this.#hasUnlockedSuccessor = false;
      this.#resetAllSlots();
      if (prevLeaves.length > 0) {
        const nextSet = new Set(plan.leaves);
        for (const oldLeaf of prevLeaves) {
          if (!nextSet.has(oldLeaf)) oldLeaf.onDispose?.();
        }
      }
    }
    for (const leaf of this.#leaves) {
      leaf.onMetricsChange?.(this.#metrics);
    }
    this.#syncPolicy();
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
        this.#pendingStepUnlock = true;
        for (const predSlot of this.#sequencePredecessors[successorSlot] as ReadonlySet<number>) {
          this.#unlocked[predSlot] = false;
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

  #commit(
    slot: number,
    state: GestureEmitState | 'cancelled',
    payload: unknown,
    timeStamp: number,
    isTrusted: boolean,
  ): void {
    const generation = this.#generation;
    const stillCurrent = () => this.#generation === generation && this.#states[slot] === state;
    this.#frameCommitted = true;
    this.#states[slot] = state;
    if (state === 'ended') this.#clearTimers(slot);

    const recognizer = this.#leaves[slot] as Recognizer<unknown>;
    this.#callbacks.onEmit?.({
      recognizerId: recognizer.id,
      kind: recognizer.kind,
      state,
      payload,
      timeStamp,
      isTrusted,
    } as GestureSnapshot);

    const handlers = this.#invokeHandlers && stillCurrent() ? recognizer.handlers : undefined;
    if (handlers) {
      if (state !== 'cancelled') handlers.onSync?.(payload, state);
      if (stillCurrent()) {
        if (isLive(state)) {
          if (state === 'began') handlers.onStart?.(payload);
          const onChange = handlers.onChange;
          if (
            stillCurrent() &&
            onChange &&
            (state === 'began' ||
              this.#semanticDispatch ||
              !this.#callbacks.deferChange?.(recognizer.id, payload, onChange))
          ) {
            onChange(payload);
          }
        } else if (state === 'ended') {
          handlers.onEnd?.(payload);
          if (this.#generation === generation) handlers.onRecognize?.(payload);
        } else {
          handlers.onCancel?.(payload as { readonly reason: CancelReason });
        }
      }
    }

    if (this.#generation === generation && (state === 'began' || state === 'ended')) {
      this.#unlockSuccessors(slot, timeStamp, state === 'ended');
    }
  }

  #cancelSlot(slot: number, reason: CancelReason): void {
    const previousState = this.#states[slot];
    this.#states[slot] = 'cancelled';
    this.#deferredQueues[slot] = undefined;
    this.#clearTimers(slot);
    (this.#leaves[slot] as Recognizer<unknown>).onCancel(reason, this.#contexts[slot] as RecognizerContext);
    if (isLive(previousState)) {
      this.#commit(slot, 'cancelled', { reason }, this.#currentTime(), !this.#untrusted[slot]);
    }
  }

  #claimWinner(winnerSlot: number, historical?: boolean): void {
    const generation = this.#generation;
    const winnerMinContacts = this.#minContactsOf(winnerSlot);
    for (let peerSlot = 0; peerSlot < this.#leaves.length; peerSlot++) {
      if (this.#generation !== generation) return;
      if (!this.#isCompeting(winnerSlot, peerSlot)) continue;
      const peerState = this.#states[peerSlot];
      const shouldCancel = historical
        ? Boolean(this.#deferredQueues[peerSlot]) && (this.#deferredEpoch[peerSlot] as number) < this.#strokeEpoch
        : isPendingOrLive(peerState) || Boolean(this.#deferredQueues[peerSlot]);
      if (shouldCancel) {
        const reason: CancelReason =
          winnerMinContacts >= 2 && this.#minContactsOf(peerSlot) === 1 ? 'escalated' : 'arbitration-denied';
        this.#cancelSlot(peerSlot, reason);
      }
    }
  }

  #flushDeferred(): void {
    const generation = this.#generation;
    for (let slot = 0; slot < this.#deferredQueues.length; slot++) {
      if (this.#generation !== generation) return;
      const queue = this.#deferredQueues[slot];
      if (!queue || this.#hasBlocker(slot, isPossible)) continue;
      this.#deferredQueues[slot] = undefined;

      if (!this.#isSlotEnabled(slot) || this.#hasBlocker(slot, isWinning)) {
        this.#cancelSlot(slot, this.#isSlotEnabled(slot) ? 'arbitration-denied' : 'reconfigured');
      } else {
        const historicalEnd = (this.#deferredEpoch[slot] as number) < this.#strokeEpoch && hasEnded(queue);
        this.#claimWinner(slot, historicalEnd);
        for (let i = 0; i < queue.length; i++) {
          const event = queue[i] as QueuedEvent;
          if (this.#generation !== generation || !this.#isSlotEnabled(slot)) return;
          if (i > 0 && !isLive(this.#states[slot])) break;
          this.#commit(slot, ...event);
          if (event[0] === 'ended' && this.#generation === generation) {
            (this.#leaves[slot] as Recognizer<unknown>).reset();
            if (historicalEnd) this.#states[slot] = 'idle';
          }
        }
      }
    }
  }

  #applyResult(
    slot: number,
    result: RecognizerResult<unknown>,
    timeStamp: number,
    isTrusted: boolean,
    frameCancelReason?: CancelReason,
  ): void {
    const nextState = result.state;
    if (nextState === 'unchanged') return;

    const generation = this.#generation;
    const prevState = this.#states[slot];

    if (isWinning(nextState)) {
      const payload = (result as { readonly payload: unknown }).payload;
      if (this.#hasBlocker(slot, isWinning)) {
        this.#cancelSlot(slot, 'arbitration-denied');
        return;
      }

      const queued = this.#deferredQueues[slot];
      const event: QueuedEvent = [nextState, payload, timeStamp, isTrusted];
      if (queued) queued.push(event);

      if (!isLive(prevState) && this.#hasBlocker(slot, isPossible)) {
        this.#states[slot] = 'possible';
        if (!queued && nextState !== 'changed') {
          this.#deferredQueues[slot] = [event];
          this.#deferredEpoch[slot] = this.#strokeEpoch;
        }
        return;
      }

      this.#deferredQueues[slot] = undefined;
      if (!isLive(prevState) && (queued || nextState !== 'changed')) {
        this.#claimWinner(slot);
      }
      const items = queued ?? [event];
      for (let i = 0; i < items.length; i++) {
        const item = items[i] as QueuedEvent;
        if (this.#generation !== generation || !this.#isSlotEnabled(slot)) return;
        if (i > 0 && !isLive(this.#states[slot])) break;
        this.#commit(slot, ...item);
      }
      return;
    }

    this.#states[slot] = nextState;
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
    }
  }
}
