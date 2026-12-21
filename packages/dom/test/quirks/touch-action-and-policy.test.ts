// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { hold, pan, quickScale, tap } from '@gestures/recognizers';
import { attach, attachSurface, computeTouchAction } from '../../src/index.js';
import { pe } from '../dom-test-helpers.js';

function makeTouchEvent(type: string, points: readonly { x: number; y: number }[], timeStamp: number) {
  const touches = points.map((p) => ({ clientX: p.x, clientY: p.y }));
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'touches', { value: touches, configurable: true });
  Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
  return ev;
}

describe('CSS touch-action, selection policy, and drag-guard browser quirks', () => {
  it('avoids unidirectional pan-left/pan-right/pan-up/pan-down tokens unsupported in Safari and Firefox', () => {
    expect(computeTouchAction({ claimPanX: true })).toBe('pan-y');
    expect(computeTouchAction({ claimPanY: true })).toBe('pan-x');
    expect(computeTouchAction({ claimPanX: true, claimPanY: true })).toBe('none');
    expect(computeTouchAction({ claimPinchZoom: true })).toBe('none');
    expect(computeTouchAction({ suppressDoubleTapZoom: true })).toBe('manipulation');
  });

  it('never emits standalone touch-action: pinch-zoom where Gecko fast-path and main-thread fallback diverge', () => {
    expect(computeTouchAction({ preservePinchZoom: true })).not.toBe('pinch-zoom');
    expect(computeTouchAction({ claimPanX: true, preservePinchZoom: true })).toBe('pan-y pinch-zoom');
    expect(computeTouchAction({ claimPanY: true, preservePinchZoom: true })).toBe('pan-x pinch-zoom');
  });

  it('preserves and restores the caller original inline touch-action value and !important priority on dispose()', () => {
    const el = document.createElement('div');
    el.style.setProperty('touch-action', 'pan-y', 'important');
    document.body.appendChild(el);

    const handle = attach(el, {
      gestures: [pan({ axis: 'both' })],
    });
    expect(el.style.getPropertyValue('touch-action')).toBe('none');

    handle.dispose();
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');
    expect(el.style.getPropertyPriority('touch-action')).toBe('important');
    el.remove();
  });

  it('applies both -webkit-user-select: none and user-select: none (never user-select: contain) when a drag commits and restores on dispose', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const setPropSpy = vi.spyOn(el.style, 'setProperty');

    const handle = attachSurface(el, {
      gestures: [pan({ axis: 'both' })],
    });

    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 0, clientY: 0 }));
    el.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 40, clientY: 0 }));

    expect(setPropSpy).toHaveBeenCalledWith('user-select', 'none', '');
    expect(setPropSpy).toHaveBeenCalledWith('-webkit-user-select', 'none', '');
    expect(el.style.getPropertyValue('user-select')).not.toBe('contain');

    handle.dispose();
    expect(el.style.getPropertyValue('user-select')).toBe('');
    el.remove();
  });

  it('suppresses touch contextmenu during custom hold without blocking keyboard/AT contextmenu carrying empty pointerType', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const handle = attachSurface(el, {
      gestures: [hold({ delayMs: 300, suppressTouchContextMenu: true })],
    });

    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, buttons: 1, clientX: 20, clientY: 20, timeStamp: 10 }));

    const touchCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    Object.defineProperty(touchCtx, 'pointerType', { value: 'touch', configurable: true });
    el.dispatchEvent(touchCtx);
    expect(touchCtx.defaultPrevented).toBe(true);

    // Keyboard/AT contextmenu sets pointerType: '' and must NOT fall back to stale lastPointerType ('touch')
    const kbCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    Object.defineProperty(kbCtx, 'pointerType', { value: '', configurable: true });
    el.dispatchEvent(kbCtx);
    expect(kbCtx.defaultPrevented).toBe(false);

    handle.dispose();
    el.remove();
  });

  it('guards rapid Tap #2 quickScale moves via conditional touchmove preventDefault while leaving idle single-finger scroll and editable inputs untouched', () => {
    const el = document.createElement('div');
    const input = document.createElement('input');
    el.appendChild(input);
    document.body.appendChild(el);

    const handle = attachSurface(el, {
      touchActionMode: 'pan-y',
      gestures: [quickScale()],
    });

    // Idle single-finger scroll is NOT prevented
    const idleDown = makeTouchEvent('touchstart', [{ x: 20, y: 20 }], 10);
    const idleMove = makeTouchEvent('touchmove', [{ x: 20, y: 60 }], 26);
    el.dispatchEvent(idleDown);
    el.dispatchEvent(idleMove);
    expect(idleMove.defaultPrevented).toBe(false);
    el.dispatchEvent(makeTouchEvent('touchend', [], 40));

    // Rapid Tap #1 (pointer + touch) arms quickScale so Tap #2 locks move-only scrolling
    el.dispatchEvent(makeTouchEvent('touchstart', [{ x: 50, y: 50 }], 100));
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, buttons: 1, clientX: 50, clientY: 50, timeStamp: 100 }));
    el.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'touch', isPrimary: true, buttons: 0, clientX: 50, clientY: 50, timeStamp: 150 }));
    el.dispatchEvent(makeTouchEvent('touchend', [], 150));
    el.dispatchEvent(makeTouchEvent('touchstart', [{ x: 52, y: 50 }], 260));
    const tap2Move = makeTouchEvent('touchmove', [{ x: 52, y: 80 }], 280);
    el.dispatchEvent(tap2Move);
    expect(tap2Move.defaultPrevented).toBe(true);

    // End Tap #2, then start a fresh touch stroke on the editable input (never intercepted)
    el.dispatchEvent(makeTouchEvent('touchend', [], 285));
    input.dispatchEvent(makeTouchEvent('touchstart', [{ x: 10, y: 20 }], 300));
    const inputMove = makeTouchEvent('touchmove', [{ x: 10, y: 40 }], 316);
    input.dispatchEvent(inputMove);
    expect(inputMove.defaultPrevented).toBe(false);

    handle.dispose();
    el.remove();
  });

  it('locks multi-touch touchstart under touchActionMode: "pan-y" and resets lock cleanly on touchcancel', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const handle = attachSurface(el, {
      touchActionMode: 'pan-y',
      gestures: [pan({ axis: 'both', pointers: 2 })],
    });
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');

    // Two simultaneous touches trigger immediate touchstart + touchmove lock
    const twoDown = makeTouchEvent('touchstart', [{ x: 20, y: 20 }, { x: 80, y: 20 }], 10);
    el.dispatchEvent(twoDown);
    expect(twoDown.defaultPrevented).toBe(true);

    const twoMove = makeTouchEvent('touchmove', [{ x: 30, y: 20 }, { x: 90, y: 20 }], 26);
    el.dispatchEvent(twoMove);
    expect(twoMove.defaultPrevented).toBe(true);

    // touchcancel clears the lock so a subsequent single-finger vertical scroll is not blocked
    el.dispatchEvent(makeTouchEvent('touchcancel', [], 40));
    el.dispatchEvent(makeTouchEvent('touchstart', [{ x: 20, y: 20 }], 100));
    const singleMove = makeTouchEvent('touchmove', [{ x: 20, y: 60 }], 116);
    el.dispatchEvent(singleMove);
    expect(singleMove.defaultPrevented).toBe(false);

    handle.dispose();
    el.remove();
  });

  it('leaves inline touch-action untouched on editable inputs and textareas to preserve Android stylus handwriting', () => {
    for (const tag of ['input', 'textarea'] as const) {
      const el = document.createElement(tag);
      document.body.appendChild(el);

      const handle = attachSurface(el, {
        gestures: [pan({ axis: 'x' })],
      });
      expect(el.style.getPropertyValue('touch-action')).toBe('');

      handle.dispose();
      el.remove();
    }
  });

  it('survives mount -> dispose -> remount (React StrictMode double-invocation) with clean style restoration', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const first = attachSurface(el, { gestures: [tap(), pan({ axis: 'both' })] });
    expect(el.style.getPropertyValue('touch-action')).toBe('none');
    first.dispose();
    expect(el.style.getPropertyValue('touch-action')).toBe('');

    const second = attachSurface(el, { gestures: [tap(), pan({ axis: 'both' })] });
    expect(el.style.getPropertyValue('touch-action')).toBe('none');
    second.dispose();
    expect(el.style.getPropertyValue('touch-action')).toBe('');
    el.remove();
  });
});
