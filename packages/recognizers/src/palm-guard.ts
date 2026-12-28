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
} from '@gestures/core';
import { isCombinatorNode, mapGestureTree } from '@gestures/core/algebra';

export interface PalmGuardOptions {
  /** Post-pen-lift cooldown window in ms rejecting single-touch palms (default: 300ms). */
  readonly penCooldownMs?: number;
  /** Contact width/height diameter above which touch contacts are latched as palms (default: 90px). */
  readonly maxTouchDiameterPx?: number;
  /** When true, rejects all single-touch strokes (Pen-Only Draw Mode). */
  readonly penOnly?: boolean;
  /** When true, permits 2+ finger non-oversized touch contacts (e.g. pinch/pan) during pen cooldown or penOnly mode. */
  readonly allowMultiTouchDuringCooldown?: boolean;
}

/** Rejects palm touches during active stylus use (+cooldown), pen-only mode, and >90px contact area with epoch latching. */
export class PalmGuard {
  #cooldown = 300;
  #maxDiam = 90;
  #penOnly = false;
  #allowMultiTouch = false;
  #optsVersion = 0;
  #lastFrame: DirectContactFrame | undefined;
  #lastFrameOptsVersion = -1;
  #lastFiltered: DirectContactFrame | null = null;
  #penActive = false;
  #lastPenTime = -Infinity;
  #rejectedEpochs = new Set<ContactEpoch>();
  #softRejectedEpochs = new Set<ContactEpoch>();
  #rescuedEpochs = new Set<ContactEpoch>();

  constructor(options: PalmGuardOptions = {}) {
    this.updateOptions(options);
  }

  updateOptions(options: PalmGuardOptions = {}): void {
    this.#cooldown = options.penCooldownMs ?? 300;
    this.#maxDiam = options.maxTouchDiameterPx ?? 90;
    this.#penOnly = Boolean(options.penOnly);
    this.#allowMultiTouch = Boolean(options.allowMultiTouchDuringCooldown);
    this.#optsVersion++;
    this.#lastFrame = undefined;
  }

