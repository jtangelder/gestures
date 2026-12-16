import {
  asRecognizerId,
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

export function defaultSlop(deviceKind: string, visualScale: number, explicit?: number): number {
  const base = explicit ?? (deviceKind === 'mouse' ? 4 : 10);
  return base / Math.max(1, visualScale);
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
 * the 20-slot ring buffer from 1000Hz mice) while always preserving the latest sample without duplication.
 */
export function feedVelocity(
  vel: VelocityEngine,
  frame: DirectContactFrame,
  x: number,
  y: number,
  offsetX = 0,
  offsetY = 0,
): void {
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
