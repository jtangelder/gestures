import type { AttachPlugin } from './attach.js';
import { getElementState, isEditableElement } from './sensor-state.js';

export interface CaretPoint {
  readonly node: Node;
  readonly offset: number;
}

export interface SelectionHitOptions {
  /** Extra padding around selection bounding rects for touch loupe/handle hit zones (default: 44 px). */
  readonly handleZonePx?: number;
  /** Optional ShadowRoot list for Selection.getComposedRanges({ shadowRoots }). */
  readonly shadowRoots?: readonly ShadowRoot[];
}

export interface SelectionArbiterOptions extends SelectionHitOptions {
  /** Explicit drag handle CSS selector that always allows gestures even over text. */
  readonly handleSelector?: string;
  /** Allow touch swipes initiated over static text (yielding only on active selections / long-press selectionchange; W108). */
  readonly allowTouchSwipeOnText?: boolean;
  /** Glyph hit-test padding in CSS px (default: 2). */
  readonly glyphPaddingPx?: number;
}

interface CaretPositionLike {
  readonly offsetNode: Node | null;
  readonly offset: number;
}

type DocumentWithCaret = Document & {
  caretPositionFromPoint?: (x: number, y: number, opts?: { shadowRoots?: readonly ShadowRoot[] }) => CaretPositionLike | null;
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

type SelectionWithComposed = Selection & {
  getComposedRanges?: (opts?: { shadowRoots?: readonly ShadowRoot[] }) => readonly StaticRange[];
};

/**
 * Cross-browser caret hit-test preferring standard `document.caretPositionFromPoint` (Firefox/Chrome 128+)
 * with WebKit/Blink `document.caretRangeFromPoint` fallback (W108 / T71).
 */
export function getCaretPoint(
  doc: Document | null | undefined,
  x: number,
  y: number,
  shadowRoots?: readonly ShadowRoot[],
): CaretPoint | null {
  if (!doc) return null;
  const d = doc as DocumentWithCaret;
  if (typeof d.caretPositionFromPoint === 'function') {
    const pos = d.caretPositionFromPoint(x, y, shadowRoots?.length ? { shadowRoots } : undefined);
    if (pos?.offsetNode) return { node: pos.offsetNode, offset: pos.offset };
  }
  if (typeof d.caretRangeFromPoint === 'function') {
    const range = d.caretRangeFromPoint(x, y);
    if (range?.startContainer) return { node: range.startContainer, offset: range.startOffset };
  }
  return null;
}

/**
 * Returns true ONLY when `(x, y)` lands directly on rendered text glyphs (within `paddingPx`),
 * avoiding false positives on blank whitespace next to a text block (W108).
 */
export function isPointDirectlyOnTextGlyph(
  doc: Document | null | undefined,
  x: number,
  y: number,
  paddingPx = 2,
  shadowRoots?: readonly ShadowRoot[],
): boolean {
  if (!doc) return false;
  const caret = getCaretPoint(doc, x, y, shadowRoots);
  if (!caret || caret.node.nodeType !== 3) return false;
  const textLen = (caret.node.textContent ?? '').length;
  if (textLen === 0 || typeof doc.createRange !== 'function') return false;
  const start = Math.max(0, Math.min(caret.offset, textLen - 1));
  const end = Math.min(textLen, start + 1);
  if (end <= start) return false;
  try {
    const range = doc.createRange();
    range.setStart(caret.node, start);
    range.setEnd(caret.node, end);
    const rect = range.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) return false;
    return (
      x >= rect.left - paddingPx &&
      x <= rect.right + paddingPx &&
      y >= rect.top - paddingPx &&
      y <= rect.bottom + paddingPx
    );
  } catch {
    return false;
  }
}

function hitRect(rect: { left: number; top: number; right: number; bottom: number }, x: number, y: number, pad: number): boolean {
  return x >= rect.left - pad && x <= rect.right + pad && y >= rect.top - pad && y <= rect.bottom + pad;
}

/**
 * Checks whether `(x, y)` intersects an active non-collapsed selection or lies within the
 * `handleZonePx` (default 44 px) touch selection-handle hit zone (W108 / W110 / T71).
 */
