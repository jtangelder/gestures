import { mergePolicies, type SurfacePolicyRequirements } from '@gestures/core';
import { getElementState, isEditableElement } from './sensor-state.js';
import { computeTouchAction, type TouchActionMode } from './touch-action.js';

export { computeTouchAction, type TouchActionMode };

export interface SurfacePolicyOptions {
  readonly touchActionMode?: TouchActionMode;
  /** Suppress middle-click autoscroll and auxclick paste on non-editable surfaces (W97 / T63). */
  readonly suppressMiddleClickAutoscroll?: boolean;
  /** Suppress browser back/forward navigation on mouse side buttons 3 & 4 (W100 / T67). */
  readonly suppressSideButtonNavigation?: boolean;
  /** Suppress contextmenu triggered immediately after an active right-button drag (W92 / T65). */
  readonly suppressRightDragContextMenu?: boolean;
}

export interface PolicyLease {
  update(req: SurfacePolicyRequirements, options?: SurfacePolicyOptions): void;
  setActive(active: boolean): void;
  release(): void;
}

type SavedProp = readonly [value: string, priority: string];

interface LeaseEntry {
  req: SurfacePolicyRequirements;
  mode: TouchActionMode;
  opts: SurfacePolicyOptions;
  active: boolean;
}

interface RootLockState {
  readonly holders: Set<PolicyStack>;
  savedUserSelect: SavedProp;
  savedWebkitSelect: SavedProp;
  ac: AbortController;
}

interface TouchPointSnap {
  readonly x: number;
  readonly y: number;
  readonly t: number;
}

interface PolicyStack {
  readonly saved: Map<string, SavedProp>;
  readonly leases: Set<LeaseEntry>;
  managedTouchAction: boolean;
  rootLockDoc: Document | null;
  suppressRightDragCtx: boolean;
  rightDragged: boolean;
  rightDragTimer: ReturnType<typeof setTimeout> | null;
  ctxListener: ((ev: Event) => void) | null;
  dragListener: ((ev: Event) => void) | null;
  mousedownListener: ((ev: Event) => void) | null;
  auxclickListener: ((ev: Event) => void) | null;
  sideUpListener: ((ev: Event) => void) | null;
  sidePointerUpListener: ((ev: Event) => void) | null;
  touchGuardAc: AbortController | null;
  anyActive: boolean;
  touchLock: boolean;
  touchNeedMultiLock: boolean;
  touchNeedTap2Lock: boolean;
  tap1Down: TouchPointSnap | null;
  lastTapEnd: TouchPointSnap | null;
  dragMode: 'none' | 'surface' | 'all';
  suppressDblClick: boolean;
  suppressMiddleClick: boolean;
  suppressTouchCtx: boolean;
}

export type StyleableElement = HTMLElement | SVGElement | MathMLElement;

const MANAGED_PROPS = [
  'touch-action',
  'user-select',
  '-webkit-user-select',
  '-webkit-touch-callout',
  '-webkit-user-drag',
] as const;
const POLICY_STACKS = /* @__PURE__ */ new WeakMap<StyleableElement, PolicyStack>();
const ROOT_SELECTION_LOCKS = /* @__PURE__ */ new WeakMap<Document, RootLockState>();

/** Applies a managed CSS property (skipping redundant writes), or restores its exact pre-attach value and !important priority. */
function applyOrRestoreProp(
  style: CSSStyleDeclaration,
  saved: Map<string, SavedProp>,
  prop: string,
  value: string,
): void {
  const original = saved.get(prop);
  const nextVal = value || (original?.[0] ?? '');
  const nextPrio = value ? '' : (original?.[1] ?? '');
  if (style.getPropertyValue(prop) === nextVal && style.getPropertyPriority(prop) === nextPrio) return;
  if (nextVal) style.setProperty(prop, nextVal, nextPrio);
  else style.removeProperty(prop);
}

/**
 * Per-Document root selection lock on `document.documentElement` (W108 / W109 / T71 / T72):
 * tracks active PolicyStack holders in a Set so off-surface drags never highlight sibling text,
 * and fail-safe release on blur/pagehide/hide clears every holder cleanly without stale ref-count drift.
 */