  /** Latches a touch epoch as rejected so subsequent move/up/cancel frames cannot leak through. */
  rejectEpoch(epoch: ContactEpoch): void {
    this.#rejectedEpochs.add(epoch);
    this.#rescuedEpochs.delete(epoch);
    this.#lastFrame = undefined;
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
    if (this.#penActive) return true;
    if (this.#allowMultiTouch && (validTouchCount >= 2 || this.#rescuedEpochs.has(contact.epoch))) return false;
    return this.#softRejectedEpochs.has(contact.epoch) || this.#penOnly || now - this.#lastPenTime <= this.#cooldown;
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
        if (!this.#allowMultiTouch || this.#isOversized(c) || this.#penActive) {
          this.#rejectedEpochs.add(c.epoch);
          this.#rescuedEpochs.delete(c.epoch);
        } else {
          this.#softRejectedEpochs.add(c.epoch);
        }
      } else {
        if (this.#allowMultiTouch && validTouchCount >= 2 && !this.#penActive && c.deviceKind === 'touch') {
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

  #pruneOrphanedEpochs(active: readonly DirectContact[]): void {
    if (this.#rejectedEpochs.size === 0 && this.#softRejectedEpochs.size === 0 && this.#rescuedEpochs.size === 0) {
      return;
    }
    const isLive = (epoch: ContactEpoch) => active.some((c) => c.epoch === epoch);
    for (const epoch of this.#rejectedEpochs) {
      if (!isLive(epoch)) this.#rejectedEpochs.delete(epoch);
    }
    for (const epoch of this.#softRejectedEpochs) {
      if (!isLive(epoch)) this.#softRejectedEpochs.delete(epoch);
    }
    for (const epoch of this.#rescuedEpochs) {
      if (!isLive(epoch)) this.#rescuedEpochs.delete(epoch);
    }
  }

  filterFrame(frame: DirectContactFrame): DirectContactFrame | null {
    if (frame === this.#lastFrame && this.#optsVersion === this.#lastFrameOptsVersion) {
      return this.#lastFiltered;
    }
    if (frame.phase === 'down' && frame.active.length === frame.changed.length) {
      this.#pruneOrphanedEpochs(frame.active);
    }
    const hasPenActive = frame.active.some((c) => c.deviceKind === 'pen');
    const hasPenChanged = frame.changed.some((c) => c.deviceKind === 'pen');
    if (hasPenActive || hasPenChanged) {
      this.#lastPenTime = Math.max(this.#lastPenTime, frame.timeStamp);
    }
    if (frame.phase !== 'hover') this.#penActive = hasPenActive;

    const isEnd = frame.phase === 'up' || frame.phase === 'cancel';
    const validTouchCount = this.countValidTouches(frame.active, isEnd ? frame.changed : undefined);
    const active = this.#keepNonPalm(frame.active, frame.timeStamp, validTouchCount);
    const changed = this.#keepNonPalm(frame.changed, frame.timeStamp, validTouchCount);

    let result: DirectContactFrame | null;
    if (frame.changed.length > 0 && changed.length === 0) {
      if (isEnd) this.#dropEndedEpochs(frame.changed);
      result = null;
    } else if (active === frame.active && changed === frame.changed) {
      if (isEnd) this.#dropEndedEpochs(frame.changed);
      result = frame;
    } else {
      result = {
        ...frame,
        active,
        changed,
        coalesced: frame.coalesced.filter((c) => !this.isPalm(c, frame.timeStamp, validTouchCount)),
        predicted: frame.predicted.filter((c) => !this.isPalm(c, frame.timeStamp, validTouchCount)),
      };
      if (isEnd) this.#dropEndedEpochs(frame.changed);
    }
    this.#lastFrame = frame;
    this.#lastFrameOptsVersion = this.#optsVersion;
    this.#lastFiltered = result;
    return result;
  }

  /** Syncs pen state from an activation seed, filters palm contacts, and records rescued epochs. */
  filterSeedContacts(contacts: readonly DirectContact[], timeStamp: number): readonly DirectContact[] {
    if (
      this.#lastFrame !== undefined &&
      this.#optsVersion === this.#lastFrameOptsVersion &&
      contacts === this.#lastFrame.active
    ) {
      if (this.#lastFiltered) return this.#lastFiltered.active;
      if (contacts.length === 0) return contacts;
      const validTouchCount = this.countValidTouches(contacts);
      return contacts.filter((c) => !this.isPalm(c, timeStamp, validTouchCount));
    }
    this.#lastFrame = undefined;
    const hasPenActive = contacts.some((c) => c.deviceKind === 'pen');
    if (hasPenActive) {
      this.#lastPenTime = Math.max(this.#lastPenTime, timeStamp);
    }
    this.#penActive = hasPenActive;
    const validTouchCount = this.countValidTouches(contacts);
    return this.#keepNonPalm(contacts, timeStamp, validTouchCount);
  }

  /** Clears active-pen flag and latched epochs on session-wide cancel. */
  resetActive(): void {
    this.#lastFrame = undefined;
    this.#penActive = false;
    this.#rejectedEpochs.clear();
    this.#softRejectedEpochs.clear();
    this.#rescuedEpochs.clear();
  }

  reset(): void {
    this.#lastFrame = undefined;
    this.#penActive = false;
    this.#lastPenTime = -Infinity;
    this.#rejectedEpochs.clear();
    this.#softRejectedEpochs.clear();
    this.#rescuedEpochs.clear();
  }
}

interface WrappedPalmGuardConfig {
  readonly innerConfig?: Readonly<Record<string, unknown>> | undefined;
  readonly palmGuard: PalmGuardOptions;
}

/** Wraps any Recognizer or combinator subtree (`simultaneous`, `sequence`, `exclusive`, `race`) with a PalmGuard filter. */
export function withPalmGuard<TPayload>(
  inner: Recognizer<TPayload>,
  options?: PalmGuardOptions,
): Recognizer<TPayload>;
export function withPalmGuard<TNode extends GestureCombinatorNode>(
  inner: TNode,
  options?: PalmGuardOptions,
): TNode;
export function withPalmGuard(
  inner: GestureNode,
  options?: PalmGuardOptions,
): GestureNode;
export function withPalmGuard(
  inner: GestureNode,
  options: PalmGuardOptions = {},
): GestureNode {
  const sharedGuard = isCombinatorNode(inner) ? new PalmGuard(options) : undefined;
  return mapGestureTree(inner, (leaf) => wrapPalmGuardLeaf(leaf, options, sharedGuard));
}

function wrapPalmGuardLeaf<TPayload>(
  inner: Recognizer<TPayload>,
  options: PalmGuardOptions = {},
  sharedGuard?: PalmGuard,
): Recognizer<TPayload> {
  const guard = sharedGuard ?? new PalmGuard(options);
  let guardOpts: PalmGuardOptions = { ...options };
  let innerState: RecognizerState = 'idle';
  let indirectActive = false;
  const passedEpochs = new Set<number>();

  const isLive = (s: RecognizerState | 'unchanged') => s === 'began' || s === 'changed';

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

  const holdCurrentState = (): RecognizerResult<TPayload> => ({
    state: innerState === 'idle' ? 'idle' : 'unchanged',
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

  const clearInternalState = (clearGuardLatches = false) => {
    passedEpochs.clear();
    innerState = 'idle';
    indirectActive = false;
    if (clearGuardLatches) guard.resetActive();
  };

  const handleFilteredNull = (
    frame: DirectContactFrame,
    ctx: RecognizerContext,
  ): RecognizerResult<TPayload> => {
    const validCount = guard.countValidTouches(frame.active);
    const survivors = frame.active.filter((c) => !guard.isPalm(c, frame.timeStamp, validCount));
    if (survivors.length > 0) {
      const rejectedPassed = frame.changed.filter((c) => passedEpochs.has(c.epoch));
      if (rejectedPassed.length === 0) return holdCurrentState();
      const survivingPassed = survivors.filter((c) => passedEpochs.has(c.epoch));
      if (survivingPassed.length > 0) {
        for (const c of rejectedPassed) passedEpochs.delete(c.epoch);
        if (!isLive(innerState) && innerState !== 'possible') return holdCurrentState();
        const cancelRes = track(inner.onFrame(makeCancelFrame(frame, survivingPassed, rejectedPassed), ctx));
        if (cancelRes.state === 'cancelled' || cancelRes.state === 'failed') passedEpochs.clear();
        return cancelRes;
      }
    }

    const touchedKnown =
      frame.changed.some((c) => passedEpochs.has(c.epoch)) || frame.active.some((c) => passedEpochs.has(c.epoch));
    if (isLive(innerState) && touchedKnown) {
      innerState = 'idle';
      indirectActive = false;
      passedEpochs.clear();
      inner.onCancel('platform-cancel', ctx);
      return { state: 'cancelled', cancelReason: 'platform-cancel' };
    }
    if (innerState === 'possible' && touchedKnown) {
      innerState = 'idle';
      indirectActive = false;
      passedEpochs.clear();
      inner.onCancel('platform-cancel', ctx);
      return { state: 'failed' };
    }
    return holdCurrentState();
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
      indirectActive = false;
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
    ...(inner.updateOptions && inner.config !== undefined
      ? {
          updateOptions(next) {
            const wrappedNext = next as unknown as WrappedPalmGuardConfig;
            if (wrappedNext && 'palmGuard' in wrappedNext) {
              guardOpts = { ...wrappedNext.palmGuard };
              guard.updateOptions(guardOpts);
              if (wrappedNext.innerConfig !== undefined) inner.updateOptions?.(wrappedNext.innerConfig);
              cachedConfig = undefined;
            } else {
              inner.updateOptions?.(next);
            }
          },
        }
      : {}),
    ...(inner.onActivate
      ? {
          onActivate(seed: ActivationSeed, ctx) {
            passedEpochs.clear();
            indirectActive = false;
            const activeContacts = guard.filterSeedContacts(seed.activeContacts, seed.timeStamp);
            for (const c of activeContacts) passedEpochs.add(c.epoch);
            if (activeContacts.length >= (inner.policy.minContacts ?? 1) && innerState === 'idle') {
              innerState = 'possible';
            }
            if (activeContacts.length > 0) {
              inner.onActivate?.({ ...seed, activeContacts }, ctx);
            }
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
            return inner.shouldInterceptWheel?.(frame, ctx) ?? 'passthrough';
          },
        }
      : {}),
    ...(inner.onTimer
      ? {
          onTimer(tid, now, ctx) {
            return track(inner.onTimer?.(tid, now, ctx) ?? { state: 'unchanged' });
          },
        }
      : {}),
    isFreshStroke(frame: DirectContactFrame): boolean {
      if (frame.phase !== 'down' || indirectActive) return false;
      const filtered = guard.filterFrame(frame);
      return Boolean(filtered && filtered.active.length > 0 && filtered.active.length === filtered.changed.length);
    },
    onFrame(frame: InputFrame, ctx) {
      if (frame.kind === 'direct') {
        const filtered = guard.filterFrame(frame);
        if (indirectActive) return holdCurrentState();
        if (!filtered) return handleFilteredNull(frame, ctx);

        const strippedRes = handleStrippedPassed(frame, filtered, ctx);
        if (strippedRes) return strippedRes;

        recordForwarded(filtered);
        return track(inner.onFrame(filtered, ctx));
      }

      const wasIdle = innerState === 'idle';
      const res = inner.onFrame(frame, ctx);
      if (frame.kind === 'indirect') {
        if (isLive(res.state) || (res.state === 'possible' && wasIdle)) {
          indirectActive = true;
          passedEpochs.clear();
        } else if (res.state === 'ended' || res.state === 'cancelled' || res.state === 'failed' || res.state === 'idle') {
          indirectActive = false;
        }
        return track(res);
      }
      if (isLive(innerState) || !isLive(res.state)) return track(res);
      return res;
    },
    onCancel(reason, ctx) {
      // Only session-wide cancels (blur/disposed/platform-cancel/yielded) clear shared penActive and latched epochs;
      // sibling arbitration/escalation/reconfigure cancels leave guard latches driven by live frames.
      const isSessionCancel =
        reason !== 'arbitration-denied' && reason !== 'escalated' && reason !== 'reconfigured';
      clearInternalState(isSessionCancel);
      inner.onCancel(reason, ctx);
    },
    reset() {
      clearInternalState(false);
      inner.reset();
    },
    onDispose() {
      clearInternalState(false);
      inner.onDispose?.();
    },
  };
  return wrapped;
}