export function isPointInOrNearActiveSelection(
  doc: Document | null | undefined,
  x: number,
  y: number,
  options: SelectionHitOptions = {},
): boolean {
  if (!doc) return false;
  const sel = (doc.defaultView?.getSelection?.() ?? doc.getSelection?.()) as SelectionWithComposed | null;
  if (!sel || sel.isCollapsed) return false;
  const pad = options.handleZonePx ?? 44;

  // Prefer Selection.getComposedRanges() when Shadow DOM roots are supplied
  if (options.shadowRoots?.length && typeof sel.getComposedRanges === 'function' && typeof doc.createRange === 'function') {
    try {
      const composed = sel.getComposedRanges({ shadowRoots: options.shadowRoots });
      for (const sr of composed) {
        if (sr.collapsed) continue;
        const r = doc.createRange();
        r.setStart(sr.startContainer, sr.startOffset);
        r.setEnd(sr.endContainer, sr.endOffset);
        for (const rect of r.getClientRects()) {
          if (hitRect(rect, x, y, pad)) return true;
        }
      }
      return false;
    } catch {
      // Fall through to standard getRangeAt when composed range spans disconnected shadow nodes
    }
  }

  for (let i = 0; i < sel.rangeCount; i++) {
    const range = sel.getRangeAt(i);
    if (!range) continue;
    const rects = typeof range.getClientRects === 'function' ? range.getClientRects() : [];
    for (let j = 0; j < rects.length; j++) {
      const rect = rects[j];
      if (rect && hitRect(rect, x, y, pad)) return true;
    }
    if (rects.length === 0 && typeof range.getBoundingClientRect === 'function') {
      const box = range.getBoundingClientRect();
      if ((box.width > 0 || box.height > 0) && hitRect(box, x, y, pad)) return true;
    }
  }
  return false;
}

/**
 * Opt-in AttachPlugin arbitrating gestures vs. native text selection, selection handles,
 * editable descendants, and touch long-press `selectionchange` (W108 / W110 / T71).
 */
export function selectionArbiterPlugin(options: SelectionArbiterOptions = {}): AttachPlugin {
  const handleSelector = options.handleSelector;
  const allowTouchSwipeOnText = Boolean(options.allowTouchSwipeOnText);
  const glyphPaddingPx = options.glyphPaddingPx ?? 2;

  return Object.assign(
    ((ctx) => {
      const target = ctx.target;
      const doc = target.ownerDocument;
      const elState = getElementState(target);
      let yielded = false;

      const setYielded = (value: boolean) => {
        yielded = value;
        elState.selectionYielded = value;
      };

      target.addEventListener(
        'pointerdown',
        (raw) => {
          const ev = raw as PointerEvent;
          const origin = (ev.composedPath?.()[0] ?? ev.target) as EventTarget | null;
          const originEl =
            origin && typeof origin === 'object'
              ? 'nodeType' in origin && (origin as Node).nodeType === 3
                ? (origin as Node).parentElement
                : 'tagName' in origin
                  ? (origin as Element)
                  : null
              : null;

          // 1. Always yield inside editable descendants
          if (origin && origin !== target && isEditableElement(origin)) {
            setYielded(true);
            return;
          }
          // 2. Yield when touching/clicking inside or near an active selection (touch handles / text drag)
          if (isPointInOrNearActiveSelection(doc, ev.clientX, ev.clientY, options)) {
            setYielded(true);
            return;
          }
          // 3. Explicit drag handles override static text glyph checks
          if (handleSelector && originEl && typeof originEl.closest === 'function' && originEl.closest(handleSelector)) {
            setYielded(false);
            return;
          }
          // 4. For mouse/pen (or touch when allowTouchSwipeOnText is false), yield when landing directly on text glyphs
          const isTouch = ev.pointerType === 'touch';
          if ((!isTouch || !allowTouchSwipeOnText) && isPointDirectlyOnTextGlyph(doc, ev.clientX, ev.clientY, glyphPaddingPx, options.shadowRoots)) {
            setYielded(true);
            return;
          }
          setYielded(false);
        },
        { capture: true, passive: true, signal: ctx.signal },
      );

      // Yield immediately if native selection starts expanding before a gesture commits (e.g. touch long-press selection)
      doc.addEventListener(
        'selectionchange',
        () => {
          if (ctx.session.isActive) return;
          const sel = doc.defaultView?.getSelection?.() ?? doc.getSelection?.();
          if (sel && !sel.isCollapsed) {
            setYielded(true);
            ctx.session.cancelAll('yielded');
          }
        },
        { passive: true, signal: ctx.signal },
      );

      const nextDispatch = ctx.dispatch;
      ctx.dispatch = (frame) => {
        if (yielded && frame.kind === 'direct') {
          if ((frame.phase === 'up' || frame.phase === 'cancel') && frame.active.length === 0) {
            setYielded(false);
          }
          return false;
        }
        return nextDispatch(frame);
      };

      ctx.signal.addEventListener(
        'abort',
        () => {
          setYielded(false);
        },
        { once: true },
      );
    }) as AttachPlugin,
    { id: 'selection-arbiter' },
  );
}
