import type {
  AbortSignalLike,
  ContactEpoch,
  CoordinateProjector,
  DeviceKind,
  GestureSession,
  IndirectPinchFrame,
  IndirectScrollFrame,
  SurfacePolicyRequirements,
  TextDirection,
  WritingMode,
} from '@gestures/core';

// Bitmask flags matching @gestures/core MOD_SHIFT | MOD_CTRL | MOD_ALT | MOD_META
export const SHIFT_BIT = 1;
export const CTRL_BIT = 2;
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
  projectors?: Map<GestureSession, CoordinateProjector>;
  activeTouchCount?: number;
  activePenCount?: number;
  safariGestureActive?: boolean;
  safariGestureCount?: number;
  lastSafariGestureEndTime?: number;
  lastPointerType?: DeviceKind | '';
  lastMouseButton?: number;
  lastPointerDownTime?: number;
  lastPointerUpTime?: number;
  lastPointerUpX?: number;
  lastPointerUpY?: number;
  selectionYielded?: boolean;
  emitDenied?: boolean;
  lastFrameCommitted?: boolean;
  captureCallbacks?: Set<((epoch: ContactEpoch) => void) & { owner?: GestureSession | null }>;
  /** Callbacks notified when attached sessions or policies change on this element (e.g. lazy Safari GestureEvent binding). */
  sync?: Set<() => void>;
  sessions?: Set<GestureSession>;
  /** Session currently connecting its sensors on this element so per-handle sensors scope to their own session. */
  connectingSession?: GestureSession | null;
  shouldInterceptWheel?: ((frame: IndirectScrollFrame | IndirectPinchFrame) => 'intercept' | 'passthrough') | null;
  autoTouch?: [
    holders: Map<object, { readonly policy: SurfacePolicyRequirements; readonly mode: 'auto' | 'pan-x' | 'pan-y' }>,
    saved: readonly [value: string, priority: string] | null,
  ];
  /** Cached element height updated by viewportMetricsPlugin's shared ResizeObserver for trackpad DOM_DELTA_PAGE scaling. */
  cachedPageHeight?: number;
  /** Per-session visualViewport/keyboard offset shift applied before projector.projectPoint() by pointerSensor. */
  viewportShifts?: WeakMap<GestureSession, { readonly x: number; readonly y: number }>;
}

const ELEMENT_STATES = /* @__PURE__ */ new WeakMap<Element, ElementSensorState>();
const DOC_TOUCH_COUNTS = /* @__PURE__ */ new WeakMap<Document, number>();
const DOC_TOUCH_TIMES = /* @__PURE__ */ new WeakMap<Document, number>();
const KEY_MOD_TRACKERS = /* @__PURE__ */ new WeakMap<Document, [mask: number, refs: number, ac: AbortController]>();

/** Maps a claimed indirect event to its claiming element so descendants stop ancestor double-consume without starving sibling handles on the same element. */
export const claimedIndirectOwner = /* @__PURE__ */ new WeakMap<Event, EventTarget>();

/** Returns true when an emitted gesture payload originates from a non-direct (indirect/wheel/delta/semantic) modality. */
export function isNonDirectPayload(payload: unknown): boolean {
  const p = payload as { readonly modality?: string; readonly deviceKind?: string } | undefined;
  return Boolean(
    (p?.modality !== undefined && p.modality !== 'direct') ||
      p?.deviceKind === 'semantic' ||
      p?.deviceKind === 'indirect' ||
      p?.deviceKind === 'wheel' ||
      p?.deviceKind === 'delta',
  );
}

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

/** Binds cross-realm blur, pagehide, and visibilitychange (hidden) listeners under one AbortSignal. */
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

