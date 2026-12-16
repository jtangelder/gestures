import {
  asRecognizerId,
  MOD_CTRL,
  type DirectContact,
  type DirectContactFrame,
  type GestureHandlers,
  type RecognizerId,
} from '@gestures/core';
import type { VelocityEngine } from '@gestures/core/velocity';

let seq = 0;

export function makeRecognizerId(kind: string, explicit?: string): { readonly id: RecognizerId; readonly explicitId: boolean } {
  return explicit !== undefined
    ? { id: asRecognizerId(explicit), explicitId: true }
    : { id: asRecognizerId(`${kind}#${++seq}`), explicitId: false };
}

export function centroidOf(contacts: readonly DirectContact[]): { readonly x: number; readonly y: number } {
  const n = contacts.length;
  if (n === 0) return { x: 0, y: 0 };
  let x = 0;
  let y = 0;
  for (let i = 0; i < n; i++) {
    const c = contacts[i] as DirectContact;
    x += c.x;
    y += c.y;
  }
  return { x: x / n, y: y / n };
}

/** Selects a per-device numeric threshold (mouse / pen / touch) for Ch. 32 / Ch. 36 ergonomics. */
export function pickByDevice(deviceKind: string, mouse: number, pen: number, touch: number): number {
  return deviceKind === 'mouse' ? mouse : deviceKind === 'pen' ? pen : touch;
}

/** Per-device drag slop defaults: mouse = 4 px, pen = 6 px, touch = 10 px (Ch. 32 / Ch. 36). */
export function defaultSlop(deviceKind: string, visualScale: number, explicit?: number): number {
  return (explicit ?? pickByDevice(deviceKind, 4, 6, 10)) / Math.max(1, visualScale);
}

/** Rejects non-primary mouse buttons and macOS Ctrl+Left-Click unless explicitly allowed (W99 / T65). */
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

/** Shared live-config handler proxy so option updates reflect without rebuilding handler tables. */
export function makeHandlers<TPayload>(getCfg: () => GestureHandlers<TPayload>): GestureHandlers<TPayload> {
  return {
    onStart: (p) => getCfg().onStart?.(p),
    onMove: (p) => getCfg().onMove?.(p),
    onEnd: (p) => getCfg().onEnd?.(p),
    onCancel: (p) => getCfg().onCancel?.(p),
    onRecognize: (p) => getCfg().onRecognize?.(p),
    onSync: (p, s) => getCfg().onSync?.(p, s),
  };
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
  // W113: discard pre/post-shift velocity samples during mid-drag viewport or keyboard shifts
  if (frame.suppressVelocity) {
    vel.reset();
    return;
  }
  if (frame.active.length === 1 && frame.coalesced.length > 0) {
    let lastT = -Infinity;
    const len = frame.coalesced.length;
    for (let i = 0; i < len; i++) {
      const s = frame.coalesced[i];
      if (!s) continue;
      if (i === len - 1 || s.timeStamp - lastT >= 4) {
        vel.addSample(s.timeStamp, s.x + offsetX, s.y + offsetY);
        lastT = s.timeStamp;
      }
    }
    if (frame.timeStamp > lastT) vel.addSample(frame.timeStamp, x, y);
  } else {
    vel.addSample(frame.timeStamp, x, y);
  }
}
