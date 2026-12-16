export type SurfaceWarningCode =
  | 'TARGET_TOO_SMALL'
  | 'TOUCH_ACTION_DIRECTIONAL_TRAP'
  | 'TOUCH_ACTION_STANDALONE_PINCH'
  | 'TOUCH_ACTION_NONE_ON_SCROLLER'
  | 'TOUCH_ACTION_IGNORED_DISPLAY'
  | 'POINTER_EVENTS_NONE_TOUCH_ACTION'
  | 'TOUCH_ACTION_EDITABLE_STYLUS_TRAP'
  | 'NOT_KEYBOARD_FOCUSABLE';

export interface SurfaceWarning {
  readonly code: SurfaceWarningCode;
  readonly message: string;
}

const DIRECTIONAL_RE = /\bpan-(left|right|up|down)\b/;
const NATIVELY_FOCUSABLE_ALWAYS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY']);
const REPLACED_INLINE_TAGS = new Set(['IMG', 'VIDEO', 'AUDIO', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED', 'INPUT', 'TEXTAREA', 'SELECT', 'SVG']);
const IGNORED_TABLE_DISPLAYS = new Set([
  'table-row',
  'table-column',
  'table-row-group',
  'table-header-group',
  'table-footer-group',
  'table-column-group',
]);
const SVG_NS = 'http://www.w3.org/2000/svg';

function isEditableTarget(el: Element): boolean {
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return true;
  const ce = el.getAttribute('contenteditable');
  return ce !== null && ce.toLowerCase() !== 'false';
}

function isKeyboardFocusable(el: Element): boolean {
  if (el.hasAttribute('disabled')) return false;
  const tabIndexAttr = el.getAttribute('tabindex');
  if (tabIndexAttr !== null) {
    const parsed = Number.parseInt(tabIndexAttr, 10);
    return Number.isFinite(parsed) && parsed >= 0;
  }
  const tag = el.tagName;
  if (tag === 'A' || tag === 'AREA') return el.hasAttribute('href');
  if (NATIVELY_FOCUSABLE_ALWAYS.has(tag)) return true;
  const ce = el.getAttribute('contenteditable');
  return ce !== null && ce.toLowerCase() !== 'false';
}

/**
 * Audits a gesture surface element for WCAG 2.2 SC 2.5.8 target size, keyboard focusability,
 * and cross-engine CSS touch-action traps (W20, W23, W24, W28, W29).
 */
export function auditSurface(el: Element): SurfaceWarning[] {
  const warnings: SurfaceWarning[] = [];
  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  if (rect && (rect.width > 0 || rect.height > 0) && (rect.width < 24 || rect.height < 24)) {
    warnings.push({
      code: 'TARGET_TOO_SMALL',
      message: `WCAG 2.2 SC 2.5.8: target size ${Math.round(rect.width)}x${Math.round(rect.height)}px is below 24x24px minimum.`,
    });
  }

  const win = el.ownerDocument.defaultView;
  const cs = win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle(el) : null;
  const style = 'style' in el ? (el as HTMLElement).style : null;
  const inlineTa = style ? style.getPropertyValue('touch-action') : '';
  const ta = (inlineTa || cs?.touchAction || '').trim();

  if (DIRECTIONAL_RE.test(ta)) {
    warnings.push({
      code: 'TOUCH_ACTION_DIRECTIONAL_TRAP',
      message: `Avoid unguarded directional touch-action "${ta}" (Safari/iOS W20 unsupported).`,
    });
  }
  if (ta === 'pinch-zoom') {
    warnings.push({
      code: 'TOUCH_ACTION_STANDALONE_PINCH',
      message: 'Standalone touch-action: pinch-zoom diverges between compositor and main-thread in Firefox/Gecko (W23); use manipulation or pan-x/pan-y.',
    });
  }

  const ovX = cs?.overflowX ?? '';
  const ovY = cs?.overflowY ?? '';
  if (ta === 'none' && (ovX === 'auto' || ovX === 'scroll' || ovY === 'auto' || ovY === 'scroll')) {
    warnings.push({
      code: 'TOUCH_ACTION_NONE_ON_SCROLLER',
      message: 'touch-action: none on a scrollable container disables native touch scrolling.',
    });
  }

  // W24: touch-action is silently ignored on non-replaced inline boxes, table rows/cols/groups, and inner SVG shapes
  const display = (style?.getPropertyValue('display') || cs?.display || '').trim();
  const isInnerSvg = el.namespaceURI === SVG_NS && el.localName !== 'svg';
  if (
    ta &&
    ta !== 'auto' &&
    (isInnerSvg ||
      IGNORED_TABLE_DISPLAYS.has(display) ||
      (display === 'inline' && !REPLACED_INLINE_TAGS.has(el.tagName)))
  ) {
    warnings.push({
      code: 'TOUCH_ACTION_IGNORED_DISPLAY',
      message: `W24: touch-action "${ta}" is ignored on ${isInnerSvg ? `inner SVG <${el.localName}>` : `display: ${display}`}; apply to block/inline-block/root <svg>.`,
    });
  }

  // W28: pointer-events: none + non-auto touch-action still emits a Chromium compositor TouchActionRect
  const pe = (style?.getPropertyValue('pointer-events') || cs?.pointerEvents || '').trim();
  if (pe === 'none' && ta && ta !== 'auto') {
    warnings.push({
      code: 'POINTER_EVENTS_NONE_TOUCH_ACTION',
      message: `W28: pointer-events: none with touch-action: ${ta} still forces Blink compositor hit-test round-trips; reset touch-action to auto or hide the overlay.`,
    });
  }

  // W29: Restricting touch-action on editable elements disables Android stylus handwriting
  if (isEditableTarget(el) && ta && ta !== 'auto' && ta !== 'manipulation') {
    warnings.push({
      code: 'TOUCH_ACTION_EDITABLE_STYLUS_TRAP',
      message: `W29: touch-action "${ta}" on editable <${el.localName}> disables Android stylus handwriting; keep auto or manipulation.`,
    });
  }

  if (!isKeyboardFocusable(el)) {
    warnings.push({
      code: 'NOT_KEYBOARD_FOCUSABLE',
      message: 'Gesture surface is not keyboard-focusable; add tabindex="0" (or href on <a>) for WCAG 2.2 keyboard operation.',
    });
  }

  return warnings;
}
