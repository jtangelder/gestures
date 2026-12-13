import type { DirectContact, DirectContactFrame, InputFrame, Recognizer } from '@gestures/core';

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
    if (hasPenActive || hasPenChanged) {
      this.#lastPenTime = frame.timeStamp;
      this.#penActive = hasPenActive && frame.phase !== 'hover';
    }

    const active = frame.active.filter((c) => !this.isPalm(c, frame.timeStamp));
    const changed = frame.changed.filter((c) => !this.isPalm(c, frame.timeStamp));
    if (changed.length === 0 && active.length === 0 && frame.changed.length > 0) return null;
    if (active.length === frame.active.length && changed.length === frame.changed.length) return frame;

    return {
      ...frame,
      active,
      changed,
      coalesced: frame.coalesced.filter((c) => !this.isPalm(c, frame.timeStamp)),
      predicted: frame.predicted.filter((c) => !this.isPalm(c, frame.timeStamp)),
    };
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
  const wrapped: Recognizer<TPayload> = {
    ...inner,
    get policy() {
      return { ...inner.policy, requireHoverFrames: true };
    },
    onFrame(frame: InputFrame, ctx) {
      if (frame.kind === 'direct') {
        const filtered = guard.filterFrame(frame);
        if (!filtered) return { state: 'idle' };
        return inner.onFrame(filtered, ctx);
      }
      return inner.onFrame(frame, ctx);
    },
    onCancel(reason, ctx) {
      guard.reset();
      inner.onCancel(reason, ctx);
    },
    reset() {
      guard.reset();
      inner.reset();
    },
  };
  if ('config' in inner) {
    Object.defineProperty(wrapped, 'config', { get: () => inner.config, enumerable: true });
  }
  return wrapped;
}
