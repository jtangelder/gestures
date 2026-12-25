import type { AttachPlugin } from './attach.js';
import { tagPlugin, trackDirectActivity } from './plugin-util.js';
import {
  bindPageVisibilityCancel,
  eventOrigin,
  flatContains,
  getDocSelection,
  getElementState,
  isEditableElement,
  resolveElement,
} from './sensor-state.js';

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
  /** Allow touch swipes initiated over static text (yielding only on active selections / long-press selectionchange). */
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

const TOUCH_HANDLE_ZONE_PX = 44;
const POINTER_SELECTION_PAD_PX = 2;
const DEFAULT_GLYPH_PADDING_PX = 2;

function hitRect(rect: { left: number; top: number; right: number; bottom: number }, x: number, y: number, pad: number): boolean {
  return x >= rect.left - pad && x <= rect.right + pad && y >= rect.top - pad && y <= rect.bottom + pad;
}

function nodeMaxOffset(node: Node): number {
  return node.nodeType === 3 ? (node.textContent ?? '').length : node.childNodes.length;
}

function hitRange(range: Range, x: number, y: number, pad: number): boolean {
  const rects = typeof range.getClientRects === 'function' ? range.getClientRects() : [];
  for (let j = 0; j < rects.length; j++) {
    const rect = rects[j];
    if (rect && hitRect(rect, x, y, pad)) return true;
  }
  if (rects.length === 0 && typeof range.getBoundingClientRect === 'function') {
    const box = range.getBoundingClientRect();
    if ((box.width > 0 || box.height > 0) && hitRect(box, x, y, pad)) return true;
  }
  return false;
}

/**
 * Cross-browser caret hit-test preferring standard `document.caretPositionFromPoint` (Firefox/Chrome 128+)
 * with WebKit/Blink `document.caretRangeFromPoint` fallback.
 */
