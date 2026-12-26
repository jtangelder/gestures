// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type CoordinateProjector } from '@gestures/core';

const origOnScrollEndDesc = Object.getOwnPropertyDescriptor(window, 'onscrollend');
const origVisualViewportDesc = Object.getOwnPropertyDescriptor(window, 'visualViewport');
const origInnerWidthDesc = Object.getOwnPropertyDescriptor(window, 'innerWidth');
const origInnerHeightDesc = Object.getOwnPropertyDescriptor(window, 'innerHeight');
const origVirtualKeyboardDesc = Object.getOwnPropertyDescriptor(window.navigator, 'virtualKeyboard');

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (origOnScrollEndDesc) Object.defineProperty(window, 'onscrollend', origOnScrollEndDesc);
  else delete (window as unknown as Record<string, unknown>)['onscrollend'];
  if (origVisualViewportDesc) Object.defineProperty(window, 'visualViewport', origVisualViewportDesc);
  else delete (window as unknown as Record<string, unknown>)['visualViewport'];
  if (origInnerWidthDesc) Object.defineProperty(window, 'innerWidth', origInnerWidthDesc);
  if (origInnerHeightDesc) Object.defineProperty(window, 'innerHeight', origInnerHeightDesc);
  if (origVirtualKeyboardDesc) Object.defineProperty(window.navigator, 'virtualKeyboard', origVirtualKeyboardDesc);
  else delete (window.navigator as unknown as Record<string, unknown>)['virtualKeyboard'];
});
import { pan } from '@gestures/recognizers';
import { attach, pointerSensor, surfacePolicyPlugin } from '../src/index.js';
import { observeDevicePixelRatio, onScrollEnd } from '../src/motion.js';
import { getDocumentTouchCount } from '../src/sensor-state.js';
import { pe } from './dom-test-helpers.js';

