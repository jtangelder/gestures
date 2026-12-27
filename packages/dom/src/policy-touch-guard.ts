import { bindPageVisibilityCancel, eventOrigin, flatContains, isEditableElement } from './sensor-state.js';

export interface TouchPointSnap {
  readonly x: number;
  readonly y: number;
  readonly t: number;
}

export interface TouchGuardState {
  touchGuardAc: AbortController | null;
  touchGuardDoc: Document | null;
  wantsTouchGuard: boolean;
  anyActive: boolean;
  touchLock: boolean;
  touchNeedMultiLock: boolean;
  touchNeedTap2Lock: boolean;
  tap1Down: TouchPointSnap | null;
  lastTapEnd: TouchPointSnap | null;
}

function getLocalTouchInfo(
  el: Element,
  touches: TouchList,
  evTarget: EventTarget | null,
): { count: number; first: Touch | undefined } {
  let count = 0;
  let first: Touch | undefined;
  for (let i = 0; i < touches.length; i++) {
    const pt = touches[i];
    if (!pt) continue;
    const t = pt.target as Node | null | undefined;
    if (t && t !== evTarget && !flatContains(el, t)) continue;
    if (count === 0) first = pt;
    count++;
  }
  return { count, first };
}

/**
 * Element-scoped conditional touch guard for deferred steps (`sequence`) and scroll-preserving
 * multi-touch modes (`touchActionMode: 'pan-y' | 'pan-x'`). Bound ONLY when needed:
 * keeps native 1-finger scrolling untouched when idle, while calling `preventDefault()` ONLY when
 * 2+ fingers land (pinch/rotate/2F-pan), a continuous gesture is active (e.g. `hold -> pan`),
 * or a rapid Tap #2 moves vertically (e.g. `quickScale`), with zero hot-path layout reads.
 */
export function syncTouchScrollGuard(el: Element, stack: TouchGuardState, enabled: boolean): void {
  const doc = el.ownerDocument;
  if (!enabled) {
    if (stack.touchGuardAc) {
      stack.touchGuardAc.abort();
      stack.touchGuardAc = null;
    }
    stack.touchGuardDoc = null;
    stack.touchLock = false;
    stack.tap1Down = null;
    stack.lastTapEnd = null;
    return;
  }
  if (stack.touchGuardAc) {
    if (stack.touchGuardDoc === doc) return;
    stack.touchGuardAc.abort();
    stack.touchGuardAc = null;
    stack.touchGuardDoc = null;
    stack.touchLock = false;
    stack.tap1Down = null;
    stack.lastTapEnd = null;
  }
  const ac = new AbortController();
  stack.touchGuardAc = ac;
  stack.touchGuardDoc = doc;
  const nonPassive: AddEventListenerOptions = { passive: false, signal: ac.signal };
  const passive: AddEventListenerOptions = { passive: true, signal: ac.signal };
  let cachedOrigin: EventTarget | null = null;
  let cachedEditable = false;

  const isOriginEditable = (origin: EventTarget | null): boolean => {
    if (origin !== cachedOrigin) {
      cachedOrigin = origin;
      cachedEditable = isEditableElement(origin);
    }
    return cachedEditable;
  };

  const resetTouchState = () => {
    stack.tap1Down = null;
    stack.lastTapEnd = null;
    stack.touchLock = false;
    cachedOrigin = null;
    cachedEditable = false;
  };
  bindPageVisibilityCancel(doc, resetTouchState, ac.signal);

  el.addEventListener(
    'touchstart',
    (raw) => {
      const ev = raw as TouchEvent;
      const { count, first: pt } = getLocalTouchInfo(el, ev.touches, ev.target);
      const editable = isOriginEditable(eventOrigin(ev));
      if (editable) {
        if (count === 1) {
          stack.tap1Down = null;
          stack.lastTapEnd = null;
          stack.touchLock = false;
        }
        return;
      }
      if (count >= 2) {
        stack.tap1Down = null;
        stack.lastTapEnd = null;
        if (stack.touchNeedMultiLock) {
          stack.touchLock = true;
          if (ev.cancelable) ev.preventDefault();
        } else {
          stack.touchLock = false;
        }
        return;
      }
      if (count === 1 && pt) {
        const prev = stack.lastTapEnd;
        const dtTap2 = prev ? ev.timeStamp - prev.t : -1;
        if (
          stack.touchNeedTap2Lock &&
          prev &&
          dtTap2 >= 0 &&
          dtTap2 <= 300 &&
          Math.hypot(pt.clientX - prev.x, pt.clientY - prev.y) <= 80
        ) {
          // Arm move-only lock for tap-and-a-half (quickScale) without breaking double-tap clicks/focus
          stack.touchLock = true;
          stack.tap1Down = null;
          stack.lastTapEnd = null;
        } else {
          stack.touchLock = false;
          stack.lastTapEnd = null;
          stack.tap1Down = { x: pt.clientX, y: pt.clientY, t: ev.timeStamp };
        }
      }
    },
    nonPassive,
  );

  el.addEventListener(
    'touchmove',
    (raw) => {
      const ev = raw as TouchEvent;
      if (isOriginEditable(eventOrigin(ev))) return;
      const { count, first: pt } = getLocalTouchInfo(el, ev.touches, ev.target);
      if (stack.tap1Down && count === 1 && pt) {
        if (Math.hypot(pt.clientX - stack.tap1Down.x, pt.clientY - stack.tap1Down.y) > 12) {
          stack.tap1Down = null;
        }
      }
      if (count >= 2 && stack.touchNeedMultiLock) {
        stack.touchLock = true;
      }
      if ((stack.touchLock || stack.anyActive) && ev.cancelable) {
        ev.preventDefault();
      }
    },
    nonPassive,
  );

  el.addEventListener(
    'touchend',
    (raw) => {
      const ev = raw as TouchEvent;
      if (getLocalTouchInfo(el, ev.touches, ev.target).count === 0) {
        const dtTap1 = stack.tap1Down ? ev.timeStamp - stack.tap1Down.t : -1;
        if (stack.tap1Down && !stack.anyActive && !stack.touchLock && dtTap1 >= 0 && dtTap1 <= 500) {
          stack.lastTapEnd = { x: stack.tap1Down.x, y: stack.tap1Down.y, t: ev.timeStamp };
        }
        stack.tap1Down = null;
        stack.touchLock = false;
        cachedOrigin = null;
        cachedEditable = false;
        if (!stack.wantsTouchGuard && !stack.anyActive) {
          syncTouchScrollGuard(el, stack, false);
        }
      }
    },
    passive,
  );

  el.addEventListener(
    'touchcancel',
    (raw) => {
      const ev = raw as TouchEvent;
      if (getLocalTouchInfo(el, ev.touches, ev.target).count === 0) {
        resetTouchState();
        if (!stack.wantsTouchGuard && !stack.anyActive) {
          syncTouchScrollGuard(el, stack, false);
        }
      }
    },
    passive,
  );
}
