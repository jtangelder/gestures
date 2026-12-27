import { mergePolicies, type SurfacePolicyRequirements } from '@gestures/core';
import {
  bindPolicyListeners,
  clearRightDrag,
  syncRightDragWindow,
  type PolicyEventState,
} from './policy-events.js';
import {
  applyOrRestoreProp,
  setRootSelectionLock,
  syncElementUserSelect,
  type RootLockHolder,
  type SavedProp,
} from './policy-root-lock.js';
import { syncTouchScrollGuard, type TouchGuardState, type TouchPointSnap } from './policy-touch-guard.js';
import { getElementState, isEditableElement, type ElementSensorState } from './sensor-state.js';
import { syncElementTouchAction, type TouchActionMode } from './touch-action.js';
export { computeTouchAction, type TouchActionMode } from './touch-action.js';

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

interface PolicyStack extends RootLockHolder, TouchGuardState, PolicyEventState {
  readonly saved: Map<string, SavedProp>;
  readonly leases: Set<LeaseEntry>;
  mounted: boolean;
  touchActionRafId: number | null;
  touchActionRafWin: Window | null;
  rootLockDoc: Document | null;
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

export type StyleableElement = HTMLElement | SVGElement | MathMLElement;

const POLICY_STACKS = /* @__PURE__ */ new WeakMap<StyleableElement, PolicyStack>();

/** Detects WebKit engines (Safari / iOS WKWebView) via `-webkit-touch-callout`, which Blink and Gecko reject. */
function isWebKitTouchEngine(win: Window | null | undefined): boolean {
  const cssObj = (win as (Window & { CSS?: typeof CSS }) | null)?.CSS ?? globalThis.CSS;
  return Boolean(cssObj?.supports?.('-webkit-touch-callout', 'none'));
}

function teardownPolicyStack(el: StyleableElement, stack: PolicyStack, removedEntry?: LeaseEntry): void {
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
  const elState = getElementState(el);
  const editable = isEditableElement(el);
  if (removedEntry) {
    syncElementTouchAction(el.style, elState, removedEntry, null, editable);
  }
  for (const lease of stack.leases) {
    syncElementTouchAction(el.style, elState, lease, null, editable);
  }
  syncElementUserSelect(el, stack, false);
  for (const prop of stack.saved.keys()) {
    applyOrRestoreProp(el.style, stack.saved, prop, '');
  }
  stack.saved.clear();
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
      anyActive: entry.active,
      optMiddle: Boolean(entry.opts.suppressMiddleClickAutoscroll),
      optSide: Boolean(entry.opts.suppressSideButtonNavigation),
      optRightDrag: Boolean(entry.opts.suppressRightDragContextMenu),
    };
  }
  const allReqs: SurfacePolicyRequirements[] = [];
  const managedReqs: SurfacePolicyRequirements[] = [];
  let anyActive = false;
  let optMiddle = false;
  let optSide = false;
  let optRightDrag = false;

  for (const lease of leases) {
    const req = lease.opts.preservePinchZoom ? { ...lease.req, preservePinchZoom: true } : lease.req;
    allReqs.push(req);
    if (lease.mode !== 'manual') managedReqs.push(req);
    if (lease.active) anyActive = true;
    if (lease.opts.suppressMiddleClickAutoscroll) optMiddle = true;
    if (lease.opts.suppressSideButtonNavigation) optSide = true;
    if (lease.opts.suppressRightDragContextMenu) optRightDrag = true;
  }

  return {
    merged: mergePolicies(allReqs),
    managedMerged: managedReqs.length > 0 ? mergePolicies(managedReqs) : null,
    anyActive,
    optMiddle,
    optSide,
    optRightDrag,
  };
}

function syncTouchActionStyle(
  el: StyleableElement,
  stack: PolicyStack,
  editable: boolean,
  removedEntry?: LeaseEntry,
): void {
  const elState = getElementState(el);
  let taChanged = false;
  if (removedEntry) {
    taChanged = syncElementTouchAction(el.style, elState, removedEntry, null, editable) || taChanged;
  }
  for (const lease of stack.leases) {
    const req = lease.opts.preservePinchZoom ? { ...lease.req, preservePinchZoom: true } : lease.req;
    const entry = lease.mode !== 'manual' && !editable ? { policy: req, mode: lease.mode } : null;
    taChanged = syncElementTouchAction(el.style, elState, lease, entry, editable) || taChanged;
  }
  // iOS/iPadOS WebKit caches `touch-action` in `RenderLayer::EventRegion` inside the UIProcess compositor and
  // only flushes `invalidateEventRegion` during `Page::updateRendering()`: schedule a coalesced rAF when
  // `touch-action` mutates post-mount (e.g. `quickScale` Tap #1 -> Tap #2 or `handle.update()`) so WebKit commits
  // the new region before the next `touchstart` arrives.
  const win = el.ownerDocument?.defaultView;
  if (stack.touchActionRafId !== null && stack.touchActionRafWin !== win) {
    stack.touchActionRafWin?.cancelAnimationFrame?.(stack.touchActionRafId);
    stack.touchActionRafId = null;
    stack.touchActionRafWin = null;
  }
  if (!taChanged || !stack.mounted || stack.touchActionRafId !== null) return;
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
  syncRightDragWindow(doc, stack, isRightMouseActive, anyActive);
}