function setRootSelectionLock(doc: Document | null | undefined, holder: PolicyStack, acquire: boolean): void {
  if (!doc || !doc.documentElement) return;
  const root = doc.documentElement;
  let state = ROOT_SELECTION_LOCKS.get(doc);

  if (acquire) {
    if (!state) {
      const style = root.style;
      const ac = new AbortController();
      state = {
        holders: new Set(),
        savedUserSelect: [style.getPropertyValue('user-select'), style.getPropertyPriority('user-select')],
        savedWebkitSelect: [style.getPropertyValue('-webkit-user-select'), style.getPropertyPriority('-webkit-user-select')],
        ac,
      };
      ROOT_SELECTION_LOCKS.set(doc, state);
      style.setProperty('user-select', 'none');
      style.setProperty('-webkit-user-select', 'none');

      doc.addEventListener(
        'selectstart',
        (ev) => {
          const origin = ev.composedPath?.()[0] ?? ev.target;
          if (!isEditableElement(origin) && ev.cancelable) ev.preventDefault();
        },
        { signal: ac.signal },
      );

      // Fail-safe release if window loses focus mid-drag so document never stays locked unselectable
      const forceRelease = () => {
        const cur = ROOT_SELECTION_LOCKS.get(doc);
        if (!cur) return;
        for (const h of cur.holders) h.rootLockDoc = null;
        cur.holders.clear();
        releaseRootLock(doc, cur);
      };
      const win = doc.defaultView;
      if (win && typeof win.addEventListener === 'function') {
        win.addEventListener('blur', forceRelease, { passive: true, signal: ac.signal });
        win.addEventListener('pagehide', forceRelease, { passive: true, signal: ac.signal });
      }
      doc.addEventListener(
        'visibilitychange',
        () => {
          if (doc.visibilityState === 'hidden') forceRelease();
        },
        { passive: true, signal: ac.signal },
      );
    }
    state.holders.add(holder);
  } else if (state) {
    state.holders.delete(holder);
    if (state.holders.size === 0) releaseRootLock(doc, state);
  }
}

function releaseRootLock(doc: Document, state: RootLockState): void {
  state.ac.abort();
  ROOT_SELECTION_LOCKS.delete(doc);
  const style = doc.documentElement?.style;
  if (!style) return;
  const [uVal, uPrio] = state.savedUserSelect;
  if (uVal) style.setProperty('user-select', uVal, uPrio);
  else style.removeProperty('user-select');
  const [wVal, wPrio] = state.savedWebkitSelect;
  if (wVal) style.setProperty('-webkit-user-select', wVal, wPrio);
  else style.removeProperty('-webkit-user-select');
}

/** Lazily binds or detaches an element listener based on whether the policy feature is currently required. */
function syncElementListener(
  el: StyleableElement,
  eventName: string,
  enabled: boolean,
  current: ((ev: Event) => void) | null,
  factory?: () => (ev: Event) => void,
): ((ev: Event) => void) | null {
  if (enabled && !current && factory) {
    const listener = factory();
    el.addEventListener(eventName, listener);
    return listener;
  }
  if (!enabled && current) {
    el.removeEventListener(eventName, current);
    return null;
  }
  return current;
}

/** W100 / T67: Opt-in side-button (back/forward buttons 3 & 4) navigation suppression. */
function suppressSideButton(raw: Event): void {
  const ev = raw as MouseEvent;
  if ((ev.button === 3 || ev.button === 4) && ev.cancelable) ev.preventDefault();
}

/**
 * Conditional non-passive touch guard for `touchActionMode: 'pan-y' | 'pan-x'`:
 * keeps native 1-finger scrolling untouched when idle, while calling `preventDefault()` ONLY when
 * 2+ fingers land (pinch/rotate/2F-pan), a continuous gesture is active (e.g. `hold -> pan`),
 * or a rapid Tap #2 moves vertically (e.g. `quickScale`), with zero hot-path layout reads.
 */
