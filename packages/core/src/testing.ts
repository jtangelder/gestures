import { compileGestureTree, type CompiledGesturePlan } from './algebra.js';
import type { ClockScheduler } from './clock.js';
import {
  asContactEpoch,
  asSurfaceId,
  asTimerId,
  type ContactEpoch,
  type DirectContact,
  type SurfaceId,
  type TimerId,
} from './types.js';

export { asContactEpoch, asSurfaceId, asTimerId, compileGestureTree };
export type { ClockScheduler, CompiledGesturePlan, ContactEpoch, SurfaceId, TimerId };

export interface ManualClock extends ClockScheduler {
  advance(deltaMs: number): void;
  set(timeMs: number): void;
  readonly pendingCount: number;
}

interface PendingTimer {
  readonly id: TimerId;
  readonly dueAt: number;
  readonly callback: () => void;
}

/** Deterministic virtual clock for unit, replay, and property-based fuzz testing. */
export function createManualClock(initialTimeMs = 0): ManualClock {
  let currentTime = Number.isFinite(initialTimeMs) ? initialTimeMs : 0;
  let nextId = 1;
  let disposed = false;
  const timers = new Map<TimerId, PendingTimer>();

  const flushUpTo = (target: number): void => {
    while (true) {
      let earliest: PendingTimer | undefined;
      for (const t of timers.values()) {
        if (t.dueAt <= target && (!earliest || t.dueAt < earliest.dueAt)) earliest = t;
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      if (earliest.dueAt > currentTime) currentTime = earliest.dueAt;
      earliest.callback();
    }
    if (target > currentTime) currentTime = target;
  };

  return {
    now: () => currentTime,
    schedule(delayMs, callback) {
      const id = asTimerId(nextId++);
      if (disposed || !Number.isFinite(delayMs)) return id;
      const safeDelay = delayMs > 0 ? delayMs : 0;
      timers.set(id, { id, dueAt: currentTime + safeDelay, callback });
      return id;
    },
    cancel(id) {
      timers.delete(id);
    },
    advance(deltaMs) {
      if (Number.isFinite(deltaMs) && deltaMs >= 0) flushUpTo(currentTime + deltaMs);
    },
    set(timeMs) {
      if (Number.isFinite(timeMs) && timeMs >= currentTime) flushUpTo(timeMs);
    },
    get pendingCount() {
      return timers.size;
    },
    dispose() {
      disposed = true;
      timers.clear();
    },
  };
}

/** Creates a complete canonical DirectContact with sensible defaults for headless tests. */
export function createDirectContact(
  overrides: Omit<Partial<DirectContact>, 'epoch'> & { readonly epoch?: ContactEpoch | number } = {},
): DirectContact {
  const { epoch, ...rest } = overrides;
  return {
    epoch: epoch !== undefined ? asContactEpoch(epoch) : asContactEpoch(1),
    pointerId: 1,
    deviceKind: 'touch',
    isPrimary: true,
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    pressure: 0.5,
    hasPressure: true,
    altitudeAngle: Math.PI / 2,
    azimuthAngle: 0,
    tiltX: 0,
    tiltY: 0,
    twist: 0,
    tangentialPressure: 0,
    button: 0,
    buttons: 1,
    isEraser: false,
    timeStamp: 0,
    isTrusted: true,
    ...rest,
  };
}
