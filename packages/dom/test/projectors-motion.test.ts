// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { asContactEpoch, type CoordinateProjector, type DirectContact } from '@gestures/core';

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
import { normalizeStylusContact } from '@gestures/core/geometry';
import { pan } from '@gestures/recognizers';
import { attach, pointerSensor, surfacePolicyPlugin } from '../src/index.js';
import {
  applyTransform,
  bindTransform,
  formatTransform,
  observeDevicePixelRatio,
  onScrollEnd,
  releaseAnimation,
  scrubAnimation,
} from '../src/helpers.js';
import { computeContentRect, contentRectProjector } from '../src/projectors.js';
import { getDocumentTouchCount } from '../src/sensor-state.js';
import { createViewportKeyboardStabilizer } from '../src/viewport-stabilizer.js';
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

  it('content-rect.ts: letterboxed object-fit contain/cover/fill projection, clamping, and zero hot-path reflows', () => {
    // 16:9 video (1920x1080) inside 800x600 container -> contain fits 800x450 centered at y=75
    const rect = computeContentRect(800, 600, 1920, 1080, 'contain');
    expect(rect.x).toBeCloseTo(0, 5);
    expect(rect.y).toBeCloseTo(75, 5);
    expect(rect.width).toBeCloseTo(800, 5);
    expect(rect.height).toBeCloseTo(450, 5);

    const video = document.createElement('video');
    Object.defineProperty(video, 'videoWidth', { value: 1920, configurable: true });
    Object.defineProperty(video, 'videoHeight', { value: 1080, configurable: true });
    const rectSpy = vi.spyOn(video, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 50,
      width: 800,
      height: 600,
      right: 900,
      bottom: 650,
      x: 100,
      y: 50,
      toJSON: () => ({}),
    });

    const proj = contentRectProjector(video, { fit: 'contain' });
    expect(rectSpy).toHaveBeenCalledTimes(1);
    // Inside top letterbox bar (y = 50 + 20 = 70 < 50 + 75 = 125): returns null when clamp=false, clamps to y=0 when clamp=true
    expect(proj.projectPoint(500, 70, false)).toBeNull();
    expect(proj.projectPoint(500, 70, true)).toEqual({ x: 960, y: 0 });
    // Center of video -> (960, 540)
    expect(proj.projectPoint(500, 350, false)).toEqual({ x: 960, y: 540 });
    // Delta scaling: 100 CSS px -> 240 intrinsic px
    expect(proj.projectDelta(500, 350, 600, 450)).toEqual({ dx: 240, dy: 240 });
    // Invalidate + hot-path projectPoint never triggers layout reflow; sync() refreshes cache
    proj.invalidate();
    expect(proj.projectPoint(500, 350, false)).toEqual({ x: 960, y: 540 });
    expect(rectSpy).toHaveBeenCalledTimes(1);
    proj.sync?.();
    expect(rectSpy).toHaveBeenCalledTimes(2);
  });

  it('normalizeStylusContact cross-derives spherical angles from tiltX/tiltY', () => {
    const sample: DirectContact = {
      epoch: asContactEpoch(1),
      pointerId: 1,
      deviceKind: 'pen',
      isPrimary: true,
      x: 10,
      y: 20,
      width: 1,
      height: 1,
      pressure: 0.6,
      hasPressure: true,
      altitudeAngle: Math.PI / 2,
      azimuthAngle: 0,
      tiltX: 30,
      tiltY: 0,
      twist: 0,
      tangentialPressure: 0,
      button: 0,
      buttons: 1,
      isEraser: false,
      timeStamp: 100,
      isTrusted: true,
    };
    const normalized = normalizeStylusContact(sample);
    expect(normalized.altitudeAngle).toBeCloseTo(Math.PI / 3, 2);
  });

  it('contentRectProjector rejects NaN even with clamp=true and rejects out-of-container points under fit:cover', () => {
    const el = document.createElement('div');
    el.getBoundingClientRect = () =>
      ({ left: 100, top: 100, width: 200, height: 100, right: 300, bottom: 200, x: 100, y: 100, toJSON() {} }) as DOMRect;
    const proj = contentRectProjector(el, { fit: 'cover', intrinsicWidth: 100, intrinsicHeight: 100 });
    // NaN/Infinity must return null even when clamp=true
    expect(proj.projectPoint(Number.NaN, 150, true)).toBeNull();
    expect(proj.projectPoint(150, Number.POSITIVE_INFINITY, true)).toBeNull();
    // Under cover (200x100 box, 100x100 intrinsic): rendered box is 200x200 at y=[50..250].
    // Point at y=70 is INSIDE rendered media [50..250] but OUTSIDE visible container [100..200] -> must return null when clamp=false
    expect(proj.projectPoint(150, 70, false)).toBeNull();
    expect(proj.projectPoint(150, 150, false)).not.toBeNull();
  });

  it('viewportStabilizer detects VirtualKeyboard geometrychange when overlaysContent is false and height is positive', () => {
    const vv = Object.assign(new EventTarget(), {
      width: 390,
      height: 844,
      offsetLeft: 0,
      offsetTop: 0,
      scale: 1,
    });
    const vk = Object.assign(new EventTarget(), {
      overlaysContent: false,
      boundingRect: { height: 260 },
    });
    const origVV = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const origVK = Object.getOwnPropertyDescriptor(window.navigator, 'virtualKeyboard');
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    Object.defineProperty(window.navigator, 'virtualKeyboard', { value: vk, configurable: true });

    const stab = createViewportKeyboardStabilizer(window);
    try {
      // VirtualKeyboard geometrychange with overlaysContent:false but boundingRect.height > 0 (meta interactive-widget=overlays-content)
      vk.dispatchEvent(new Event('geometrychange'));
      expect(stab.state.isKeyboardOpen).toBe(true);
      expect(stab.state.keyboardHeight).toBe(260);
      expect(stab.state.tier).toBe('virtual-keyboard');
      // Closing keyboard (height -> 0) clears back to closed
      vk.boundingRect = { height: 0 };
      vk.dispatchEvent(new Event('geometrychange'));
      expect(stab.state.isKeyboardOpen).toBe(false);
      expect(stab.state.keyboardHeight).toBe(0);
    } finally {
      stab.dispose();
      if (origVV) Object.defineProperty(window, 'visualViewport', origVV);
      else delete (window as { visualViewport?: unknown }).visualViewport;
      if (origVK) Object.defineProperty(window.navigator, 'virtualKeyboard', origVK);
      else delete (window.navigator as { virtualKeyboard?: unknown }).virtualKeyboard;
    }
  });

  it('viewportStabilizer preserves keyboard height across rotation while the keyboard is open', () => {
    const vv = Object.assign(new EventTarget(), {
      width: 390,
      height: 844,
      offsetLeft: 0,
      offsetTop: 0,
      scale: 1,
    });
    const origVV = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const origIW = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    const origIH = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });

    const stabRot = createViewportKeyboardStabilizer(window);
    try {
      // Rotate to landscape (844x390) with keyboard open (effHeight = 190, win.innerWidth = 844, win.innerHeight = 390)
      Object.defineProperty(window, 'innerWidth', { value: 844, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: 390, configurable: true });
      vv.width = 844;
      vv.height = 190;
      vv.dispatchEvent(new Event('resize'));
      expect(stabRot.state.isKeyboardOpen).toBe(true);
      expect(stabRot.state.keyboardHeight).toBe(200);
    } finally {
      stabRot.dispose();
      if (origIW) Object.defineProperty(window, 'innerWidth', origIW);
      if (origIH) Object.defineProperty(window, 'innerHeight', origIH);
      if (origVV) Object.defineProperty(window, 'visualViewport', origVV);
      else delete (window as { visualViewport?: unknown }).visualViewport;
    }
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

  it('releaseAnimation does not call anim.play() when scrubbed to boundary in playback direction (prevents WAAPI auto-rewind)', () => {
    let playCount = 0;
    let pauseCount = 0;
    const mockAnim = {
      playbackRate: 1,
      currentTime: 0,
      effect: { getTiming: () => ({ duration: 1000 }) },
      pause() { pauseCount++; },
      play() { playCount++; },
    } as unknown as Animation;

    // Scrub to 1.0 (end) and release forward (+1) -> must not call play() (which would rewind to 0 in WAAPI)
    scrubAnimation(mockAnim, 1);
    releaseAnimation(mockAnim, 1);
    expect(playCount).toBe(0);

    // Scrub to 0.0 (start) and release backward (-1) -> must not call play() (which would rewind to 1000)
    scrubAnimation(mockAnim, 0);
    releaseAnimation(mockAnim, -1);
    expect(playCount).toBe(0);

    // Scrub to 0.5 and release forward (+1) -> must call play()
    scrubAnimation(mockAnim, 0.5);
    releaseAnimation(mockAnim, 1);
    expect(playCount).toBe(1);
    expect(pauseCount).toBeGreaterThanOrEqual(3);
  });

  it('contentRectProjector under fit:"cover" with clamp=true clamps to visible container intrinsic range and returns 0 delta when collapsed', () => {
    const el = document.createElement('div');
    el.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100, x: 0, y: 0, toJSON() {} }) as DOMRect;
    // 200x100 intrinsic inside 100x100 cover -> scale=1, geom.x=-50, visible intrinsic X is [50, 150]
    const proj = contentRectProjector(el, { fit: 'cover', intrinsicWidth: 200, intrinsicHeight: 100 });
    const leftClamped = proj.projectPoint(-20, 50, true);
    const rightClamped = proj.projectPoint(120, 50, true);
    expect(leftClamped).toEqual({ x: 50, y: 50 });
    expect(rightClamped).toEqual({ x: 150, y: 50 });

    // Collapsed 0x0 element -> projectDelta must return { dx: 0, dy: 0 }
    el.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
    proj.invalidate();
    proj.sync?.();
    expect(proj.projectDelta(0, 0, 50, 50)).toEqual({ dx: 0, dy: 0 });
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

  it('formatTransform, applyTransform, and bindTransform format GPU transforms for HTML/SVG and ref-like targets', () => {
    expect(formatTransform({ x: 0, y: 0, scale: 1, rotationRad: 0 })).toBe('translate3d(0.0px, 0.0px, 0)');
    expect(formatTransform({ x: 10.24, y: -5.56, scale: 2, rotationRad: Math.PI / 2 })).toBe(
      'translate3d(10.2px, -5.6px, 0) scale(2.000) rotate(90.0deg)',
    );
    expect(
      formatTransform(
        { x: 1.234, y: Number.NaN, scale: 1.2345, rotationRad: (0.02 * Math.PI) / 180 },
        { translatePrecision: 2, scalePrecision: 2, rotatePrecision: 2 },
      ),
    ).toBe('translate3d(1.23px, 0.00px, 0) scale(1.23) rotate(0.02deg)');
    expect(formatTransform({ rotationRad: (0.02 * Math.PI) / 180 })).toBe('translate3d(0.0px, 0.0px, 0)');

    const div = document.createElement('div');
    const svgG = document.createElementNS('http://www.w3.org/2000/svg', 'g');
    expect(applyTransform(div, { x: 24, y: 12 })).toBe('translate3d(24.0px, 12.0px, 0)');
    expect(div.style.transform).toBe('translate3d(24.0px, 12.0px, 0)');
    expect(applyTransform(svgG, { x: 8, y: -4, scale: 1.25 })).toBe('translate3d(8.0px, -4.0px, 0) scale(1.250)');
    expect(svgG.style.transform).toBe('translate3d(8.0px, -4.0px, 0) scale(1.250)');

    const writeDirect = bindTransform(div);
    writeDirect({ x: 5, y: 6 });
    expect(div.style.transform).toBe('translate3d(5.0px, 6.0px, 0)');

    const ref: { current: HTMLElement | null } = { current: null };
    const writeRef = bindTransform(ref, { translatePrecision: 0 });
    writeRef({ x: 99, y: 99 }); // no-op while ref.current is null
    ref.current = div;
    writeRef({ x: 12.4, y: 34.6 });
    expect(div.style.transform).toBe('translate3d(12px, 35px, 0)');
  });
});
