export type SurfaceWarningCode =
  | 'TARGET_TOO_SMALL'
  | 'TOUCH_ACTION_DIRECTIONAL_TRAP'
  | 'TOUCH_ACTION_STANDALONE_PINCH'
  | 'TOUCH_ACTION_NONE_ON_SCROLLER'
  | 'TOUCH_ACTION_IGNORED_DISPLAY'
  | 'POINTER_EVENTS_NONE_TOUCH_ACTION'
  | 'TOUCH_ACTION_EDITABLE_STYLUS_TRAP'
  | 'NOT_KEYBOARD_FOCUSABLE'
  | 'DYNAMIC_VIEWPORT_UNIT_THRASH'
  | 'KEYBOARD_INSET_BOTTOM_TRAP'
  | 'USER_SELECT_CONTAIN_UNSHIPPED'
  | 'USER_SELECT_MISSING_WEBKIT_PREFIX'
  | 'USER_SELECT_NONE_ON_EDITABLE'
  | 'MISSING_ACCESSIBLE_NAME'
  | 'MISSING_INTERACTIVE_ROLE'
  | 'CUSTOM_SLIDER_INCOMPLETE_ARIA'
  | 'OVERFLOW_HIDDEN_SCROLL_TRAP'
  | 'INLINE_TOUCH_HANDLER_ANCESTOR'
  | 'ARIA_ACTIONS_NO_ANDROID_FALLBACK'
  | 'CANVAS_STYLUS_HANDWRITING_TRAP';

export interface SurfaceWarning {
  readonly code: SurfaceWarningCode;
  readonly message: string;
}

const DIRECTIONAL_RE = /\bpan-(left|right|up|down)\b/;
const DYNAMIC_VP_RE = /\b\d*\.?\d+(dvh|dvw|dvb|dvi|dvmin|dvmax)\b/i;
const KEYBOARD_INSET_NO_FALLBACK_RE = /env\(\s*keyboard-inset-height\s*\)/i;
const NATIVELY_FOCUSABLE_ALWAYS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY']);
const NATIVE_INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY', 'CANVAS', 'VIDEO']);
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

function flatParentOf(el: Element): Element | null {
  if (el.parentElement) return el.parentElement;
  const root = el.getRootNode?.();
  return root && typeof root === 'object' && (root as Node).nodeType === 11 && 'host' in root
    ? ((root as ShadowRoot).host ?? null)
    : null;
}

