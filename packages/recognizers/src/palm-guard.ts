import type { ActivationSeed, DirectContact, DirectContactFrame, InputFrame, Recognizer } from '@gestures/core';

export interface PalmGuardOptions {
  readonly penCooldownMs?: number;
  readonly maxTouchDiameterPx?: number;
}

/** Rejects palm touches during active stylus use (+cooldown) and >45px contact area while preserving W3C default 1x1 contacts. */
export class PalmGuard {
  #cooldown: number;
  #maxDiam: number;
  #lastPenTime = -Infinity;
  #penActive = false;

  constructor(options: PalmGuardOptions = {}) {
    this.#cooldown = options.penCooldownMs ?? 300;
    this.#maxDiam = options.maxTouchDiameterPx ?? 45;
  }

  isPalm(contact: DirectContact, now: number): boolean {
    if (contact.deviceKind !== 'touch') return false;
    if (this.#penActive || now - this.#lastPenTime <= this.#cooldown) return true;
    const diam = Math.max(contact.width, contact.height);
    // W3C default unknown contact geometry reports 1x1 — never treat 1x1 as palm!
    return diam > 1 && diam > this.#maxDiam;
  }

  filterFrame(frame: DirectContactFrame): DirectContactFrame | null {
    const hasPenActive = frame.active.some((c) => c.deviceKind === 'pen');
    const hasPenChanged = frame.changed.some((c) => c.deviceKind === 'pen');
    if (hasPenActive || hasPenChanged) this.#lastPenTime = frame.timeStamp;
    // Always sync #penActive on non-hover frames so dropped pen cancels never leave #penActive stuck true
    if (frame.phase !== 'hover') this.#penActive = hasPenActive;

    const active = frame.active.filter((c) => !this.isPalm(c, frame.timeStamp));
    const changed = frame.changed.filter((c) => !this.isPalm(c, frame.timeStamp));
    // Drop the frame whenever every changed contact was filtered out as a palm
    if (frame.changed.length > 0 && changed.length === 0) return null;
    if (active.length === frame.active.length && changed.length === frame.changed.length) return frame;

    return {
      ...frame,
      active,
      changed,
      coalesced: frame.coalesced.filter((c) => !this.isPalm(c, frame.timeStamp)),
      predicted: frame.predicted.filter((c) => !this.isPalm(c, frame.timeStamp)),
    };
  }

  /** Clears active-pen state while preserving #lastPenTime so post-lift cooldown survives session idle resets. */
  resetActive(): void {
    this.#penActive = false;
  }

  reset(): void {
    this.#penActive = false;
    this.#lastPenTime = -Infinity;
  }
}

/** Wraps any Recognizer with a PalmGuard filter without modifying the underlying recognizer. */
export function withPalmGuard<TPayload>(
  inner: Recognizer<TPayload>,
  options: PalmGuardOptions = {},
): Recognizer<TPayload> {
  const guard = new PalmGuard(options);
  let innerLive = false;

  const track = (res: ReturnType<Recognizer<TPayload>['onFrame']>) => {
    innerLive = res.state === 'began' || res.state === 'changed';
    return res;
  };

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
        const filtered = guard.filterFrame(frame);
        if (!filtered) {
          if (innerLive) {
            innerLive = false;
            inner.onCancel('platform-cancel', ctx);
            return { state: 'cancelled', cancelReason: 'platform-cancel' };
          }
          return { state: 'idle' };
        }
        return track(inner.onFrame(filtered, ctx));
      }
      return track(inner.onFrame(frame, ctx));
    },
    onCancel(reason, ctx) {
      innerLive = false;
      guard.resetActive();
      inner.onCancel(reason, ctx);
    },
    reset() {
      innerLive = false;
      guard.resetActive();
      inner.reset();
    },
  };
  if ('config' in inner) {
    Object.defineProperty(wrapped, 'config', { get: () => inner.config, enumerable: true });
  }
  return wrapped;
}
