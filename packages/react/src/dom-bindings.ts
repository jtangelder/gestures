import type { DeviceKind } from '@gestures/core';
import { onScrollEnd } from '@gestures/dom/helpers';
import { sign, type HoverState, type ScrollState, type Vector2 } from './gesture-state.js';
import { DEFAULT_IDLE_MS } from './react-recognizers.js';
import { buildCommonState, type EmitterContext } from './stream-emitters.js';

export interface HoverTracker {
  abort: AbortController | null;
  active: boolean;
  startTime: number;
  lastTime: number;
  lastXy: Vector2;
  lastDeviceKind: DeviceKind;
  lastShift: boolean;
  lastAlt: boolean;
  lastCtrl: boolean;
  lastMeta: boolean;
  memo: unknown;
}

export interface ScrollTracker {
  abort: AbortController | null;
  cleanupScrollEnd: (() => void) | null;
  active: boolean;
  startTime: number;
  startPos: Vector2;
  lastPos: Vector2;
  lastTime: number;
  boundIdleMs: number;
  memo: unknown;
}

export function createHoverTracker(): HoverTracker {
  return {
    abort: null,
    active: false,
    startTime: 0,
    lastTime: 0,
    lastXy: [0, 0],
    lastDeviceKind: 'mouse',
    lastShift: false,
    lastAlt: false,
    lastCtrl: false,
    lastMeta: false,
    memo: undefined,
  };
}

export function createScrollTracker(): ScrollTracker {
  return {
    abort: null,
    cleanupScrollEnd: null,
    active: false,
    startTime: 0,
    startPos: [0, 0],
    lastPos: [0, 0],
    lastTime: 0,
    boundIdleMs: DEFAULT_IDLE_MS,
    memo: undefined,
  };
}

export function unbindHoverListener(tracker: HoverTracker): void {
  if (tracker.abort) {
    tracker.abort.abort();
    tracker.abort = null;
  }
  tracker.active = false;
}

export function unbindScrollListener(tracker: ScrollTracker): void {
  if (tracker.cleanupScrollEnd) {
    tracker.cleanupScrollEnd();
    tracker.cleanupScrollEnd = null;
  }
  if (tracker.abort) {
    tracker.abort.abort();
    tracker.abort = null;
  }
  tracker.active = false;
}

const POST_TOUCH_HOVER_SUPPRESS_MS = 500;
const lastDocTouchTimes = new WeakMap<Document, number>();
interface DocTouchTracker {
  count: number;
  abort: AbortController;
}
const docTouchTrackers = new WeakMap<Document, DocTouchTracker>();

function recordDocTouch(doc: Document, timeStamp: number): void {
  if (timeStamp > (lastDocTouchTimes.get(doc) ?? -Infinity)) {
    lastDocTouchTimes.set(doc, timeStamp);
  }
}

function retainDocTouchListeners(doc: Document, signal: AbortSignal): void {
  let entry = docTouchTrackers.get(doc);
  if (!entry) {
    const abort = new AbortController();
    entry = { count: 0, abort };
    const record = (raw: Event) => {
      const ev = raw as PointerEvent;
      if (ev.pointerType === 'touch') recordDocTouch(doc, ev.timeStamp);
    };
    doc.addEventListener('pointerdown', record, { capture: true, passive: true, signal: abort.signal });
    doc.addEventListener('pointerup', record, { capture: true, passive: true, signal: abort.signal });
    doc.addEventListener('pointercancel', record, { capture: true, passive: true, signal: abort.signal });
    docTouchTrackers.set(doc, entry);
  }
  entry.count++;
  const retained = entry;
  signal.addEventListener(
    'abort',
    () => {
      if (--retained.count === 0) {
        retained.abort.abort();
        docTouchTrackers.delete(doc);
      }
    },
    { once: true },
  );
}

