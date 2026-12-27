import { bindPageVisibilityCancel, eventOrigin, isEditableElement } from './sensor-state.js';

export type SavedProp = readonly [value: string, priority: string];

export interface RootLockHolder {
  rootLockDoc: Document | null;
}

interface RootLockState {
  readonly holders: Set<RootLockHolder>;
  readonly saved: Map<string, SavedProp>;
  ac: AbortController;
}

const ROOT_SELECT_PROPS = ['user-select', '-webkit-user-select'] as const;
const ROOT_SELECTION_LOCKS = /* @__PURE__ */ new WeakMap<Document, RootLockState>();
const USER_SELECT_LOCKS = /* @__PURE__ */ new WeakMap<
  Element,
  [owners: Set<object>, saved: Map<string, SavedProp>]
>();

/**
 * Applies a managed CSS property (skipping redundant writes), or restores its exact pre-attach value and !important priority.
 * Returns `true` when the DOM inline style actually changed.
 */
export function applyOrRestoreProp(
  style: CSSStyleDeclaration,
  saved: Map<string, SavedProp>,
  prop: string,
  value: string,
): boolean {
  const original = saved.get(prop);
  const nextVal = value || (original?.[0] ?? '');
  const nextPrio = value ? (value === original?.[0] ? original[1] : '') : (original?.[1] ?? '');
  if (style.getPropertyValue(prop) === nextVal && style.getPropertyPriority(prop) === nextPrio) return false;
  if (nextVal) style.setProperty(prop, nextVal, nextPrio);
  else style.removeProperty(prop);
  return true;
}

/** Per-element ref-counted `user-select` / `-webkit-user-select` lock with lazy 0→1 snapshot and 1→0 restore. */
export function syncElementUserSelect(
  el: Element & { readonly style: CSSStyleDeclaration },
  owner: object,
  suppress: boolean,
): void {
  const existing = USER_SELECT_LOCKS.get(el);
  if (!suppress) {
    if (!existing) return;
    const [owners, saved] = existing;
    if (owners.delete(owner) && owners.size === 0) {
      USER_SELECT_LOCKS.delete(el);
      for (const prop of ROOT_SELECT_PROPS) applyOrRestoreProp(el.style, saved, prop, '');
    }
    return;
  }
  const style = el.style;
  let lock = existing;
  if (!lock) {
    const saved = new Map<string, SavedProp>();
    // Read ALL aliased properties before writing any (in Chromium, -webkit-user-select reflects user-select)
    for (const prop of ROOT_SELECT_PROPS) {
      saved.set(prop, [style.getPropertyValue(prop), style.getPropertyPriority(prop)]);
    }
    lock = [new Set(), saved];
    USER_SELECT_LOCKS.set(el, lock);
  }
  const [owners, saved] = lock;
  const wasEmpty = owners.size === 0;
  owners.add(owner);
  if (wasEmpty) {
    for (const prop of ROOT_SELECT_PROPS) applyOrRestoreProp(style, saved, prop, 'none');
  }
}

function releaseRootLock(doc: Document, state: RootLockState): void {
  state.ac.abort();
  ROOT_SELECTION_LOCKS.delete(doc);
  const root = doc.documentElement as (Element & { readonly style?: CSSStyleDeclaration }) | null;
  if (root?.style) syncElementUserSelect(root as Element & { readonly style: CSSStyleDeclaration }, state, false);
}

/**
 * Per-Document root selection lock on `document.documentElement`:
 * tracks active PolicyStack holders in a Set so off-surface drags never highlight sibling text,
 * and fail-safe release on blur/pagehide/hide clears every holder without stale ref-count drift.
 */
export function setRootSelectionLock(doc: Document | null | undefined, holder: RootLockHolder, acquire: boolean): void {
  if (!doc) return;
  let state = ROOT_SELECTION_LOCKS.get(doc);

  if (acquire) {
    const root = doc.documentElement as (Element & { readonly style?: CSSStyleDeclaration }) | null;
    if (!root?.style) return;
    if (!state) {
      const ac = new AbortController();
      state = { holders: new Set(), saved: new Map(), ac };
      ROOT_SELECTION_LOCKS.set(doc, state);
      syncElementUserSelect(root as Element & { readonly style: CSSStyleDeclaration }, state, true);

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
