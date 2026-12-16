import type {
  ActivationSeed,
  ContactEpoch,
  DirectContact,
  DirectContactFrame,
  InputFrame,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  RecognizerState,
  TimerId,
} from '@gestures/core';

export interface PalmGuardOptions {
  readonly penCooldownMs?: number;
  readonly maxTouchDiameterPx?: number;
  /** Optional 30-50ms temporal deferral buffer for single-touch strokes to atomically absorb resting-palm pointercancels (W116). */
  readonly touchDeferralMs?: number;
  /** When true, rejects all single-touch strokes (Pen-Only Draw Mode). */
  readonly penOnly?: boolean;
  /** When true, permits 2+ finger non-oversized touch contacts (e.g. pinch/pan) during pen cooldown or penOnly mode. */
  readonly allowMultiTouchDuringCooldown?: boolean;
}

/** Rejects palm touches during active stylus use (+cooldown), pen-only mode, and >45px contact area with epoch latching. */
export class PalmGuard {
  #cooldown: number;
  #maxDiam: number;
  #penOnly: boolean;
  #allowMultiTouch: boolean;
  #lastPenTime = -Infinity;
  #penActive = false;
  #rejectedEpochs = new Set<ContactEpoch>();

  constructor(options: PalmGuardOptions = {}) {
    this.#cooldown = options.penCooldownMs ?? 300;
    this.#maxDiam = options.maxTouchDiameterPx ?? 45;
    this.#penOnly = Boolean(options.penOnly);
    this.#allowMultiTouch = Boolean(options.allowMultiTouchDuringCooldown);
  }

  /** Latches a touch epoch as rejected so subsequent move/up/cancel frames cannot leak through. */
  rejectEpoch(epoch: ContactEpoch): void {
    this.#rejectedEpochs.add(epoch);
  }

