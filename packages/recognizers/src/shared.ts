import { asRecognizerId, type DirectContact, type RecognizerId } from '@gestures/core';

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
