import type {
  ActivationSeed,
  ContactEpoch,
  DirectContact,
  DirectContactFrame,
  GestureCombinatorNode,
  GestureNode,
  InputFrame,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  RecognizerState,
  TimerId,
} from '@gestures/core';
import { mapGestureTree } from '@gestures/core/algebra';

export interface PalmGuardOptions {
  readonly penCooldownMs?: number;
  readonly maxTouchDiameterPx?: number;
  /** When true, rejects all single-touch strokes (Pen-Only Draw Mode). */
  readonly penOnly?: boolean;
  /** When true, permits 2+ finger non-oversized touch contacts (e.g. pinch/pan) during pen cooldown or penOnly mode. */
  readonly allowMultiTouchDuringCooldown?: boolean;
}

export interface WithPalmGuardOptions extends PalmGuardOptions {
  /**
   * Optional 30-50ms temporal deferral buffer for single-touch strokes to atomically absorb resting-palm pointercancels.
   * Continuous strokes that both begin and lift (or cancel) entirely within `touchDeferralMs` are discarded without
   * firing `onStart`, whereas discrete recognizers (`tap`, `swipe`) still recognize when replayed on lift.
   */
  readonly touchDeferralMs?: number;
}

interface PenActivityState {
  lastPenTime: number;
  penActive: boolean;
}

const MAX_DEFERRED_FRAMES = 256;

/** Rejects palm touches during active stylus use (+cooldown), pen-only mode, and >90px contact area with epoch latching. */
export class PalmGuard {
  #cooldown = 300;
  #maxDiam = 90;
  #penOnly = false;
  #allowMultiTouch = false;
  readonly #pen: PenActivityState;
  readonly #isSharedPen: boolean;
  #rejectedEpochs = new Set<ContactEpoch>();
  #softRejectedEpochs = new Set<ContactEpoch>();
  #rescuedEpochs = new Set<ContactEpoch>();

  constructor(options: PalmGuardOptions = {}, sharedPen?: PenActivityState) {
    this.#pen = sharedPen ?? { lastPenTime: -Infinity, penActive: false };
    this.#isSharedPen = sharedPen !== undefined;
    this.updateOptions(options);
  }

  updateOptions(options: PalmGuardOptions = {}): void {
    this.#cooldown = options.penCooldownMs ?? 300;
    this.#maxDiam = options.maxTouchDiameterPx ?? 90;
    this.#penOnly = Boolean(options.penOnly);
    this.#allowMultiTouch = Boolean(options.allowMultiTouchDuringCooldown);
  }

  /** Latches a touch epoch as rejected so subsequent move/up/cancel frames cannot leak through. */
  rejectEpoch(epoch: ContactEpoch): void {
    this.#rejectedEpochs.add(epoch);
    this.#rescuedEpochs.delete(epoch);
  }

