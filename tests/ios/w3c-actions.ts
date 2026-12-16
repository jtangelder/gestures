import type { ElementBox, TraceAction } from '../harness/trace-ir.js';

export type W3cPointerAction =
  | { readonly type: 'pause'; readonly duration: number }
  | { readonly type: 'pointerMove'; readonly duration: number; readonly x: number; readonly y: number; readonly origin: 'viewport' }
  | { readonly type: 'pointerDown'; readonly button: 0 }
  | { readonly type: 'pointerUp'; readonly button: 0 };

export interface W3cActionSequence {
  readonly type: 'pointer';
  readonly id: string;
  readonly parameters: { readonly pointerType: 'touch' };
  readonly actions: readonly W3cPointerAction[];
}

export interface W3cDispatchSegment {
  /** Wait in ms before dispatching this W3C segment (inter-stroke gap). */
  readonly delayBeforeMs: number;
  readonly sequences: readonly W3cActionSequence[];
}

export interface CalibrationPoint {
  readonly screenX: number;
  readonly screenY: number;
  readonly clientX: number;
  readonly clientY: number;
}

/** Ch. 37 / W118 OS edge-swipe & chrome exclusion insets preventing system gesture hijacking. */
export const MOBILE_SAFE_INSETS = {
  /** Android Predictive Back (`config_backGestureInset * 1.33 ≈ 43 dp`). Use >= 44 dp. */
  androidEdgeBackDp: 44,
  /** iOS left/right edge-swipe dead zone (~25–30 pt). Use >= 32 pt. */
  iosHorizontalEdgePt: 32,
  /** iOS bottom Home indicator gesture exclusion zone. */
  iosBottomHomeIndicatorPt: 36,
  /** iOS top status bar / Dynamic Island exclusion zone. */
  iosTopDynamicIslandPt: 62,
} as const;

