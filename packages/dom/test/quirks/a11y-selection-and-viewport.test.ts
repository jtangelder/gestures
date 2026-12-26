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
    const origGetSelection = window.getSelection;
    let handle: ReturnType<typeof attachSurface> | undefined;

    try {
      handle = attachSurface(el, {
        plugins: [selectionArbiterPlugin()],
        gestures: [pan({ axis: 'both', onChange })],
      });
      window.getSelection = (() => ({
        isCollapsed: false,
        rangeCount: 1,
        toString: () => 'card',
        removeAllRanges: vi.fn(),
        getRangeAt: () => ({
          getClientRects: () => [{ left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40 }],
        }),
      })) as unknown as typeof window.getSelection;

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
      handle?.dispose();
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
    const textNode = span.firstChild;
    const origGetSelection = window.getSelection;
    const origCreateRange = document.createRange.bind(document);
    let handle: ReturnType<typeof attachSurface> | undefined;

    try {
      handle = attachSurface(host, {
        plugins: [selectionArbiterPlugin({ shadowRoots: [shadow] })],
        gestures: [pan({ axis: 'both', onChange })],
      });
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

      host.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 20, clientY: 10, buttons: 1, timeStamp: 10 }));
      host.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 60, clientY: 10, buttons: 1, timeStamp: 26 }));
      expect(onChange).not.toHaveBeenCalled();
    } finally {
      window.getSelection = origGetSelection;
      document.createRange = origCreateRange;
      handle?.dispose();
      host.remove();
    }
  });

  it('compensates mid-drag visualViewport.offsetTop shifts and sets suppressVelocity so velocity never spikes', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const vv = createFakeVisualViewport({ width: 390, height: 844, scale: 1, offsetTop: 0 });
    const prevVv = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const seen: DirectContactFrame[] = [];
    let handle: ReturnType<typeof attachSurface> | undefined;

    try {
      Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
      handle = attachSurface(el, {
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
      handle?.dispose();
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
    // 422 * 2 = 844 -> not falsely detected as an open keyboard under 2x pinch-zoom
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

  it('yields desktop mouse drags on rendered text glyphs (caretPositionFromPoint & caretRangeFromPoint) and cancels pending gestures on selectionchange', () => {
    const el = document.createElement('div');
    el.textContent = 'Drag or select me';
    document.body.appendChild(el);
    const textNode = el.firstChild;

    const onChange = vi.fn();
    const onTap = vi.fn();
    const docWithCaret = document as unknown as {
      caretPositionFromPoint?: ((x: number, y: number) => { offsetNode: Node | null; offset: number } | null) | undefined;
      caretRangeFromPoint?: ((x: number, y: number) => Range | null) | undefined;
    };
    const origCaretPos = docWithCaret.caretPositionFromPoint;
    const origCaretRange = docWithCaret.caretRangeFromPoint;
    const origCreateRange = document.createRange.bind(document);
    const origGetSelection = window.getSelection;
    let handle: ReturnType<typeof attachSurface> | undefined;

    try {
      handle = attachSurface(el, {
        plugins: [selectionArbiterPlugin()],
        gestures: [
          pan({ axis: 'both', onChange }),
          tap({ onRecognize: onTap }),
        ],
      });
      document.createRange = (() => {
        const r = origCreateRange();
        r.getBoundingClientRect = () => ({ left: 10, top: 10, right: 20, bottom: 26, width: 10, height: 16, x: 10, y: 10, toJSON: () => ({}) }) as DOMRect;
        return r;
      }) as typeof document.createRange;

      // 1. Standard caretPositionFromPoint hits glyph -> mouse drag yields
      docWithCaret.caretPositionFromPoint = () => (textNode ? { offsetNode: textNode, offset: 2 } : null);
      el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 15, clientY: 18, timeStamp: 10 }));
      el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 55, clientY: 18, timeStamp: 26 }));
      el.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 0, clientX: 55, clientY: 18, timeStamp: 40 }));
      expect(onChange).not.toHaveBeenCalled();

      // 2. Fallback to caretRangeFromPoint when caretPositionFromPoint is unavailable (WebKit) -> yields on glyph and clears on dragend without pointerup
      docWithCaret.caretPositionFromPoint = undefined;
      docWithCaret.caretRangeFromPoint = () =>
        (textNode ? ({ startContainer: textNode, startOffset: 2 } as unknown as Range) : null);
      el.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 15, clientY: 18, timeStamp: 60 }));
      el.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 55, clientY: 18, timeStamp: 76 }));
      document.dispatchEvent(new Event('dragend', { bubbles: true }));
      expect(onChange).not.toHaveBeenCalled();

      // 3. Touch press starts on blank space, then native long-press triggers selectionchange inside target -> yields pending drag & tap
      docWithCaret.caretRangeFromPoint = () => null;
      el.dispatchEvent(pe('pointerdown', { pointerId: 3, pointerType: 'touch', isPrimary: true, buttons: 1, clientX: 200, clientY: 200, timeStamp: 120 }));
      window.getSelection = (() => ({
        isCollapsed: false,
        rangeCount: 1,
        anchorNode: textNode,
        focusNode: textNode,
        getRangeAt: () => ({ intersectsNode: () => true }),
      })) as unknown as typeof window.getSelection;
      document.dispatchEvent(new Event('selectionchange'));
      el.dispatchEvent(pe('pointermove', { pointerId: 3, pointerType: 'touch', isPrimary: true, buttons: 1, clientX: 250, clientY: 200, timeStamp: 140 }));
      el.dispatchEvent(pe('pointerup', { pointerId: 3, pointerType: 'touch', isPrimary: true, buttons: 0, clientX: 250, clientY: 200, timeStamp: 160 }));
      expect(onChange).not.toHaveBeenCalled();
      expect(onTap).not.toHaveBeenCalled();

      // 4. Positive control: dragging on blank space with no active selection still pans normally
      window.getSelection = (() => ({ isCollapsed: true, rangeCount: 0 })) as unknown as typeof window.getSelection;
      el.dispatchEvent(pe('pointerdown', { pointerId: 4, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 200, clientY: 200, timeStamp: 200 }));
      el.dispatchEvent(pe('pointermove', { pointerId: 4, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 260, clientY: 200, timeStamp: 216 }));
      el.dispatchEvent(pe('pointerup', { pointerId: 4, pointerType: 'mouse', isPrimary: true, buttons: 0, clientX: 260, clientY: 200, timeStamp: 232 }));
      expect(onChange).toHaveBeenCalled();
    } finally {
      docWithCaret.caretPositionFromPoint = origCaretPos;
      docWithCaret.caretRangeFromPoint = origCaretRange;
      document.createRange = origCreateRange;
      window.getSelection = origGetSelection;
      handle?.dispose();
      el.remove();
    }
  });

  it('resets baseline across portrait-to-landscape orientation swaps and falls back to Tier-3 window.resize when visualViewport is absent', () => {
    // 1. Portrait -> landscape axis swap via visualViewport.resize does not report a bogus open keyboard
    const vv = createFakeVisualViewport({ width: 390, height: 844, scale: 1 });
    const winWithVv = Object.assign(new EventTarget(), {
      innerWidth: 390,
      innerHeight: 844,
      visualViewport: vv,
    }) as unknown as Window;
    const stabVv = createViewportKeyboardStabilizer(winWithVv);
    vv.width = 844;
    vv.height = 390;
    Object.assign(winWithVv, { innerWidth: 844, innerHeight: 390 });
    vv.dispatchEvent(new Event('resize'));
    expect(stabVv.state.isKeyboardOpen).toBe(false);
    expect(stabVv.state.keyboardHeight).toBe(0);
    stabVv.dispose();

    // 2. Tier-3 layout-resize fallback when visualViewport is unavailable (interactive-widget=resizes-content)
    const winNoVv = Object.assign(new EventTarget(), {
      innerWidth: 400,
      innerHeight: 800,
      visualViewport: null,
    }) as unknown as Window;
    const stabLayout = createViewportKeyboardStabilizer(winNoVv);
    Object.assign(winNoVv, { innerHeight: 500 });
    winNoVv.dispatchEvent(new Event('resize'));
    expect(stabLayout.state.tier).toBe('layout-resize');
    expect(stabLayout.state.isKeyboardOpen).toBe(true);
    expect(stabLayout.state.keyboardHeight).toBe(300);

    // Orientation swap clears keyboard state cleanly
    Object.assign(winNoVv, { innerWidth: 800, innerHeight: 400 });
    winNoVv.dispatchEvent(new Event('orientationchange'));
    expect(stabLayout.state.isKeyboardOpen).toBe(false);
    stabLayout.dispose();
  });

  it('focuses inputs with preventScroll: true, skips non-editable buttons, and blurs text inputs inside open Shadow DOM', () => {
    const input = document.createElement('input');
    const button = document.createElement('button');
    document.body.appendChild(input);
    document.body.appendChild(button);

    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const shadowInput = document.createElement('input');
    shadow.appendChild(shadowInput);
    document.body.appendChild(host);
    const prevActive = Object.getOwnPropertyDescriptor(document, 'activeElement');
    const prevShadowActive = Object.getOwnPropertyDescriptor(shadow, 'activeElement');

    try {
      const focusSpy = vi.spyOn(input, 'focus');
      focusInputSynchronously(input);
      expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

      // Button is not text-editable -> must not be blurred
      button.focus();
      expect(dismissKeyboardWithoutJump(document)).toBe(false);

      // Input inside open Shadow DOM -> must be blurred
      const shadowBlur = vi.spyOn(shadowInput, 'blur');
      Object.defineProperty(document, 'activeElement', { value: host, configurable: true });
      Object.defineProperty(shadow, 'activeElement', { value: shadowInput, configurable: true });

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
