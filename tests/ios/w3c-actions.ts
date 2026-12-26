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

/** OS edge-swipe & chrome exclusion insets preventing system gesture hijacking. */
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

interface SegmentEvent {
  readonly id: number;
  readonly timeMs: number;
  readonly kind: 'down' | 'move' | 'up';
  readonly x: number;
  readonly y: number;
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
 *
 * Every segment emits lockstep tick-synchronized columns across all participating finger sequences
 * and supports reusing a lifted finger ID while other fingers remain pressed.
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
    const padX = Math.min(4, rect.width * 0.5);
    const padY = Math.min(4, rect.height * 0.5);
    const cx = rect.left + Math.max(padX, Math.min(rect.width - padX, lx));
    const cy = rect.top + Math.max(padY, Math.min(rect.height - padY, ly));
    return toScreenPoint(cx, cy, transform);
  };

  const segments: W3cDispatchSegment[] = [];
  let events: SegmentEvent[] = [];
  let fingerIds: number[] = [];
  let fingerDown = new Map<number, boolean>();
  let fingerLastPos = new Map<number, { readonly x: number; readonly y: number }>();
  let activeCount = 0;
  let segTimeMs = 0;
  let pendingGapMs = 0;
  let firstDownTimeMs: number | null = null;

  const ensureFinger = (id: number) => {
    if (!fingerDown.has(id)) {
      fingerIds.push(id);
      fingerDown.set(id, false);
    }
  };

  const flushSegment = () => {
    if (fingerIds.length === 0) return;

    // Ensure every still-down finger lifts at the segment end
    for (const id of fingerIds) {
      if (fingerDown.get(id)) {
        const pos = fingerLastPos.get(id) ?? { x: 0, y: 0 };
        events.push({ id, timeMs: segTimeMs, kind: 'up', x: pos.x, y: pos.y });
        fingerDown.set(id, false);
      }
    }

    const tracks: Array<{ id: number; actions: W3cPointerAction[] }> = fingerIds.map((id) => ({
      id,
      actions: [],
    }));

    const pushPauseTick = (dur: number) => {
      const rounded = Math.round(dur);
      if (rounded <= 0) return;
      for (const track of tracks) {
        track.actions.push({ type: 'pause', duration: rounded });
      }
    };

    const uniqueTimes = Array.from(new Set(events.map((e) => e.timeMs))).sort((a, b) => a - b);
    let cursorMs = 0;

    for (const t of uniqueTimes) {
      const atT = events.filter((e) => e.timeMs === t);
      const downs = atT.filter((e) => e.kind === 'down');
      const moves = atT.filter((e) => e.kind === 'move');
      const ups = atT.filter((e) => e.kind === 'up');
      const gap = Math.max(0, t - cursorMs);

      if (moves.length > 0) {
        const moveById = new Map<number, SegmentEvent>();
        for (const m of moves) moveById.set(m.id, m);

        if (gap >= pinPauseMs) {
          pushPauseTick(gap - minMoveMs);
          for (const track of tracks) {
            const m = moveById.get(track.id);
            track.actions.push(
              m
                ? { type: 'pointerMove', duration: minMoveMs, x: m.x, y: m.y, origin: 'viewport' }
                : { type: 'pause', duration: minMoveMs },
            );
          }
        } else {
          const moveDur = Math.max(minMoveMs, Math.round(gap));
          for (const track of tracks) {
            const m = moveById.get(track.id);
            track.actions.push(
              m
                ? { type: 'pointerMove', duration: moveDur, x: m.x, y: m.y, origin: 'viewport' }
                : { type: 'pause', duration: moveDur },
            );
          }
        }
      } else if (gap > 0) {
        pushPauseTick(gap);
      }

      // Emit ups before downs at equal timestamps so reused finger IDs lift cleanly before re-pressing
      if (ups.length > 0) {
        const upIds = new Set(ups.map((u) => u.id));
        for (const track of tracks) {
          track.actions.push(
            upIds.has(track.id)
              ? { type: 'pointerUp', button: 0 }
              : { type: 'pause', duration: 0 },
          );
        }
      }

      if (downs.length > 0) {
        const downById = new Map<number, SegmentEvent>();
        for (const d of downs) downById.set(d.id, d);
        for (const track of tracks) {
          const d = downById.get(track.id);
          track.actions.push(
            d
              ? { type: 'pointerMove', duration: 0, x: d.x, y: d.y, origin: 'viewport' }
              : { type: 'pause', duration: 0 },
          );
        }
        for (const track of tracks) {
          track.actions.push(
            downById.has(track.id)
              ? { type: 'pointerDown', button: 0 }
              : { type: 'pause', duration: 0 },
          );
        }
      }

      cursorMs = t;
    }

    const sequences: W3cActionSequence[] = tracks.map(({ id, actions: trackActions }) => ({
      type: 'pointer',
      id: `finger-${id}`,
      parameters: { pointerType: 'touch' },
      actions: trackActions,
    }));

    segments.push({ delayBeforeMs: Math.round(pendingGapMs), sequences });
    events = [];
    fingerIds = [];
    fingerDown = new Map();
    fingerLastPos = new Map();
    activeCount = 0;
    segTimeMs = 0;
    pendingGapMs = 0;
    firstDownTimeMs = null;
  };

  for (const act of actions) {
    if (act.kind === 'wait') {
      const ms = Math.max(0, act.ms);
      if (fingerIds.length === 0) {
        pendingGapMs += ms;
      } else {
        segTimeMs += ms;
      }
      continue;
    }

    if (act.kind === 'down') {
      if (act.pointerType !== 'touch') continue;
      if (fingerDown.get(act.id)) continue;
      const isNewFinger = !fingerDown.has(act.id);
      const isInitialChord = isNewFinger && events.every((e) => e.kind === 'down');
      if (!isNewFinger) {
        let maxUpMs = -Infinity;
        for (const e of events) {
          if (e.id === act.id && e.kind === 'up' && e.timeMs >= segTimeMs && e.timeMs > maxUpMs) {
            maxUpMs = e.timeMs;
          }
        }
        if (maxUpMs >= segTimeMs) segTimeMs = maxUpMs + minMoveMs;
      }
      ensureFinger(act.id);
      const pt = toNative(act.x, act.y);
      const tStart: number =
        isInitialChord && firstDownTimeMs !== null && segTimeMs - firstDownTimeMs <= coalesceMs
          ? firstDownTimeMs
          : segTimeMs;
      if (firstDownTimeMs === null) firstDownTimeMs = tStart;
      events.push({ id: act.id, timeMs: tStart, kind: 'down', x: pt.x, y: pt.y });
      fingerDown.set(act.id, true);
      fingerLastPos.set(act.id, pt);
      activeCount++;
      continue;
    }

    if (act.kind === 'move') {
      if (!fingerDown.get(act.id)) continue;
      const pt = toNative(act.x, act.y);
      const hasSameTickPrior = events.some(
        (e) => e.id === act.id && e.timeMs === segTimeMs && (e.kind === 'move' || e.kind === 'down'),
      );
      if (hasSameTickPrior) segTimeMs += minMoveMs;
      events.push({ id: act.id, timeMs: segTimeMs, kind: 'move', x: pt.x, y: pt.y });
      fingerLastPos.set(act.id, pt);
      continue;
    }

    if (act.kind === 'up') {
      if (!fingerDown.get(act.id)) continue;
      const prevPos = fingerLastPos.get(act.id) ?? { x: 0, y: 0 };
      let endPos = prevPos;
      let upTimeMs = segTimeMs;
      if (act.x !== undefined && act.y !== undefined) {
        const pt = toNative(act.x, act.y);
        if (pt.x !== prevPos.x || pt.y !== prevPos.y) {
          if (events.some((e) => e.id === act.id && e.timeMs === upTimeMs && (e.kind === 'move' || e.kind === 'down'))) {
            upTimeMs += minMoveMs;
            segTimeMs = upTimeMs;
          }
          events.push({ id: act.id, timeMs: upTimeMs, kind: 'move', x: pt.x, y: pt.y });
          endPos = pt;
          fingerLastPos.set(act.id, pt);
        }
      }
      events.push({ id: act.id, timeMs: upTimeMs, kind: 'up', x: endPos.x, y: endPos.y });
      fingerDown.set(act.id, false);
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
