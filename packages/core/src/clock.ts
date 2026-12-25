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
  let activeTimers: Map<TimerId, unknown> | undefined = new Map();
  let nextId = 1;
  const clearHandle = (handle: unknown) => host.clearTimeout(handle);

  return {
    now: () => host.performance?.now() ?? Date.now(),
    schedule(delayMs, callback) {
      const id = nextId++ as TimerId;
      if (activeTimers && Number.isFinite(delayMs)) {
        activeTimers.set(
          id,
          host.setTimeout(
            () => {
              activeTimers?.delete(id);
              callback();
            },
            delayMs > 0 ? Math.min(2_147_483_647, delayMs) : 0,
          ),
        );
      }
      return id;
    },
    cancel(id) {
      const handle = activeTimers?.get(id);
      if (handle !== undefined) {
        activeTimers?.delete(id);
        clearHandle(handle);
      }
    },
    dispose() {
      activeTimers?.forEach(clearHandle);
      activeTimers = undefined;
    },
  };
}
