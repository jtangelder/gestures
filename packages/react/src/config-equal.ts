import type { UseGestureConfig, UseGestureHandlers } from './gesture-state.js';

export interface BindingSnapshot {
  readonly handlers: UseGestureHandlers;
  readonly config: UseGestureConfig;
}

const MAX_SHALLOW_EQUAL_DEPTH = 4;

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const EMIT_ONLY_KEYS = new Set(['from', 'bounds', 'scaleBounds']);

function shallowEqual(a: unknown, b: unknown, depth = 0, ignoreTopKeys?: ReadonlySet<string>): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  // Never walk non-plain objects (DOM nodes, class instances, Refs' DOM targets) or unbounded/cyclic graphs
  if (depth >= MAX_SHALLOW_EQUAL_DEPTH || !isPlainObject(a) || !isPlainObject(b)) return false;
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA);
  const keysB = Object.keys(recB);
  const filter = depth === 0 ? ignoreTopKeys : undefined;
  let countA = 0;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i] as string;
    if (filter?.has(key)) continue;
    countA++;
    if (!Object.prototype.hasOwnProperty.call(recB, key)) return false;
    if (!shallowEqual(recA[key], recB[key], depth + 1)) return false;
  }
  let countB = 0;
  for (let i = 0; i < keysB.length; i++) {
    if (!filter?.has(keysB[i] as string)) countB++;
  }
  return countA === countB;
}

export function surfaceHandlerMask(h: UseGestureHandlers): number {
  let mask = 0;
  if (h.onDrag || h.onDragStart || h.onDragEnd) mask |= 1 << 0;
  if (h.onPinch || h.onPinchStart || h.onPinchEnd) mask |= 1 << 1;
  if (h.onWheel || h.onWheelStart || h.onWheelEnd) mask |= 1 << 2;
  if (h.onMove || h.onMoveStart || h.onMoveEnd) mask |= 1 << 3;
  if (h.onRotate || h.onRotateStart || h.onRotateEnd || h.onRotateCancel) mask |= 1 << 4;
  if (h.onTap) mask |= 1 << 5;
  if (h.onHold || h.onHoldStart || h.onHoldEnd || h.onHoldCancel) mask |= 1 << 6;
  if (h.onSwipe) mask |= 1 << 7;
  if (h.onTransform || h.onTransformStart || h.onTransformEnd || h.onTransformCancel) mask |= 1 << 8;
  if (h.onQuickScale || h.onQuickScaleStart || h.onQuickScaleEnd || h.onQuickScaleCancel) mask |= 1 << 9;
  if (h.onEdge || h.onEdgeStart || h.onEdgeEnd || h.onEdgeCancel) mask |= 1 << 10;
  return mask;
}

function pluginTouchMode(cfg: UseGestureConfig): string | undefined {
  const sp = cfg.pluginOptions?.surfacePolicy;
  return typeof sp === 'object' ? sp.touchActionMode : undefined;
}

export function surfaceConfigEqual(a: UseGestureConfig, b: UseGestureConfig): boolean {
  return (
    a.touchActionMode === b.touchActionMode &&
    a.projector === b.projector &&
    pluginTouchMode(a) === pluginTouchMode(b) &&
    shallowEqual(a.drag, b.drag, 0, EMIT_ONLY_KEYS) &&
    shallowEqual(a.pinch, b.pinch, 0, EMIT_ONLY_KEYS) &&
    shallowEqual(a.wheel, b.wheel, 0, EMIT_ONLY_KEYS) &&
    shallowEqual(a.move, b.move, 0, EMIT_ONLY_KEYS) &&
    shallowEqual(a.rotate, b.rotate) &&
    shallowEqual(a.tap, b.tap) &&
    shallowEqual(a.hold, b.hold) &&
    shallowEqual(a.swipe, b.swipe) &&
    shallowEqual(a.transform, b.transform) &&
    shallowEqual(a.quickScale, b.quickScale) &&
    shallowEqual(a.edge, b.edge)
  );
}
