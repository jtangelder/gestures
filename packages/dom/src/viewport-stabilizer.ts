import type { AbortSignalLike, DirectContact, DirectContactFrame } from '@gestures/core';
import type { AttachPlugin } from './attach.js';
import { tagPlugin } from './plugin-util.js';
import { getElementState, isTextEditableElement } from './sensor-state.js';

export interface ViewportKeyboardState {
  readonly offsetX: number;
  readonly offsetY: number;
  readonly keyboardHeight: number;
  readonly isKeyboardOpen: boolean;
  readonly tier: 'virtual-keyboard' | 'visual-viewport' | 'layout-resize';
}

export interface ViewportStabilizerOptions {
  /** Minimum viewport shrink in CSS px considered a virtual keyboard (default: 120). */
  readonly keyboardThresholdPx?: number;
  readonly onChange?: (state: ViewportKeyboardState) => void;
}

export interface ViewportKeyboardStabilizer {
  readonly state: ViewportKeyboardState;
  dispose(): void;
}

interface VirtualKeyboardLike extends EventTarget {
  readonly overlaysContent?: boolean;
  readonly boundingRect?: { readonly height: number };
}

const DEFAULT_KEYBOARD_THRESHOLD_PX = 120;
const ORIENTATION_AXIS_CHANGE_PX = 50;
const ZOOM_JITTER_EPS_PX = 0.5;

/**
 * Three-tier virtual keyboard & visualViewport stabilizer:
 * - Tier 1: VirtualKeyboard API (`navigator.virtualKeyboard` `geometrychange`)
 * - Tier 2: Pinch-zoom-compensated `visualViewport` (`resize` + `scroll`, scaling `height * scale`)
 * - Tier 3: `window.resize` layout-viewport fallback (`interactive-widget=resizes-content`)
 */
