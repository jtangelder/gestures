export type SurfaceWarningSeverity = 'error' | 'warn' | 'info';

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
  readonly severity: SurfaceWarningSeverity;
  readonly message: string;
}

const DIRECTIONAL_RE = /\bpan-(left|right|up|down)\b/;
const RAW_DIRECTIONAL_TA_RE = /(?:^|[;\s])touch-action\s*:[^;]*\bpan-(left|right|up|down)\b/i;
const USER_SELECT_CONTAIN_RE = /(?:^|[;\s])(?:-webkit-)?user-select\s*:\s*contain\b/i;
const UNPREFIXED_USER_SELECT_NONE_RE = /(?:^|[;\s])user-select\s*:\s*none\b/i;
const WEBKIT_USER_SELECT_NONE_RE = /(?:^|[;\s])-webkit-user-select\s*:\s*none\b/i;
const DYNAMIC_VP_RE = /(?:^|[^\w.])(?:\d+(?:\.\d+)?|\.\d+)(?:dvh|dvw|dvb|dvi|dvmin|dvmax)\b/i;
const KEYBOARD_INSET_NO_FALLBACK_RE = /env\(\s*keyboard-inset-height\s*\)/i;
const KEYBOARD_INSET_BOTTOM_RE = /env\(\s*keyboard-inset-bottom\b/i;
const NON_TEXT_INPUT_RE = /^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/;
const NATIVELY_FOCUSABLE_ALWAYS = new Set(['button', 'input', 'select', 'textarea', 'summary']);
const NATIVE_INTERACTIVE_TAGS = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary', 'canvas', 'video']);
const REPLACED_INLINE_TAGS = new Set([
  'img',
  'video',
  'audio',
  'canvas',
  'iframe',
  'object',
  'embed',
  'input',
  'textarea',
  'select',
  'svg',
]);
const IGNORED_TABLE_DISPLAYS = new Set([
  'contents',
  'table-row',
  'table-column',
  'table-row-group',
  'table-header-group',
  'table-footer-group',
  'table-column-group',
]);
const SVG_NS = 'http://www.w3.org/2000/svg';

function flatParentOf(el: Element): Element | null {
  const slot = (el as Element & { readonly assignedSlot?: Element | null }).assignedSlot;
  if (slot) return slot;
  if (el.parentElement) return el.parentElement;
  const root = el.getRootNode?.() as Partial<ShadowRoot> | undefined;
  return root?.nodeType === 11 ? (root.host ?? null) : null;
}

/** Walks up through Shadow DOM slots/hosts to determine text-editability (excludes range/checkbox/select controls). */
function isTextEditableTarget(el: Element): boolean {
  let cur: Element | null = el;
  while (cur) {
    const tag = cur.localName.toLowerCase();
    if (tag === 'textarea') return true;
    if (tag === 'select') return false;
    if (tag === 'input') {
      const type = ((cur as HTMLInputElement).type || 'text').toLowerCase();
      return !NON_TEXT_INPUT_RE.test(type);
    }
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
  const tag = el.localName.toLowerCase();
  if (tag === 'a' || tag === 'area') return el.hasAttribute('href');
  if (NATIVELY_FOCUSABLE_ALWAYS.has(tag)) return true;
  const ce = el.getAttribute('contenteditable')?.toLowerCase();
  return ce === '' || ce === 'true' || ce === 'plaintext-only';
}

function hasAccessibleName(el: Element): boolean {
  if (el.getAttribute('aria-label')?.trim()) return true;
  if (el.getAttribute('aria-labelledby')?.trim()) return true;
  if (el.getAttribute('title')?.trim()) return true;
  if ((el.textContent ?? '').trim().length > 0) return true;
  if (typeof el.querySelectorAll === 'function') {
    const labelledNodes = el.querySelectorAll('[aria-label], img[alt]');
    for (let i = 0; i < labelledNodes.length; i++) {
      const node = labelledNodes[i];
      const label = node?.getAttribute('aria-label')?.trim() || node?.getAttribute('alt')?.trim();
      if (label) return true;
    }
  }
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

function auditTouchActionAndLayout(
  el: Element,
  style: CSSStyleDeclaration | null,
  cs: CSSStyleDeclaration | null,
  ta: string,
  tag: string,
  textEditable: boolean,
  warnings: SurfaceWarning[],
): void {
  const rawStyle = el.getAttribute('style') ?? '';
  if (DIRECTIONAL_RE.test(ta) || RAW_DIRECTIONAL_TA_RE.test(rawStyle)) {
    warnings.push({
      code: 'TOUCH_ACTION_DIRECTIONAL_TRAP',
      severity: 'error',
      message: `Avoid unguarded directional touch-action "${ta || 'pan-*'}" (unsupported on Safari/iOS WebKit).`,
    });
  }
  if (ta === 'pinch-zoom') {
    warnings.push({
      code: 'TOUCH_ACTION_STANDALONE_PINCH',
      severity: 'error',
      message: 'Standalone touch-action: pinch-zoom diverges between compositor and main-thread in Firefox/Gecko; use manipulation or pan-x/pan-y.',
    });
  }

  const ovX = (style?.getPropertyValue('overflow-x') || cs?.overflowX || style?.getPropertyValue('overflow') || cs?.overflow || '').trim();
  const ovY = (style?.getPropertyValue('overflow-y') || cs?.overflowY || style?.getPropertyValue('overflow') || cs?.overflow || '').trim();
  if (ta === 'none' && (ovX === 'auto' || ovX === 'scroll' || ovY === 'auto' || ovY === 'scroll')) {
    warnings.push({
      code: 'TOUCH_ACTION_NONE_ON_SCROLLER',
      severity: 'error',
      message: 'touch-action: none on a scrollable container disables native touch scrolling.',
    });
  }

  // overflow: hidden + touch-action: none blocks VoiceOver 3-finger scroll & TalkBack ACTION_SCROLL
  if (ta === 'none' && (ovX === 'hidden' || ovY === 'hidden') && tag !== 'canvas' && !el.hasAttribute('aria-controls')) {
    warnings.push({
      code: 'OVERFLOW_HIDDEN_SCROLL_TRAP',
      severity: 'warn',
      message: 'overflow: hidden with touch-action: none prevents VoiceOver/TalkBack native scroll discovery; expose pagination controls or native scroll.',
    });
  }

  // touch-action is silently ignored on non-replaced inline boxes, table rows/cols/groups, and inner SVG shapes
  const display = (style?.getPropertyValue('display') || cs?.display || '').trim();
  const isInnerSvg = el.namespaceURI === SVG_NS && tag !== 'svg';
  if (
    ta &&
    ta !== 'auto' &&
    (isInnerSvg || IGNORED_TABLE_DISPLAYS.has(display) || (display === 'inline' && !REPLACED_INLINE_TAGS.has(tag)))
  ) {
    warnings.push({
      code: 'TOUCH_ACTION_IGNORED_DISPLAY',
      severity: 'error',
      message: `touch-action "${ta}" is ignored on ${isInnerSvg ? `inner SVG <${el.localName}>` : `display: ${display}`}; apply it to a block, inline-block, or root <svg> box.`,
    });
  }

  // pointer-events: none + non-auto touch-action still emits a Chromium compositor TouchActionRect
  const pe = (style?.getPropertyValue('pointer-events') || cs?.pointerEvents || '').trim();
  if (pe === 'none' && ta && ta !== 'auto') {
    warnings.push({
      code: 'POINTER_EVENTS_NONE_TOUCH_ACTION',
      severity: 'warn',
      message: `pointer-events: none with touch-action: ${ta} still forces Blink compositor hit-test round-trips; reset touch-action to auto or hide the overlay.`,
    });
  }

  // Restricting touch-action on text-editable elements disables Android stylus handwriting
  if (textEditable && ta && ta !== 'auto' && ta !== 'manipulation') {
    warnings.push({
      code: 'TOUCH_ACTION_EDITABLE_STYLUS_TRAP',
      severity: 'error',
      message: `touch-action "${ta}" on text-editable <${el.localName}> disables Android stylus handwriting; keep auto or manipulation.`,
    });
  }

  // Canvas surfaces without touch-action: none risk OS handwriting / Scribble hijack
  if (tag === 'canvas' && ta !== 'none') {
    warnings.push({
      code: 'CANVAS_STYLUS_HANDWRITING_TRAP',
      severity: 'warn',
      message: 'Set touch-action: none on inking <canvas> surfaces to prevent Android Stylus Handwriting / Windows Ink hijack.',
    });
  }
}

function auditViewportAndSelection(
  el: Element,
  style: CSSStyleDeclaration | null,
  cs: CSSStyleDeclaration | null,
  textEditable: boolean,
  warnings: SurfaceWarning[],
): void {
  // Dynamic viewport units (dvh/dvb/dv*) thrash layout mid-drag as URL bars / keyboards animate
  const rawStyle = el.getAttribute('style') ?? '';
  const cssText = `${style?.cssText ?? ''} ${rawStyle}`;
  if (DYNAMIC_VP_RE.test(cssText)) {
    warnings.push({
      code: 'DYNAMIC_VIEWPORT_UNIT_THRASH',
      severity: 'warn',
      message: 'Avoid dynamic viewport units (dvh/dvb) on gesture surfaces; use svh/svb to prevent mid-drag layout thrash.',
    });
  }

  // env(keyboard-inset-bottom) is 0px for bottom-docked keyboards in Chromium, and env(keyboard-inset-height) without
  // fallback fails outside VirtualKeyboard overlaysContent mode
  if (KEYBOARD_INSET_NO_FALLBACK_RE.test(cssText) || KEYBOARD_INSET_BOTTOM_RE.test(cssText)) {
    warnings.push({
      code: 'KEYBOARD_INSET_BOTTOM_TRAP',
      severity: 'warn',
      message: 'Use env(keyboard-inset-height, 0px) (not keyboard-inset-bottom) with an explicit fallback and progressive VirtualKeyboard feature detection.',
    });
  }

  // user-select hazards (also inspect raw style attribute since real browsers strip unshipped 'contain' and alias -webkit-user-select)
  const inlineSel = style ? style.getPropertyValue('user-select').trim() : '';
  const inlineWebkitSel = style ? style.getPropertyValue('-webkit-user-select').trim() : '';
  const selVal =
    inlineSel || inlineWebkitSel || (cs?.userSelect || cs?.getPropertyValue('-webkit-user-select') || '').trim();
  if (selVal === 'contain' || USER_SELECT_CONTAIN_RE.test(cssText)) {
    warnings.push({
      code: 'USER_SELECT_CONTAIN_UNSHIPPED',
      severity: 'warn',
      message: 'user-select: contain is unshipped across browsers; use selectionArbiterPlugin() instead.',
    });
  }
  const hasRawStyleAttr = rawStyle !== (style?.cssText ?? '');
  if (
    (inlineSel === 'none' && inlineWebkitSel !== 'none') ||
    (hasRawStyleAttr &&
      UNPREFIXED_USER_SELECT_NONE_RE.test(rawStyle) &&
      !WEBKIT_USER_SELECT_NONE_RE.test(rawStyle))
  ) {
    warnings.push({
      code: 'USER_SELECT_MISSING_WEBKIT_PREFIX',
      severity: 'warn',
      message: 'user-select: none requires matching -webkit-user-select: none for Safari/iOS.',
    });
  }
  if (textEditable && selVal === 'none') {
    warnings.push({
      code: 'USER_SELECT_NONE_ON_EDITABLE',
      severity: 'error',
      message: 'Never set user-select: none on text-editable fields; it breaks caret placement and text selection.',
    });
  }
}

function auditAccessibility(el: Element, tag: string, textEditable: boolean, warnings: SurfaceWarning[]): void {
  // Inline touch handlers on ancestors kill WebKit VoiceOver fallback click
  if (hasInlineTouchAncestor(el)) {
    warnings.push({
      code: 'INLINE_TOUCH_HANDLER_ANCESTOR',
      severity: 'error',
      message: 'Inline ontouch* handler on element or ancestor suppresses iOS VoiceOver fallback click; migrate to Pointer Events.',
    });
  }

  // aria-actions is disabled on Chrome for Android -> requires focusable action buttons
  if (el.hasAttribute('aria-actions') && !el.querySelector('button, a[href], [tabindex]:not([tabindex="-1"])')) {
    warnings.push({
      code: 'ARIA_ACTIONS_NO_ANDROID_FALLBACK',
      severity: 'warn',
      message: 'aria-actions is disabled on Chrome for Android; render focusable fallback action buttons.',
    });
  }

  const focusable = isKeyboardFocusable(el);
  if (!focusable) {
    warnings.push({
      code: 'NOT_KEYBOARD_FOCUSABLE',
      severity: 'error',
      message: 'Gesture surface is not keyboard-focusable; add tabindex="0" (or href on <a>) for WCAG 2.2 keyboard operation.',
    });
  }

  // Role, accessible name, and slider ARIA completeness checks
  const role = el.getAttribute('role')?.trim() ?? '';
  if (focusable && !NATIVE_INTERACTIVE_TAGS.has(tag) && !textEditable) {
    if (!role) {
      warnings.push({
        code: 'MISSING_INTERACTIVE_ROLE',
        severity: 'error',
        message: 'Focusable generic gesture surface lacks an explicit ARIA role (e.g. role="region", "application", or "slider").',
      });
    }
    if (!hasAccessibleName(el)) {
      warnings.push({
        code: 'MISSING_ACCESSIBLE_NAME',
        severity: 'error',
        message: 'Gesture surface lacks an accessible name; add aria-label, aria-labelledby, or visible label text.',
      });
    }
  }
  if (
    role === 'slider' &&
    (!el.hasAttribute('aria-valuenow') || !el.hasAttribute('aria-valuemin') || !el.hasAttribute('aria-valuemax'))
  ) {
    warnings.push({
      code: 'CUSTOM_SLIDER_INCOMPLETE_ARIA',
      severity: 'error',
      message: 'Custom role="slider" requires aria-valuenow, aria-valuemin, and aria-valuemax for VoiceOver/TalkBack adjustability.',
    });
  }
}

/**
 * Audits a DOM gesture surface for WCAG 2.2 AA operability, ARIA/focus completeness,
 * CSS touch-action/selection/viewport pitfalls, and stylus handwriting conflicts.
 */
export function auditSurface(el: Element): SurfaceWarning[] {
  const warnings: SurfaceWarning[] = [];
  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  if (rect && (rect.width > 0 || rect.height > 0) && (rect.width < 24 || rect.height < 24)) {
    warnings.push({
      code: 'TARGET_TOO_SMALL',
      severity: 'warn',
      message: `WCAG 2.2 SC 2.5.8: target size ${Math.round(rect.width)}x${Math.round(rect.height)}px is below the 24x24px minimum.`,
    });
  }

  const win = el.ownerDocument?.defaultView ?? null;
  const cs = win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle(el) : null;
  const style = 'style' in el ? (el as HTMLElement).style : null;
  const inlineTa = style ? style.getPropertyValue('touch-action') : '';
  const ta = (inlineTa || cs?.touchAction || '').trim();
  const tag = el.localName.toLowerCase();
  const textEditable = isTextEditableTarget(el);

  auditTouchActionAndLayout(el, style, cs, ta, tag, textEditable, warnings);
  auditViewportAndSelection(el, style, cs, textEditable, warnings);
  auditAccessibility(el, tag, textEditable, warnings);

  return warnings;
}
