import type { GestureSnapshot } from '@gestures/core';
import type { AttachPlugin, AttachPluginContext } from './attach.js';
import { isNonDirectPayload } from './sensor-state.js';

/** Attaches a stable deduplication `id` to an `AttachPlugin` without creating circular imports. */
export function tagPlugin(id: string, fn: AttachPlugin): AttachPlugin {
  return Object.assign(fn, { id });
}

export interface DirectActivityTracker {
  /** Runs `work` inside a non-direct dispatch scope (e.g. semantic `onYieldReceive`). */
  runNonDirect<T>(work: () => T): T;
  /** Returns true when `snapshot` is a direct-contact gesture emission (never hover, wheel, indirect, or semantic). */
  isDirectEmit(snapshot: GestureSnapshot): boolean;
  /** True when at least one accepted direct-contact recognizer is currently active. */
  hasActiveDirect(): boolean;
  /** Max `policy.minContacts` across currently active direct-contact recognizers (at least 1). */
  activeMinContacts(): number;
}

const DIRECT_TRACKERS = /* @__PURE__ */ new WeakMap<AbortSignal, DirectActivityTracker>();

/**
 * Installs (at most once per realm bind) a shared direct-vs-non-direct recognizer activity tracker on `ctx`.
 * One-shot semantic `'changed'` emissions never enter `nonDirectRecognizers`, and a fresh direct `'began'`
 * never inherits stale non-direct membership.
 */
export function trackDirectActivity(ctx: AttachPluginContext): DirectActivityTracker {
  const existing = DIRECT_TRACKERS.get(ctx.signal);
  if (existing) return existing;

  let nonDirectKind: 0 | 1 | 2 = 0;
  const activeDirect = new Set<string>();
  const nonDirect = new Set<string>();

  const isDirectEmit = (snapshot: GestureSnapshot): boolean => {
    const recId = snapshot.recognizerId as string;
    return !(
      nonDirectKind === 2 ||
      (nonDirectKind === 1 && snapshot.payload === undefined) ||
      isNonDirectPayload(snapshot.payload) ||
      (snapshot.state !== 'began' && nonDirect.has(recId))
    );
  };

  const nextDispatch = ctx.dispatch;
  ctx.dispatch = (frame) => {
    const prev = nonDirectKind;
    nonDirectKind = frame.kind === 'semantic' || frame.phase === 'hover' ? 2 : frame.kind !== 'direct' ? 1 : 0;
    try {
      return nextDispatch(frame);
    } finally {
      nonDirectKind = prev;
    }
  };

  const nextEmit = ctx.emit;
  ctx.emit = (snapshot) => {
    const recId = snapshot.recognizerId as string;
    const direct = isDirectEmit(snapshot);
    if (direct) {
      nonDirect.delete(recId);
      if (snapshot.state === 'began' || snapshot.state === 'changed') activeDirect.add(recId);
      else activeDirect.delete(recId);
    } else if (snapshot.state === 'began') {
      activeDirect.delete(recId);
      nonDirect.add(recId);
    } else if (snapshot.state === 'ended' || snapshot.state === 'cancelled') {
      nonDirect.delete(recId);
      activeDirect.delete(recId);
    }
    nextEmit(snapshot);
  };

  ctx.signal.addEventListener(
    'abort',
    () => {
      activeDirect.clear();
      nonDirect.clear();
    },
    { once: true },
  );

  const tracker: DirectActivityTracker = {
    runNonDirect(work) {
      const prev = nonDirectKind;
      nonDirectKind = 2;
      try {
        return work();
      } finally {
        nonDirectKind = prev;
      }
    },
    isDirectEmit,
    hasActiveDirect() {
      if (!ctx.session.isActive) {
        activeDirect.clear();
        nonDirect.clear();
      }
      return activeDirect.size > 0;
    },
    activeMinContacts() {
      let max = 1;
      for (const recId of activeDirect) {
        const min = ctx.session.getRecognizer(recId)?.policy.minContacts ?? 1;
        if (min > max) max = min;
      }
      return max;
    },
  };

  DIRECT_TRACKERS.set(ctx.signal, tracker);
  return tracker;
}