function syncPolicyStack(
  el: StyleableElement,
  stack: PolicyStack,
  fromUpdate?: boolean,
  removedEntry?: LeaseEntry,
): void {
  if (stack.leases.size === 0) {
    teardownPolicyStack(el, stack, removedEntry);
    return;
  }

  const { merged, managedMerged, anyActive, optMiddle, optSide, optRightDrag } = aggregateLeases(stack.leases);
  const editable = isEditableElement(el);
  const style = el.style;
  stack.anyActive = anyActive;

  syncTouchActionStyle(el, stack, editable, removedEntry);

  const elState = getElementState(el);
  const wasTap2Lock = stack.touchNeedTap2Lock;
  const ta = style.getPropertyValue('touch-action');
  const allowsY = ta.includes('pan-y');
  const allowsX = ta.includes('pan-x');
  const wantsGuard =
    Boolean(managedMerged) &&
    !editable &&
    (Boolean(managedMerged?.deferTouch) ||
      (allowsY && Boolean(managedMerged?.claimPinchZoom || managedMerged?.claimPanY)) ||
      (allowsX && Boolean(managedMerged?.claimPinchZoom || managedMerged?.claimPanX)));
  // Keep an already-armed conditional touch guard attached until the active touch lifts (mid-touch CSS touch-action narrowing doesn't take effect until next touchstart)
  stack.wantsTouchGuard = wantsGuard;
  const needTouchGuard =
    wantsGuard || (Boolean(stack.touchGuardAc) && (anyActive || (elState.activeTouchCount ?? 0) > 0));
  stack.touchNeedMultiLock = Boolean(managedMerged?.claimPinchZoom || (managedMerged?.minContacts ?? 1) >= 2);
  stack.touchNeedTap2Lock = Boolean(managedMerged?.claimPinchZoom);
  syncTouchScrollGuard(el, stack, needTouchGuard);
  maybeSeedTap2Lock(stack, elState, fromUpdate, wasTap2Lock);

  // Never suppress selection or iOS callout inside editable fields (<input>, <textarea>, [contenteditable])
  const syncLazyProp = (prop: string, value: string) => {
    if (value) {
      if (!stack.saved.has(prop)) {
        stack.saved.set(prop, [style.getPropertyValue(prop), style.getPropertyPriority(prop)]);
      }
      applyOrRestoreProp(style, stack.saved, prop, value);
    } else if (stack.saved.has(prop)) {
      applyOrRestoreProp(style, stack.saved, prop, '');
      stack.saved.delete(prop);
    }
  };
  const selMode = merged.suppressSelection ?? 'none';
  const suppressSel = !editable && (selMode === 'surface' || (selMode === 'while-active' && anyActive));
  syncElementUserSelect(el, stack, suppressSel);
  syncLazyProp('-webkit-touch-callout', merged.suppressCallout && !editable ? 'none' : '');

  // Hold per-Document root selection lock on the exact Document where acquired
  const targetDoc = anyActive && suppressSel ? el.ownerDocument : null;
  if (targetDoc !== stack.rootLockDoc) {
    if (stack.rootLockDoc) setRootSelectionLock(stack.rootLockDoc, stack, false);
    stack.rootLockDoc = targetDoc;
    if (targetDoc) setRootSelectionLock(targetDoc, stack, true);
  }

  // Suppress Safari -webkit-user-drag on images/links when native drag suppression is active
  const dragMode = merged.suppressNativeDrag ?? 'none';
  syncLazyProp('-webkit-user-drag', dragMode !== 'none' && !editable ? 'none' : '');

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
      touchGuardDoc: null,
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
  const resync = (fromUpdate?: boolean, removedEntry?: LeaseEntry) => {
    const current = POLICY_STACKS.get(el);
    if (current) syncPolicyStack(el, current, fromUpdate, removedEntry);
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
        resync(false, entry);
      }
    },
  };
}