  #isOversized(contact: DirectContact): boolean {
    const diam = Math.max(contact.width, contact.height);
    // W3C default unknown contact geometry reports 1x1 — never treat 1x1 as palm
    return diam > 1 && diam > this.#maxDiam;
  }

  /** Counts non-oversized, non-rejected touch contacts eligible for allowMultiTouchDuringCooldown. */
  countValidTouches(contacts: readonly DirectContact[], extra?: readonly DirectContact[]): number {
    if (!this.#allowMultiTouch) return 0;
    const isValidTouch = (c: DirectContact) =>
      c.deviceKind === 'touch' && !this.#rejectedEpochs.has(c.epoch) && !this.#isOversized(c);
    let count = 0;
    for (const c of contacts) {
      if (isValidTouch(c)) count++;
    }
    if (extra) {
      for (const c of extra) {
        if (isValidTouch(c) && !contacts.some((a) => a.epoch === c.epoch)) count++;
      }
    }
    return count;
  }

  isPalm(contact: DirectContact, now: number, validTouchCount = 0): boolean {
    if (contact.deviceKind !== 'touch') return false;
    if (this.#rejectedEpochs.has(contact.epoch)) return true;
    if (this.#isOversized(contact)) return true;
    if (this.#pen.penActive) return true;
    if (this.#allowMultiTouch && (validTouchCount >= 2 || this.#rescuedEpochs.has(contact.epoch))) return false;
    return this.#softRejectedEpochs.has(contact.epoch) || this.#penOnly || now - this.#pen.lastPenTime <= this.#cooldown;
  }

  #keepNonPalm(contacts: readonly DirectContact[], timeStamp: number, validTouchCount: number): readonly DirectContact[] {
    let kept: DirectContact[] | null = null;
    for (let i = 0; i < contacts.length; i++) {
      const c = contacts[i] as DirectContact;
      if (this.isPalm(c, timeStamp, validTouchCount)) {
        // Lazily allocate only once an actual palm is encountered (no-palm fast path stays zero-alloc)
        if (kept === null) kept = contacts.slice(0, i);
        // Oversized contacts and touches landing during active pen use are palms for life.
        // Cooldown / pen-only rejections while the pen is lifted are soft-latched so a single finger can't leak
        // through once cooldown expires, yet a 2nd finger joining it can still rescue both into multi-touch.
        if (!this.#allowMultiTouch || this.#isOversized(c) || this.#pen.penActive) {
          this.#rejectedEpochs.add(c.epoch);
          this.#rescuedEpochs.delete(c.epoch);
        } else {
          this.#softRejectedEpochs.add(c.epoch);
        }
      } else {
        if (this.#allowMultiTouch && validTouchCount >= 2 && !this.#pen.penActive && c.deviceKind === 'touch') {
          this.#rescuedEpochs.add(c.epoch);
          this.#softRejectedEpochs.delete(c.epoch);
        }
        if (kept !== null) kept.push(c);
      }
    }
    return kept ?? contacts;
  }

  #dropEndedEpochs(changed: readonly DirectContact[]): void {
    for (let i = 0; i < changed.length; i++) {
      const epoch = (changed[i] as DirectContact).epoch;
      this.#rejectedEpochs.delete(epoch);
      this.#softRejectedEpochs.delete(epoch);
      this.#rescuedEpochs.delete(epoch);
    }
  }

  filterFrame(frame: DirectContactFrame): DirectContactFrame | null {
    const hasPenActive = frame.active.some((c) => c.deviceKind === 'pen');
    const hasPenChanged = frame.changed.some((c) => c.deviceKind === 'pen');
    if (hasPenActive || hasPenChanged) {
      this.#pen.lastPenTime = Math.max(this.#pen.lastPenTime, frame.timeStamp);
    }
    if (frame.phase !== 'hover') this.#pen.penActive = hasPenActive;

    const isEnd = frame.phase === 'up' || frame.phase === 'cancel';
    const validTouchCount = this.countValidTouches(frame.active, isEnd ? frame.changed : undefined);
    const active = this.#keepNonPalm(frame.active, frame.timeStamp, validTouchCount);
    const changed = this.#keepNonPalm(frame.changed, frame.timeStamp, validTouchCount);

    if (frame.changed.length > 0 && changed.length === 0) {
      if (isEnd) this.#dropEndedEpochs(frame.changed);
      return null;
    }
    if (active === frame.active && changed === frame.changed) {
      if (isEnd) this.#dropEndedEpochs(frame.changed);
      return frame;
    }

    const result: DirectContactFrame = {
      ...frame,
      active,
      changed,
      coalesced: frame.coalesced.filter((c) => !this.isPalm(c, frame.timeStamp, validTouchCount)),
      predicted: frame.predicted.filter((c) => !this.isPalm(c, frame.timeStamp, validTouchCount)),
    };
    if (isEnd) this.#dropEndedEpochs(frame.changed);
    return result;
  }

  /** Clears per-leaf rejected epochs; clears active-pen flag only when unshared or explicitly forced on session-wide cancel. */
  resetActive(forceClearSharedPen = false): void {
    if (!this.#isSharedPen || forceClearSharedPen) this.#pen.penActive = false;
    this.#rejectedEpochs.clear();
    this.#softRejectedEpochs.clear();
    this.#rescuedEpochs.clear();
  }

  reset(): void {
    this.#pen.penActive = false;
    this.#pen.lastPenTime = -Infinity;
    this.#rejectedEpochs.clear();
    this.#softRejectedEpochs.clear();
    this.#rescuedEpochs.clear();
  }
}

interface WrappedPalmGuardConfig {
  readonly innerConfig?: Readonly<Record<string, unknown>> | undefined;
  readonly palmGuard: WithPalmGuardOptions;
}

/** Wraps any Recognizer or combinator subtree (`simultaneous`, `sequence`, `exclusive`, `race`) with a PalmGuard filter. */
export function withPalmGuard<TPayload>(
  inner: Recognizer<TPayload>,
  options?: WithPalmGuardOptions,
): Recognizer<TPayload>;
export function withPalmGuard<TNode extends GestureCombinatorNode>(
  inner: TNode,
  options?: WithPalmGuardOptions,
): TNode;
export function withPalmGuard(
  inner: GestureNode,
  options?: WithPalmGuardOptions,
): GestureNode;
export function withPalmGuard(
  inner: GestureNode,
  options: WithPalmGuardOptions = {},
): GestureNode {
  const sharedPen: PenActivityState = { lastPenTime: -Infinity, penActive: false };
  return mapGestureTree(inner, (leaf) => wrapPalmGuardLeaf(leaf, options, sharedPen));
}

function wrapPalmGuardLeaf<TPayload>(
  inner: Recognizer<TPayload>,
  options: WithPalmGuardOptions = {},
  sharedPen?: PenActivityState,
): Recognizer<TPayload> {
  const guard = new PalmGuard(options, sharedPen);
  let guardOpts: WithPalmGuardOptions = { ...options };
  let deferralMs = Math.max(0, guardOpts.touchDeferralMs ?? 0);
  let innerState: RecognizerState = 'idle';
  let deferTimer: TimerId | undefined;
  let buffered: DirectContactFrame[] = [];
  let deferredInnerTimers: Array<{ readonly tid: TimerId; readonly now: number }> = [];
  let lastCtx: RecognizerContext | null = null;
  const passedEpochs = new Set<number>();

  const isLive = (s: RecognizerState) => s === 'began' || s === 'changed';

  const track = (res: RecognizerResult<TPayload>): RecognizerResult<TPayload> => {
    if (res.state !== 'unchanged') innerState = res.state;
    return res;
  };

  const recordForwarded = (f: DirectContactFrame) => {
    for (const c of f.active) passedEpochs.add(c.epoch);
    if (f.phase === 'up' || f.phase === 'cancel') {
      for (const c of f.changed) passedEpochs.delete(c.epoch);
    }
  };

  const clearDefer = (ctx?: RecognizerContext) => {
    const cancelCtx = ctx ?? lastCtx;
    if (cancelCtx && deferTimer !== undefined) cancelCtx.cancelTimer(deferTimer);
    deferTimer = undefined;
    buffered = [];
  };

  const drainDeferredTimers = (ctx: RecognizerContext, fallback: RecognizerResult<TPayload>): RecognizerResult<TPayload> => {
    const timers = deferredInnerTimers;
    deferredInnerTimers = [];
    if (!timers.length || !inner.onTimer) return fallback;
    let res = fallback;
    for (const entry of timers) {
      if (innerState !== 'possible' && !isLive(innerState)) break;
      res = track(inner.onTimer(entry.tid, entry.now, ctx));
    }
    return res;
  };

  const mergeBufferedPayload = (prev: TPayload | undefined, next: TPayload): TPayload => {
    if (!prev || !next || typeof prev !== 'object' || typeof next !== 'object') return next;
    const p = prev as Record<string, unknown>;
    const n = next as Record<string, unknown>;
    const out: Record<string, unknown> = { ...n };
    for (const k of ['deltaX', 'deltaY', 'deltaRotationRad']) {
      if (typeof p[k] === 'number' && typeof n[k] === 'number') out[k] = p[k] + n[k];
    }
    if (typeof p['deltaScale'] === 'number' && typeof n['deltaScale'] === 'number') {
      out['deltaScale'] = p['deltaScale'] * n['deltaScale'];
    }
    const pl = p['logical'] as Record<string, unknown> | undefined;
    const nl = n['logical'] as Record<string, unknown> | undefined;
    if (pl && nl) {
      const l: Record<string, unknown> = { ...nl };
      for (const k of ['inlineHandle', 'blockHandle', 'inlineAdvance', 'blockAdvance']) {
        if (typeof pl[k] === 'number' && typeof nl[k] === 'number') l[k] = pl[k] + nl[k];
      }
      out['logical'] = l;
    }
    return out as TPayload;
  };

  const flushBuffered = (ctx: RecognizerContext, extra?: DirectContactFrame): RecognizerResult<TPayload> => {
    const queue = extra ? [...buffered, extra] : buffered.slice();
    const pendingTimers = deferredInnerTimers;
    deferredInnerTimers = [];
    clearDefer(ctx);
    let sawBegan = false;
    let mergedPayload: TPayload | undefined;
    let last: RecognizerResult<TPayload> = { state: 'idle' };
    for (const f of queue) {
      recordForwarded(f);
      last = track(inner.onFrame(f, ctx));
      if (last.state === 'began') {
        sawBegan = true;
        mergedPayload = last.payload;
      } else if (last.state === 'changed' && sawBegan) {
        mergedPayload = mergeBufferedPayload(mergedPayload, last.payload);
      }
      if (last.state === 'failed' || last.state === 'cancelled') return last;
    }
    // Only replay deferred inner timers if inner did not already consume/cancel them during buffered replay
    if (pendingTimers.length > 0 && inner.onTimer && (innerState === 'possible' || isLive(innerState)) && !sawBegan && last.state !== 'ended') {
      for (const entry of pendingTimers) {
        if (innerState !== 'possible' && !isLive(innerState)) break;
        const timerRes = track(inner.onTimer(entry.tid, entry.now, ctx));
        if (timerRes.state !== 'possible' && timerRes.state !== 'unchanged') last = timerRes;
      }
    }
    if (sawBegan && (last.state === 'changed' || last.state === 'unchanged') && mergedPayload !== undefined) {
      return track({ state: 'began', payload: mergedPayload });
    }
    if (sawBegan && last.state === 'ended') {
      inner.reset();
      innerState = 'idle';
      return { state: 'failed' };
    }
    return last;
  };

  const holdCurrentState = (): RecognizerResult<TPayload> => ({
    state: isLive(innerState) ? 'unchanged' : innerState === 'possible' || buffered.length > 0 ? 'possible' : 'idle',
  });

  const makeCancelFrame = (
    frame: DirectContactFrame,
    active: readonly DirectContact[],
    changed: readonly DirectContact[],
  ): DirectContactFrame => ({
    ...frame,
    phase: 'cancel',
    cancelReason: 'platform-cancel',
    active,
    changed,
    coalesced: changed,
  });

  const clearInternalState = (ctx?: RecognizerContext, forceClearSharedPen = false) => {
    clearDefer(ctx);
    deferredInnerTimers = [];
    passedEpochs.clear();
    innerState = 'idle';
    guard.resetActive(forceClearSharedPen);
    lastCtx = null;
  };

  const handleFilteredNull = (
    frame: DirectContactFrame,
    ctx: RecognizerContext,
    preemptTimerRes?: RecognizerResult<TPayload>,
  ): RecognizerResult<TPayload> => {
    const validCount = guard.countValidTouches(frame.active);
    const survivors = frame.active.filter((c) => !guard.isPalm(c, frame.timeStamp, validCount));
    if (survivors.length > 0) {
      const rejectedPassed = frame.changed.filter((c) => passedEpochs.has(c.epoch));
      if (rejectedPassed.length === 0) return preemptTimerRes ?? holdCurrentState();
      const survivingPassed = survivors.filter((c) => passedEpochs.has(c.epoch));
      if (survivingPassed.length > 0) {
        for (const c of rejectedPassed) passedEpochs.delete(c.epoch);
        if (!isLive(innerState) && innerState !== 'possible') return preemptTimerRes ?? holdCurrentState();
        const cancelRes = track(inner.onFrame(makeCancelFrame(frame, survivingPassed, rejectedPassed), ctx));
        if (cancelRes.state === 'cancelled' || cancelRes.state === 'failed') passedEpochs.clear();
        return cancelRes;
      }
    }

    const touchedKnown =
      frame.changed.some((c) => passedEpochs.has(c.epoch)) || frame.active.some((c) => passedEpochs.has(c.epoch));
    const touchedBuffered =
      buffered.length > 0 &&
      buffered.some((bf) =>
        bf.active.some(
          (c) => frame.changed.some((ch) => ch.epoch === c.epoch) || frame.active.some((ac) => ac.epoch === c.epoch),
        ),
      );
    if (buffered.length > 0 && (touchedBuffered || touchedKnown || frame.phase === 'cancel' || frame.active.length === 0)) {
      clearDefer(ctx);
      if (touchedKnown) passedEpochs.clear();
      const fallback: RecognizerResult<TPayload> =
        touchedKnown || (touchedBuffered && innerState === 'idle') ? { state: 'failed' } : holdCurrentState();
      return drainDeferredTimers(ctx, fallback);
    }
    if (isLive(innerState) && touchedKnown) {
      innerState = 'idle';
      passedEpochs.clear();
      inner.onCancel('platform-cancel', ctx);
      return { state: 'cancelled', cancelReason: 'platform-cancel' };
    }
    if (innerState === 'possible' && touchedKnown) {
      innerState = 'idle';
      passedEpochs.clear();
      inner.onCancel('platform-cancel', ctx);
      return { state: 'failed' };
    }
    return preemptTimerRes ?? holdCurrentState();
  };

  // Detect previously forwarded contacts stripped out of a non-null filtered frame (e.g. pen landing during an
  // active touch gesture, or a 2nd finger flattening into a palm in a batched multi-finger move).
  const handleStrippedPassed = (
    frame: DirectContactFrame,
    filtered: DirectContactFrame,
    ctx: RecognizerContext,
  ): RecognizerResult<TPayload> | null => {
    if (filtered === frame || passedEpochs.size === 0) return null;
    const strippedPassed = frame.active.filter(
      (c) => passedEpochs.has(c.epoch) && !filtered.active.some((f) => f.epoch === c.epoch),
    );
    if (strippedPassed.length === 0) return null;
    for (const c of strippedPassed) passedEpochs.delete(c.epoch);
    if (!isLive(innerState) && innerState !== 'possible') return null;

    const survivingPassed = filtered.active.filter((c) => passedEpochs.has(c.epoch));
    if (survivingPassed.length === 0) {
      const wasLive = isLive(innerState);
      innerState = 'idle';
      passedEpochs.clear();
      inner.onCancel('platform-cancel', ctx);
      return wasLive ? { state: 'cancelled', cancelReason: 'platform-cancel' } : null;
    }
    const cancelRes = track(inner.onFrame(makeCancelFrame(frame, survivingPassed, strippedPassed), ctx));
    if (cancelRes.state === 'cancelled' || cancelRes.state === 'failed') {
      passedEpochs.clear();
      return cancelRes;
    }
    return null;
  };

  const handleDeferral = (
    filtered: DirectContactFrame,
    ctx: RecognizerContext,
  ): RecognizerResult<TPayload> | null => {
    if (buffered.length > 0) {
      if (filtered.phase === 'hover') return { state: 'possible' };
      if (filtered.phase === 'cancel') {
        clearDefer(ctx);
        return drainDeferredTimers(
          ctx,
          innerState === 'idle' && filtered.active.length === 0 ? { state: 'failed' } : holdCurrentState(),
        );
      }
      if (deferralMs === 0 || filtered.phase === 'up' || filtered.active.length >= 2 || buffered.length >= MAX_DEFERRED_FRAMES) {
        return flushBuffered(ctx, filtered);
      }
      buffered.push(filtered);
      return { state: 'possible' };
    }
    if (
      deferralMs > 0 &&
      filtered.phase === 'down' &&
      filtered.active.length === 1 &&
      filtered.active[0]?.deviceKind === 'touch' &&
      !isLive(innerState)
    ) {
      buffered.push(filtered);
      deferTimer = ctx.scheduleTimer(deferralMs);
      return { state: 'possible' };
    }
    return null;
  };

  const preemptBufferedTouchesForPen = (
    frame: DirectContactFrame,
    ctx: RecognizerContext,
  ): RecognizerResult<TPayload> | undefined => {
    if (buffered.length === 0) return undefined;
    const hasPen = frame.active.some((c) => c.deviceKind === 'pen') || frame.changed.some((c) => c.deviceKind === 'pen');
    if (!hasPen) return undefined;

    for (const bf of buffered) {
      for (const c of bf.active) {
        if (c.deviceKind === 'touch') guard.rejectEpoch(c.epoch);
      }
    }
    clearDefer(ctx);
    const timerRes = drainDeferredTimers(ctx, holdCurrentState());
    return timerRes.state === 'failed' ||
      timerRes.state === 'cancelled' ||
      timerRes.state === 'began' ||
      timerRes.state === 'ended'
      ? timerRes
      : undefined;
  };

  let lastInnerConfig: Readonly<Record<string, unknown>> | undefined;
  let cachedConfig: Readonly<Record<string, unknown>> | undefined;
  const buildConfig = (): Readonly<Record<string, unknown>> => {
    lastInnerConfig = inner.config;
    cachedConfig = {
      ...(lastInnerConfig && 'enabled' in lastInnerConfig ? { enabled: lastInnerConfig['enabled'] } : {}),
      innerConfig: lastInnerConfig,
      palmGuard: guardOpts,
    } as unknown as Readonly<Record<string, unknown>>;
    return cachedConfig;
  };

  const wrapped: Recognizer<TPayload> = {
    ...inner,
    kind: `palm-guard:${inner.kind}`,
    get policy() {
      return { ...inner.policy, requireHoverFrames: true };
    },
    get handlers() {
      return inner.handlers ?? {};
    },
    get config() {
      return cachedConfig && inner.config === lastInnerConfig ? cachedConfig : buildConfig();
    },
    updateOptions(next) {
      const wrappedNext = next as unknown as WrappedPalmGuardConfig;
      if (wrappedNext && 'palmGuard' in wrappedNext) {
        guardOpts = { ...wrappedNext.palmGuard };
        deferralMs = Math.max(0, guardOpts.touchDeferralMs ?? 0);
        guard.updateOptions(guardOpts);
        if (wrappedNext.innerConfig !== undefined) inner.updateOptions?.(wrappedNext.innerConfig);
        cachedConfig = undefined;
        if (deferralMs === 0 && buffered.length > 0 && lastCtx && deferTimer !== undefined) {
          lastCtx.cancelTimer(deferTimer);
          deferTimer = lastCtx.scheduleTimer(0);
        }
      } else {
        inner.updateOptions?.(next);
      }
    },
    ...(inner.onActivate
      ? {
          onActivate(seed: ActivationSeed, ctx) {
            lastCtx = ctx;
            const validCount = guard.countValidTouches(seed.activeContacts);
            const activeContacts = seed.activeContacts.filter((c) => !guard.isPalm(c, seed.timeStamp, validCount));
            for (const c of activeContacts) passedEpochs.add(c.epoch);
            if (activeContacts.length >= (inner.policy.minContacts ?? 1) && innerState === 'idle') {
              innerState = 'possible';
            }
            inner.onActivate?.({ ...seed, activeContacts }, ctx);
          },
        }
      : {}),
    ...(inner.onMetricsChange
      ? {
          onMetricsChange(metrics) {
            inner.onMetricsChange?.(metrics);
          },
        }
      : {}),
    ...(inner.shouldInterceptWheel
      ? {
          shouldInterceptWheel(frame, ctx) {
            return inner.shouldInterceptWheel ? inner.shouldInterceptWheel(frame, ctx) : 'passthrough';
          },
        }
      : {}),
    onFrame(frame: InputFrame, ctx) {
      if (frame.kind === 'direct') {
        if (frame.phase !== 'hover') lastCtx = ctx;
        const preemptTimerRes = preemptBufferedTouchesForPen(frame, ctx);

        const filtered = guard.filterFrame(frame);
        if (!filtered) return handleFilteredNull(frame, ctx, preemptTimerRes);
        if (
          preemptTimerRes &&
          (preemptTimerRes.state === 'began' ||
            preemptTimerRes.state === 'ended' ||
            preemptTimerRes.state === 'cancelled')
        ) {
          return preemptTimerRes;
        }

        const strippedRes = handleStrippedPassed(frame, filtered, ctx);
        if (strippedRes) return strippedRes;

        const deferRes = handleDeferral(filtered, ctx);
        if (deferRes) return deferRes;

        recordForwarded(filtered);
        const res = track(inner.onFrame(filtered, ctx));
        if (preemptTimerRes && res.state === 'idle') return preemptTimerRes;
        return res;
      }

      // While a single-touch deferral buffer is pending (`buffered.length > 0`), `inner` has not received `down` yet.
      // Keep reporting `'possible'` if `inner` stays idle/possible/unchanged on interleaved indirect/semantic frames
      // so `race()`/`exclusive()` siblings still preempt `deferTimer` without dropping buffered tap #2; only cancel
      // `deferTimer` when `inner` actually acts (began/changed/ended/failed/cancelled).
      const res = track(inner.onFrame(frame, ctx));
      if (buffered.length > 0) {
        if (res.state === 'idle' || res.state === 'possible' || res.state === 'unchanged') {
          return { state: 'possible' };
        }
        clearDefer(ctx);
        deferredInnerTimers = [];
      }
      return res;
    },
    onTimer(tid: TimerId, now: number, ctx: RecognizerContext): RecognizerResult<TPayload> {
      lastCtx = ctx;
      if (tid === deferTimer) {
        return buffered.length > 0 ? flushBuffered(ctx) : holdCurrentState();
      }
      // Defer inner timer expiry (e.g. double-tap ITI) while a touch down is buffered so Tap #2 landing inside
      // the final touchDeferralMs window is evaluated at its true down timestamp once deferral resolves.
      if (buffered.length > 0) {
        deferredInnerTimers.push({ tid, now });
        return { state: 'possible' };
      }
      return inner.onTimer ? track(inner.onTimer(tid, now, ctx)) : holdCurrentState();
    },
    onCancel(reason, ctx) {
      lastCtx = ctx;
      // Only session-wide cancels (blur/disposed/platform-cancel/yielded) clear shared penActive;
      // sibling arbitration/escalation/reconfigure cancels leave sharedPen.penActive driven by live frames.
      const isSessionCancel =
        reason !== 'arbitration-denied' && reason !== 'escalated' && reason !== 'reconfigured';
      clearInternalState(ctx, isSessionCancel);
      inner.onCancel(reason, ctx);
    },
    reset() {
      clearInternalState();
      inner.reset();
    },
    onDispose() {
      clearInternalState();
      inner.onDispose?.();
    },
  };
  return wrapped;
}
