import { mergePolicies, type SurfacePolicyRequirements } from '@gestures/core';
import {
  bindPageVisibilityCancel,
  eventOrigin,
  getElementState,
  isEditableElement,
  type ElementSensorState,
} from './sensor-state.js';
import { computeTouchAction, type TouchActionMode } from './touch-action.js';

export { computeTouchAction, type TouchActionMode };

export interface SurfacePolicyOptions {
  readonly touchActionMode?: TouchActionMode;
  /** Suppress middle-click autoscroll and auxclick paste on non-editable surfaces. */
  readonly suppressMiddleClickAutoscroll?: boolean;
  /** Suppress browser back/forward navigation on mouse side buttons 3 & 4. */
  readonly suppressSideButtonNavigation?: boolean;
  /** Suppress contextmenu triggered immediately after an active right-button drag. */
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
  readonly saved: Map<string, SavedProp>;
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
  readonly listenersAc: AbortController;
  mounted: boolean;
  touchActionRafId: number | null;
  managedTouchAction: boolean;
  rootLockDoc: Document | null;
  suppressRightDragCtx: boolean;
  rightButtonDown: boolean;
  rightDragged: boolean;
  rightDragTimer: ReturnType<typeof setTimeout> | null;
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
  suppressSideButtons: boolean;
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
const ROOT_SELECT_PROPS = ['user-select', '-webkit-user-select'] as const;
const POLICY_STACKS = /* @__PURE__ */ new WeakMap<StyleableElement, PolicyStack>();
const ROOT_SELECTION_LOCKS = /* @__PURE__ */ new WeakMap<Document, RootLockState>();

/** Detects WebKit engines (Safari / iOS WKWebView) via `-webkit-touch-callout`, which Blink and Gecko reject. */
function isWebKitTouchEngine(win: Window | null | undefined): boolean {
  const cssObj = (win as (Window & { CSS?: typeof CSS }) | null)?.CSS ?? globalThis.CSS;
  return Boolean(cssObj?.supports?.('-webkit-touch-callout', 'none'));
}

/**
 * Applies a managed CSS property (skipping redundant writes), or restores its exact pre-attach value and !important priority.
 * Returns `true` when the DOM inline style actually changed.
 */
function applyOrRestoreProp(
  style: CSSStyleDeclaration,
  saved: Map<string, SavedProp>,
  prop: string,
  value: string,
): boolean {
  const original = saved.get(prop);
  const nextVal = value || (original?.[0] ?? '');
  const nextPrio = value ? '' : (original?.[1] ?? '');
  if (style.getPropertyValue(prop) === nextVal && style.getPropertyPriority(prop) === nextPrio) return false;
  if (nextVal) style.setProperty(prop, nextVal, nextPrio);
  else style.removeProperty(prop);
  return true;
}

/**
 * Per-Document root selection lock on `document.documentElement`:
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
      const saved = new Map<string, SavedProp>();
      // Read ALL aliased properties before writing any (in Chromium, -webkit-user-select reflects user-select)
      for (const prop of ROOT_SELECT_PROPS) {
        saved.set(prop, [style.getPropertyValue(prop), style.getPropertyPriority(prop)]);
      }
      for (const prop of ROOT_SELECT_PROPS) {
        style.setProperty(prop, 'none');
      }
      state = { holders: new Set(), saved, ac };
      ROOT_SELECTION_LOCKS.set(doc, state);

      doc.addEventListener(
        'selectstart',
        (ev) => {
          if (!isEditableElement(eventOrigin(ev)) && ev.cancelable) ev.preventDefault();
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
      bindPageVisibilityCancel(doc, forceRelease, ac.signal);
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
  for (const prop of ROOT_SELECT_PROPS) applyOrRestoreProp(style, state.saved, prop, '');
}

/** Binds non-scroll policy listeners once per PolicyStack under a single AbortSignal, gated by live stack flags. */
function bindPolicyListeners(el: StyleableElement, stack: PolicyStack): void {
  const signal = stack.listenersAc.signal;
  const opts: AddEventListenerOptions = { signal };
  const elState = getElementState(el);

  // macOS (`NSView rightMouseDown:`) and Linux/GTK fire `contextmenu` synchronously on `pointerdown(button: 2)`
  // BEFORE the pointer moves past slop (`anyActive` is still false), whereas Windows fires `contextmenu` AFTER `pointerup`.
  // Tracking `rightButtonDown` lets `suppressRightDragContextMenu` prevent macOS/Linux early `contextmenu` (avoiding
  // DocumentDispatcher's unprevented-contextmenu cancel) while preserving Windows stationary right-click menus!
  let rightReleaseAc: AbortController | null = null;
  const clearRightDown = () => {
    stack.rightButtonDown = false;
    rightReleaseAc?.abort();
    rightReleaseAc = null;
  };
  el.addEventListener(
    'pointerdown',
    (raw) => {
      const ev = raw as PointerEvent;
      if (ev.pointerType === 'mouse' && ev.button === 2) {
        clearRightDown();
        stack.rightButtonDown = true;
        const doc = el.ownerDocument;
        const ac = (rightReleaseAc = new AbortController());
        const docOpts: AddEventListenerOptions = { capture: true, passive: true, signal: ac.signal };
        const onRightRelease = (releaseRaw: Event) => {
          const releaseEv = releaseRaw as PointerEvent;
          if (releaseEv.pointerType !== 'mouse') return;
          if (releaseEv.type === 'pointerup' && releaseEv.button !== 2 && (releaseEv.buttons & 2) !== 0) return;
          clearRightDown();
        };
        const onRightMove = (moveRaw: Event) => {
          const moveEv = moveRaw as PointerEvent;
          if (moveEv.pointerType === 'mouse' && (moveEv.buttons & 2) === 0) clearRightDown();
        };
        doc.addEventListener('pointerup', onRightRelease, docOpts);
        doc.addEventListener('pointercancel', onRightRelease, docOpts);
        doc.addEventListener('pointermove', onRightMove, docOpts);
        bindPageVisibilityCancel(doc, clearRightDown, ac.signal);
      }
    },
    { capture: true, passive: true, signal },
  );
  signal.addEventListener('abort', clearRightDown, { once: true });

  el.addEventListener(
    'contextmenu',
    (ev) => {
      if (!ev.cancelable || isEditableElement(eventOrigin(ev))) return;
      const rawPtr = (ev as MouseEvent & { readonly pointerType?: string }).pointerType;
      if (stack.suppressTouchCtx) {
        // Explicit !== undefined prevents keyboard/AT contextmenu (pointerType: '') from falling back to stale lastPointerType
        const lastPtr = elState.lastPointerType;
        const isTouchOrPen =
          rawPtr !== undefined
            ? rawPtr === 'touch' || rawPtr === 'pen'
            : lastPtr === 'touch' || lastPtr === 'pen';
        if (isTouchOrPen) {
          ev.preventDefault();
          return;
        }
      }
      if (stack.suppressRightDragCtx && (stack.rightButtonDown || stack.rightDragged)) {
        stack.rightDragged = false;
        if (stack.rightDragTimer !== null) {
          clearTimeout(stack.rightDragTimer);
          stack.rightDragTimer = null;
        }
        if (rawPtr === undefined || rawPtr === 'mouse') ev.preventDefault();
      }
    },
    opts,
  );

  el.addEventListener(
    'dragstart',
    (ev) => {
      if (stack.dragMode === 'none' || !ev.cancelable || elState.selectionYielded) return;
      if (stack.dragMode === 'surface' && isEditableElement(eventOrigin(ev))) return;
      ev.preventDefault();
    },
    opts,
  );

  el.addEventListener(
    'mousedown',
    (raw) => {
      if (!stack.suppressDblClick && !stack.suppressMiddleClick) return;
      const ev = raw as MouseEvent;
      if (!ev.cancelable || isEditableElement(eventOrigin(ev))) return;
      if (stack.suppressMiddleClick && ev.button === 1) {
        ev.preventDefault();
        return;
      }
      if (stack.suppressDblClick && ev.button === 0 && ev.detail > 1 && !elState.selectionYielded) {
        ev.preventDefault();
      }
    },
    opts,
  );

  el.addEventListener(
    'auxclick',
    (raw) => {
      if (!stack.suppressMiddleClick) return;
      const ev = raw as MouseEvent;
      if (ev.button === 1 && ev.cancelable && !isEditableElement(eventOrigin(ev))) ev.preventDefault();
    },
    opts,
  );

  const onSideUp = (raw: Event) => {
    if (!stack.suppressSideButtons) return;
    const ev = raw as MouseEvent;
    if ((ev.button === 3 || ev.button === 4) && ev.cancelable) ev.preventDefault();
  };
  el.addEventListener('mouseup', onSideUp, opts);
  el.addEventListener('pointerup', onSideUp, opts);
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
      if (isEditableElement(eventOrigin(ev))) return;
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
      if (isEditableElement(eventOrigin(ev))) return;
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
  // Restore every managed inline property and priority once the final lease releases
  if (stack.touchActionRafId !== null) {
    el.ownerDocument?.defaultView?.cancelAnimationFrame?.(stack.touchActionRafId);
    stack.touchActionRafId = null;
  }
  if (stack.rightDragTimer !== null) {
    clearTimeout(stack.rightDragTimer);
    stack.rightDragTimer = null;
  }
  if (stack.rootLockDoc) {
    setRootSelectionLock(stack.rootLockDoc, stack, false);
    stack.rootLockDoc = null;
  }
  syncTouchScrollGuard(el, stack, false);
  for (const prop of stack.saved.keys()) {
    if (prop === 'touch-action' && !stack.managedTouchAction) continue;
    applyOrRestoreProp(el.style, stack.saved, prop, '');
  }
  stack.listenersAc.abort();
  POLICY_STACKS.delete(el);
}

function syncPolicyFlags(
  stack: PolicyStack,
  elState: ElementSensorState,
  merged: SurfacePolicyRequirements,
  selMode: NonNullable<SurfacePolicyRequirements['suppressSelection']>,
  dragMode: NonNullable<SurfacePolicyRequirements['suppressNativeDrag']>,
  editable: boolean,
  anyActive: boolean,
  optMiddle: boolean,
  optSide: boolean,
  optRightDrag: boolean,
): void {
  stack.dragMode = dragMode;
  stack.suppressTouchCtx = Boolean(merged.suppressTouchContextMenu);
  // 'while-active' preserves idle double-click word selection on readable cards/lists,
  // whereas 'surface' (sliders/canvases) blocks double-click text selection unconditionally.
  stack.suppressDblClick = !editable && (selMode === 'surface' || (selMode === 'while-active' && anyActive));
  stack.suppressMiddleClick = !editable && (Boolean(merged.suppressMiddleClickAutoscroll) || optMiddle);
  stack.suppressSideButtons = optSide;

  // Track right-button drag suppression state specifically (button 2) and auto-disarm after release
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

  // Never narrow touch-action on editable elements; isolate manual leases & restore on managed->manual
  const cssMode: Exclude<TouchActionMode, 'manual'> =
    hasAuto || (hasPanY && hasPanX) ? 'auto' : hasPanY ? 'pan-y' : hasPanX ? 'pan-x' : 'auto';
  const managedMerged = managedReqs.length > 0 ? mergePolicies(managedReqs) : null;
  let taChanged = false;
  if (managedMerged && !editable) {
    stack.managedTouchAction = true;
    taChanged = applyOrRestoreProp(style, stack.saved, 'touch-action', computeTouchAction(managedMerged, cssMode));
  } else if (stack.managedTouchAction) {
    stack.managedTouchAction = false;
    taChanged = applyOrRestoreProp(style, stack.saved, 'touch-action', '');
  }
  // iOS/iPadOS WebKit caches `touch-action` in `RenderLayer::EventRegion` inside the UIProcess compositor and
  // only flushes `invalidateEventRegion` during `Page::updateRendering()`: schedule a coalesced rAF when
  // `touch-action` mutates post-mount (e.g. `quickScale` Tap #1 -> Tap #2 or `handle.update()`) so WebKit commits
  // the new region before the next `touchstart` arrives.
  if (taChanged && stack.mounted && stack.touchActionRafId === null) {
    const win = el.ownerDocument?.defaultView;
    if (win && typeof win.requestAnimationFrame === 'function' && isWebKitTouchEngine(win)) {
      stack.touchActionRafId = win.requestAnimationFrame(() => {
        stack.touchActionRafId = null;
      });
    }
  }

  const elState = getElementState(el);
  const wasTap2Lock = stack.touchNeedTap2Lock;
  const wantsGuard =
    Boolean(managedMerged) &&
    !editable &&
    (Boolean(managedMerged?.deferTouch) ||
      (cssMode === 'pan-y' && Boolean(managedMerged?.claimPinchZoom || managedMerged?.claimPanY)) ||
      (cssMode === 'pan-x' && Boolean(managedMerged?.claimPinchZoom || managedMerged?.claimPanX)));
  // Keep an already-armed conditional touch guard attached until the active touch lifts (mid-touch CSS touch-action narrowing doesn't take effect until next touchstart)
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
    elState.lastPointerType === 'touch' &&
    elState.lastPointerUpTime !== undefined &&
    (!stack.lastTapEnd || elState.lastPointerUpTime > stack.lastTapEnd.t)
  ) {
    // Two-step recognizer (e.g. quickScale) armed after Tap #1 lifted: seed Tap #1 end timestamp & coordinates
    // so Tap #2 touchstart locks scroll within 80px without locking distant touches or mouse clicks.
    const tapX = stack.tap1Down?.x ?? elState.lastPointerUpX;
    const tapY = stack.tap1Down?.y ?? elState.lastPointerUpY;
    if (tapX !== undefined && tapY !== undefined && Number.isFinite(tapX) && Number.isFinite(tapY)) {
      stack.lastTapEnd = {
        x: tapX,
        y: tapY,
        t: elState.lastPointerUpTime,
      };
    }
  }