  isPalm(contact: DirectContact, now: number, validTouchCount = 0): boolean {
    if (contact.deviceKind !== 'touch') return false;
    if (this.#rejectedEpochs.has(contact.epoch)) return true;
    const diam = Math.max(contact.width, contact.height);
    // W3C default unknown contact geometry reports 1x1 — never treat 1x1 as palm!
    if (diam > 1 && diam > this.#maxDiam) return true;
    if (this.#allowMultiTouch && validTouchCount >= 2 && !this.#penActive) return false;
    return this.#penOnly || this.#penActive || now - this.#lastPenTime <= this.#cooldown;
  }

  filterFrame(frame: DirectContactFrame): DirectContactFrame | null {
    const hasPenActive = frame.active.some((c) => c.deviceKind === 'pen');
    const hasPenChanged = frame.changed.some((c) => c.deviceKind === 'pen');
    if (hasPenActive || hasPenChanged) this.#lastPenTime = frame.timeStamp;
    // Always sync #penActive on non-hover frames so dropped pen cancels never leave #penActive stuck true
    if (frame.phase !== 'hover') this.#penActive = hasPenActive;

    let validTouchCount = 0;
    if (this.#allowMultiTouch) {
      for (const c of frame.active) {
        if (c.deviceKind === 'touch' && !this.#rejectedEpochs.has(c.epoch)) {
          const diam = Math.max(c.width, c.height);
          if (!(diam > 1 && diam > this.#maxDiam)) validTouchCount++;
        }
      }
    }

    const active: DirectContact[] = [];
    for (const c of frame.active) {
      if (this.isPalm(c, frame.timeStamp, validTouchCount)) {
        this.#rejectedEpochs.add(c.epoch);
      } else {
        active.push(c);
      }
    }
    const changed: DirectContact[] = [];
    for (const c of frame.changed) {
      if (this.isPalm(c, frame.timeStamp, validTouchCount)) {
        this.#rejectedEpochs.add(c.epoch);
      } else {
        changed.push(c);
      }
    }

    // Release latched epochs once their terminal frame has been filtered
    if (frame.phase === 'up' || frame.phase === 'cancel') {
      for (const c of frame.changed) this.#rejectedEpochs.delete(c.epoch);
    }

    // Drop the frame whenever every changed contact was filtered out as a palm
    if (frame.changed.length > 0 && changed.length === 0) return null;
    if (active.length === frame.active.length && changed.length === frame.changed.length) return frame;

    return {
      ...frame,
      active,
      changed,
      coalesced: frame.coalesced.filter((c) => !this.isPalm(c, frame.timeStamp, validTouchCount)),
      predicted: frame.predicted.filter((c) => !this.isPalm(c, frame.timeStamp, validTouchCount)),
    };
  }

  /** Clears active-pen state while preserving #lastPenTime so post-lift cooldown survives session idle resets. */
  resetActive(): void {
    this.#penActive = false;
    this.#rejectedEpochs.clear();
  }

  reset(): void {
    this.#penActive = false;
    this.#lastPenTime = -Infinity;
    this.#rejectedEpochs.clear();
  }
}

/** Wraps any Recognizer with a PalmGuard filter (and optional W116 temporal deferral) without modifying the recognizer. */
export function withPalmGuard<TPayload>(
  inner: Recognizer<TPayload>,
  options: PalmGuardOptions = {},
): Recognizer<TPayload> {
  const guard = new PalmGuard(options);
  const deferralMs = Math.max(0, options.touchDeferralMs ?? 0);
  let innerState: RecognizerState = 'idle';
  let deferTimer: TimerId | undefined;
  let buffered: DirectContactFrame[] = [];

  const isLive = (s: RecognizerState) => s === 'began' || s === 'changed';

  const track = (res: RecognizerResult<TPayload>): RecognizerResult<TPayload> => {
    innerState = res.state;
    return res;
  };

  const clearDefer = (ctx?: RecognizerContext) => {
    if (ctx && deferTimer !== undefined) ctx.cancelTimer(deferTimer);
    deferTimer = undefined;
    buffered = [];
  };

  const flushBuffered = (ctx: RecognizerContext, extra?: DirectContactFrame): RecognizerResult<TPayload> => {
    const queue = extra ? [...buffered, extra] : buffered.slice();
    clearDefer(ctx);
    let sawBegan = false;
    let last: RecognizerResult<TPayload> = { state: 'idle' };
    for (const f of queue) {
      last = track(inner.onFrame(f, ctx));
      if (last.state === 'began') sawBegan = true;
      if (last.state === 'failed' || last.state === 'cancelled') return last;
    }
    if (sawBegan && last.state === 'changed') {
      return track({ ...last, state: 'began' });
    }
    if (sawBegan && last.state === 'ended') {
      // Continuous recognizer cannot emit ended without a prior committed began in a single synchronous return
      inner.reset();
      innerState = 'idle';
      return { state: 'failed' };
    }
    return last;
  };

  const holdCurrentState = (): RecognizerResult<TPayload> => ({
    state: isLive(innerState) ? 'changed' : innerState === 'possible' ? 'possible' : 'idle',
  });

  const wrapped: Recognizer<TPayload> = {
    ...inner,
    get policy() {
      return { ...inner.policy, requireHoverFrames: true };
    },
    ...(inner.onActivate
      ? {
          onActivate(seed: ActivationSeed, ctx) {
            const activeContacts = seed.activeContacts.filter((c) => !guard.isPalm(c, seed.timeStamp));
            inner.onActivate?.({ ...seed, activeContacts }, ctx);
          },
        }
      : {}),
    onFrame(frame: InputFrame, ctx) {
      if (frame.kind === 'direct') {
        // Preempt uncommitted touch buffer immediately when a stylus arrives
        if (
          buffered.length > 0 &&
          (frame.active.some((c) => c.deviceKind === 'pen') || frame.changed.some((c) => c.deviceKind === 'pen'))
        ) {
          for (const bf of buffered) {
            for (const c of bf.active) {
              if (c.deviceKind === 'touch') guard.rejectEpoch(c.epoch);
            }
          }
          clearDefer(ctx);
        }

        const filtered = guard.filterFrame(frame);
        if (!filtered) {
          if (buffered.length > 0 && (frame.phase === 'cancel' || frame.active.length === 0)) {
            clearDefer(ctx);
            return { state: 'idle' };
          }
          // W116 / tldraw invariant: never cancel a live or possible pen stroke when a concurrent palm touch is dropped
          const hasSurvivor = frame.active.some((c) => !guard.isPalm(c, frame.timeStamp));
          if (hasSurvivor) return holdCurrentState();
          if (isLive(innerState)) {
            innerState = 'idle';
            inner.onCancel('platform-cancel', ctx);
            return { state: 'cancelled', cancelReason: 'platform-cancel' };
          }
          return { state: innerState === 'possible' ? 'possible' : 'idle' };
        }

        if (deferralMs > 0) {
          if (buffered.length > 0) {
            if (filtered.phase === 'cancel') {
              clearDefer(ctx);
              return { state: 'idle' };
            }
            if (filtered.phase === 'up' || filtered.active.length >= 2) {
              return flushBuffered(ctx, filtered);
            }
            buffered.push(filtered);
            return { state: 'possible' };
          }
          if (
            filtered.phase === 'down' &&
            filtered.active.length === 1 &&
            filtered.active[0]?.deviceKind === 'touch' &&
            !isLive(innerState)
          ) {
            buffered.push(filtered);
            deferTimer = ctx.scheduleTimer(deferralMs);
            return { state: 'possible' };
          }
        }

        return track(inner.onFrame(filtered, ctx));
      }
      return track(inner.onFrame(frame, ctx));
    },
    ...(inner.onTimer || deferralMs > 0
      ? {
          onTimer(tid: TimerId, now: number, ctx: RecognizerContext): RecognizerResult<TPayload> {
            if (tid === deferTimer) {
              return buffered.length > 0 ? flushBuffered(ctx) : holdCurrentState();
            }
            return inner.onTimer ? track(inner.onTimer(tid, now, ctx)) : holdCurrentState();
          },
        }
      : {}),
    onCancel(reason, ctx) {
      clearDefer(ctx);
      innerState = 'idle';
      guard.resetActive();
      inner.onCancel(reason, ctx);
    },
    reset() {
      clearDefer();
      innerState = 'idle';
      guard.resetActive();
      inner.reset();
    },
  };
  if ('config' in inner) {
    Object.defineProperty(wrapped, 'config', { get: () => inner.config, enumerable: true });
  }
  return wrapped;
}
