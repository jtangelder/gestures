// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pan, tap } from '@gestures/recognizers';
import { attachSurface, hoverSensor } from '../../src/index.js';
import { recordDocumentTouchTime } from '../../src/sensor-state.js';
import { pe } from '../dom-test-helpers.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('Desktop clicks, hover synthesis, and hybrid input quirks', () => {
  it('suppresses trailing trusted click after mouse drag, auto-disarms on off-target release so next mouse and keyboard clicks pass', () => {
    vi.useFakeTimers();
    try {
      const el = document.createElement('div');
      const btn = document.createElement('button');
      el.appendChild(btn);
      document.body.appendChild(el);

      let clicks = 0;
      btn.addEventListener('click', () => clicks++);
      const handle = attachSurface(el, {
        gestures: [pan({ axis: 'both' })],
      });

      // Drag > slop and release over button -> trailing click must be suppressed
      btn.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 1 }));
      btn.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, buttons: 1, timeStamp: 10 }));
      btn.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, buttons: 0, timeStamp: 20 }));
      const strayClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
      btn.dispatchEvent(strayClick);
      expect(strayClick.defaultPrevented).toBe(true);
      expect(clicks).toBe(0);

      // Drag again and release off-target (no click fires), then let setTimeout(0) auto-disarm
      btn.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 30 }));
      btn.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, buttons: 1, timeStamp: 40 }));
      document.body.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 200, clientY: 200, buttons: 0, timeStamp: 50 }));
      vi.runAllTimers();

      // A genuine subsequent mouse click (detail: 1) proves setTimeout(0) actually disarmed the flag
      const mouseClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
      btn.dispatchEvent(mouseClick);
      expect(mouseClick.defaultPrevented).toBe(false);

      // Keyboard Enter click (detail === 0) must also pass unblocked
      const kbClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 });
      btn.dispatchEvent(kbClick);
      expect(kbClick.defaultPrevented).toBe(false);
      expect(clicks).toBe(2);

      handle.dispose();
      el.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('prevents middle-button mousedown and auxclick (including chorded middle press) to block autoscroll and Linux paste', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const handle = attachSurface(el, {
      gestures: [pan({ axis: 'both', buttons: [1] })],
    });

    // Chorded middle-button press: left button already held (buttons: 5 = 1 | 4), middle mousedown still prevented
    const md = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 1, buttons: 5 });
    const aux = new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1, buttons: 0 });
    el.dispatchEvent(md);
    el.dispatchEvent(aux);

    expect(md.defaultPrevented).toBe(true);
    expect(aux.defaultPrevented).toBe(true);

    handle.dispose();
    el.remove();
  });

  it('prevents X1/X2 mouse side-button navigation on mouseup and pointerup when suppressSideButtonNavigation is enabled', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const handle = attachSurface(el, {
      pluginOptions: { surfacePolicy: { suppressSideButtonNavigation: true } },
      gestures: [pan({ axis: 'both' })],
    });

    for (const button of [3, 4]) {
      const mu = new MouseEvent('mouseup', { bubbles: true, cancelable: true, button });
      const pu = pe('pointerup', { pointerId: 1, pointerType: 'mouse', button, buttons: 0 });
      el.dispatchEvent(mu);
      el.dispatchEvent(pu);
      expect(mu.defaultPrevented).toBe(true);
      expect(pu.defaultPrevented).toBe(true);
    }

    handle.dispose();
    el.remove();
  });

  it('excludes macOS Ctrl + Left-Drag from plain left-drag pan recognizers', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const onChange = vi.fn();
    const handle = attachSurface(el, {
      gestures: [pan({ axis: 'both', buttons: [0], onChange })],
    });

    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, ctrlKey: true, clientX: 0, clientY: 0, timeStamp: 1 }));
    el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, ctrlKey: true, clientX: 40, clientY: 0, timeStamp: 16 }));
    el.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 0, ctrlKey: true, clientX: 40, clientY: 0, timeStamp: 32 }));

    expect(onChange).not.toHaveBeenCalled();

    handle.dispose();
    el.remove();
  });

  it('suppresses double-click text highlight on mousedown(detail > 1) when drag policy is active', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const handle = attachSurface(el, {
      gestures: [pan({ axis: 'both' })],
    });

    // While idle ('while-active'), double-click word selection stays allowed
    const idleDbl = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, detail: 2 });
    el.dispatchEvent(idleDbl);
    expect(idleDbl.defaultPrevented).toBe(false);

    // Once drag is active, double-click text selection is prevented while single mousedown stays untouched
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX: 0, clientY: 0, timeStamp: 1 }));
    el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX: 30, clientY: 0, timeStamp: 16 }));
    const activeSingle = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, detail: 1 });
    const activeDbl = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, detail: 2 });
    el.dispatchEvent(activeSingle);
    el.dispatchEvent(activeDbl);
    expect(activeSingle.defaultPrevented).toBe(false);
    expect(activeDbl.defaultPrevented).toBe(true);

    // After release, double-click selection is allowed again
    el.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 0, clientX: 30, clientY: 0, timeStamp: 32 }));
    const postUpDbl = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, detail: 2 });
    el.dispatchEvent(postUpDbl);
    expect(postUpDbl.defaultPrevented).toBe(false);

    handle.dispose();
    el.remove();
  });

  it('suppresses bogus mouse hover immediately after touch contact (iOS Safari sticky hover after node removal)', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const hoverFrames: string[] = [];
    const ac = new AbortController();
    hoverSensor().connect(el, (frame) => {
      if (frame.kind === 'direct' && frame.phase === 'hover' && frame.changed[0]) hoverFrames.push(frame.changed[0].deviceKind);
    }, ac.signal);

    recordDocumentTouchTime(document, 100);
    el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 0, clientX: 10, clientY: 10, timeStamp: 110 }));
    expect(hoverFrames).toHaveLength(0);

    el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 0, clientX: 15, clientY: 10, timeStamp: 700 }));
    expect(hoverFrames).toEqual(['mouse']);

    ac.abort();
    el.remove();
  });

  it('allows immediate hybrid touch-to-mouse switching with per-pointerType slop and no 2000 ms mute window', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const taps: string[] = [];
    const pans: string[] = [];
    const handle = attachSurface(el, {
      gestures: [
        tap({ onRecognize: (e) => taps.push(e.deviceKind) }),
        pan({ axis: 'both', onStart: (e) => pans.push(e.deviceKind) }),
      ],
    });

    // 6 px touch movement stays below touch slop (~8-10 px) -> tap, not pan
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, buttons: 1, clientX: 20, clientY: 20, timeStamp: 10 }));
    el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'touch', isPrimary: true, buttons: 1, clientX: 26, clientY: 20, timeStamp: 30 }));
    el.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'touch', isPrimary: true, buttons: 0, clientX: 26, clientY: 20, timeStamp: 50 }));
    expect(taps).toEqual(['touch']);
    expect(pans).toEqual([]);

    // 100 ms later, 6 px mouse drag exceeds mouse slop (~3-4 px) -> pan activates immediately (no 2000 ms mute)
    el.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 80, clientY: 20, timeStamp: 150 }));
    el.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 86, clientY: 20, timeStamp: 170 }));
    el.dispatchEvent(pe('pointerup', { pointerId: 2, pointerType: 'mouse', isPrimary: true, buttons: 0, clientX: 86, clientY: 20, timeStamp: 190 }));
    expect(pans).toEqual(['mouse']);

    handle.dispose();
    el.remove();
  });
});
