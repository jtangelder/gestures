import {
  asRecognizerId,
  MOD_CTRL,
  type ContactEpoch,
  type DirectContact,
  type DirectContactFrame,
  type RecognizerId,
  type SurfaceMetrics,
} from '@gestures/core';
import { VelocityEngine, type VelocityStrategy } from '@gestures/core/velocity';

let seq = 0;

export function makeRecognizerId(kind: string, explicit?: string): { readonly id: RecognizerId; readonly explicitId: boolean } {
  return { id: asRecognizerId(explicit ?? `${kind}#${++seq}`), explicitId: explicit !== undefined };
}

/** Normalizes either an options object or a bare primary-event callback into a cloned options object. */
export function normalizeOptions<TOpts extends object, TPayload>(
  optionsOrCallback: TOpts | ((payload: TPayload) => void) | undefined,
  callbackKey: keyof TOpts,
): TOpts {
  return typeof optionsOrCallback === 'function'
    ? ({ [callbackKey]: optionsOrCallback } as TOpts)
    : ({ ...(optionsOrCallback ?? {}) } as TOpts);
}

/** Creates a VelocityEngine preconfigured with the standard 80ms mouse lift-off gap. */
export function createVelocityEngine(strategy?: VelocityStrategy): VelocityEngine {
  return new VelocityEngine({ ...(strategy ? { strategy } : {}), mouseLiftGapMs: 80 });
}

/** Returns the viewport center point of a surface from its cached metrics (fallback focal point for semantic frames). */
export function surfaceCenter(metrics: SurfaceMetrics): { readonly x: number; readonly y: number } {
  return {
    x: (metrics.originX ?? 0) + metrics.width * 0.5,
    y: (metrics.originY ?? 0) + metrics.height * 0.5,
  };
}

/** Returns true when a tracked contact epoch appears in `frame.changed` or is no longer present in `frame.active`. */
export function isTrackedContactEnded(frame: DirectContactFrame, epoch: ContactEpoch | undefined): boolean {
  return frame.changed.some((c) => c.epoch === epoch) || !frame.active.some((c) => c.epoch === epoch);
}

export function centroidOf(contacts: readonly DirectContact[]): { readonly x: number; readonly y: number } {
  const n = contacts.length;
  if (!n) return { x: 0, y: 0 };
  let x = 0;
  let y = 0;
  for (const c of contacts) {
    x += c.x;
    y += c.y;
  }
  return { x: x / n, y: y / n };
}

/** Selects a per-device numeric threshold (mouse / pen / touch). */
export function pickByDevice(deviceKind: string, mouse: number, pen: number, touch: number): number {
  return deviceKind === 'mouse' ? mouse : deviceKind === 'pen' ? pen : touch;
}

/** Per-device drag slop defaults: mouse = 4 px, pen = 6 px, touch = 10 px. */
export function defaultSlop(deviceKind: string, visualScale: number, explicit?: number): number {
  return (explicit ?? pickByDevice(deviceKind, 4, 6, 10)) / Math.max(1, visualScale);
}

/** Rejects non-primary mouse buttons and macOS Ctrl+Left-Click unless explicitly allowed. */
export function isMouseBlocked(
  frame: DirectContactFrame,
  allowedButtons?: readonly number[],
  allowCtrlPrimary?: boolean,
): boolean {
  const c = frame.changed[0] ?? frame.active[0];
  if (!c || c.deviceKind !== 'mouse') return false;
  if (allowedButtons ? !allowedButtons.includes(c.button) : c.button !== 0) return true;
  return !allowCtrlPrimary && c.button === 0 && (frame.modifiers & MOD_CTRL) !== 0;
}

/** Strict trust check requiring both the frame and all active/changed contacts to be trusted. */
export function isDirectFrameTrusted(frame: DirectContactFrame): boolean {
  return frame.isTrusted && frame.active.every((c) => c.isTrusted) && frame.changed.every((c) => c.isTrusted);
}

/**
 * Feeds single-finger coalesced samples into VelocityEngine with >= 4ms downsampling (protects
 * the ring buffer from 1000-8000Hz mice) while always preserving the latest sample without duplication.
 */
export function feedVelocity(
  vel: VelocityEngine,
  frame: DirectContactFrame,
  x: number,
  y: number,
  offsetX = 0,
  offsetY = 0,
): void {
  if (frame.suppressVelocity) {
    vel.reset();
    return;
  }
  const coal = frame.coalesced;
  const len = coal.length;
  if (frame.active.length === 1 && len > 0) {
    let lastT = -Infinity;
    for (let i = 0; i < len; i++) {
      const s = coal[i];
      if (s && (i === len - 1 || s.timeStamp - lastT >= 4)) {
        vel.addSample(s.timeStamp, s.x + offsetX, s.y + offsetY);
        lastT = s.timeStamp;
      }
    }
    // Do NOT append outer (frame.timeStamp, x, y) after coalesced[len - 1]: frame.coalesced already ends
    // with the latest hardware sample, and VSYNC-resampled outer events repeat those coords at a later timestamp.
  } else {
    vel.addSample(frame.timeStamp, x, y);
  }
}

/** Returns true if any contact moved farther than `limit` px from its recorded epoch origin. */
export function exceedsOriginLimit(
  origins: ReadonlyMap<number, readonly [number, number]>,
  contacts: readonly { readonly epoch: number; readonly x: number; readonly y: number }[],
  limit: number,
): boolean {
  for (const c of contacts) {
    const origin = origins.get(c.epoch);
    if (origin && Math.hypot(c.x - origin[0], c.y - origin[1]) > limit) return true;
  }
  return false;
}

/** Shared direct-down contact reset check for 2-finger recognizers (`pinch`, `rotate`). */
export function resolveTwoFingerDownReset(
  frame: DirectContactFrame,
  phase: 'idle' | 'possible' | 'active',
  reset: () => void,
): 'cancelled' | null {
  if (frame.active.length === frame.changed.length) {
    if (phase === 'active') {
      reset();
      return 'cancelled';
    }
    if (phase === 'possible') reset();
  }
  return null;
}

/** Shared direct up/cancel settlement check when active contacts drop below 2 for `pinch` / `rotate`. */
export function settleTwoFingerEnd(
  frame: DirectContactFrame,
  wasActive: boolean,
  reset: () => void,
): 'emit-end' | 'cancelled' | 'failed' {
  if (frame.phase === 'up' && wasActive) return 'emit-end';
  reset();
  if (frame.phase === 'cancel') return wasActive ? 'cancelled' : 'failed';
  return 'failed';
}