/** Walks up through Shadow DOM hosts to determine editability, honoring contenteditable="false" islands (W108). */
function isEditableTarget(el: Element): boolean {
  let cur: Element | null = el;
  while (cur) {
    const tag = cur.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    const ce = cur.getAttribute('contenteditable');
    if (ce !== null) {
      const low = ce.toLowerCase();
      if (low === 'false') return false;
      if (low === '' || low === 'true' || low === 'plaintext-only') return true;
    } else if ((cur as HTMLElement).isContentEditable === true) {
      return true;
    }
    cur = flatParentOf(cur);
  }
  return false;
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

function hasAccessibleName(el: Element): boolean {
  if (el.getAttribute('aria-label')?.trim()) return true;
  if (el.getAttribute('aria-labelledby')?.trim()) return true;
  if (el.getAttribute('title')?.trim()) return true;
  if ((el.textContent ?? '').trim().length > 0) return true;
  return false;
}

function hasInlineTouchAncestor(el: Element): boolean {
  let cur: Element | null = el;
  while (cur) {
    if (
      cur.hasAttribute('ontouchstart') ||
      cur.hasAttribute('ontouchmove') ||
      cur.hasAttribute('ontouchend')
    ) {
      return true;
    }
    cur = flatParentOf(cur);
  }
  return false;
}

/**
 * Audits a gesture surface element for WCAG 2.2 SC 2.5.8 target size, keyboard/ARIA accessibility,
 * CSS touch-action/selection/viewport traps (W20-W29, W105-W114), and stylus handwriting conflicts.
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
  const editable = isEditableTarget(el);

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

  const ovX = (style?.getPropertyValue('overflow-x') || cs?.overflowX || style?.getPropertyValue('overflow') || cs?.overflow || '').trim();
  const ovY = (style?.getPropertyValue('overflow-y') || cs?.overflowY || style?.getPropertyValue('overflow') || cs?.overflow || '').trim();
  if (ta === 'none' && (ovX === 'auto' || ovX === 'scroll' || ovY === 'auto' || ovY === 'scroll')) {
    warnings.push({
      code: 'TOUCH_ACTION_NONE_ON_SCROLLER',
      message: 'touch-action: none on a scrollable container disables native touch scrolling.',
    });
  }

  // Ch. 33 Trap B (W106): overflow: hidden + touch-action: none blocks VoiceOver 3F scroll & TalkBack ACTION_SCROLL
  if (
    ta === 'none' &&
    (ovX === 'hidden' || ovY === 'hidden') &&
    el.tagName !== 'CANVAS' &&
    !el.hasAttribute('aria-controls')
  ) {
    warnings.push({
      code: 'OVERFLOW_HIDDEN_SCROLL_TRAP',
      message: 'W106: overflow: hidden with touch-action: none prevents VoiceOver/TalkBack native scroll discovery; expose pagination controls or native scroll.',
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
  if (editable && ta && ta !== 'auto' && ta !== 'manipulation') {
    warnings.push({
      code: 'TOUCH_ACTION_EDITABLE_STYLUS_TRAP',
      message: `W29: touch-action "${ta}" on editable <${el.localName}> disables Android stylus handwriting; keep auto or manipulation.`,
    });
  }

  // W113: Dynamic viewport units (dvh/dvb/dv*) thrash layout mid-drag as URL bars / keyboards animate
  const cssText = `${style?.cssText ?? ''} ${el.getAttribute('style') ?? ''}`;
  if (DYNAMIC_VP_RE.test(cssText)) {
    warnings.push({
      code: 'DYNAMIC_VIEWPORT_UNIT_THRASH',
      message: 'W113: Avoid dynamic viewport units (dvh/dvb) on gesture surfaces; use svh/svb to prevent mid-drag layout thrash.',
    });
  }

  // W111: env(keyboard-inset-height) without explicit fallback fails outside VirtualKeyboard overlaysContent mode
  if (KEYBOARD_INSET_NO_FALLBACK_RE.test(cssText)) {
    warnings.push({
      code: 'KEYBOARD_INSET_BOTTOM_TRAP',
      message: 'W111: Use env(keyboard-inset-height, 0px) with explicit fallback and progressive VirtualKeyboard feature detection.',
    });
  }

  // W108 / W109: user-select traps
  const inlineSel = style ? style.getPropertyValue('user-select').trim() : '';
  const inlineWebkitSel = style ? style.getPropertyValue('-webkit-user-select').trim() : '';
  const selVal = inlineSel || (cs?.userSelect ?? '').trim();
  if (selVal === 'contain') {
    warnings.push({
      code: 'USER_SELECT_CONTAIN_UNSHIPPED',
      message: 'W109: user-select: contain is unshipped across browsers; use selectionArbiterPlugin() instead.',
    });
  }
  if (inlineSel === 'none' && inlineWebkitSel !== 'none') {
    warnings.push({
      code: 'USER_SELECT_MISSING_WEBKIT_PREFIX',
      message: 'W109: user-select: none requires matching -webkit-user-select: none for Safari/iOS.',
    });
  }
  if (editable && selVal === 'none') {
    warnings.push({
      code: 'USER_SELECT_NONE_ON_EDITABLE',
      message: 'W108: Never set user-select: none on editable fields; it breaks caret placement and text selection.',
    });
  }

  // W105: Inline touch handlers on ancestors kill WebKit VoiceOver fallback click
  if (hasInlineTouchAncestor(el)) {
    warnings.push({
      code: 'INLINE_TOUCH_HANDLER_ANCESTOR',
      message: 'W105: Inline ontouch* handler on element or ancestor suppresses iOS VoiceOver fallback click; migrate to Pointer Events.',
    });
  }

  // W106: aria-actions is disabled on Chrome for Android -> requires focusable action buttons
  if (el.hasAttribute('aria-actions') && !el.querySelector('button, a[href], [tabindex="0"]')) {
    warnings.push({
      code: 'ARIA_ACTIONS_NO_ANDROID_FALLBACK',
      message: 'W106: aria-actions is disabled on Chrome for Android; render focusable fallback action buttons.',
    });
  }

  // W114: Canvas surfaces without touch-action: none risk OS handwriting / Scribble hijack
  if (el.tagName === 'CANVAS' && ta !== 'none') {
    warnings.push({
      code: 'CANVAS_STYLUS_HANDWRITING_TRAP',
      message: 'W114: Set touch-action: none on inking <canvas> surfaces to prevent Android Stylus Handwriting / Windows Ink hijack.',
    });
  }

  const focusable = isKeyboardFocusable(el);
  if (!focusable) {
    warnings.push({
      code: 'NOT_KEYBOARD_FOCUSABLE',
      message: 'Gesture surface is not keyboard-focusable; add tabindex="0" (or href on <a>) for WCAG 2.2 keyboard operation.',
    });
  }

  // W106 / W107 / WAT11: Role, accessible name, and slider ARIA completeness checks
  const role = el.getAttribute('role')?.trim() ?? '';
  if (focusable && !NATIVE_INTERACTIVE_TAGS.has(el.tagName) && !editable) {
    if (!role) {
      warnings.push({
        code: 'MISSING_INTERACTIVE_ROLE',
        message: 'W106: Focusable generic gesture surface lacks an explicit ARIA role (e.g. role="region", "application", or "slider").',
      });
    }
    if (!hasAccessibleName(el)) {
      warnings.push({
        code: 'MISSING_ACCESSIBLE_NAME',
        message: 'W106: Gesture surface lacks an accessible name; add aria-label, aria-labelledby, or visible label text.',
      });
    }
  }
  if (
    role === 'slider' &&
    (!el.hasAttribute('aria-valuenow') || !el.hasAttribute('aria-valuemin') || !el.hasAttribute('aria-valuemax'))
  ) {
    warnings.push({
      code: 'CUSTOM_SLIDER_INCOMPLETE_ARIA',
      message: 'W107: Custom role="slider" requires aria-valuenow, aria-valuemin, and aria-valuemax for VoiceOver/TalkBack adjustability.',
    });
  }

  return warnings;
}
