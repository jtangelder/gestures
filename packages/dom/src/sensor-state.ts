import type {
  ContactEpoch,
  CoordinateProjector,
  DeviceKind,
  GestureSession,
  IndirectPinchFrame,
  IndirectScrollFrame,
  WritingMode,
} from '@gestures/core';

/** Internal cross-sensor state shared per DOM Element (never exported from @gestures/dom public barrel). */
export interface ElementSensorState {
  projector?: CoordinateProjector | null;
  activeTouchCount?: number;
  safariGestureActive?: boolean;
  lastSafariGestureEndTime?: number;
  lastPointerType?: DeviceKind | '';
  lastPointerDownTime?: number;
  lastPointerUpTime?: number;
  captureEpoch?: ((epoch: ContactEpoch) => void) | null;
  captureCallbacks?: Set<(epoch: ContactEpoch) => void>;
  sessions?: Set<GestureSession>;
  shouldInterceptWheel?: ((frame: IndirectScrollFrame | IndirectPinchFrame) => 'intercept' | 'passthrough') | null;
  autoTouchActionCount?: number;
  savedTouchAction?: readonly [value: string, priority: string] | null;
}

const ELEMENT_STATES = new WeakMap<Element, ElementSensorState>();
const DOC_TOUCH_COUNTS = new WeakMap<Document, number>();

/** Events already claimed by a descendant indirect sensor so ancestors do not double-consume them. */
export const claimedIndirect = new WeakSet<Event>();

/** Returns (or lazily initializes) the per-element shared sensor coordination state. */
export function getElementState(el: Element): ElementSensorState {
  let state = ELEMENT_STATES.get(el);
  if (!state) ELEMENT_STATES.set(el, (state = {}));
  return state;
}

/** Tracks document-wide active touch count so Safari GestureEvent rejects touches anywhere in the subtree. */
export function adjustDocumentTouchCount(doc: Document | null | undefined, delta: number): void {
  if (!doc || delta === 0) return;
  const next = Math.max(0, (DOC_TOUCH_COUNTS.get(doc) ?? 0) + delta);
  DOC_TOUCH_COUNTS.set(doc, next);
}

export function getDocumentTouchCount(doc: Document | null | undefined): number {
  return doc ? (DOC_TOUCH_COUNTS.get(doc) ?? 0) : 0;
}

/** Walks the flat DOM tree (slotted -> parentElement -> ShadowRoot.host), safe across realms/iframes. */
export function flatParent(el: Element): Element | null {
  const slot = (el as Element & { readonly assignedSlot?: Element | null }).assignedSlot;
  if (slot) return slot;
  if (el.parentElement) return el.parentElement;
  const root = el.getRootNode?.();
  return root && typeof root === 'object' && 'host' in root ? ((root as ShadowRoot).host ?? null) : null;
}

/** Cross-realm editable element check respecting explicit contenteditable="false". */
export function isEditableElement(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== 'object' || !('tagName' in target)) return false;
  const el = target as HTMLElement;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  const attr = el.getAttribute?.('contenteditable');
  if (attr !== null && attr !== undefined) return attr.toLowerCase() !== 'false';
  return Boolean(el.isContentEditable);
}

const VALID_WRITING_MODES = new Set<WritingMode>([
  'horizontal-tb',
  'vertical-rl',
  'vertical-lr',
  'sideways-rl',
  'sideways-lr',
]);

/** Normalizes legacy SVG/CSS writing-mode aliases into the 5 canonical CSS Writing Modes Level 4 keywords. */
export function normalizeWritingMode(raw: string | null | undefined): WritingMode {
  if (!raw) return 'horizontal-tb';
  const mode = raw.toLowerCase();
  if (VALID_WRITING_MODES.has(mode as WritingMode)) return mode as WritingMode;
  if (mode === 'tb' || mode === 'tb-rl') return 'vertical-rl';
  return 'horizontal-tb';
}