export function createViewportKeyboardStabilizer(
  win: Window | null | undefined,
  options: ViewportStabilizerOptions & { readonly signal?: AbortSignalLike } = {},
): ViewportKeyboardStabilizer {
  const threshold = options.keyboardThresholdPx ?? DEFAULT_KEYBOARD_THRESHOLD_PX;
  const vv = win?.visualViewport ?? null;
  // Seed initial visualViewport offsets synchronously without firing a spurious constructor onChange
  let state: ViewportKeyboardState = {
    offsetX: vv?.offsetLeft ?? 0,
    offsetY: vv?.offsetTop ?? 0,
    keyboardHeight: 0,
    isKeyboardOpen: false,
    tier: 'visual-viewport',
  };
  if (!win || options.signal?.aborted) {
    return {
      get state() {
        return state;
      },
      dispose() {},
    };
  }

  const ac = new AbortController();
  // Under pinch-zoom (`vv.scale > 1`), WebKit `VisualViewport::height()` and Blink `DOMVisualViewport::height()`
  // divide visual height by `pageScaleFactor`; multiplying by `scale` recovers layout-equivalent visual dimensions.
  const effectiveVvWidth = (v: VisualViewport): number => v.width * (v.scale > 0 ? v.scale : 1);
  const effectiveVvHeight = (v: VisualViewport): number => v.height * (v.scale > 0 ? v.scale : 1);

  let baselineWidth = vv ? effectiveVvWidth(vv) : win.innerWidth || 0;
  let baselineHeight = Math.max(vv ? effectiveVvHeight(vv) : 0, typeof win.innerHeight === 'number' ? win.innerHeight : 0);

  const emit = (next: ViewportKeyboardState) => {
    if (
      next.offsetX === state.offsetX &&
      next.offsetY === state.offsetY &&
      next.keyboardHeight === state.keyboardHeight &&
      next.isKeyboardOpen === state.isKeyboardOpen &&
      next.tier === state.tier
    ) {
      return;
    }
    state = next;
    options.onChange?.(state);
  };

  // Tier 1: VirtualKeyboard API (Chromium Android / Windows when overlaysContent or meta overlays-content is active)
  const nav = (win as Window & { readonly navigator?: Navigator & { readonly virtualKeyboard?: VirtualKeyboardLike } }).navigator;
  const vk = nav?.virtualKeyboard;
  if (vk && typeof vk.addEventListener === 'function') {
    vk.addEventListener(
      'geometrychange',
      () => {
        const kbH = Math.max(0, vk.boundingRect?.height ?? 0);
        if (!vk.overlaysContent && kbH === 0 && state.tier !== 'virtual-keyboard') return;
        emit({
          offsetX: vv?.offsetLeft ?? 0,
          offsetY: vv?.offsetTop ?? 0,
          keyboardHeight: kbH,
          isKeyboardOpen: kbH >= threshold,
          tier: 'virtual-keyboard',
        });
      },
      { passive: true, signal: ac.signal },
    );
  }

  // Tier 2: Pinch-zoom-compensated visualViewport resize & scroll
  const syncVisualViewport = () => {
    if (!vv) return;
    const effWidth = effectiveVvWidth(vv);
    const effHeight = effectiveVvHeight(vv);
    // Portrait <-> landscape rotation swaps physical axes; iOS Safari often dispatches `visualViewport.resize`
    // before legacy `orientationchange`, so reset baselineHeight whenever width changes axis while recovering
    // full rotated layout height if the keyboard remains open across rotation.
    const layoutMatchesWidth =
      typeof win.innerWidth === 'number' && Math.abs(win.innerWidth - effWidth) <= ORIENTATION_AXIS_CHANGE_PX;
    if (Math.abs(effWidth - baselineWidth) > ORIENTATION_AXIS_CHANGE_PX) {
      baselineWidth = effWidth;
      baselineHeight =
        layoutMatchesWidth && typeof win.innerHeight === 'number' ? Math.max(effHeight, win.innerHeight) : effHeight;
    } else {
      if (effHeight > baselineHeight) baselineHeight = effHeight;
      if (layoutMatchesWidth && typeof win.innerHeight === 'number' && win.innerHeight > baselineHeight) {
        baselineHeight = win.innerHeight;
      }
    }

    // When Tier-1 `virtualKeyboard` owns keyboard geometry (overlaysContent or meta overlays-content),
    // `visualViewport.height` does NOT shrink: update pan offsets without overwriting Tier-1's `keyboardHeight`.
    if (state.tier === 'virtual-keyboard' && (vk?.overlaysContent || (vk?.boundingRect?.height ?? 0) > 0)) {
      emit({
        ...state,
        offsetX: vv.offsetLeft,
        offsetY: vv.offsetTop,
      });
      return;
    }

    const rawShrink = baselineHeight - effHeight;
    const shrink = rawShrink <= ZOOM_JITTER_EPS_PX ? 0 : rawShrink;
    const open = shrink >= threshold;
    emit({
      offsetX: vv.offsetLeft,
      offsetY: vv.offsetTop,
      keyboardHeight: open ? shrink : 0,
      isKeyboardOpen: open,
      tier: 'visual-viewport',
    });
  };

  if (vv && typeof vv.addEventListener === 'function') {
    vv.addEventListener('resize', syncVisualViewport, { passive: true, signal: ac.signal });
    vv.addEventListener('scroll', syncVisualViewport, { passive: true, signal: ac.signal });
  }

  // Tier 3: Layout viewport resize fallback (Android Chrome interactive-widget=resizes-content)
  if (typeof win.addEventListener === 'function') {
    win.addEventListener(
      'resize',
      () => {
        if (vv) {
          syncVisualViewport();
          return;
        }
        const w = win.innerWidth || 0;
        const h = win.innerHeight || 0;
        if (Math.abs(w - baselineWidth) > ORIENTATION_AXIS_CHANGE_PX) {
          baselineWidth = w;
          baselineHeight = h;
        } else if (h > baselineHeight) {
          baselineHeight = h;
        }
        const shrink = Math.max(0, baselineHeight - h);
        const open = shrink >= threshold;
        emit({
          offsetX: 0,
          offsetY: 0,
          keyboardHeight: open ? shrink : 0,
          isKeyboardOpen: open,
          tier: 'layout-resize',
        });
      },
      { passive: true, signal: ac.signal },
    );
    win.addEventListener(
      'orientationchange',
      () => {
        if (vv) {
          syncVisualViewport();
        } else {
          baselineWidth = win.innerWidth || 0;
          baselineHeight = win.innerHeight || 0;
          emit({ offsetX: 0, offsetY: 0, keyboardHeight: 0, isKeyboardOpen: false, tier: 'layout-resize' });
        }
      },
      { passive: true, signal: ac.signal },
    );
  }

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    options.signal?.removeEventListener('abort', dispose);
    ac.abort();
  };
  options.signal?.addEventListener('abort', dispose, { once: true });

  return {
    get state() {
      return state;
    },
    dispose,
  };
}

function shiftContacts(contacts: readonly DirectContact[], dx: number, dy: number): DirectContact[] {
  return contacts.map((contact) => ({ ...contact, x: contact.x + dx, y: contact.y + dy }));
}

/**
 * Opt-in AttachPlugin compensating mid-gesture visualViewport/keyboard shifts on direct contact frames
 * and setting `suppressVelocity: true` on shifted frames so velocity estimators never spike.
 */
