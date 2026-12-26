// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { tap } from '@gestures/recognizers';
import { a11ySensor, attach } from '../../src/index.js';
import { pe } from '../dom-test-helpers.js';

describe('Assistive technology browser quirks', () => {
  it('activates custom tap controls from trusted VoiceOver/TalkBack clicks with detail: 1 and buttons: 1 while still deduplicating normal mouse clicks', () => {
    const el = document.createElement('div');
    el.setAttribute('role', 'button');
    el.tabIndex = 0;
    document.body.appendChild(el);

    const onRecognize = vi.fn();
    const handle = attach(el, {
      sensors: [a11ySensor()],
      gestures: [tap({ onRecognize })],
    });

    // 1. Normal physical mouse click (buttons: 0, detail: 1) paired with pointerup IS deduplicated
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 40, clientY: 20, timeStamp: 10 }));
    el.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 0, clientX: 40, clientY: 20, timeStamp: 20 }));
    const physicalClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, buttons: 0, clientX: 40, clientY: 20 });
    Object.defineProperty(physicalClick, 'isTrusted', { value: true, configurable: true });
    Object.defineProperty(physicalClick, 'pointerType', { value: 'mouse', configurable: true });
    Object.defineProperty(physicalClick, 'timeStamp', { value: 30, configurable: true });
    el.dispatchEvent(physicalClick);
    expect(onRecognize).toHaveBeenCalledTimes(0);

    // 2. Trusted Blink accessibility click carrying buttons: 1 right after pointerup IS recognized
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 40, clientY: 20, timeStamp: 100 }));
    el.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 0, clientX: 40, clientY: 20, timeStamp: 110 }));
    const atClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, buttons: 1, clientX: 40, clientY: 20 });
    Object.defineProperty(atClick, 'isTrusted', { value: true, configurable: true });
    Object.defineProperty(atClick, 'pointerType', { value: 'mouse', configurable: true });
    Object.defineProperty(atClick, 'timeStamp', { value: 120, configurable: true });
    el.dispatchEvent(atClick);

    expect(onRecognize).toHaveBeenCalledTimes(1);
    handle.dispose();
    el.remove();
  });

  it('supports keyboard Arrow, Home, End, and PageUp/PageDown adjustments on custom role="slider" controls', () => {
    const el = document.createElement('div');
    el.setAttribute('role', 'slider');
    el.setAttribute('aria-valuemin', '0');
    el.setAttribute('aria-valuemax', '100');
    el.setAttribute('aria-valuenow', '50');
    el.tabIndex = 0;
    document.body.appendChild(el);

    const frames: { dx: number; boundary?: string }[] = [];
    const ac = new AbortController();
    a11ySensor().connect(el, (frame) => {
      if (frame.kind === 'semantic' && frame.action === 'nudge') {
        frames.push({ dx: frame.deltaX ?? 0, ...(frame.boundary ? { boundary: frame.boundary } : {}) });
      }
    }, ac.signal);

    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));

    expect(frames).toHaveLength(5);
    expect(frames[0]?.dx).toBe(24);
    expect(frames[1]?.dx).toBe(96);
    expect(frames[2]?.dx).toBe(-96);
    expect(frames[3]?.boundary).toBe('min');
    expect(frames[4]?.boundary).toBe('max');

    ac.abort();
    el.remove();
  });
});