describe('Projectors, attach lifecycle, and motion helpers', () => {
  it('attach.adopt() and pointerSensor cross-realm rebinding cleanly migrate documents and cancel on pointerlockchange', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const invalidate = vi.fn();
    const projector: CoordinateProjector = {
      id: 'test-adopt',
      projectPoint: (x, y) => ({ x, y }),
      projectDelta: (x1, y1, x2, y2) => ({ dx: x2 - x1, dy: y2 - y1 }),
      invalidate,
    };

    const events: string[] = [];
    const handle = attach(el, {
      projector,
      sensors: [pointerSensor()],
      gestures: pan({
        axis: 'both',
        slopPx: 0,
        onStart: () => events.push('start'),
        onChange: () => events.push('change'),
        onEnd: () => events.push('end'),
        onCancel: (c) => events.push(`cancel:${c.reason}`),
      }),
    });

    // Pointer lock change while armed cancels active direct drag with 'environment-change'
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 10 }));
    el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 20, clientY: 0, buttons: 1, timeStamp: 20 }));
    document.dispatchEvent(new Event('pointerlockchange'));
    expect(events).toEqual(['start', 'change', 'cancel:environment-change']);

    // Adopt element into a second HTMLDocument
    events.length = 0;
    el.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 40 }));
    el.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 20, clientY: 0, buttons: 1, timeStamp: 50 }));

    const doc2 = document.implementation.createHTMLDocument('popup');
    doc2.adoptNode(el);
    doc2.body.appendChild(el);
    handle.adopt();

    expect(events).toEqual(['start', 'change', 'cancel:environment-change']);
    expect(invalidate).toHaveBeenCalled();

    // Pointer events in the new document are now tracked seamlessly
    events.length = 0;
    el.dispatchEvent(pe('pointerdown', { pointerId: 3, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 80 }));
    doc2.dispatchEvent(pe('pointermove', { pointerId: 3, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, buttons: 1, timeStamp: 96 }));
    doc2.dispatchEvent(pe('pointerup', { pointerId: 3, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, buttons: 0, timeStamp: 112 }));
    expect(events).toEqual(['start', 'change', 'end']);
    handle.dispose();

    // Silent adoption without explicit adopt() recovers on next pointerdown (fresh element avoids happy-dom double-adoptNode limitation)
    const el2 = document.createElement('div');
    document.body.appendChild(el2);
    const silentEvents: string[] = [];
    const h2 = attach(el2, {
      sensors: [pointerSensor()],
      gestures: pan({
        axis: 'both',
        slopPx: 0,
        onStart: () => silentEvents.push('start'),
        onEnd: () => silentEvents.push('end'),
      }),
    });
    const doc3 = document.implementation.createHTMLDocument('popup2');
    doc3.adoptNode(el2);
    doc3.body.appendChild(el2);
    el2.dispatchEvent(pe('pointerdown', { pointerId: 4, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 140 }));
    doc3.dispatchEvent(pe('pointermove', { pointerId: 4, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, buttons: 1, timeStamp: 156 }));
    doc3.dispatchEvent(pe('pointerup', { pointerId: 4, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, buttons: 0, timeStamp: 172 }));
    expect(silentEvents).toEqual(['start', 'end']);

    h2.dispose();
    expect(getDocumentTouchCount(doc3)).toBe(0);
  });

  it('motion: onScrollEnd visualViewport check and observeDevicePixelRatio', () => {
    vi.useFakeTimers();
    const fakeVV = new EventTarget();
    const cb = vi.fn();
    // Simulate a window that HAS onscrollend, while visualViewport does not (WebKit bug 300493)
    const origScrollEnd = Object.getOwnPropertyDescriptor(window, 'onscrollend');
    const origVV = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    Object.defineProperty(window, 'onscrollend', { value: null, configurable: true });
    Object.defineProperty(window, 'visualViewport', { value: fakeVV, configurable: true });

    const stop = onScrollEnd(fakeVV, cb, { fallbackMs: 50 });
    fakeVV.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(60);
    expect(cb).toHaveBeenCalledTimes(1);
    stop();

    if (origScrollEnd) Object.defineProperty(window, 'onscrollend', origScrollEnd);
    else delete (window as { onscrollend?: unknown }).onscrollend;
    if (origVV) Object.defineProperty(window, 'visualViewport', origVV);
    else delete (window as { visualViewport?: unknown }).visualViewport;
    vi.useRealTimers();

    // observeDevicePixelRatio reports current DPR, cleans up signal listener, and unsubscribes cleanly
    const dprs: number[] = [];
    const ac = new AbortController();
    const dprRemoveSpy = vi.spyOn(ac.signal, 'removeEventListener');
    const stopDpr = observeDevicePixelRatio(window, (dpr) => dprs.push(dpr), { signal: ac.signal });
    expect(dprs.length).toBe(1);
    expect(dprs[0]).toBe(window.devicePixelRatio || 1);
    stopDpr();
    expect(dprRemoveSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('attach disposes immediately when options.signal aborts synchronously inside a plugin during bindRealm', () => {
    const abEl = document.createElement('div');
    document.body.appendChild(abEl);
    try {
      const ac = new AbortController();
      const hAbort = attach(abEl, {
        gestures: pan(),
        signal: ac.signal,
        plugins: [
          () => {
            ac.abort();
          },
        ],
      });
      expect(hAbort.isDisposed).toBe(true);
    } finally {
      abEl.remove();
    }
  });

  it('attach preserves updated touchActionMode manual across handle.adopt()', () => {
    const adoptEl = document.createElement('div');
    document.body.appendChild(adoptEl);
    let hAdopt: ReturnType<typeof attach> | undefined;
    try {
      hAdopt = attach(adoptEl, {
        gestures: pan({ axis: 'x' }),
        plugins: [surfacePolicyPlugin({ touchActionMode: 'pan-y' })],
      });
      expect(adoptEl.style.getPropertyValue('touch-action')).toBe('pan-y');
      hAdopt.update({ touchActionMode: 'manual' });
      expect(adoptEl.style.getPropertyValue('touch-action')).toBe('');
      hAdopt.adopt();
      expect(adoptEl.style.getPropertyValue('touch-action')).toBe('');
    } finally {
      hAdopt?.dispose();
      adoptEl.remove();
    }
  });

  it('observeDevicePixelRatio skips matchMedia subscription when aborted synchronously in initial callback', () => {
    let mqAdded = 0;
    const dprAc = new AbortController();
    const fakeWin = {
      devicePixelRatio: 2,
      matchMedia: () => ({
        addEventListener: () => {
          mqAdded++;
        },
        removeEventListener: () => {},
      }),
    } as unknown as Pick<Window, 'matchMedia'> & { devicePixelRatio: number };
    observeDevicePixelRatio(
      fakeWin,
      () => {
        dprAc.abort();
      },
      { signal: dprAc.signal },
    );
    expect(mqAdded).toBe(0);
  });

  it('onScrollEnd detects cross-realm VisualViewport structurally and uses fallback timer', () => {
    vi.useFakeTimers();
    const crossRealmVV = Object.assign(new EventTarget(), { offsetTop: 0, pageTop: 0, scale: 1 });
    let scrollEnded = 0;
    const stopSe = onScrollEnd(crossRealmVV, () => {
      scrollEnded++;
    }, { fallbackMs: 50 });
    try {
      crossRealmVV.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(60);
      expect(scrollEnded).toBe(1);
    } finally {
      stopSe();
      vi.useRealTimers();
    }
  });

  it('attach() bindRealm stops mounting remaining plugins and sensors if a plugin aborts signal or disposes re-entrantly', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    let secondPluginRan = false;
    let sensorConnected = false;

    const handle = attach(el, {
      gestures: pan(),
      signal: ac.signal,
      plugins: [
        () => {
          ac.abort();
        },
        () => {
          secondPluginRan = true;
        },
      ],
      sensors: [
        {
          id: 'probe',
          connect() {
            sensorConnected = true;
          },
        },
      ],
    });

    expect(secondPluginRan).toBe(false);
    expect(sensorConnected).toBe(false);
    handle.dispose();
    el.remove();
  });

  it('observeDevicePixelRatio guards non-finite DPR and subscribes to Safari 15 -webkit-device-pixel-ratio fallback', () => {
    // non-finite DPR falls back to 1
    const seen: number[] = [];
    const queries: string[] = [];
    const listeners = new Map<string, () => void>();
    const mockWin = {
      devicePixelRatio: Number.NaN,
      matchMedia: (q: string) => {
        queries.push(q);
        const isWebkit = q.includes('-webkit-device-pixel-ratio');
        return {
          matches: isWebkit,
          addEventListener: (_t: string, fn: () => void) => { listeners.set(q, fn); },
          removeEventListener: () => {},
        } as unknown as MediaQueryList;
      },
    };
    const stop = observeDevicePixelRatio(mockWin, (d) => seen.push(d));
    expect(seen).toEqual([1]);
    // Because standard (resolution: 1dppx) did not match, Safari 15 fallback (-webkit-device-pixel-ratio: 1) must be subscribed
    expect(listeners.has('(-webkit-device-pixel-ratio: 1)')).toBe(true);
    stop();
  });
});