  // Never suppress selection or iOS callout inside editable fields (<input>, <textarea>, [contenteditable])
  const selMode = merged.suppressSelection ?? 'none';
  const suppressSel = !editable && (selMode === 'surface' || (selMode === 'while-active' && anyActive));
  const selValue = suppressSel ? 'none' : '';
  applyOrRestoreProp(style, stack.saved, 'user-select', selValue);
  applyOrRestoreProp(style, stack.saved, '-webkit-user-select', selValue);
  applyOrRestoreProp(style, stack.saved, '-webkit-touch-callout', merged.suppressCallout && !editable ? 'none' : '');

  // Hold per-Document root selection lock on the exact Document where acquired
  const targetDoc = anyActive && suppressSel && !elState.selectionYielded ? el.ownerDocument : null;
  if (targetDoc !== stack.rootLockDoc) {
    if (stack.rootLockDoc) setRootSelectionLock(stack.rootLockDoc, stack, false);
    stack.rootLockDoc = targetDoc;
    if (targetDoc) setRootSelectionLock(targetDoc, stack, true);
  }

  // Suppress Safari -webkit-user-drag on images/links when native drag suppression is active
  const dragMode = merged.suppressNativeDrag ?? 'none';
  applyOrRestoreProp(style, stack.saved, '-webkit-user-drag', dragMode !== 'none' && !editable ? 'none' : '');

  syncPolicyFlags(stack, elState, merged, selMode, dragMode, editable, anyActive, optMiddle, optSide, optRightDrag);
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
      listenersAc: new AbortController(),
      mounted: false,
      touchActionRafId: null,
      managedTouchAction: false,
      rootLockDoc: null,
      suppressRightDragCtx: false,
      rightButtonDown: false,
      rightDragged: false,
      rightDragTimer: null,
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
      suppressSideButtons: false,
      suppressTouchCtx: false,
    };
    bindPolicyListeners(el, stack);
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
  stack.mounted = true;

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
