import { mergePolicies, type SurfacePolicyRequirements } from '@gestures/core';
import { getElementState, isEditableElement } from './sensor-state.js';
import { computeTouchAction } from './touch-action.js';

export { computeTouchAction };

export type TouchActionMode = 'auto' | 'manual';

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
  refs: number;
  savedUserSelect: SavedProp;
  savedWebkitSelect: SavedProp;
  ac: AbortController;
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
 * Ref-counted per-Document root selection lock on `document.documentElement` (W108 / W109 / T71 / T72):
 * prevents off-surface mouse drag sweeps from highlighting sibling document text, with fail-safe release on blur/pagehide/hide.
 */
function setRootSelectionLock(doc: Document | null | undefined, acquire: boolean): void {
  if (!doc || !doc.documentElement) return;
  const root = doc.documentElement;
  let state = ROOT_SELECTION_LOCKS.get(doc);

  if (acquire) {
    if (!state) {
      const style = root.style;
      const ac = new AbortController();
      state = {
        refs: 0,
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
        cur.refs = 0;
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
    state.refs++;
  } else if (state) {
    state.refs = Math.max(0, state.refs - 1);
    if (state.refs === 0) releaseRootLock(doc, state);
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
  factory: () => (ev: Event) => void,
): ((ev: Event) => void) | null {
  if (enabled && !current) {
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

function syncPolicyStack(el: StyleableElement, stack: PolicyStack): void {
  const style = el.style;
  if (stack.leases.size === 0) {
    // Restore every managed inline property and priority once the final lease releases (T53)
    if (stack.rightDragTimer !== null) {
      clearTimeout(stack.rightDragTimer);
      stack.rightDragTimer = null;
    }
    if (stack.rootLockDoc) {
      setRootSelectionLock(stack.rootLockDoc, false);
      stack.rootLockDoc = null;
    }
    for (const prop of stack.saved.keys()) applyOrRestoreProp(style, stack.saved, prop, '');
    stack.ctxListener = syncElementListener(el, 'contextmenu', false, stack.ctxListener, () => () => {});
    stack.dragListener = syncElementListener(el, 'dragstart', false, stack.dragListener, () => () => {});
    stack.mousedownListener = syncElementListener(el, 'mousedown', false, stack.mousedownListener, () => () => {});
    stack.auxclickListener = syncElementListener(el, 'auxclick', false, stack.auxclickListener, () => () => {});
    stack.sideUpListener = syncElementListener(el, 'mouseup', false, stack.sideUpListener, () => () => {});
    stack.sidePointerUpListener = syncElementListener(el, 'pointerup', false, stack.sidePointerUpListener, () => () => {});
    POLICY_STACKS.delete(el);
    return;
  }

  const allReqs: SurfacePolicyRequirements[] = [];
  const autoReqs: SurfacePolicyRequirements[] = [];
  let anyActive = false;
  let optMiddle = false;
  let optSide = false;
  let optRightDrag = false;
  for (const lease of stack.leases) {
    allReqs.push(lease.req);
    if (lease.mode === 'auto') autoReqs.push(lease.req);
    if (lease.active) anyActive = true;
    if (lease.opts.suppressMiddleClickAutoscroll) optMiddle = true;
    if (lease.opts.suppressSideButtonNavigation) optSide = true;
    if (lease.opts.suppressRightDragContextMenu) optRightDrag = true;
  }
  const merged = mergePolicies(allReqs);
  const editable = isEditableElement(el);

  // W29: Never narrow touch-action on editable elements; isolate manual leases & restore on auto->manual
  if (autoReqs.length > 0 && !editable) {
    stack.managedTouchAction = true;
    applyOrRestoreProp(style, stack.saved, 'touch-action', computeTouchAction(mergePolicies(autoReqs)));
  } else if (stack.managedTouchAction) {
    stack.managedTouchAction = false;
    applyOrRestoreProp(style, stack.saved, 'touch-action', '');
  }

  // Never suppress selection inside editable fields (<input>, <textarea>, [contenteditable])
  const selMode = merged.suppressSelection ?? 'none';
  const suppressSel = !editable && (selMode === 'surface' || (selMode === 'while-active' && anyActive));
  const selValue = suppressSel ? 'none' : '';
  applyOrRestoreProp(style, stack.saved, 'user-select', selValue);
  applyOrRestoreProp(style, stack.saved, '-webkit-user-select', selValue);
  applyOrRestoreProp(style, stack.saved, '-webkit-touch-callout', merged.suppressCallout ? 'none' : '');

  // W108 / W109 / T72 / W119: Hold per-Document root selection lock on the exact Document where acquired
  const elState = getElementState(el);
  const targetDoc = anyActive && suppressSel && !elState.selectionYielded ? el.ownerDocument : null;
  if (targetDoc !== stack.rootLockDoc) {
    if (stack.rootLockDoc) setRootSelectionLock(stack.rootLockDoc, false);
    stack.rootLockDoc = targetDoc;
    if (targetDoc) setRootSelectionLock(targetDoc, true);
  }

  // W73: Suppress Safari -webkit-user-drag on images/links when native drag suppression is active
  const dragMode = merged.suppressNativeDrag ?? 'none';
  stack.dragMode = dragMode;
  applyOrRestoreProp(style, stack.saved, '-webkit-user-drag', dragMode !== 'none' && !editable ? 'none' : '');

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

  // W100 / T67: Opt-in side-button (back/forward buttons 3 & 4) navigation suppression
  const suppressSide = (raw: Event) => {
    const ev = raw as MouseEvent;
    if ((ev.button === 3 || ev.button === 4) && ev.cancelable) ev.preventDefault();
  };
  stack.sideUpListener = syncElementListener(el, 'mouseup', optSide, stack.sideUpListener, () => suppressSide);
  stack.sidePointerUpListener = syncElementListener(
    el,
    'pointerup',
    optSide,
    stack.sidePointerUpListener,
    () => suppressSide,
  );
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
  const resync = () => {
    const current = POLICY_STACKS.get(el);
    if (current) syncPolicyStack(el, current);
  };

  return {
    update(nextReq, nextOpts) {
      if (released) return;
      entry.req = nextReq;
      if (nextOpts) {
        entry.opts = { ...entry.opts, ...nextOpts };
        if (nextOpts.touchActionMode) entry.mode = nextOpts.touchActionMode;
      }
      resync();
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
