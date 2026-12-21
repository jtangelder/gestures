// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { DirectContactFrame } from '@gestures/core';
import { pan, tap } from '@gestures/recognizers';
import { a11ySensor, attach, attachSurface, selectionArbiterPlugin, viewportStabilizerPlugin } from '../../src/index.js';
import { bindDismiss, dismissKeyboardWithoutJump, focusInputSynchronously } from '../../src/helpers.js';
import { createViewportKeyboardStabilizer } from '../../src/viewport-stabilizer.js';
import { pe } from '../dom-test-helpers.js';

function createFakeVisualViewport(init: { width: number; height: number; scale?: number; offsetLeft?: number; offsetTop?: number }) {
  const et = new EventTarget();
  return Object.assign(et, {
    width: init.width,
    height: init.height,
    scale: init.scale ?? 1,
    offsetLeft: init.offsetLeft ?? 0,
    offsetTop: init.offsetTop ?? 0,
    pageLeft: 0,
    pageTop: 0,
  });
}

describe('Assistive technology, text selection, and virtual keyboard browser quirks', () => {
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

  it('handles Escape dismissal via bindDismiss when CloseWatcher is unavailable', () => {
    const onDismiss = vi.fn();
    const ac = new AbortController();

    bindDismiss(window, onDismiss, { signal: ac.signal });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));

    expect(onDismiss).toHaveBeenCalledTimes(1);
    ac.abort();
  });

  it('yields custom drag inside active text selection using a 44 px touch handle zone vs. 2 px mouse padding', () => {
    const el = document.createElement('div');
    el.textContent = 'Selectable card content';
    document.body.appendChild(el);

    const onChange = vi.fn();
    const handle = attachSurface(el, {
      plugins: [selectionArbiterPlugin()],
      gestures: [pan({ axis: 'both', onChange })],
    });

    const origGetSelection = window.getSelection;
    window.getSelection = (() => ({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => 'card',
      removeAllRanges: vi.fn(),
      getRangeAt: () => ({
        getClientRects: () => [{ left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40 }],
      }),
    })) as unknown as typeof window.getSelection;

    try {
      // Touch 25 px outside selection box -> within 44 px iOS handle zone -> yields
      el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 125, clientY: 20, buttons: 1, timeStamp: 10 }));
      el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 165, clientY: 20, buttons: 1, timeStamp: 26 }));
      el.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 165, clientY: 20, buttons: 0, timeStamp: 40 }));
      expect(onChange).not.toHaveBeenCalled();

      // Mouse 25 px outside selection box -> outside 2 px desktop padding -> drags normally
      el.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 125, clientY: 20, buttons: 1, timeStamp: 60 }));
      el.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 165, clientY: 20, buttons: 1, timeStamp: 76 }));
      expect(onChange).toHaveBeenCalled();
    } finally {
      window.getSelection = origGetSelection;
      handle.dispose();
      el.remove();
    }
  });

  it('detects selections confined inside a ShadowRoot via Selection.getComposedRanges', () => {
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const span = document.createElement('span');
    span.textContent = 'Shadow text';
    shadow.appendChild(span);
    document.body.appendChild(host);

    const onChange = vi.fn();
    const handle = attachSurface(host, {
      plugins: [selectionArbiterPlugin({ shadowRoots: [shadow] })],
      gestures: [pan({ axis: 'both', onChange })],
    });

    const textNode = span.firstChild;
    const origGetSelection = window.getSelection;
    const origCreateRange = document.createRange.bind(document);
    window.getSelection = (() => ({
      isCollapsed: true, // light-DOM reports collapsed for shadow-confined selection
      rangeCount: 0,
      getComposedRanges: () =>
        textNode
          ? [{ collapsed: false, startContainer: textNode, startOffset: 0, endContainer: textNode, endOffset: 6 }]
          : [],
    })) as unknown as typeof window.getSelection;
    document.createRange = (() => {
      const r = origCreateRange();
      r.getClientRects = () => [{ left: 0, top: 0, right: 80, bottom: 20, width: 80, height: 20 }] as unknown as DOMRectList;
      return r;
    }) as typeof document.createRange;

    try {
      host.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 20, clientY: 10, buttons: 1, timeStamp: 10 }));
      host.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 60, clientY: 10, buttons: 1, timeStamp: 26 }));
      expect(onChange).not.toHaveBeenCalled();
    } finally {
      window.getSelection = origGetSelection;
      document.createRange = origCreateRange;
      handle.dispose();
      host.remove();
    }
  });

  it('compensates mid-drag visualViewport.offsetTop shifts and sets suppressVelocity so velocity never spikes', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const vv = createFakeVisualViewport({ width: 390, height: 844, scale: 1, offsetTop: 0 });
    const prevVv = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });

    const seen: DirectContactFrame[] = [];
    const handle = attachSurface(el, {
      plugins: [
        (ctx) => {
          const next = ctx.dispatch;
          ctx.dispatch = (frame) => {
            if (frame.kind === 'direct') seen.push(frame);
            return next(frame);
          };
        },
        viewportStabilizerPlugin(),
      ],
      gestures: [pan({ axis: 'both' })],
    });

    try {
      el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 100, clientY: 200, buttons: 1, timeStamp: 10 }));
      // Mobile browser toolbar / keyboard shifts offsetTop by +80 px mid-drag
      vv.offsetTop = 80;
      vv.dispatchEvent(new Event('scroll'));
      // Stationary finger jumps +80 in clientY -> stabilizer compensates -80 back to y=200 with suppressVelocity
      el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 100, clientY: 280, buttons: 1, timeStamp: 26 }));
      // Next settled move resumes normal velocity tracking while keeping the -80 compensation
      el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 100, clientY: 295, buttons: 1, timeStamp: 42 }));

      const moves = seen.filter((f) => f.phase === 'move');
      expect(moves[0]?.changed[0]?.y).toBe(200);
      expect(moves[0]?.suppressVelocity).toBe(true);
      expect(moves[1]?.changed[0]?.y).toBe(215);
      expect(moves[1]?.suppressVelocity).toBeUndefined();
    } finally {
      handle.dispose();
      if (prevVv) Object.defineProperty(window, 'visualViewport', prevVv);
      else delete (window as unknown as Record<string, unknown>).visualViewport;
      el.remove();
    }
  });

  it('scales visualViewport height by scale under 2x pinch-zoom and keeps Tier-1 VirtualKeyboard ownership on scroll', () => {
    const vv = createFakeVisualViewport({ width: 195, height: 422, scale: 2 });
    const vk = Object.assign(new EventTarget(), { overlaysContent: true, boundingRect: { height: 0 } });
    const fakeWin = {
      innerWidth: 390,
      innerHeight: 844,
      visualViewport: vv,
      navigator: { virtualKeyboard: vk },
      addEventListener: vi.fn(),
    } as unknown as Window;

    const stab = createViewportKeyboardStabilizer(fakeWin);
    // 422 * 2 = 844 -> NOT falsely detected as an open keyboard under 2x pinch-zoom
    vv.dispatchEvent(new Event('resize'));
    expect(stab.state.isKeyboardOpen).toBe(false);

    // Tier-1 VirtualKeyboard opens 280 px -> subsequent vv scroll updates offsets without clearing keyboardHeight
    vk.boundingRect = { height: 280 };
    vk.dispatchEvent(new Event('geometrychange'));
    expect(stab.state.tier).toBe('virtual-keyboard');
    expect(stab.state.keyboardHeight).toBe(280);
    expect(stab.state.isKeyboardOpen).toBe(true);

    vv.offsetTop = 24;
    vv.dispatchEvent(new Event('scroll'));
    expect(stab.state.offsetY).toBe(24);
    expect(stab.state.keyboardHeight).toBe(280);
    stab.dispose();
  });

  it('focuses inputs with preventScroll: true, skips non-editable buttons, and blurs text inputs inside open Shadow DOM', () => {
    const input = document.createElement('input');
    const button = document.createElement('button');
    document.body.appendChild(input);
    document.body.appendChild(button);

    const focusSpy = vi.spyOn(input, 'focus');
    focusInputSynchronously(input);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

    // Button is not text-editable -> must NOT be blurred
    button.focus();
    expect(dismissKeyboardWithoutJump(document)).toBe(false);

    // Input inside open Shadow DOM -> MUST be blurred
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const shadowInput = document.createElement('input');
    shadow.appendChild(shadowInput);
    document.body.appendChild(host);
    const shadowBlur = vi.spyOn(shadowInput, 'blur');
    const prevActive = Object.getOwnPropertyDescriptor(document, 'activeElement');
    const prevShadowActive = Object.getOwnPropertyDescriptor(shadow, 'activeElement');
    Object.defineProperty(document, 'activeElement', { value: host, configurable: true });
    Object.defineProperty(shadow, 'activeElement', { value: shadowInput, configurable: true });

    try {
      expect(dismissKeyboardWithoutJump(document)).toBe(true);
      expect(shadowBlur).toHaveBeenCalledTimes(1);
    } finally {
      if (prevActive) Object.defineProperty(document, 'activeElement', prevActive);
      else delete (document as unknown as Record<string, unknown>).activeElement;
      if (prevShadowActive) Object.defineProperty(shadow, 'activeElement', prevShadowActive);
      else delete (shadow as unknown as Record<string, unknown>).activeElement;
      input.remove();
      button.remove();
      host.remove();
    }
  });
});
