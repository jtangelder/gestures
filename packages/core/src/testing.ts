import type { ClockScheduler } from './clock.js';
import { asTimerId, type TimerId } from './types.js';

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
  let currentTime = initialTimeMs;
  let nextId = 1;
  const timers = new Map<TimerId, PendingTimer>();

  const flushUpTo = (target: number): void => {
    while (true) {
      let earliest: PendingTimer | undefined;
      for (const t of timers.values()) {
        if (t.dueAt <= target && (!earliest || t.dueAt < earliest.dueAt)) earliest = t;
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      currentTime = earliest.dueAt;
      earliest.callback();
    }
    currentTime = target;
  };

  return {
    now: () => currentTime,
    schedule(delayMs, callback) {
      const id = asTimerId(nextId++);
      const safeDelay = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0;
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
      timers.clear();
    },
  };
}