export function getCaretPoint(
  doc: Document | null | undefined,
  x: number,
  y: number,
  shadowRoots?: readonly ShadowRoot[],
): CaretPoint | null {
  if (!doc || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  const d = doc as DocumentWithCaret;
  if (typeof d.caretPositionFromPoint === 'function') {
    try {
      const pos = d.caretPositionFromPoint(x, y, shadowRoots?.length ? { shadowRoots } : undefined);
      if (pos?.offsetNode) return { node: pos.offsetNode, offset: pos.offset };
    } catch {
      // Fall through if browser rejects cross-origin shadowRoots or out-of-range coordinates
    }
  }
  if (typeof d.caretRangeFromPoint === 'function') {
    try {
      const range = d.caretRangeFromPoint(x, y);
      if (range?.startContainer) return { node: range.startContainer, offset: range.startOffset };
    } catch {
      // Ignore non-finite / detached document exceptions
    }
  }
  return null;
}

/**
 * Returns true ONLY when `(x, y)` lands directly on rendered text glyphs (within `paddingPx`),
 * avoiding false positives on blank whitespace next to a text block.
 */
export function isPointDirectlyOnTextGlyph(
  doc: Document | null | undefined,
  x: number,
  y: number,
  paddingPx = DEFAULT_GLYPH_PADDING_PX,
  shadowRoots?: readonly ShadowRoot[],
): boolean {
  if (!doc) return false;
  const caret = getCaretPoint(doc, x, y, shadowRoots);
  if (!caret || caret.node.nodeType !== 3) return false;
  const textLen = (caret.node.textContent ?? '').length;
  if (textLen === 0 || typeof doc.createRange !== 'function') return false;
  const hitGlyphAt = (index: number): boolean => {
    const range = doc.createRange();
    range.setStart(caret.node, index);
    range.setEnd(caret.node, index + 1);
    const rect = range.getBoundingClientRect();
    return (rect.width > 0 || rect.height > 0) && hitRect(rect, x, y, paddingPx);
  };
  try {
    // Caret APIs snap to the nearest inter-glyph boundary, so clicking the right half of a wide glyph or end of a
    // wrapped line returns `offset = glyphIndex + 1`; test both adjacent glyphs around the caret boundary.
    if (caret.offset < textLen && hitGlyphAt(caret.offset)) return true;
    if (caret.offset > 0 && hitGlyphAt(Math.min(caret.offset - 1, textLen - 1))) return true;
    return false;
  } catch {
    return false;
  }
}

function hitStaticRange(doc: Document, sr: StaticRange, x: number, y: number, pad: number): 'hit' | 'miss' | 'cross-root-miss' {
  const sameRoot = sr.startContainer.getRootNode?.() === sr.endContainer.getRootNode?.();
  if (sameRoot) {
    const r = doc.createRange();
    r.setStart(sr.startContainer, sr.startOffset);
    r.setEnd(sr.endContainer, sr.endOffset);
    return hitRange(r, x, y, pad) ? 'hit' : 'miss';
  }
  // Cross-shadow StaticRange collapses in doc.createRange(): test root-local start and end endpoint sub-ranges
  const rStart = doc.createRange();
  rStart.setStart(sr.startContainer, sr.startOffset);
  rStart.setEnd(sr.startContainer, nodeMaxOffset(sr.startContainer));
  if (hitRange(rStart, x, y, pad)) return 'hit';

  const rEnd = doc.createRange();
  rEnd.setStart(sr.endContainer, 0);
  rEnd.setEnd(sr.endContainer, sr.endOffset);
  return hitRange(rEnd, x, y, pad) ? 'hit' : 'cross-root-miss';
}

function hitComposedSelection(
  doc: Document,
  sel: SelectionWithComposed,
  shadowRoots: readonly ShadowRoot[],
  x: number,
  y: number,
  pad: number,
): boolean | null {
  if (typeof sel.getComposedRanges !== 'function') return null;
  try {
    const composed = sel.getComposedRanges({ shadowRoots });
    let sawCrossRoot = false;
    for (const sr of composed) {
      if (sr.collapsed) continue;
      const res = hitStaticRange(doc, sr, x, y, pad);
      if (res === 'hit') return true;
      if (res === 'cross-root-miss') sawCrossRoot = true;
    }
    return sawCrossRoot ? null : false;
  } catch {
    // Fall through to standard getRangeAt when composed range spans disconnected shadow nodes
    return null;
  }
}

/**
 * Checks whether `(x, y)` intersects an active non-collapsed selection or lies within the
 * `handleZonePx` (default 44 px) touch selection-handle hit zone.
 */
export function isPointInOrNearActiveSelection(
  doc: Document | null | undefined,
  x: number,
  y: number,
  options: SelectionHitOptions = {},
): boolean {
  if (!doc || !Number.isFinite(x) || !Number.isFinite(y)) return false;
  const sel = getDocSelection(doc) as SelectionWithComposed | null;
  if (!sel) return false;
  const pad = options.handleZonePx ?? TOUCH_HANDLE_ZONE_PX;

  // Prefer Selection.getComposedRanges() BEFORE checking sel.isCollapsed: when a selection is confined inside a
  // ShadowRoot, document.getSelection().isCollapsed reports `true` while getComposedRanges({ shadowRoots }) exposes it.
  if (options.shadowRoots?.length && typeof sel.getComposedRanges === 'function' && typeof doc.createRange === 'function') {
    const composedHit = hitComposedSelection(doc, sel, options.shadowRoots, x, y, pad);
    if (composedHit !== null) return composedHit;
  }

  if (sel.isCollapsed) return false;

  for (let i = 0; i < sel.rangeCount; i++) {
    const range = sel.getRangeAt(i);
    if (range && hitRange(range, x, y, pad)) return true;
  }
  return false;
}

/**
 * Opt-in AttachPlugin arbitrating gestures vs. native text selection, selection handles,
 * editable descendants, desktop Shift+Click range extension, and touch long-press `selectionchange`.
 */
export function selectionArbiterPlugin(options: SelectionArbiterOptions = {}): AttachPlugin {
  const handleSelector = options.handleSelector;
  const allowTouchSwipeOnText = Boolean(options.allowTouchSwipeOnText);
  const glyphPaddingPx = options.glyphPaddingPx ?? DEFAULT_GLYPH_PADDING_PX;

  return tagPlugin('selection-arbiter', (ctx) => {
    const target = ctx.target;
    const doc = target.ownerDocument;
    const elState = getElementState(target);
    const yieldedPointers = new Set<number>();
    let releaseAc: AbortController | null = null;
    let yielded = false;
    let passedDown = false;

    const matchesHandle = (originEl: Element | null): boolean => {
      if (!handleSelector || !originEl || typeof originEl.closest !== 'function') return false;
      try {
        return Boolean(originEl.closest(handleSelector));
      } catch {
        // Invalid consumer-provided CSS selector must not abort pointerdown arbitration
        return false;
      }
    };

    const setYielded = (value: boolean) => {
      yielded = value;
      elState.selectionYielded = value;
    };

    const disarmRelease = () => {
      releaseAc?.abort();
      releaseAc = null;
    };

    const clearYielded = () => {
      yieldedPointers.clear();
      disarmRelease();
      setYielded(false);
    };

    const trackYieldedPointer = (pointerId: number) => {
      yieldedPointers.add(pointerId);
      setYielded(true);
      if (!releaseAc) {
        releaseAc = new AbortController();
        const onRelease = (raw: Event) => {
          yieldedPointers.delete((raw as PointerEvent).pointerId);
          if (yieldedPointers.size === 0) clearYielded();
        };
        // Listen in bubble phase so DocumentDispatcher (capture phase) processes pointerup while yielded is still true.
        // WebKit fires dragend without pointerup/pointercancel when dragging selected text natively, so clear on dragend too.
        const opts = { passive: true, signal: releaseAc.signal } as const;
        doc.addEventListener('pointerup', onRelease, opts);
        doc.addEventListener('pointercancel', onRelease, opts);
        doc.addEventListener('dragend', clearYielded, opts);
        bindPageVisibilityCancel(doc, clearYielded, releaseAc.signal);
      }
    };

    target.addEventListener(
      'pointerdown',
      (raw) => {
        const ev = raw as PointerEvent;
        // Fresh primary press supersedes any missed pointerup; secondary fingers during an active yielded selection stay yielded
        if (ev.isPrimary && yieldedPointers.size > 0) {
          clearYielded();
        } else if (!ev.isPrimary && yielded) {
          if (yieldedPointers.size > 0) trackYieldedPointer(ev.pointerId);
          return;
        }

        const origin = eventOrigin(ev);
        const originEl = resolveElement(origin);
        const isTouch = ev.pointerType === 'touch';

        // 1. Always yield inside editable descendants
        if (origin && origin !== target && isEditableElement(origin)) {
          trackYieldedPointer(ev.pointerId);
          return;
        }
        // 2. Explicit drag handles take priority even when adjacent text is selected
        if (matchesHandle(originEl)) {
          clearYielded();
          return;
        }
        // 3. Yield on desktop Shift+Click so native selection range extension works
        if (!isTouch && ev.shiftKey) {
          trackYieldedPointer(ev.pointerId);
          return;
        }
        // 4. Yield when touching/clicking inside an active selection: touch uses the 44pt iOS WKContentViewInteraction
        // selection-handle zone, whereas desktop mouse/pen uses a tight 2px padding around the selected rects.
        const hitOpts: SelectionHitOptions =
          options.handleZonePx !== undefined
            ? options
            : { ...options, handleZonePx: isTouch ? TOUCH_HANDLE_ZONE_PX : POINTER_SELECTION_PAD_PX };
        if (isPointInOrNearActiveSelection(doc, ev.clientX, ev.clientY, hitOpts)) {
          trackYieldedPointer(ev.pointerId);
          return;
        }
        // 5. For mouse/pen (or touch when allowTouchSwipeOnText is false), yield when landing directly on text glyphs
        if ((!isTouch || !allowTouchSwipeOnText) && isPointDirectlyOnTextGlyph(doc, ev.clientX, ev.clientY, glyphPaddingPx, options.shadowRoots)) {
          trackYieldedPointer(ev.pointerId);
          return;
        }
        clearYielded();
      },
      { capture: true, passive: true, signal: ctx.signal },
    );

    // Yield immediately if native selection starts expanding inside `target` before a direct gesture commits (e.g. touch long-press selection)
    const direct = trackDirectActivity(ctx);
    doc.addEventListener(
      'selectionchange',
      () => {
        if (direct.hasActiveDirect()) return;
        const sel = getDocSelection(doc) as SelectionWithComposed | null;
        let hasNonCollapsed = Boolean(sel && !sel.isCollapsed);
        let touchesTarget = false;
        if (sel && options.shadowRoots?.length && typeof sel.getComposedRanges === 'function') {
          try {
            const composed = sel.getComposedRanges({ shadowRoots: options.shadowRoots });
            for (const sr of composed) {
              if (sr.collapsed) continue;
              hasNonCollapsed = true;
              if (flatContains(target, sr.startContainer) || flatContains(target, sr.endContainer)) {
                touchesTarget = true;
                break;
              }
            }
          } catch {
            // Ignore disconnected shadow root errors
          }
        }
        if (!touchesTarget && sel && !sel.isCollapsed) {
          touchesTarget = flatContains(target, sel.anchorNode) || flatContains(target, sel.focusNode);
          if (!touchesTarget && sel.rangeCount > 0) {
            try {
              touchesTarget = Boolean(sel.getRangeAt(0)?.intersectsNode?.(target));
            } catch {
              // Ignore cross-document or disconnected node DOMException from Range.intersectsNode
            }
          }
        }
        if (hasNonCollapsed && touchesTarget) {
          setYielded(true);
          ctx.session.cancelAll('yielded');
        } else if (yielded && yieldedPointers.size === 0 && !passedDown) {
          clearYielded();
        }
      },
      { passive: true, signal: ctx.signal },
    );

    const nextDispatch = ctx.dispatch;
    ctx.dispatch = (frame) => {
      if (yielded && frame.kind === 'direct' && frame.phase !== 'hover') {
        if ((frame.phase === 'up' || frame.phase === 'cancel') && frame.active.length === 0) {
          clearYielded();
          if (passedDown) {
            passedDown = false;
            // Forward synthetic cancel so upstream plugins (coordinator/viewportMetrics) release epoch & stroke state without firing tap/swipe
            nextDispatch(frame.phase === 'cancel' ? frame : { ...frame, phase: 'cancel', cancelReason: 'yielded' });
          }
        }
        return false;
      }
      if (frame.kind === 'direct' && frame.phase !== 'hover') {
        if (frame.phase === 'down') passedDown = true;
        else if ((frame.phase === 'up' || frame.phase === 'cancel') && frame.active.length === 0) passedDown = false;
      }
      return nextDispatch(frame);
    };

    ctx.signal.addEventListener(
      'abort',
      () => {
        clearYielded();
      },
      { once: true },
    );
  });
}
