export type SurfaceWarningCode =
  | 'TARGET_TOO_SMALL'
  | 'TOUCH_ACTION_DIRECTIONAL_TRAP'
  | 'TOUCH_ACTION_STANDALONE_PINCH'
  | 'TOUCH_ACTION_NONE_ON_SCROLLER'
  | 'NOT_KEYBOARD_FOCUSABLE';

export interface SurfaceWarning {
  readonly code: SurfaceWarningCode;
  readonly message: string;
}

const DIRECTIONAL_RE = /\bpan-(left|right|up|down)\b/;
const NATIVELY_FOCUSABLE = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY']);

/** Audits a gesture surface element for WCAG 2.2 SC 2.5.8 target size, keyboard focusability, and touch-action traps. */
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
  const inlineTa = el instanceof HTMLElement ? el.style.getPropertyValue('touch-action') : '';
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
      message: 'Standalone touch-action: pinch-zoom breaks on iOS Safari (W23); use manipulation or pan-x/pan-y.',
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

  if (!NATIVELY_FOCUSABLE.has(el.tagName) && el.getAttribute('tabindex') === null) {
    warnings.push({
      code: 'NOT_KEYBOARD_FOCUSABLE',
      message: 'Gesture surface lacks tabindex; add tabindex="0" for WCAG 2.2 keyboard operation.',
    });
  }

  return warnings;
}
