import type {
  ContactEpoch,
  CoordinateProjector,
  DeviceKind,
  GestureSession,
  IndirectPinchFrame,
  IndirectScrollFrame,
  WritingMode,
} from '@gestures/core';

// Bitmask flags matching @gestures/core MOD_SHIFT | MOD_CTRL | MOD_ALT | MOD_META
const SHIFT_BIT = 1;
const CTRL_BIT = 2;
const ALT_BIT = 4;
const META_BIT = 8;

/** Reads standard DOM modifier keys into the core MOD_* bitmask (keeps DOM-shaped event fields out of pure core). */
export function readModifiers(ev: {
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
}): number {
  return (
    (ev.shiftKey ? SHIFT_BIT : 0) |
    (ev.ctrlKey ? CTRL_BIT : 0) |
    (ev.altKey ? ALT_BIT : 0) |
    (ev.metaKey ? META_BIT : 0)
  );
}

/** Internal cross-sensor state shared per DOM Element (never exported from @gestures/dom public barrel). */
export interface ElementSensorState {
  projector?: CoordinateProjector | null;
  activeTouchCount?: number;
  activePenCount?: number;
  safariGestureActive?: boolean;
  lastSafariGestureEndTime?: number;
  lastPointerType?: DeviceKind | '';
  lastMouseButton?: number;
  lastPointerDownTime?: number;
  lastPointerUpTime?: number;
  selectionYielded?: boolean;
  captureCallbacks?: Set<(epoch: ContactEpoch) => void>;
  sessions?: Set<GestureSession>;
  shouldInterceptWheel?: ((frame: IndirectScrollFrame | IndirectPinchFrame) => 'intercept' | 'passthrough') | null;
  autoTouchHolders?: Map<GestureSession, 'auto' | 'pan-x' | 'pan-y'>;
  savedTouchAction?: readonly [value: string, priority: string] | null;
}

const ELEMENT_STATES = /* @__PURE__ */ new WeakMap<Element, ElementSensorState>();
const DOC_TOUCH_COUNTS = /* @__PURE__ */ new WeakMap<Document, number>();
const DOC_TOUCH_TIMES = /* @__PURE__ */ new WeakMap<Document, number>();

/** Events already claimed by a descendant indirect sensor so ancestors do not double-consume them. */
export const claimedIndirect = /* @__PURE__ */ new WeakSet<Event>();

/** Returns (or lazily initializes) the per-element shared sensor coordination state. */
export function getElementState(el: Element): ElementSensorState {
  let state = ELEMENT_STATES.get(el);
  if (!state) ELEMENT_STATES.set(el, (state = {}));
  return state;
}

/** Cross-realm Document lookup safe across iframes, Document PiP, and detached nodes. */
export function getOwnerDocument(target: EventTarget | null | undefined): Document | null {
  if (!target || typeof target !== 'object') return null;
  if ('nodeType' in target) {
    const node = target as Node;
    return node.nodeType === 9 ? (node as Document) : (node.ownerDocument ?? null);
  }
  if ('document' in target) return (target as Window).document ?? null;
  return null;
}

/** Cross-realm Window lookup returning null for detached documents instead of leaking onto opener globalThis. */
export function getOwnerWindow(target: EventTarget | null | undefined): Window | null {
  if (!target || typeof target !== 'object') return null;
  if ('document' in target && 'addEventListener' in target) return target as Window;
  return getOwnerDocument(target)?.defaultView ?? null;
}

/** Cross-realm monotonic clock lookup safe across iframes and detached documents. */
export function docNow(doc: Document | null | undefined): number {
  return (doc?.defaultView?.performance ?? performance)?.now() ?? 0;
}

/** Binds cross-realm blur, pagehide, and visibilitychange (hidden) listeners cleanly under one AbortSignal. */
export function bindPageVisibilityCancel(doc: Document, onCancel: (ev: Event) => void, signal: AbortSignal): void {
  const opts: AddEventListenerOptions = { passive: true, signal };
  const win = doc.defaultView;
  win?.addEventListener?.('blur', onCancel, opts);
  win?.addEventListener?.('pagehide', onCancel, opts);
  doc.addEventListener(
    'visibilitychange',
    (ev) => {
      if (doc.visibilityState === 'hidden') onCancel(ev);
    },
    opts,
  );
}

