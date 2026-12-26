import { mergePolicies, type SurfacePolicyRequirements } from '@gestures/core';
import {
  applyOrRestoreProp,
  setRootSelectionLock,
  type RootLockHolder,
  type SavedProp,
} from './policy-root-lock.js';
import { syncTouchScrollGuard, type TouchGuardState, type TouchPointSnap } from './policy-touch-guard.js';
import {
  bindPageVisibilityCancel,
  eventOrigin,
  getElementState,
  isEditableElement,
  type ElementSensorState,
} from './sensor-state.js';
import { computeTouchAction, syncElementTouchAction, type TouchActionMode } from './touch-action.js';

export { computeTouchAction, type TouchActionMode };

export interface SurfacePolicyOptions {
  readonly touchActionMode?: TouchActionMode;
  /** Suppress middle-click autoscroll and auxclick paste on non-editable surfaces. */
  readonly suppressMiddleClickAutoscroll?: boolean;
  /** Suppress browser back/forward navigation on mouse side buttons 3 & 4. */
  readonly suppressSideButtonNavigation?: boolean;
  /** Suppress contextmenu triggered immediately after an active right-button drag. */
  readonly suppressRightDragContextMenu?: boolean;
  /** Preserve browser pinch-zoom on directional touch-action surfaces unless a recognizer claims pinch-zoom. */
  readonly preservePinchZoom?: boolean;
}

export interface PolicyLease {
  update(req: SurfacePolicyRequirements, options?: SurfacePolicyOptions): void;
  setActive(active: boolean): void;
  release(): void;
}

interface LeaseEntry {
  req: SurfacePolicyRequirements;
  mode: TouchActionMode;
  opts: SurfacePolicyOptions;
  active: boolean;
}

interface PolicyStack extends RootLockHolder, TouchGuardState {
  readonly saved: Map<string, SavedProp>;
  readonly leases: Set<LeaseEntry>;
  readonly listenersAc: AbortController;
  mounted: boolean;
  touchActionRafId: number | null;
  touchActionRafWin: Window | null;
  rootLockDoc: Document | null;
  suppressRightDragCtx: boolean;
  rightButtonDown: boolean;
  rightDragged: boolean;
  rightDragTimer: ReturnType<typeof setTimeout> | null;
  rightDragDocAc: AbortController | null;
  touchGuardAc: AbortController | null;
  wantsTouchGuard: boolean;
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
  'user-select',
  '-webkit-user-select',
  '-webkit-touch-callout',
  '-webkit-user-drag',
] as const;
const POLICY_STACKS = /* @__PURE__ */ new WeakMap<StyleableElement, PolicyStack>();

/** Detects WebKit engines (Safari / iOS WKWebView) via `-webkit-touch-callout`, which Blink and Gecko reject. */
function isWebKitTouchEngine(win: Window | null | undefined): boolean {
  const cssObj = (win as (Window & { CSS?: typeof CSS }) | null)?.CSS ?? globalThis.CSS;
  return Boolean(cssObj?.supports?.('-webkit-touch-callout', 'none'));
}

function clearRightDrag(stack: PolicyStack): void {
  stack.rightDragged = false;
  if (stack.rightDragTimer !== null) {
    clearTimeout(stack.rightDragTimer);
    stack.rightDragTimer = null;
  }
  if (stack.rightDragDocAc) {
    stack.rightDragDocAc.abort();
    stack.rightDragDocAc = null;
  }
}

