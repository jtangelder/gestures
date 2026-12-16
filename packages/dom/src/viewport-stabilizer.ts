import type { AbortSignalLike, DirectContact, DirectContactFrame } from '@gestures/core';
import type { AttachPlugin } from './attach.js';
import { isTextEditableElement } from './sensor-state.js';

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
  readonly signal?: AbortSignalLike;
}

export interface ViewportKeyboardStabilizer {
  readonly state: ViewportKeyboardState;
  dispose(): void;
}

interface VirtualKeyboardLike extends EventTarget {
  readonly overlaysContent?: boolean;
  readonly boundingRect?: { readonly height: number };
}

/**
 * Three-tier virtual keyboard & visualViewport stabilizer (W111 / W112 / W113 / T73 / T74):
 * - Tier 1: VirtualKeyboard API (`navigator.virtualKeyboard` `geometrychange`)
 * - Tier 2: Pinch-zoom-safe `visualViewport` (`resize` + `scroll`, ignoring `scale > 1.01`)
 * - Tier 3: `window.resize` layout-viewport fallback (`resizes-content`)
 */
export function createViewportKeyboardStabilizer(
  win: Window | null | undefined,
  options: ViewportStabilizerOptions = {},
): ViewportKeyboardStabilizer {
  const threshold = options.keyboardThresholdPx ?? 120;
  let state: ViewportKeyboardState = {
    offsetX: 0,
    offsetY: 0,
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
  const vv = win.visualViewport ?? null;
  let baselineHeight = Math.max(vv?.height ?? 0, typeof win.innerHeight === 'number' ? win.innerHeight : 0);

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

  // Tier 1: VirtualKeyboard API (Chromium Android / Windows when overlaysContent is enabled)
  const nav = (win as Window & { readonly navigator?: Navigator & { readonly virtualKeyboard?: VirtualKeyboardLike } }).navigator;
  const vk = nav?.virtualKeyboard;
  if (vk && typeof vk.addEventListener === 'function') {
    vk.addEventListener(
      'geometrychange',
      () => {
        if (!vk.overlaysContent) return;
        const kbH = Math.max(0, vk.boundingRect?.height ?? 0);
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

  // Tier 2: Pinch-zoom-safe visualViewport resize & scroll
  const syncVisualViewport = () => {
    if (!vv) return;
    // Pinch zoom shrinks visualViewport.height without opening a keyboard -> ignore when scale > 1.01
    if (vv.scale > 1.01) return;
    if (vv.height > baselineHeight) baselineHeight = vv.height;
    const shrink = Math.max(0, baselineHeight - vv.height);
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
        const h = win.innerHeight || 0;
        if (h > baselineHeight) baselineHeight = h;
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
        baselineHeight = Math.max(vv?.height ?? 0, win.innerHeight || 0);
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
  return contacts.map((c) => ({ ...c, x: c.x + dx, y: c.y + dy }));
}

/**
 * Opt-in AttachPlugin compensating mid-gesture visualViewport/keyboard shifts on direct contact frames
 * and setting `suppressVelocity: true` on shifted frames so velocity estimators never spike (W113 / T73).
 */
export function viewportStabilizerPlugin(options: Omit<ViewportStabilizerOptions, 'signal'> = {}): AttachPlugin {
  return Object.assign(
    ((ctx) => {
      const win = ctx.target.ownerDocument.defaultView;
      let baseOffsetX = 0;
      let baseOffsetY = 0;
      let activeShiftX = 0;
      let activeShiftY = 0;
      let shiftDirty = false;
      let tracking = false;

      const stabilizer = createViewportKeyboardStabilizer(win, {
        ...options,
        signal: ctx.signal,
        onChange(next) {
          if (tracking) {
            const nextShiftX = next.offsetX - baseOffsetX;
            const nextShiftY = next.offsetY - baseOffsetY;
            if (nextShiftX !== activeShiftX || nextShiftY !== activeShiftY) {
              activeShiftX = nextShiftX;
              activeShiftY = nextShiftY;
              shiftDirty = true;
            }
          }
          options.onChange?.(next);
        },
      });

      const nextDispatch = ctx.dispatch;
      ctx.dispatch = (frame) => {
        if (frame.kind === 'direct') {
          if (frame.phase === 'down' && frame.active.length === frame.changed.length) {
            tracking = true;
            baseOffsetX = stabilizer.state.offsetX;
            baseOffsetY = stabilizer.state.offsetY;
            activeShiftX = 0;
            activeShiftY = 0;
            shiftDirty = false;
          }
          let outgoing: DirectContactFrame = frame;
          if (tracking && (activeShiftX !== 0 || activeShiftY !== 0 || shiftDirty)) {
            outgoing = {
              ...frame,
              changed: shiftContacts(frame.changed, activeShiftX, activeShiftY),
              active: shiftContacts(frame.active, activeShiftX, activeShiftY),
              coalesced: shiftContacts(frame.coalesced, activeShiftX, activeShiftY),
              ...(shiftDirty ? { suppressVelocity: true } : {}),
            };
            shiftDirty = false;
          }
          if ((frame.phase === 'up' || frame.phase === 'cancel') && frame.active.length === 0) {
            tracking = false;
            activeShiftX = 0;
            activeShiftY = 0;
            shiftDirty = false;
          }
          return nextDispatch(outgoing);
        }
        return nextDispatch(frame);
      };
    }) as AttachPlugin,
    { id: 'viewport-stabilizer' },
  );
}

/**
 * Synchronously focuses an input element inside a user gesture without triggering an iOS Safari
 * scroll jump (`focus({ preventScroll: true })`, W112 / T74).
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
 * avoiding unintended focus loss on buttons/sliders and preserving scroll offsets (W112 / T74).
 */
export function dismissKeyboardWithoutJump(doc: Document | null | undefined): boolean {
  if (!doc) return false;
  const active = doc.activeElement as HTMLElement | null;
  if (!active || !isTextEditableElement(active) || typeof active.blur !== 'function') return false;
  active.blur();
  return true;
}