export interface SafeInsets {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/** Clamps a screen point into the safe touch interior away from OS edge-back / Dynamic Island / Home indicator zones. */
export function clampToSafeTouchRegion(
  x: number,
  y: number,
  viewport: { readonly width: number; readonly height: number },
  platform: 'android' | 'ios',
): { readonly x: number; readonly y: number } {
  const horiz =
    platform === 'android'
      ? MOBILE_SAFE_INSETS.androidEdgeBackDp
      : MOBILE_SAFE_INSETS.iosHorizontalEdgePt;
  const top = platform === 'ios' ? MOBILE_SAFE_INSETS.iosTopDynamicIslandPt : 24;
  const bottom = platform === 'ios' ? MOBILE_SAFE_INSETS.iosBottomHomeIndicatorPt : 24;
  return {
    x: Math.max(horiz, Math.min(viewport.width - horiz, x)),
    y: Math.max(top, Math.min(viewport.height - bottom, y)),
  };
}

export interface ViewportTransform {
  readonly scaleX: number;
  readonly offsetX: number;
  readonly scaleY: number;
  readonly offsetY: number;
  readonly screenMaxX?: number;
  readonly screenMaxY?: number;
  readonly safeInsets?: SafeInsets;
}

/**
 * Solves the 2-tap affine mapping from Safari CSS viewport pixels to native iOS screen points:
 * `screenX = scaleX * clientX + offsetX`, `screenY = scaleY * clientY + offsetY`.
 */
export function computeViewportTransform(
  a: CalibrationPoint,
  b: CalibrationPoint,
  bounds?: { readonly screenMaxX?: number; readonly screenMaxY?: number; readonly safeInsets?: SafeInsets },
): ViewportTransform {
  const dClientX = b.clientX - a.clientX;
  const dClientY = b.clientY - a.clientY;
  if (Math.abs(dClientX) < 10 || Math.abs(dClientY) < 10) {
    throw new Error(
      `Degenerate calibration points: dClient=(${dClientX}, ${dClientY}) from A(${a.clientX},${a.clientY}) -> B(${b.clientX},${b.clientY})`,
    );
  }
  const scaleX = (b.screenX - a.screenX) / dClientX;
  const scaleY = (b.screenY - a.screenY) / dClientY;
  const offsetX = a.screenX - scaleX * a.clientX;
  const offsetY = a.screenY - scaleY * a.clientY;
  return {
    scaleX,
    offsetX,
    scaleY,
    offsetY,
    ...(bounds?.screenMaxX !== undefined ? { screenMaxX: bounds.screenMaxX } : {}),
    ...(bounds?.screenMaxY !== undefined ? { screenMaxY: bounds.screenMaxY } : {}),
    ...(bounds?.safeInsets !== undefined ? { safeInsets: bounds.safeInsets } : {}),
  };
}

/** Converts CSS viewport coordinates into clamped integer native iOS screen points. */
export function toScreenPoint(
  clientX: number,
  clientY: number,
  transform: ViewportTransform,
): { readonly x: number; readonly y: number } {
  const rawX = Math.round(transform.scaleX * clientX + transform.offsetX);
  const rawY = Math.round(transform.scaleY * clientY + transform.offsetY);
  const leftInset = transform.safeInsets?.left ?? 4;
  const rightInset = transform.safeInsets?.right ?? 4;
  const topInset = transform.safeInsets?.top ?? 4;
  const bottomInset = transform.safeInsets?.bottom ?? 4;
  const x =
    transform.screenMaxX !== undefined
      ? Math.max(leftInset, Math.min(transform.screenMaxX - rightInset, rawX))
      : Math.max(leftInset, rawX);
  const y =
    transform.screenMaxY !== undefined
      ? Math.max(topInset, Math.min(transform.screenMaxY - bottomInset, rawY))
      : Math.max(topInset, rawY);
  return { x, y };
}

export interface CompileW3cOptions {
  /** Minimum move duration in ms so XCUITest interpolates smoothly (default 12). */
  readonly minMoveDurationMs?: number;
  /** Pin long pauses before moves so XCPointerEventPath does not drift early (default 40). */
  readonly pinPauseThresholdMs?: number;
  /** Coalesce sub-frame initial multi-touch down/up staggers <= threshold into simultaneous ticks (default 20). */
  readonly coalesceStaggerMs?: number;
}

interface FingerTimeline {
  readonly id: number;
  readonly actions: W3cPointerAction[];
  timeMs: number;
  down: boolean;
  lastX: number;
  lastY: number;
}

/**
 * Compiles unified element-local `TraceAction[]` into sequential W3C WebDriver multi-touch segments.
 *
 * Handles three real iOS XCUITest constraints automatically:
 * 1. Splits independent touch strokes whenever active fingers return to 0 so every segment starts
 *    at `offset = 0` (avoids Xcode 26 XCTest dropping secondary `XCPointerEventPath` touches at `offset > 0`).
 * 2. Pins stationary hold waypoints before delayed moves so `XCPointerEventPath` doesn't linearly
 *    interpolate across a hold pause.
 * 3. Coalesces tiny initial multi-touch down/up staggers so 2–3 finger taps/pinches engage cleanly.
 */
export function compileToW3cSegments(
  rect: ElementBox,
  transform: ViewportTransform,
  actions: readonly TraceAction[],
  opts?: CompileW3cOptions,
): W3cDispatchSegment[] {
  const minMoveMs = opts?.minMoveDurationMs ?? 12;
  const pinPauseMs = opts?.pinPauseThresholdMs ?? 40;
  const coalesceMs = opts?.coalesceStaggerMs ?? 20;

  const toNative = (lx: number, ly: number): { readonly x: number; readonly y: number } => {
    const cx = rect.left + Math.max(4, Math.min(rect.width - 4, lx));
    const cy = rect.top + Math.max(4, Math.min(rect.height - 4, ly));
    return toScreenPoint(cx, cy, transform);
  };

  const segments: W3cDispatchSegment[] = [];
  let fingers = new Map<number, FingerTimeline>();
  let activeCount = 0;
  let segTimeMs = 0;
  let pendingGapMs = 0;
  let firstDownTimeMs: number | null = null;

  const flushSegment = () => {
    if (fingers.size === 0) return;
    const maxTime = segTimeMs;
    const sequences: W3cActionSequence[] = [];
    for (const f of fingers.values()) {
      if (f.down) {
        if (maxTime > f.timeMs) {
          f.actions.push({ type: 'pause', duration: Math.round(maxTime - f.timeMs) });
          f.timeMs = maxTime;
        }
        f.actions.push({ type: 'pointerUp', button: 0 });
        f.down = false;
      }
      sequences.push({
        type: 'pointer',
        id: `finger-${f.id}`,
        parameters: { pointerType: 'touch' },
        actions: f.actions,
      });
    }
    segments.push({ delayBeforeMs: Math.round(pendingGapMs), sequences });
    fingers = new Map();
    activeCount = 0;
    segTimeMs = 0;
    pendingGapMs = 0;
    firstDownTimeMs = null;
  };

  for (const act of actions) {
    if (act.kind === 'wait') {
      const ms = Math.max(0, act.ms);
      if (fingers.size === 0) {
        pendingGapMs += ms;
      } else {
        segTimeMs += ms;
      }
      continue;
    }

    if (act.kind === 'down') {
      if (act.pointerType !== 'touch') continue;
      if (fingers.has(act.id)) continue;
      const pt = toNative(act.x, act.y);
      const tStart =
        firstDownTimeMs !== null && segTimeMs - firstDownTimeMs <= coalesceMs
          ? firstDownTimeMs
          : segTimeMs;
      if (firstDownTimeMs === null) firstDownTimeMs = tStart;

      const list: W3cPointerAction[] = [];
      if (tStart > 0) list.push({ type: 'pause', duration: Math.round(tStart) });
      list.push({ type: 'pointerMove', duration: 0, x: pt.x, y: pt.y, origin: 'viewport' });
      list.push({ type: 'pointerDown', button: 0 });
      fingers.set(act.id, {
        id: act.id,
        actions: list,
        timeMs: tStart,
        down: true,
        lastX: pt.x,
        lastY: pt.y,
      });
      activeCount++;
      continue;
    }

    if (act.kind === 'move') {
      const f = fingers.get(act.id);
      if (!f || !f.down) continue;
      const pt = toNative(act.x, act.y);
      const gap = Math.max(0, segTimeMs - f.timeMs);
      if (gap >= pinPauseMs) {
        const holdDur = Math.max(0, gap - minMoveMs);
        if (holdDur > 0) f.actions.push({ type: 'pause', duration: Math.round(holdDur) });
        f.actions.push({ type: 'pointerMove', duration: minMoveMs, x: pt.x, y: pt.y, origin: 'viewport' });
        f.timeMs = segTimeMs;
      } else {
        const dur = Math.max(minMoveMs, Math.round(gap));
        f.actions.push({ type: 'pointerMove', duration: dur, x: pt.x, y: pt.y, origin: 'viewport' });
        f.timeMs = Math.max(segTimeMs, f.timeMs + dur);
        if (f.timeMs > segTimeMs) segTimeMs = f.timeMs;
      }
      f.lastX = pt.x;
      f.lastY = pt.y;
      continue;
    }

    if (act.kind === 'up') {
      const f = fingers.get(act.id);
      if (!f || !f.down) continue;
      if (act.x !== undefined && act.y !== undefined) {
        const pt = toNative(act.x, act.y);
        if (pt.x !== f.lastX || pt.y !== f.lastY) {
          const dur = Math.max(minMoveMs, Math.round(Math.max(0, segTimeMs - f.timeMs)));
          f.actions.push({ type: 'pointerMove', duration: dur, x: pt.x, y: pt.y, origin: 'viewport' });
          f.timeMs = Math.max(segTimeMs, f.timeMs + dur);
          f.lastX = pt.x;
          f.lastY = pt.y;
        }
      }
      const gap = Math.max(0, segTimeMs - f.timeMs);
      if (gap > 0) {
        f.actions.push({ type: 'pause', duration: Math.round(gap) });
        f.timeMs = segTimeMs;
      }
      f.actions.push({ type: 'pointerUp', button: 0 });
      f.down = false;
      activeCount--;
      if (activeCount <= 0) {
        flushSegment();
      }
      continue;
    }

    if (act.kind === 'cancel') {
      flushSegment();
    }
  }

  flushSegment();
  return segments;
}