/** Binds non-scroll policy listeners once per PolicyStack under a single AbortSignal, gated by live stack flags. */
function bindPolicyListeners(el: StyleableElement, stack: PolicyStack): void {
  const signal = stack.listenersAc.signal;
  const opts: AddEventListenerOptions = { signal };
  const elState = getElementState(el);

  // macOS (`NSView rightMouseDown:`) and Linux/GTK fire `contextmenu` synchronously on `pointerdown(button: 2)`
  // BEFORE the pointer moves past slop (`anyActive` is still false), whereas Windows fires `contextmenu` AFTER `pointerup`.
  // Tracking `rightButtonDown` lets `suppressRightDragContextMenu` prevent macOS/Linux early `contextmenu` (avoiding
  // DocumentDispatcher's unprevented-contextmenu cancel) while preserving Windows stationary right-click menus.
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
      if (stack.suppressRightDragCtx && ev.pointerType === 'mouse' && ev.button === 2) {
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
        // Explicit !== undefined prevents keyboard/AT contextmenu (pointerType: '') from falling back to stale lastPointerType.
        // When pointerType is absent (Safari / older engines), also exclude Gecko's MOZ_SOURCE_UNKNOWN (0) keyboard trigger
        // and require active touch/pen contact or a release within the 500ms long-press window.
        const lastPtr = elState.lastPointerType;
        const mozInputSource = (ev as MouseEvent & { readonly mozInputSource?: number }).mozInputSource;
        const isTouchOrPen =
          rawPtr !== undefined
            ? rawPtr === 'touch' || rawPtr === 'pen'
            : mozInputSource !== 0 &&
              (lastPtr === 'touch' || lastPtr === 'pen') &&
              ((elState.activeTouchCount ?? 0) > 0 ||
                (elState.activePenCount ?? 0) > 0 ||
                (elState.lastPointerUpTime !== undefined && ev.timeStamp - elState.lastPointerUpTime < 500));
        if (isTouchOrPen) {
          ev.preventDefault();
          return;
        }
      }
      if (
        stack.suppressRightDragCtx &&
        (stack.rightButtonDown || stack.rightDragged) &&
        (rawPtr === undefined || rawPtr === 'mouse')
      ) {
        clearRightDrag(stack);
        ev.preventDefault();
      }
    },
    opts,
  );

  el.addEventListener(
    'dragstart',
    (ev) => {
      if (stack.dragMode === 'none' || !ev.cancelable) return;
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
      if (stack.suppressDblClick && ev.button === 0 && ev.detail > 1) {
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

function teardownPolicyStack(el: StyleableElement, stack: PolicyStack): void {
  // Restore every managed inline property and priority once the final lease releases
  if (stack.touchActionRafId !== null) {
    (stack.touchActionRafWin ?? el.ownerDocument?.defaultView)?.cancelAnimationFrame?.(stack.touchActionRafId);
    stack.touchActionRafId = null;
    stack.touchActionRafWin = null;
  }
  clearRightDrag(stack);
  if (stack.rootLockDoc) {
    setRootSelectionLock(stack.rootLockDoc, stack, false);
    stack.rootLockDoc = null;
  }
  syncTouchScrollGuard(el, stack, false);
  syncElementTouchAction(el.style, getElementState(el), stack, null, isEditableElement(el));
  for (const prop of stack.saved.keys()) {
    applyOrRestoreProp(el.style, stack.saved, prop, '');
  }
  stack.listenersAc.abort();
  POLICY_STACKS.delete(el);
}

interface PolicyFlagsContext {
  readonly doc: Document | null;
  readonly stack: PolicyStack;
  readonly elState: ElementSensorState;
  readonly merged: SurfacePolicyRequirements;
  readonly selMode: NonNullable<SurfacePolicyRequirements['suppressSelection']>;
  readonly dragMode: NonNullable<SurfacePolicyRequirements['suppressNativeDrag']>;
  readonly editable: boolean;
  readonly anyActive: boolean;
  readonly optMiddle: boolean;
  readonly optSide: boolean;
  readonly optRightDrag: boolean;
}

interface AggregatedLeases {
  readonly merged: SurfacePolicyRequirements;
  readonly managedMerged: SurfacePolicyRequirements | null;
  readonly cssMode: Exclude<TouchActionMode, 'manual'>;
  readonly anyActive: boolean;
  readonly optMiddle: boolean;
  readonly optSide: boolean;
  readonly optRightDrag: boolean;
}

function aggregateLeases(leases: PolicyStack['leases']): AggregatedLeases {
  if (leases.size === 1) {
    const entry = leases.values().next().value as LeaseEntry;
    const req = entry.opts.preservePinchZoom ? { ...entry.req, preservePinchZoom: true } : entry.req;
    return {
      merged: req,
      managedMerged: entry.mode !== 'manual' ? req : null,
      cssMode: entry.mode === 'manual' ? 'auto' : entry.mode,
      anyActive: entry.active,
      optMiddle: Boolean(entry.opts.suppressMiddleClickAutoscroll),
      optSide: Boolean(entry.opts.suppressSideButtonNavigation),
      optRightDrag: Boolean(entry.opts.suppressRightDragContextMenu),
    };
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

  for (const lease of leases) {
    const req = lease.opts.preservePinchZoom ? { ...lease.req, preservePinchZoom: true } : lease.req;
    allReqs.push(req);
    if (lease.mode !== 'manual') {
      managedReqs.push(req);
      if (lease.mode === 'auto') hasAuto = true;
      else if (lease.mode === 'pan-y') hasPanY = true;
      else if (lease.mode === 'pan-x') hasPanX = true;
    }
    if (lease.active) anyActive = true;
    if (lease.opts.suppressMiddleClickAutoscroll) optMiddle = true;
    if (lease.opts.suppressSideButtonNavigation) optSide = true;
    if (lease.opts.suppressRightDragContextMenu) optRightDrag = true;
  }

  let cssMode: Exclude<TouchActionMode, 'manual'> = 'auto';
  if (!hasAuto && !(hasPanY && hasPanX)) {
    if (hasPanY) cssMode = 'pan-y';
    else if (hasPanX) cssMode = 'pan-x';
  }

  return {
    merged: mergePolicies(allReqs),
    managedMerged: managedReqs.length > 0 ? mergePolicies(managedReqs) : null,
    cssMode,
    anyActive,
    optMiddle,
    optSide,
    optRightDrag,
  };
}

function syncTouchActionStyle(
  el: StyleableElement,
  stack: PolicyStack,
  managedMerged: SurfacePolicyRequirements | null,
  cssMode: Exclude<TouchActionMode, 'manual'>,
  editable: boolean,
): void {
  const entry = managedMerged && !editable ? { policy: managedMerged, mode: cssMode } : null;
  const taChanged = syncElementTouchAction(el.style, getElementState(el), stack, entry, editable);
  // iOS/iPadOS WebKit caches `touch-action` in `RenderLayer::EventRegion` inside the UIProcess compositor and
  // only flushes `invalidateEventRegion` during `Page::updateRendering()`: schedule a coalesced rAF when
  // `touch-action` mutates post-mount (e.g. `quickScale` Tap #1 -> Tap #2 or `handle.update()`) so WebKit commits
  // the new region before the next `touchstart` arrives.
  if (!taChanged || !stack.mounted || stack.touchActionRafId !== null) return;
  const win = el.ownerDocument?.defaultView;
  if (win && typeof win.requestAnimationFrame === 'function' && isWebKitTouchEngine(win)) {
    stack.touchActionRafWin = win;
    stack.touchActionRafId = win.requestAnimationFrame(() => {
      stack.touchActionRafId = null;
      stack.touchActionRafWin = null;
    });
  }
}

function maybeSeedTap2Lock(
  stack: PolicyStack,
  elState: ElementSensorState,
  fromUpdate: boolean | undefined,
  wasTap2Lock: boolean,
): void {
  if (
    !fromUpdate ||
    wasTap2Lock ||
    !stack.touchNeedTap2Lock ||
    (elState.activeTouchCount ?? 0) > 0 ||
    elState.lastPointerType !== 'touch' ||
    elState.lastPointerUpTime === undefined
  ) {
    return;
  }
  if (stack.lastTapEnd && elState.lastPointerUpTime <= stack.lastTapEnd.t) return;

  // Two-step recognizer (e.g. quickScale) armed after Tap #1 lifted: seed Tap #1 end timestamp & coordinates
  // so Tap #2 touchstart locks scroll within 80px without locking distant touches or mouse clicks.
  const tapX = stack.tap1Down?.x ?? elState.lastPointerUpX;
  const tapY = stack.tap1Down?.y ?? elState.lastPointerUpY;
  if (tapX !== undefined && tapY !== undefined && Number.isFinite(tapX) && Number.isFinite(tapY)) {
    stack.lastTapEnd = { x: tapX, y: tapY, t: elState.lastPointerUpTime };
  }
}

function syncPolicyFlags(ctx: PolicyFlagsContext): void {
  const { doc, stack, elState, merged, selMode, dragMode, editable, anyActive, optMiddle, optSide, optRightDrag } = ctx;
  stack.dragMode = dragMode;
  stack.suppressTouchCtx = Boolean(merged.suppressTouchContextMenu);
  // 'while-active' preserves idle double-click word selection on readable cards/lists,
  // whereas 'surface' (sliders/canvases) blocks double-click text selection unconditionally.
  stack.suppressDblClick = !editable && (selMode === 'surface' || (selMode === 'while-active' && anyActive));
  stack.suppressMiddleClick = !editable && (Boolean(merged.suppressMiddleClickAutoscroll) || optMiddle);
  stack.suppressSideButtons = optSide;

  // Track right-button drag suppression state specifically (button 2) and auto-disarm after release
  stack.suppressRightDragCtx = optRightDrag;
  const isRightMouseActive =
    optRightDrag &&
    anyActive &&
    elState.lastPointerType === 'mouse' &&
    (elState.lastMouseButton === 2 || elState.lastMouseButton === undefined);
  if (isRightMouseActive) {
    clearRightDrag(stack);
    stack.rightDragged = true;
  } else if (!anyActive && stack.rightDragged && stack.rightDragTimer === null) {
    // Disarm shortly after pointerup so a later unrelated right-click is never swallowed.
    // Bind a temporary capture-phase document listener so Windows right-drags releasing outside `el` are still suppressed.
    if (doc && !stack.rightDragDocAc) {
      const ac = (stack.rightDragDocAc = new AbortController());
      doc.addEventListener(
        'contextmenu',
        (ev) => {
          if (!ev.cancelable || isEditableElement(eventOrigin(ev))) return;
          const rawPtr = (ev as MouseEvent & { readonly pointerType?: string }).pointerType;
          const mozInputSource = (ev as MouseEvent & { readonly mozInputSource?: number }).mozInputSource;
          if (rawPtr !== undefined ? rawPtr !== 'mouse' : mozInputSource === 0) return;
          clearRightDrag(stack);
          ev.preventDefault();
        },
        { capture: true, signal: ac.signal },
      );
    }
    stack.rightDragTimer = setTimeout(() => clearRightDrag(stack), 50);
  }
}

function syncPolicyStack(el: StyleableElement, stack: PolicyStack, fromUpdate?: boolean): void {
  if (stack.leases.size === 0) {
    teardownPolicyStack(el, stack);
    return;
  }

  const { merged, managedMerged, cssMode, anyActive, optMiddle, optSide, optRightDrag } = aggregateLeases(stack.leases);
  const editable = isEditableElement(el);
  const style = el.style;
  stack.anyActive = anyActive;

  syncTouchActionStyle(el, stack, managedMerged, cssMode, editable);

  const elState = getElementState(el);
  const wasTap2Lock = stack.touchNeedTap2Lock;
  const wantsGuard =
    Boolean(managedMerged) &&
    !editable &&
    (Boolean(managedMerged?.deferTouch) ||
      (cssMode === 'pan-y' && Boolean(managedMerged?.claimPinchZoom || managedMerged?.claimPanY)) ||
      (cssMode === 'pan-x' && Boolean(managedMerged?.claimPinchZoom || managedMerged?.claimPanX)));
  // Keep an already-armed conditional touch guard attached until the active touch lifts (mid-touch CSS touch-action narrowing doesn't take effect until next touchstart)
  stack.wantsTouchGuard = wantsGuard;
  const needTouchGuard =
    wantsGuard || (Boolean(stack.touchGuardAc) && (anyActive || (elState.activeTouchCount ?? 0) > 0));
  stack.touchNeedMultiLock = Boolean(managedMerged?.claimPinchZoom || (managedMerged?.minContacts ?? 1) >= 2);
  stack.touchNeedTap2Lock = Boolean(managedMerged?.claimPinchZoom);
  syncTouchScrollGuard(el, stack, needTouchGuard);
  maybeSeedTap2Lock(stack, elState, fromUpdate, wasTap2Lock);

  // Never suppress selection or iOS callout inside editable fields (<input>, <textarea>, [contenteditable])
  const selMode = merged.suppressSelection ?? 'none';
  const suppressSel = !editable && (selMode === 'surface' || (selMode === 'while-active' && anyActive));
  const selValue = suppressSel ? 'none' : '';
  applyOrRestoreProp(style, stack.saved, 'user-select', selValue);
  applyOrRestoreProp(style, stack.saved, '-webkit-user-select', selValue);
  applyOrRestoreProp(style, stack.saved, '-webkit-touch-callout', merged.suppressCallout && !editable ? 'none' : '');

  // Hold per-Document root selection lock on the exact Document where acquired
  const targetDoc = anyActive && suppressSel ? el.ownerDocument : null;
  if (targetDoc !== stack.rootLockDoc) {
    if (stack.rootLockDoc) setRootSelectionLock(stack.rootLockDoc, stack, false);
    stack.rootLockDoc = targetDoc;
    if (targetDoc) setRootSelectionLock(targetDoc, stack, true);
  }

  // Suppress Safari -webkit-user-drag on images/links when native drag suppression is active
  const dragMode = merged.suppressNativeDrag ?? 'none';
  applyOrRestoreProp(style, stack.saved, '-webkit-user-drag', dragMode !== 'none' && !editable ? 'none' : '');

  syncPolicyFlags({
    doc: el.ownerDocument,
    stack,
    elState,
    merged,
    selMode,
    dragMode,
    editable,
    anyActive,
    optMiddle,
    optSide,
    optRightDrag,
  });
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
      touchActionRafWin: null,
      rootLockDoc: null,
      suppressRightDragCtx: false,
      rightButtonDown: false,
      rightDragged: false,
      rightDragTimer: null,
      rightDragDocAc: null,
      touchGuardAc: null,
      wantsTouchGuard: false,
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
