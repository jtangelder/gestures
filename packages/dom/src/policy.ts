import { mergePolicies, type SurfacePolicyRequirements } from '@gestures/core';
import { getElementState, isEditableElement } from './sensor-state.js';
import { computeTouchAction } from './touch-action.js';

export { computeTouchAction };

export type TouchActionMode = 'auto' | 'manual';

export interface SurfacePolicyOptions {
  readonly touchActionMode?: TouchActionMode;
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
  active: boolean;
}

interface PolicyStack {
  readonly saved: Map<string, SavedProp>;
  readonly leases: Set<LeaseEntry>;
  managedTouchAction: boolean;
  ctxListener: ((ev: Event) => void) | null;
  dragListener: ((ev: Event) => void) | null;
  dragMode: 'none' | 'surface' | 'all';
}

export type StyleableElement = HTMLElement | SVGElement;

const MANAGED_PROPS = [
  'touch-action',
  'user-select',
  '-webkit-user-select',
  '-webkit-touch-callout',
  '-webkit-user-drag',
] as const;
const POLICY_STACKS = new WeakMap<StyleableElement, PolicyStack>();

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
    for (const prop of stack.saved.keys()) applyOrRestoreProp(style, stack.saved, prop, '');
    stack.ctxListener = syncElementListener(el, 'contextmenu', false, stack.ctxListener, () => () => {});
    stack.dragListener = syncElementListener(el, 'dragstart', false, stack.dragListener, () => () => {});
    POLICY_STACKS.delete(el);
    return;
  }

  const allReqs: SurfacePolicyRequirements[] = [];
  const autoReqs: SurfacePolicyRequirements[] = [];
  let anyActive = false;
  for (const lease of stack.leases) {
    allReqs.push(lease.req);
    if (lease.mode === 'auto') autoReqs.push(lease.req);
    if (lease.active) anyActive = true;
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
  const suppressSel =
    !editable &&
    (merged.suppressSelection === 'surface' || (merged.suppressSelection === 'while-active' && anyActive));
  const selValue = suppressSel ? 'none' : '';
  applyOrRestoreProp(style, stack.saved, 'user-select', selValue);
  applyOrRestoreProp(style, stack.saved, '-webkit-user-select', selValue);
  applyOrRestoreProp(style, stack.saved, '-webkit-touch-callout', merged.suppressCallout ? 'none' : '');

  // W73: Suppress Safari -webkit-user-drag on images/links when native drag suppression is active
  const dragMode = merged.suppressNativeDrag ?? 'none';
  stack.dragMode = dragMode;
  applyOrRestoreProp(style, stack.saved, '-webkit-user-drag', dragMode !== 'none' && !editable ? 'none' : '');

  // Suppress long-press touch contextmenu only (prefer Pointer Events L3 pointerType, fallback to lastPointerType)
  stack.ctxListener = syncElementListener(
    el,
    'contextmenu',
    Boolean(merged.suppressTouchContextMenu),
    stack.ctxListener,
    () => (ev) => {
      const ptrType = (ev as MouseEvent & { readonly pointerType?: string }).pointerType;
      const isTouch = ptrType ? ptrType === 'touch' : getElementState(el).lastPointerType === 'touch';
      if (isTouch && ev.cancelable) ev.preventDefault();
    },
  );

  // Suppress native HTML5 dragstart so images/selected text do not hijack active pans
  stack.dragListener = syncElementListener(el, 'dragstart', dragMode !== 'none', stack.dragListener, () => (ev) => {
    if (!ev.cancelable) return;
    const origin = ev.composedPath?.()[0] ?? ev.target;
    if (stack.dragMode === 'surface' && isEditableElement(origin)) return;
    ev.preventDefault();
  });
}

/** Applies ref-counted SurfacePolicy on HTMLElement or SVGElement, restoring exact inline styles & !important on final release. */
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
      ctxListener: null,
      dragListener: null,
      dragMode: 'none',
    };
    POLICY_STACKS.set(el, stack);
  }

  const entry: LeaseEntry = { req, mode: options.touchActionMode ?? 'auto', active: false };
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
      if (nextOpts?.touchActionMode) entry.mode = nextOpts.touchActionMode;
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