export function bindHoverListener(ctx: EmitterContext, tracker: HoverTracker): void {
  tracker.abort = new AbortController();
  const signal = tracker.abort.signal;
  const doc = ctx.element.ownerDocument;
  if (doc) retainDocTouchListeners(doc, signal);

  const cancelHover = () => {
    if (!tracker.active) return;
    tracker.active = false;
    const state: HoverState = {
      active: false,
      first: false,
      last: true,
      canceled: true,
      cancel: cancelHover,
      target: ctx.element,
      timeStamp: tracker.lastTime,
      elapsedTime: Math.max(0, tracker.lastTime - tracker.startTime),
      args: ctx.getArgs(),
      memo: tracker.memo,
      shiftKey: tracker.lastShift,
      altKey: tracker.lastAlt,
      ctrlKey: tracker.lastCtrl,
      metaKey: tracker.lastMeta,
      hovering: false,
      xy: tracker.lastXy,
      deviceKind: tracker.lastDeviceKind,
    };
    const ret = ctx.getSnapshot().handlers.onHover?.(state);
    if (ret !== undefined) tracker.memo = ret;
  };

  const handlePointer = (entering: boolean) => (raw: Event) => {
    const ev = raw as PointerEvent;
    const snapshot = ctx.getSnapshot();
    const mouseOnly = snapshot.config.hover?.mouseOnly !== false;
    const deviceKind = (ev.pointerType || 'unknown') as DeviceKind;
    if (deviceKind === 'touch') {
      if (doc) recordDocTouch(doc, ev.timeStamp);
      if (mouseOnly) return;
    } else if (mouseOnly && entering && deviceKind === 'mouse') {
      const dt = ev.timeStamp - (doc ? (lastDocTouchTimes.get(doc) ?? -Infinity) : -Infinity);
      if (dt >= 0 && dt < POST_TOUCH_HOVER_SUPPRESS_MS) return;
    }
    if (entering === tracker.active) return;

    tracker.active = entering;
    tracker.lastTime = ev.timeStamp;
    tracker.lastXy = [ev.clientX, ev.clientY];
    tracker.lastDeviceKind = deviceKind;
    tracker.lastShift = Boolean(ev.shiftKey);
    tracker.lastAlt = Boolean(ev.altKey);
    tracker.lastCtrl = Boolean(ev.ctrlKey);
    tracker.lastMeta = Boolean(ev.metaKey);
    if (entering) {
      tracker.startTime = ev.timeStamp;
      tracker.memo = undefined;
    }

    const state: HoverState = {
      active: entering,
      first: entering,
      last: !entering,
      canceled: false,
      cancel: cancelHover,
      target: ctx.element,
      timeStamp: ev.timeStamp,
      elapsedTime: entering ? 0 : Math.max(0, ev.timeStamp - tracker.startTime),
      args: ctx.getArgs(),
      memo: tracker.memo,
      shiftKey: tracker.lastShift,
      altKey: tracker.lastAlt,
      ctrlKey: tracker.lastCtrl,
      metaKey: tracker.lastMeta,
      hovering: entering,
      xy: tracker.lastXy,
      deviceKind,
    };
    const ret = snapshot.handlers.onHover?.(state);
    if (ret !== undefined) tracker.memo = ret;
  };

  ctx.element.addEventListener('pointerenter', handlePointer(true), { passive: true, signal });
  ctx.element.addEventListener('pointerleave', handlePointer(false), { passive: true, signal });
}

export function bindScrollListener(ctx: EmitterContext, tracker: ScrollTracker): void {
  tracker.abort = new AbortController();
  const signal = tracker.abort.signal;
  const idleMs = ctx.getSnapshot().config.scroll?.idleMs ?? DEFAULT_IDLE_MS;
  tracker.boundIdleMs = idleMs;

  const finishScroll = (timeStamp: number, canceled: boolean) => {
    if (!tracker.active) return;
    tracker.active = false;
    const [sx, sy] = tracker.lastPos;
    const state: ScrollState = {
      ...buildCommonState(
        ctx,
        timeStamp,
        tracker.startTime,
        0,
        tracker.memo,
        {
          active: false,
          first: false,
          last: true,
          canceled,
        },
        cancelScroll,
      ),
      xy: [sx, sy],
      delta: [0, 0],
      movement: [sx - tracker.startPos[0], sy - tracker.startPos[1]],
      offset: [sx, sy],
      direction: [0, 0],
      velocity: [0, 0],
      scrolling: false,
    };
    const handlers = ctx.getSnapshot().handlers;
    const ret = handlers.onScroll?.(state);
    if (ret !== undefined) tracker.memo = ret;
    handlers.onScrollEnd?.({ ...state, memo: tracker.memo });
  };

  const cancelScroll = () => finishScroll(tracker.lastTime, true);

  ctx.element.addEventListener(
    'scroll',
    (ev) => {
      const sx = ctx.element.scrollLeft;
      const sy = ctx.element.scrollTop;
      const now = ev.timeStamp;
      const isFirst = !tracker.active;

      if (isFirst) {
        tracker.active = true;
        tracker.startTime = now;
        tracker.startPos = [sx, sy];
        tracker.lastPos = [sx, sy];
        tracker.lastTime = now;
        tracker.memo = undefined;
      }

      const dx = isFirst ? 0 : sx - tracker.lastPos[0];
      const dy = isFirst ? 0 : sy - tracker.lastPos[1];
      const dt = isFirst ? 16 : Math.max(1, now - tracker.lastTime);
      const vx = isFirst ? 0 : (dx / dt) * 1000;
      const vy = isFirst ? 0 : (dy / dt) * 1000;
      tracker.lastPos = [sx, sy];
      tracker.lastTime = now;

      const state: ScrollState = {
        ...buildCommonState(
          ctx,
          now,
          tracker.startTime,
          0,
          tracker.memo,
          {
            active: true,
            first: isFirst,
            last: false,
            canceled: false,
          },
          cancelScroll,
        ),
        xy: [sx, sy],
        delta: [dx, dy],
        movement: [sx - tracker.startPos[0], sy - tracker.startPos[1]],
        offset: [sx, sy],
        direction: [sign(dx), sign(dy)],
        velocity: [vx, vy],
        scrolling: true,
      };

      const handlers = ctx.getSnapshot().handlers;
      if (isFirst) {
        const startRet = handlers.onScrollStart?.(state);
        if (startRet !== undefined) tracker.memo = startRet;
      }
      if (!tracker.active) return;
      const ret = handlers.onScroll?.({ ...state, memo: tracker.memo });
      if (ret !== undefined) tracker.memo = ret;
    },
    { passive: true, signal },
  );

  // Reuse @gestures/dom's progressive scrollend helper so browsers with native scrollend never fire prematurely
  tracker.cleanupScrollEnd = onScrollEnd(
    ctx.element,
    (ev) => finishScroll(ev?.timeStamp ?? tracker.lastTime + idleMs, false),
    { signal, fallbackMs: idleMs },
  );
}
