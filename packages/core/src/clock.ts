import type { TimerId } from './types.js';

export interface ClockScheduler {
  now(): number;
  schedule(delayMs: number, callback: () => void): TimerId;
  cancel(id: TimerId): void;
  dispose(): void;
}

/** Structural host subset used so @gestures/core stays strictly DOM-free (ES2022 only). */
interface GlobalClockHost {
  performance?: { now(): number };
  setTimeout: (cb: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

/** Runtime clock backed by globalThis.performance and setTimeout/clearTimeout. */
export function createRuntimeClock(): ClockScheduler {
  const host = globalThis as unknown as GlobalClockHost;
  const activeTimers = new Map<TimerId, unknown>();
  let nextId = 1;
  const clearHandle = (handle: unknown) => host.clearTimeout(handle);

  return {
    now: () => host.performance?.now() ?? Date.now(),
    schedule(delayMs, callback) {
      const id = nextId++ as TimerId;
      activeTimers.set(
        id,
        host.setTimeout(() => {
          activeTimers.delete(id);
          callback();
        }, delayMs),
      );
      return id;
    },
    cancel(id) {
      clearHandle(activeTimers.get(id));
      activeTimers.delete(id);
    },
    dispose() {
      activeTimers.forEach(clearHandle);
      activeTimers.clear();
    },
  };
}