function syncTouchScrollGuard(el: StyleableElement, stack: PolicyStack, enabled: boolean): void {
  if (!enabled) {
    if (stack.touchGuardAc) {
      stack.touchGuardAc.abort();
      stack.touchGuardAc = null;
    }
    stack.touchLock = false;
    stack.tap1Down = null;
    stack.lastTapEnd = null;
    return;
  }
  if (stack.touchGuardAc) return;
  const ac = new AbortController();
  stack.touchGuardAc = ac;
  const nonPassive: AddEventListenerOptions = { passive: false, signal: ac.signal };
  const passive: AddEventListenerOptions = { passive: true, signal: ac.signal };

  el.addEventListener(
    'touchstart',
    (raw) => {
      const ev = raw as TouchEvent;
      const origin = ev.composedPath?.()[0] ?? ev.target;
      if (isEditableElement(origin)) return;
      const touches = ev.touches;
      if (touches.length >= 2 && stack.touchNeedMultiLock) {
        stack.touchLock = true;
        stack.tap1Down = null;
        stack.lastTapEnd = null;
        if (ev.cancelable) ev.preventDefault();
        return;
      }
      if (touches.length === 1) {
        const pt = touches[0];
        if (!pt) return;
        const prev = stack.lastTapEnd;
        if (
          stack.touchNeedTap2Lock &&
          prev &&
          ev.timeStamp - prev.t <= 300 &&
          (Number.isNaN(prev.x) || Math.hypot(pt.clientX - prev.x, pt.clientY - prev.y) <= 80)
        ) {
          // Arm move-only lock for tap-and-a-half (quickScale) without breaking double-tap clicks/focus
          stack.touchLock = true;
          stack.tap1Down = null;
          stack.lastTapEnd = null;
        } else {
          stack.touchLock = false;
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
      const origin = ev.composedPath?.()[0] ?? ev.target;
      if (isEditableElement(origin)) return;
      const touches = ev.touches;
      if (stack.tap1Down && touches.length === 1) {
        const pt = touches[0];
        if (pt && Math.hypot(pt.clientX - stack.tap1Down.x, pt.clientY - stack.tap1Down.y) > 12) {
          stack.tap1Down = null;
        }
      }
      if (touches.length >= 2 && stack.touchNeedMultiLock) {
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
      if (ev.touches.length === 0) {
        if (stack.tap1Down && !stack.anyActive && !stack.touchLock && ev.timeStamp - stack.tap1Down.t <= 300) {
          stack.lastTapEnd = { x: stack.tap1Down.x, y: stack.tap1Down.y, t: ev.timeStamp };
        }
        stack.tap1Down = null;
        stack.touchLock = false;
      }
    },
    passive,
  );

  el.addEventListener(
    'touchcancel',
    (raw) => {
      const ev = raw as TouchEvent;
      if (ev.touches.length === 0) {
        stack.tap1Down = null;
        stack.lastTapEnd = null;
        stack.touchLock = false;
      }
    },
    passive,
  );
}

function teardownPolicyStack(el: StyleableElement, stack: PolicyStack): void {
  // Restore every managed inline property and priority once the final lease releases (T53)
  if (stack.rightDragTimer !== null) {
    clearTimeout(stack.rightDragTimer);
    stack.rightDragTimer = null;
  }
  if (stack.rootLockDoc) {
    setRootSelectionLock(stack.rootLockDoc, stack, false);
    stack.rootLockDoc = null;
  }
  syncTouchScrollGuard(el, stack, false);
  for (const prop of stack.saved.keys()) applyOrRestoreProp(el.style, stack.saved, prop, '');
  stack.ctxListener = syncElementListener(el, 'contextmenu', false, stack.ctxListener);
  stack.dragListener = syncElementListener(el, 'dragstart', false, stack.dragListener);
  stack.mousedownListener = syncElementListener(el, 'mousedown', false, stack.mousedownListener);
  stack.auxclickListener = syncElementListener(el, 'auxclick', false, stack.auxclickListener);
  stack.sideUpListener = syncElementListener(el, 'mouseup', false, stack.sideUpListener);
  stack.sidePointerUpListener = syncElementListener(el, 'pointerup', false, stack.sidePointerUpListener);
  POLICY_STACKS.delete(el);
}

function syncPolicyListeners(
  el: StyleableElement,
  stack: PolicyStack,
  merged: SurfacePolicyRequirements,
  editable: boolean,
  anyActive: boolean,
  optMiddle: boolean,
  optSide: boolean,
  optRightDrag: boolean,
): void {
  const elState = getElementState(el);
  const selMode = merged.suppressSelection ?? 'none';
  const dragMode = merged.suppressNativeDrag ?? 'none';
  stack.dragMode = dragMode;

  // Track right-button drag suppression state specifically (button 2) and auto-disarm after release (W92 / T65)
  stack.suppressRightDragCtx = optRightDrag;
  if (optRightDrag && anyActive && elState.lastPointerType === 'mouse' && (elState.lastMouseButton === 2 || elState.lastMouseButton === undefined)) {
    if (stack.rightDragTimer !== null) {
      clearTimeout(stack.rightDragTimer);
      stack.rightDragTimer = null;
    }
    stack.rightDragged = true;
  } else if (!anyActive && stack.rightDragged && stack.rightDragTimer === null) {
    // Disarm shortly after pointerup so a later unrelated right-click is never swallowed
    stack.rightDragTimer = setTimeout(() => {
      stack.rightDragTimer = null;
      stack.rightDragged = false;
    }, 50);
  }

  // W104 / WP07 / W92: Suppress touch & pen contextmenu (NEVER keyboard/AT pointerType === '') and optional post-right-drag contextmenu
  stack.suppressTouchCtx = Boolean(merged.suppressTouchContextMenu);
  stack.ctxListener = syncElementListener(
    el,
    'contextmenu',
    stack.suppressTouchCtx || optRightDrag,
    stack.ctxListener,
    () => (ev) => {
      if (!ev.cancelable) return;
      const rawPtr = (ev as MouseEvent & { readonly pointerType?: string }).pointerType;
      if (stack.suppressTouchCtx) {
        // Explicit !== undefined prevents keyboard/AT contextmenu (pointerType: '') from falling back to stale lastPointerType
        const isTouchOrPen =
          rawPtr !== undefined
            ? rawPtr === 'touch' || rawPtr === 'pen'
            : getElementState(el).lastPointerType === 'touch' || getElementState(el).lastPointerType === 'pen';
        if (isTouchOrPen) {
          ev.preventDefault();
          return;
        }
      }
      if (stack.suppressRightDragCtx && stack.rightDragged) {
        stack.rightDragged = false;
        if (stack.rightDragTimer !== null) {
          clearTimeout(stack.rightDragTimer);
          stack.rightDragTimer = null;
        }
        if (rawPtr === undefined || rawPtr === 'mouse') ev.preventDefault();
      }
    },
  );

  // W110 / T71: Suppress native HTML5 dragstart unless selectionArbiterPlugin yielded to native text drag
  stack.dragListener = syncElementListener(el, 'dragstart', dragMode !== 'none', stack.dragListener, () => (ev) => {
    if (!ev.cancelable || getElementState(el).selectionYielded) return;
    const origin = ev.composedPath?.()[0] ?? ev.target;
    if (stack.dragMode === 'surface' && isEditableElement(origin)) return;
    ev.preventDefault();
  });

  // WM08 / T66 (double-click selection) + W97 / T63 (middle-click autoscroll) share one mousedown listener
  stack.suppressDblClick = !editable && selMode !== 'none';
  stack.suppressMiddleClick = !editable && (Boolean(merged.suppressMiddleClickAutoscroll) || optMiddle);
  stack.mousedownListener = syncElementListener(
    el,
    'mousedown',
    stack.suppressDblClick || stack.suppressMiddleClick,
    stack.mousedownListener,
    () => (raw) => {
      const ev = raw as MouseEvent;
      if (!ev.cancelable) return;
      const origin = ev.composedPath?.()[0] ?? ev.target;
      if (isEditableElement(origin)) return;
      if (stack.suppressMiddleClick && ev.button === 1) {
        ev.preventDefault();
        return;
      }
      if (stack.suppressDblClick && ev.button === 0 && ev.detail > 1 && !getElementState(el).selectionYielded) {
        ev.preventDefault();
      }
    },
  );

  // W97 / T63: Prevent Linux/browser middle-click auxclick paste/navigation on middle-drag pan surfaces
  stack.auxclickListener = syncElementListener(
    el,
    'auxclick',
    stack.suppressMiddleClick,
    stack.auxclickListener,
    () => (raw) => {
      const ev = raw as MouseEvent;
      const origin = ev.composedPath?.()[0] ?? ev.target;
      if (ev.button === 1 && ev.cancelable && !isEditableElement(origin)) ev.preventDefault();
    },
  );

  stack.sideUpListener = syncElementListener(el, 'mouseup', optSide, stack.sideUpListener, () => suppressSideButton);
  stack.sidePointerUpListener = syncElementListener(
    el,
    'pointerup',
    optSide,
    stack.sidePointerUpListener,
    () => suppressSideButton,
  );
}

function syncPolicyStack(el: StyleableElement, stack: PolicyStack, fromUpdate?: boolean): void {
  if (stack.leases.size === 0) {
    teardownPolicyStack(el, stack);
    return;
  }

  const allReqs: SurfacePolicyRequirements[] = [];
  const managedReqs: SurfacePolicyRequirements[] = [];
  let hasAuto = false;
  let hasPanY = false;
  let hasPanX = false;
  let anyActive = false;
  let optMiddle = false;
  let optSide = false;
  let optRightDrag = false;
  for (const lease of stack.leases) {
    allReqs.push(lease.req);
    if (lease.mode !== 'manual') {
      managedReqs.push(lease.req);
      if (lease.mode === 'auto') hasAuto = true;
      else if (lease.mode === 'pan-y') hasPanY = true;
      else if (lease.mode === 'pan-x') hasPanX = true;
    }
    if (lease.active) anyActive = true;
    if (lease.opts.suppressMiddleClickAutoscroll) optMiddle = true;
    if (lease.opts.suppressSideButtonNavigation) optSide = true;
    if (lease.opts.suppressRightDragContextMenu) optRightDrag = true;
  }
  const merged = mergePolicies(allReqs);
  const editable = isEditableElement(el);
  const style = el.style;
  stack.anyActive = anyActive;

  // W29: Never narrow touch-action on editable elements; isolate manual leases & restore on managed->manual
  const cssMode: Exclude<TouchActionMode, 'manual'> =
    hasAuto || (hasPanY && hasPanX) ? 'auto' : hasPanY ? 'pan-y' : hasPanX ? 'pan-x' : 'auto';
  const managedMerged = managedReqs.length > 0 ? mergePolicies(managedReqs) : null;
  if (managedMerged && !editable) {
    stack.managedTouchAction = true;
    applyOrRestoreProp(style, stack.saved, 'touch-action', computeTouchAction(managedMerged, cssMode));
  } else if (stack.managedTouchAction) {
    stack.managedTouchAction = false;
    applyOrRestoreProp(style, stack.saved, 'touch-action', '');
  }

  const elState = getElementState(el);
  const wasTap2Lock = stack.touchNeedTap2Lock;
  const wantsGuard =
    Boolean(managedMerged) &&
    !editable &&
    (Boolean(managedMerged?.deferTouch) ||
      (cssMode === 'pan-y' && Boolean(managedMerged?.claimPinchZoom || managedMerged?.claimPanY)) ||
      (cssMode === 'pan-x' && Boolean(managedMerged?.claimPinchZoom || managedMerged?.claimPanX)));
  // Keep an already-armed conditional touch guard attached until the active touch lifts (W25: mid-touch CSS touch-action narrowing doesn't take effect until next touchstart)
  const needTouchGuard =
    wantsGuard || (Boolean(stack.touchGuardAc) && (anyActive || (elState.activeTouchCount ?? 0) > 0));
  stack.touchNeedMultiLock = Boolean(managedMerged?.claimPinchZoom || (managedMerged?.minContacts ?? 1) >= 2);
  stack.touchNeedTap2Lock = Boolean(managedMerged?.claimPinchZoom);
  syncTouchScrollGuard(el, stack, needTouchGuard);
  if (
    fromUpdate &&
    !wasTap2Lock &&
    stack.touchNeedTap2Lock &&
    !(elState.activeTouchCount ?? 0) &&
    !stack.lastTapEnd &&
    elState.lastPointerUpTime !== undefined
  ) {
    // Two-step recognizer (e.g. quickScale) armed after Tap #1 lifted: seed Tap #1 end timestamp so Tap #2 touchstart locks scroll
    stack.lastTapEnd = {
      x: stack.tap1Down?.x ?? Number.NaN,
      y: stack.tap1Down?.y ?? Number.NaN,
      t: elState.lastPointerUpTime,
    };
  }

  // Never suppress selection inside editable fields (<input>, <textarea>, [contenteditable])
  const selMode = merged.suppressSelection ?? 'none';
  const suppressSel = !editable && (selMode === 'surface' || (selMode === 'while-active' && anyActive));
  const selValue = suppressSel ? 'none' : '';
  applyOrRestoreProp(style, stack.saved, 'user-select', selValue);
  applyOrRestoreProp(style, stack.saved, '-webkit-user-select', selValue);
  applyOrRestoreProp(style, stack.saved, '-webkit-touch-callout', merged.suppressCallout ? 'none' : '');

  // W108 / W109 / T72 / W119: Hold per-Document root selection lock on the exact Document where acquired
  const targetDoc = anyActive && suppressSel && !elState.selectionYielded ? el.ownerDocument : null;
  if (targetDoc !== stack.rootLockDoc) {
    if (stack.rootLockDoc) setRootSelectionLock(stack.rootLockDoc, stack, false);
    stack.rootLockDoc = targetDoc;
    if (targetDoc) setRootSelectionLock(targetDoc, stack, true);
  }

  // W73: Suppress Safari -webkit-user-drag on images/links when native drag suppression is active
  const dragMode = merged.suppressNativeDrag ?? 'none';
  applyOrRestoreProp(style, stack.saved, '-webkit-user-drag', dragMode !== 'none' && !editable ? 'none' : '');

  syncPolicyListeners(el, stack, merged, editable, anyActive, optMiddle, optSide, optRightDrag);
}

/** Applies ref-counted SurfacePolicy on HTMLElement, SVGElement, or MathMLElement, restoring exact inline styles & !important on final release. */
export function applySurfacePolicy(
  el: StyleableElement,
  req: SurfacePolicyRequirements,
  options: SurfacePolicyOptions = {},
): PolicyLease {
  let stack = POLICY_STACKS.get(el);
  if (!stack) {
    const saved = new Map<string, SavedProp>();
    for (const prop of MANAGED_PROPS) {
      saved.set(prop, [el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop)]);
    }
    stack = {
      saved,
      leases: new Set(),
      managedTouchAction: false,
      rootLockDoc: null,
      suppressRightDragCtx: false,
      rightDragged: false,
      rightDragTimer: null,
      ctxListener: null,
      dragListener: null,
      mousedownListener: null,
      auxclickListener: null,
      sideUpListener: null,
      sidePointerUpListener: null,
      touchGuardAc: null,
      anyActive: false,
      touchLock: false,
      touchNeedMultiLock: false,
      touchNeedTap2Lock: false,
      tap1Down: null,
      lastTapEnd: null,
      dragMode: 'none',
      suppressDblClick: false,
      suppressMiddleClick: false,
      suppressTouchCtx: false,
    };
    POLICY_STACKS.set(el, stack);
  }

  const entry: LeaseEntry = {
    req,
    mode: options.touchActionMode ?? 'auto',
    opts: { ...options },
    active: false,
  };
  stack.leases.add(entry);
  syncPolicyStack(el, stack);

  let released = false;
  const resync = (fromUpdate?: boolean) => {
    const current = POLICY_STACKS.get(el);
    if (current) syncPolicyStack(el, current, fromUpdate);
  };

  return {
    update(nextReq, nextOpts) {
      if (released) return;
      entry.req = nextReq;
      if (nextOpts) {
        entry.opts = { ...entry.opts, ...nextOpts };
        if (nextOpts.touchActionMode) entry.mode = nextOpts.touchActionMode;
      }
      resync(true);
    },
    setActive(active) {
      if (released || entry.active === active) return;
      entry.active = active;
      resync();
    },
    release() {
      if (released) return;
      released = true;
      const current = POLICY_STACKS.get(el);
      if (current) {
        current.leases.delete(entry);
        syncPolicyStack(el, current);
      }
    },
  };
}