/** Ref-counted per-Document 4-modifier key tracker for Safari GestureEvent and iPadOS WheelEvent. */
export function acquireKeyModifiers(doc: Document): readonly [mask: () => number, release: () => void] {
  let tracker = KEY_MOD_TRACKERS.get(doc);
  if (!tracker) {
    const ac = new AbortController();
    const t: [number, number, AbortController] = [0, 0, ac];
    // Never fall back to opener globalThis on detached documents
    const win = doc.defaultView;
    const onKey = (ev: Event) => {
      const ke = ev as KeyboardEvent;
      const k = ke.key;
      const bit =
        k === 'Shift'
          ? SHIFT_BIT
          : k === 'Control'
            ? CTRL_BIT
            : k === 'Alt' || k === 'AltGraph'
              ? ALT_BIT
              : k === 'Meta'
                ? META_BIT
                : 0;
      const evMask = readModifiers(ke);
      if (bit) {
        if (ev.type === 'keydown') {
          t[0] |= k === 'AltGraph' ? bit : evMask | bit;
        } else {
          // Only clear when the corresponding modifier flag is released (preserves state when both Shift/Ctrl keys are held)
          if ((evMask & bit) === 0) t[0] &= ~bit;
          // Windows AltGr maps to Ctrl+Alt; clear any synthetic CTRL_BIT when AltGraph releases without Ctrl held
          if (k === 'AltGraph' && (evMask & CTRL_BIT) === 0) t[0] &= ~CTRL_BIT;
        }
      } else {
        // Reconcile stuck modifier bits (e.g. macOS Meta+key swallowing keyup) on any non-modifier key event
        t[0] &= evMask;
      }
    };
    const opts: AddEventListenerOptions = { capture: true, passive: true, signal: ac.signal };
    win?.addEventListener?.('keydown', onKey, opts);
    win?.addEventListener?.('keyup', onKey, opts);
    // Clear modifier bits when an unprevented native context menu steals focus/keyup
    doc.addEventListener(
      'contextmenu',
      (ev) => {
        if (!ev.defaultPrevented) t[0] = 0;
      },
      { passive: true, signal: ac.signal },
    );
    bindPageVisibilityCancel(
      doc,
      () => {
        t[0] = 0;
      },
      ac.signal,
    );
    KEY_MOD_TRACKERS.set(doc, (tracker = t));
  }
  tracker[1]++;
  let released = false;
  return [
    () => tracker[0],
    () => {
      if (!released && (released = true) && --tracker[1] <= 0) {
        tracker[2].abort();
        KEY_MOD_TRACKERS.delete(doc);
      }
    },
  ];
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

/**
 * Returns the innermost composed event target across Shadow DOM boundaries.
 * Must be read synchronously inside the listener because WHATWG DOM clears `composedPath()` to `[]` after dispatch.
 */
export const eventOrigin = (ev: Event): EventTarget | null => (ev.composedPath?.()[0] ?? ev.target) as EventTarget | null;

/**
 * Walks the flat DOM tree (slotted -> parentElement -> ShadowRoot.host).
 * Uses structural `nodeType` checks rather than `instanceof` because Blink keeps opener prototypes while Gecko
 * transplants prototypes after `adoptNode()` into Document PiP / same-origin iframes.
 */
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

/** Flat-tree containment check crossing slotted elements and Shadow DOM roots. */
export function flatContains(container: Element, node: Node | null | undefined): boolean {
  if (!node) return false;
  if (container === node || container.contains(node)) return true;
  let cur = resolveElement(node);
  while (cur) {
    if (cur === container) return true;
    cur = flatParent(cur);
  }
  return false;
}

/** Cross-realm Selection lookup safe across iframes and detached documents. */
export function getDocSelection(doc: Document | null | undefined): Selection | null {
  return (doc?.defaultView?.getSelection?.() ?? doc?.getSelection?.() ?? null) as Selection | null;
}

/**
 * Detects keyboard Enter/Space and screen-reader/assistive-technology synthetic click events.
 * Checks `ev.buttons === 1` on `click` because Blink's `SimulatedClickCreationScope::kFromAccessibility`
 * synthesizes VoiceOver/TalkBack clicks with `detail: 1, pointerType: 'mouse', buttons: 1` (unlike real mouse `click` where `buttons === 0`).
 */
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
 * `contenteditable="false"` islands, `plaintext-only`, and inherited `contenteditable` ancestors.
 * Deliberately avoids reading `HTMLElement.prototype.isContentEditable`: in Blink C++ (`HTMLElement::isContentEditableForBinding`),
 * reading `.isContentEditable` calls `Document::UpdateStyleAndLayoutTreeForNode` (to resolve `-webkit-user-modify`),
 * forcing synchronous style recalculation inside `pointermove`/`pointerup`.
 * Also keeps `touch-action` unrestricted on inputs so Chromium Android (API 34+) stylus handwriting (`kInternalNotWritable`) stays enabled.
 */
export function isEditableElement(target: EventTarget | null | undefined): boolean {
  for (let cur = resolveElement(target); cur; cur = flatParent(cur)) {
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(cur.tagName)) return true;
    const attr = cur.getAttribute?.('contenteditable');
    if (attr != null) {
      if (/^false$/i.test(attr)) return false;
      if (/^(|true|plaintext-only)$/i.test(attr)) return true;
    }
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

/** Resolves effective text direction ('ltr' | 'rtl') across flat DOM / Shadow DOM [dir] attributes and computed CSS. */
export function readTextDirection(el: Element, computedStyle?: CSSStyleDeclaration | null): TextDirection {
  const win = el.ownerDocument?.defaultView;
  const computed = (computedStyle !== undefined ? computedStyle : win?.getComputedStyle?.(el))?.direction;
  if (computed === 'rtl') return 'rtl';
  for (let cur: Element | null = el; cur; cur = flatParent(cur)) {
    const styleDir = (cur as Partial<HTMLElement>).style?.direction?.toLowerCase();
    if (styleDir === 'rtl' || styleDir === 'ltr') return styleDir;
    const d = cur.getAttribute?.('dir')?.toLowerCase();
    if (d === 'rtl' || d === 'ltr') {
      // In real browsers where [dir="rtl"] resolves to computed direction: rtl on `cur`, computed === 'ltr' on `el`
      // means a stylesheet rule (`direction: ltr`) explicitly overrode the ancestor [dir="rtl"].
      if (d === 'rtl' && computed === 'ltr' && cur !== el && win?.getComputedStyle?.(cur)?.direction === 'rtl') {
        return 'ltr';
      }
      return d;
    }
  }
  return 'ltr';
}

/** Evaluates a policy predicate against the connecting session (or any attached session on this element). */
export function matchesSurfacePolicy(
  elState: ElementSensorState,
  ownerSession: GestureSession | null,
  predicate: (policy: SurfacePolicyRequirements) => boolean,
  defaultWhenUnattached = true,
): boolean {
  if (ownerSession) return predicate(ownerSession.policy);
  if (!elState.sessions?.size) return defaultWhenUnattached;
  for (const s of elState.sessions) {
    if (predicate(s.policy)) return true;
  }
  return false;
}

/** Binds/unbinds sensor listeners lazily as element surface policies change, returning a live bound check. */
export function bindLazyPolicy(
  elState: ElementSensorState,
  signal: AbortSignalLike,
  shouldBind: () => boolean,
  onBind: (listenerSignal: AbortSignal) => (() => void) | undefined,
  onPolicyUnbind?: () => void,
  onAbortCleanup?: () => void,
  observePolicy = true,
): () => boolean {
  let listenerAc: AbortController | null = null;
  let unbindInner: (() => void) | undefined;

  const teardown = () => {
    listenerAc?.abort();
    listenerAc = null;
    unbindInner?.();
    unbindInner = undefined;
  };

  const syncBinding = () => {
    if (signal.aborted) return;
    const want = shouldBind();
    if (want && !listenerAc) {
      listenerAc = new AbortController();
      unbindInner = onBind(listenerAc.signal);
    } else if (!want && listenerAc) {
      teardown();
      onPolicyUnbind?.();
    }
  };

  if (observePolicy) (elState.sync ??= new Set()).add(syncBinding);
  syncBinding();

  signal.addEventListener(
    'abort',
    () => {
      if (observePolicy) elState.sync?.delete(syncBinding);
      teardown();
      onAbortCleanup?.();
    },
    { once: true },
  );

  return () => listenerAc !== null;
}