export function viewportStabilizerPlugin(options: ViewportStabilizerOptions = {}): AttachPlugin {
  return tagPlugin('viewport-stabilizer', (ctx) => {
    const win = ctx.target.ownerDocument.defaultView;
    const elState = getElementState(ctx.target);
    let baseOffsetX = 0;
    let baseOffsetY = 0;
    let activeShiftX = 0;
    let activeShiftY = 0;
    let shiftDirty = false;
    let tracking = false;
    let sawNativeFrame = false;

    const syncShift = () => {
      if (tracking && (activeShiftX !== 0 || activeShiftY !== 0)) {
        (elState.viewportShifts ??= new WeakMap()).set(ctx.session, { x: activeShiftX, y: activeShiftY });
      } else {
        elState.viewportShifts?.delete(ctx.session);
      }
    };

    ctx.signal.addEventListener(
      'abort',
      () => {
        tracking = false;
        sawNativeFrame = false;
        activeShiftX = 0;
        activeShiftY = 0;
        shiftDirty = false;
        elState.viewportShifts?.delete(ctx.session);
      },
      { once: true },
    );

    const stabilizer = createViewportKeyboardStabilizer(win, {
      ...options,
      signal: ctx.signal,
      onChange(next) {
        if (tracking) {
          // PointerEvent.clientX/Y are layout-viewport coords (`clientY = visualY + vv.offsetTop`, Blink
          // BrowserControlsOffsetManager / iOS dynamic toolbar): when `offsetTop` shifts +80 mid-drag, a
          // stationary finger jumps +80 in `clientY` and must be shifted by `baseOffset - next.offset` (-80).
          const nextShiftX = baseOffsetX - next.offsetX;
          const nextShiftY = baseOffsetY - next.offsetY;
          if (nextShiftX !== activeShiftX || nextShiftY !== activeShiftY) {
            activeShiftX = nextShiftX;
            activeShiftY = nextShiftY;
            shiftDirty = true;
            syncShift();
          }
        }
        options.onChange?.(next);
      },
    });

    const nextDispatch = ctx.dispatch;
    ctx.dispatch = (frame) => {
      if (frame.kind === 'direct' && frame.phase !== 'hover') {
        if (frame.phase === 'down' && frame.active.length === frame.changed.length) {
          tracking = true;
          sawNativeFrame = Boolean(frame.nativeEvent);
          baseOffsetX = stabilizer.state.offsetX;
          baseOffsetY = stabilizer.state.offsetY;
          activeShiftX = 0;
          activeShiftY = 0;
          shiftDirty = false;
          syncShift();
        } else if (frame.nativeEvent) {
          sawNativeFrame = true;
        }
        let outgoing: DirectContactFrame = frame;
        if (tracking && (activeShiftX !== 0 || activeShiftY !== 0 || shiftDirty)) {
          if (frame.nativeEvent || (sawNativeFrame && frame.phase === 'cancel')) {
            // pointerSensor already applied this session's viewportShift before projection/clamping
            // (and global cancel frames clone those already-shifted/projected coordinates with no nativeEvent).
            if (shiftDirty) outgoing = { ...frame, suppressVelocity: true };
          } else {
            // Synthetic non-DOM direct frames bypass pointerSensor, so shift contacts directly
            outgoing = {
              ...frame,
              changed: shiftContacts(frame.changed, activeShiftX, activeShiftY),
              active: shiftContacts(frame.active, activeShiftX, activeShiftY),
              coalesced: shiftContacts(frame.coalesced, activeShiftX, activeShiftY),
              ...(shiftDirty ? { suppressVelocity: true } : {}),
            };
          }
          shiftDirty = false;
        }
        if ((frame.phase === 'up' || frame.phase === 'cancel') && frame.active.length === 0) {
          tracking = false;
          sawNativeFrame = false;
          activeShiftX = 0;
          activeShiftY = 0;
          shiftDirty = false;
          syncShift();
        }
        return nextDispatch(outgoing);
      }
      return nextDispatch(frame);
    };
  });
}

/**
 * Synchronously focuses an input element inside a user gesture without triggering an iOS Safari
 * scroll jump (`focus({ preventScroll: true }`).
 */
export function focusInputSynchronously(input: HTMLElement | null | undefined): void {
  if (!input || typeof input.focus !== 'function') return;
  try {
    input.focus({ preventScroll: true });
  } catch {
    input.focus();
  }
}

/**
 * Blurs the active element only if it is a text-editable control that holds a software keyboard open,
 * descending open Shadow DOM trees, avoiding unintended focus loss on buttons/sliders, and preserving scroll offsets.
 */
export function dismissKeyboardWithoutJump(doc: Document | null | undefined): boolean {
  if (!doc) return false;
  let active = doc.activeElement as HTMLElement | null;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement as HTMLElement;
  }
  if (!active || !isTextEditableElement(active) || typeof active.blur !== 'function') return false;
  active.blur();
  return true;
}