/** Tracks document-wide active touch count so Safari GestureEvent rejects touches anywhere in the subtree. */
export function adjustDocumentTouchCount(doc: Document | null | undefined, delta: number): void {
  if (doc && delta) DOC_TOUCH_COUNTS.set(doc, Math.max(0, (DOC_TOUCH_COUNTS.get(doc) ?? 0) + delta));
}

export function getDocumentTouchCount(doc: Document | null | undefined): number {
  return doc ? (DOC_TOUCH_COUNTS.get(doc) ?? 0) : 0;
}

/** Records the latest touch timestamp on a Document for document-wide post-touch hover suppression. */
export function recordDocumentTouchTime(doc: Document | null | undefined, timeStamp: number): void {
  if (doc && Number.isFinite(timeStamp)) {
    DOC_TOUCH_TIMES.set(doc, Math.max(DOC_TOUCH_TIMES.get(doc) ?? -Infinity, timeStamp));
  }
}

export function getLastDocumentTouchTime(doc: Document | null | undefined): number {
  return doc ? (DOC_TOUCH_TIMES.get(doc) ?? -Infinity) : -Infinity;
}

/** Returns the innermost composed event target across Shadow DOM boundaries. */
export const eventOrigin = (ev: Event): EventTarget | null => (ev.composedPath?.()[0] ?? ev.target) as EventTarget | null;

/** Walks the flat DOM tree (slotted -> parentElement -> ShadowRoot.host), safe across realms/iframes. */
export function flatParent(el: Element): Element | null {
  const direct = (el as Element & { readonly assignedSlot?: Element | null }).assignedSlot ?? el.parentElement;
  if (direct) return direct;
  const root = el.getRootNode?.() as Partial<ShadowRoot> | undefined;
  return root?.nodeType === 11 ? (root.host ?? null) : null;
}

export function resolveElement(target: EventTarget | null | undefined): Element | null {
  if (!target || typeof target !== 'object') return null;
  return (target as Node).nodeType === 3 ? (target as Node).parentElement : (target as Element).tagName ? (target as Element) : null;
}

/** Cross-realm Selection lookup safe across iframes and detached documents. */
export function getDocSelection(doc: Document | null | undefined): Selection | null {
  return (doc?.defaultView?.getSelection?.() ?? doc?.getSelection?.() ?? null) as Selection | null;
}

/** Detects keyboard Enter/Space and screen-reader/assistive-technology synthetic click events. */
export function isAssistiveClick(
  ev: MouseEvent & { readonly pointerId?: number; readonly pointerType?: string; readonly mozInputSource?: number },
): boolean {
  return (
    ev.detail === 0 ||
    ev.pointerId === -1 ||
    (ev.isTrusted && (ev.pointerType === '' || ev.buttons === 1 || ev.mozInputSource === 0))
  );
}

/**
 * Cross-realm editable check walking the flat tree from Text/Element targets and honoring
 * `contenteditable="false"` islands, `plaintext-only`, and `inherit`.
 */
export function isEditableElement(target: EventTarget | null | undefined): boolean {
  let cur = resolveElement(target);
  while (cur) {
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(cur.tagName)) return true;
    const attr = cur.getAttribute?.('contenteditable');
    if (attr != null) {
      if (/^false$/i.test(attr)) return false;
      if (/^(|true|plaintext-only)$/i.test(attr)) return true;
    } else if ((cur as HTMLElement).isContentEditable) {
      return true;
    }
    cur = flatParent(cur);
  }
  return false;
}

/** Narrower editable check matching controls that summon a software keyboard (excludes checkboxes, ranges, selects). */
export function isTextEditableElement(target: EventTarget | null | undefined): boolean {
  const el = resolveElement(target);
  if (!el || el.tagName === 'SELECT') return false;
  if (el.tagName === 'INPUT') {
    const type = ((el as HTMLInputElement).type || 'text').toLowerCase();
    return !/^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/.test(type);
  }
  return isEditableElement(el);
}

/** Normalizes legacy SVG/CSS writing-mode aliases into the 5 canonical CSS Writing Modes Level 4 keywords. */
export function normalizeWritingMode(raw: string | null | undefined): WritingMode {
  if (!raw) return 'horizontal-tb';
  const mode = raw.toLowerCase();
  if (/^(horizontal-tb|vertical-rl|vertical-lr|sideways-rl|sideways-lr)$/.test(mode)) return mode as WritingMode;
  if (mode === 'tb' || mode === 'tb-rl') return 'vertical-rl';
  return 'horizontal-tb';
}
