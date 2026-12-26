// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { asContactEpoch, type CoordinateProjector, type DirectContact } from '@gestures/core';

const origOnScrollEndDesc = Object.getOwnPropertyDescriptor(window, 'onscrollend');
const origVisualViewportDesc = Object.getOwnPropertyDescriptor(window, 'visualViewport');
const origNavInkDesc = Object.getOwnPropertyDescriptor(navigator, 'ink');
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
  if (origNavInkDesc) Object.defineProperty(navigator, 'ink', origNavInkDesc);
  else delete (navigator as unknown as Record<string, unknown>)['ink'];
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
  createDelegatedInkBridge,
  formatTransform,
  observeDevicePixelRatio,
  onScrollEnd,
  releaseAnimation,
  scrubAnimation,
} from '../src/helpers.js';
import { computeContentRect, contentRectProjector, planarHomographyProjector } from '../src/projectors.js';
import { getDocumentTouchCount } from '../src/sensor-state.js';
import { createViewportKeyboardStabilizer } from '../src/viewport-stabilizer.js';
import { makePointer, pe } from './dom-test-helpers.js';

describe('Projectors, attach lifecycle, motion helpers, and delegated ink', () => {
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

  it('ink.ts: normalizeStylusContact cross-derives spherical/tilt and createDelegatedInkBridge enforces diameter>=1 & guards async dispose race', async () => {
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

    const canvas = document.createElement('canvas');
    document.body.appendChild(canvas);
    const updateTrail = vi.fn();
    const inkApi = {
      requestPresenter: vi.fn(async () => ({ updateInkTrailStartPoint: updateTrail })),
    };

    const bridge = createDelegatedInkBridge(canvas, { inkApi });
    expect(await bridge.attach()).toBe(true);
    expect(bridge.isActive).toBe(true);

    // Untrusted event is ignored
    const untrusted = pe('pointermove', { clientX: 5, clientY: 5 });
    expect(bridge.update(untrusted, '#000', 0)).toBe(false);
    expect(updateTrail).not.toHaveBeenCalled();

    // Trusted event clamps diameter <= 0 up to >= 1
    const trusted = pe('pointermove', { clientX: 5, clientY: 5 });
    Object.defineProperty(trusted, 'isTrusted', { value: true });
    expect(bridge.update(trusted, '#000', 0)).toBe(true);
    expect(updateTrail).toHaveBeenCalledWith(trusted, { color: '#000', diameter: 1 });

    // Transient updateInkTrailStartPoint throw returns false for that frame without permanently killing bridge.isActive
    updateTrail.mockImplementationOnce(() => {
      throw new Error('InvalidStateError');
    });
    expect(bridge.update(trusted, 'invalid-var', 2)).toBe(false);
    expect(bridge.isActive).toBe(true);
    expect(bridge.update(trusted, '#000', 2)).toBe(true);

    bridge.dispose();
    expect(bridge.isActive).toBe(false);

    // Async dispose race: disposing while requestPresenter() is in flight must not resurrect presenter
    let resolvePresenter!: (p: { updateInkTrailStartPoint: typeof updateTrail }) => void;
    const raceBridge = createDelegatedInkBridge(canvas, {
      inkApi: {
        requestPresenter: () =>
          new Promise((res) => {
            resolvePresenter = res;
          }),
      },
    });
    const pending = raceBridge.attach();
    raceBridge.dispose();
    resolvePresenter({ updateInkTrailStartPoint: updateTrail });
    expect(await pending).toBe(false);
    expect(raceBridge.isActive).toBe(false);
    canvas.remove();
  });

  it('homography.ts: 3D perspective screen-anchor pre-multiplication T(dx,dy)*acc and CSS Transforms L2 3D individual translate/rotate/scale', () => {
    const parent = document.createElement('div');
    const card = document.createElement('div');
    Object.defineProperty(card, 'offsetWidth', { value: 200, configurable: true });
    Object.defineProperty(card, 'offsetHeight', { value: 100, configurable: true });
    parent.appendChild(card);
    document.body.appendChild(parent);

    // happy-dom strips CSS Transforms Level 2 individual properties (`translate`, `rotate`, `scale`), so stub getComputedStyle
    const origGetCS = window.getComputedStyle.bind(window);
    const csSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
      const base = origGetCS(el);
      if (el === parent) {
        return Object.assign({}, base, {
          perspective: '500px',
          perspectiveOrigin: '100px 50px',
          transformStyle: 'flat',
          transform: 'none',
        }) as CSSStyleDeclaration;
      }
      if (el === card) {
        return Object.assign({}, base, {
          translate: '10px 20px 30px',
          rotate: 'y 45deg',
          scale: '2 1.5 0.5',
          transformOrigin: '50% 50%',
          transform: 'none',
        }) as CSSStyleDeclaration;
      }
      return base;
    });

    // Compute exact expected forward 4x4 matrix around 50% 50% -> (100, 50, 0) anchored at screen (300, 150)
    const M = new DOMMatrix()
      .translate(100, 50, 0)
      .multiply(new DOMMatrix().translate(10, 20, 30).rotateAxisAngle(0, 1, 0, 45).scale(2, 1.5, 0.5))
      .translate(-100, -50, 0);
    const P = new DOMMatrix();
    P.m34 = -1 / 500;
    const MP = new DOMMatrix().translate(100, 50, 0).multiply(P).translate(-100, -50, 0).multiply(M);
    const projectRaw = (u: number, v: number) => {
      const w = MP.m14 * u + MP.m24 * v + MP.m44;
      return { x: (MP.m11 * u + MP.m21 * v + MP.m41) / w, y: (MP.m12 * u + MP.m22 * v + MP.m42) / w };
    };
    const rawTL = projectRaw(0, 0);
    const rawTR = projectRaw(200, 0);
    const rawBL = projectRaw(0, 100);
    const rawBR = projectRaw(200, 100);
    const rawCorners = [rawTL, rawTR, rawBL, rawBR];
    const minX = Math.min(...rawCorners.map((c) => c.x));
    const minY = Math.min(...rawCorners.map((c) => c.y));
    const maxX = Math.max(...rawCorners.map((c) => c.x));
    const maxY = Math.max(...rawCorners.map((c) => c.y));
    const anchorLeft = 300;
    const anchorTop = 150;

    vi.spyOn(card, 'getBoundingClientRect').mockReturnValue({
      left: anchorLeft,
      top: anchorTop,
      width: maxX - minX,
      height: maxY - minY,
      right: anchorLeft + (maxX - minX),
      bottom: anchorTop + (maxY - minY),
      x: anchorLeft,
      y: anchorTop,
      toJSON: () => ({}),
    });

    const proj = planarHomographyProjector(card);
    // Top-left local corner (0, 0) lands on screen at (rawTL.x + (anchorLeft - minX), rawTL.y + (anchorTop - minY))
    const screenTL = {
      x: rawTL.x + (anchorLeft - minX),
      y: rawTL.y + (anchorTop - minY),
    };
    const screenBR = {
      x: rawBR.x + (anchorLeft - minX),
      y: rawBR.y + (anchorTop - minY),
    };
    const invTL = proj.projectPoint(screenTL.x, screenTL.y);
    const invBR = proj.projectPoint(screenBR.x, screenBR.y);
    expect(invTL).not.toBeNull();
    expect(invBR).not.toBeNull();
    expect(invTL?.x).toBeCloseTo(0, 3);
    expect(invTL?.y).toBeCloseTo(0, 3);
    expect(invBR?.x).toBeCloseTo(200, 3);
    expect(invBR?.y).toBeCloseTo(100, 3);

    csSpy.mockRestore();
    parent.remove();
  });

  it('planarHomographyProjector rejects behind-camera w<=0 corners, preserves Safari <26.4 unscaled rect zoom fallback, and parses swapped/vertical transform-origin keywords', () => {
    // behind-camera corner (w <= 0) must not corrupt anchor minX/minY
    const el = document.createElement('div');
    document.body.appendChild(el);
    Object.defineProperty(el, 'offsetWidth', { value: 200, configurable: true });
    Object.defineProperty(el, 'offsetHeight', { value: 100, configurable: true });
    el.getBoundingClientRect = () =>
      ({ left: 100, top: 100, width: 200, height: 100, right: 300, bottom: 200, x: 100, y: 100, toJSON() {} }) as DOMRect;
    const origGcs = window.getComputedStyle;
    // Perspective tilt where corner (200, 0) has w < 0 (behind camera), while (0, 0) has w = 1
    vi.spyOn(window, 'getComputedStyle').mockImplementation((node: Element) => {
      if (node === el) {
        return {
          translate: 'none',
          rotate: 'none',
          scale: 'none',
          // m14 = -0.01 -> at u=200, w = 1 - 2 = -1 < 0; at u=0, w = 1 > 0
          transform: 'matrix3d(1, 0, 0, -0.01, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)',
          transformOrigin: '0px 0px 0px',
          transformStyle: 'flat',
          perspective: 'none',
          perspectiveOrigin: '50% 50%',
          zoom: '1',
        } as unknown as CSSStyleDeclaration;
      }
      return origGcs.call(window, node);
    });
    const proj = planarHomographyProjector(el);
    const p0 = proj.projectPoint(100, 100);
    expect(p0).not.toBeNull();
    // Local origin (0,0) should anchor cleanly near (100, 100), not shifted by hundreds of px from the behind-camera corner
    expect(p0?.x).toBeCloseTo(0, 1);
    expect(p0?.y).toBeCloseTo(0, 1);

    // Safari <26.4 fallback (no currentCSSZoom): getBoundingClientRect() is already unscaled, so must not divide rect by zoom
    const safariEl = document.createElement('div');
    document.body.appendChild(safariEl);
    Object.defineProperty(safariEl, 'offsetWidth', { value: 100, configurable: true });
    Object.defineProperty(safariEl, 'offsetHeight', { value: 100, configurable: true });
    // Unscaled rect at (100, 100) under CSS zoom: 2 -> clientX=200 corresponds to local x=0 (sx = 200/2 = 100 = rLeft)
    safariEl.getBoundingClientRect = () =>
      ({ left: 100, top: 100, width: 100, height: 100, right: 200, bottom: 200, x: 100, y: 100, toJSON() {} }) as DOMRect;
    vi.mocked(window.getComputedStyle).mockImplementation((node: Element) => {
      if (node === safariEl) {
        return {
          translate: 'none',
          rotate: 'none',
          scale: 'none',
          transform: 'none',
          transformOrigin: '0px 0px',
          transformStyle: 'flat',
          perspective: 'none',
          perspectiveOrigin: '50% 50%',
          zoom: '2',
        } as unknown as CSSStyleDeclaration;
      }
      return origGcs.call(window, node);
    });
    const safariProj = planarHomographyProjector(safariEl);
    // Client (200, 200) at zoom=2 -> unscaled (100, 100) -> local (0, 0)
    const sp = safariProj.projectPoint(200, 200);
    expect(sp?.x).toBeCloseTo(0, 3);
    expect(sp?.y).toBeCloseTo(0, 3);

    // parseOrigin handles swapped keyword order ('bottom left') and single vertical keyword ('top')
    const rotEl = document.createElement('div');
    document.body.appendChild(rotEl);
    Object.defineProperty(rotEl, 'offsetWidth', { value: 100, configurable: true });
    Object.defineProperty(rotEl, 'offsetHeight', { value: 200, configurable: true });
    // Under scale(2) around 'bottom left' (0, 200), rect spans x:[0, 200], y:[-200, 200], so local (0, 200) maps to screen (0, 200)
    rotEl.getBoundingClientRect = () =>
      ({ left: 0, top: -200, width: 200, height: 400, right: 200, bottom: 200, x: 0, y: -200, toJSON() {} }) as DOMRect;
    vi.mocked(window.getComputedStyle).mockImplementation((node: Element) => {
      if (node === rotEl) {
        return {
          translate: 'none',
          rotate: 'none',
          scale: '2',
          transform: 'none',
          transformOrigin: 'bottom left',
          transformStyle: 'flat',
          perspective: 'none',
          perspectiveOrigin: '50% 50%',
          zoom: '1',
        } as unknown as CSSStyleDeclaration;
      }
      return origGcs.call(window, node);
    });
    const originProj = planarHomographyProjector(rotEl);
    // Screen (0, 200) -> local (0, 200) because bottom-left is the fixed pivot
    const pivot = originProj.projectPoint(0, 200);
    expect(pivot?.x).toBeCloseTo(0, 2);
    expect(pivot?.y).toBeCloseTo(200, 2);

    vi.restoreAllMocks();
    el.remove();
    safariEl.remove();
    rotEl.remove();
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

  it('createDelegatedInkBridge returns false for detached element without falling back to global navigator.ink', async () => {
    const detachedDoc = document.implementation.createHTMLDocument('detached');
    const detachedEl = detachedDoc.createElement('canvas');
    const prevInk = (navigator as Navigator & { ink?: unknown }).ink;
    let globalInkCalled = false;
    Object.defineProperty(navigator, 'ink', {
      value: {
        requestPresenter: async () => {
          globalInkCalled = true;
          return { updateInkTrailStartPoint() {} };
        },
      },
      configurable: true,
    });
    try {
      const detBridge = createDelegatedInkBridge(detachedEl);
      expect(await detBridge.attach()).toBe(false);
      expect(globalInkCalled).toBe(false);
    } finally {
      if (prevInk === undefined) delete (navigator as { ink?: unknown }).ink;
      else Object.defineProperty(navigator, 'ink', { value: prevInk, configurable: true });
    }
  });

  it('createDelegatedInkBridge ignores older in-flight attach() after a newer attach() resolves', async () => {
    let resolveFirst!: (p: { updateInkTrailStartPoint: () => void }) => void;
    let resolveSecond!: (p: { updateInkTrailStartPoint: () => void }) => void;
    let callIdx = 0;
    let used = '';
    const bridge = createDelegatedInkBridge(null, {
      inkApi: {
        requestPresenter: () =>
          new Promise((res) => {
            if (callIdx++ === 0) resolveFirst = res;
            else resolveSecond = res;
          }),
      },
    });
    try {
      const p1 = bridge.attach();
      const p2 = bridge.attach();
      resolveSecond({ updateInkTrailStartPoint: () => { used = 'second'; } });
      expect(await p2).toBe(true);
      resolveFirst({ updateInkTrailStartPoint: () => { used = 'first'; } });
      expect(await p1).toBe(false);
      bridge.update(makePointer('pointermove', { isTrusted: true }), '#000', 4);
      expect(used).toBe('second');
    } finally {
      bridge.dispose();
    }
  });

  it('planarHomographyProjector accounts for descendant layout offset under CSS perspective ancestor', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    // Parent: 400x400 with perspective: 500px; perspective-origin: 200px 200px (center).
    // Child: 100x100 placed at offsetLeft=200, offsetTop=100 (shifted right of perspective-origin!), rotated 45deg around Y
    Object.defineProperty(parent, 'offsetWidth', { value: 400, configurable: true });
    Object.defineProperty(parent, 'offsetHeight', { value: 400, configurable: true });
    Object.defineProperty(child, 'offsetWidth', { value: 100, configurable: true });
    Object.defineProperty(child, 'offsetHeight', { value: 100, configurable: true });
    Object.defineProperty(child, 'offsetLeft', { value: 200, configurable: true });
    Object.defineProperty(child, 'offsetTop', { value: 100, configurable: true });
    Object.defineProperty(child, 'offsetParent', { value: parent, configurable: true });

    // Ground-truth CSS 3D projection:
    // M = T(200,200) * P(-1/500) * T(-200,-200) * T(200,100) * T(50,50) * RotY(45deg) * T(-50,-50)
    const pMat = new DOMMatrix();
    pMat.m34 = -1 / 500;
    const trueMat = new DOMMatrix()
      .translate(200, 200, 0)
      .multiply(pMat)
      .translate(-200, -200, 0)
      .translate(200, 100, 0)
      .translate(50, 50, 0)
      .rotateAxisAngle(0, 1, 0, 45)
      .translate(-50, -50, 0);
    const projectTrue = (u: number, v: number) => {
      const w = trueMat.m14 * u + trueMat.m24 * v + trueMat.m44;
      return {
        x: (trueMat.m11 * u + trueMat.m21 * v + trueMat.m41) / w,
        y: (trueMat.m12 * u + trueMat.m22 * v + trueMat.m42) / w,
      };
    };
    const corners = [projectTrue(0, 0), projectTrue(100, 0), projectTrue(0, 100), projectTrue(100, 100)];
    const minX = Math.min(...corners.map((c) => c.x));
    const maxX = Math.max(...corners.map((c) => c.x));
    const minY = Math.min(...corners.map((c) => c.y));
    const maxY = Math.max(...corners.map((c) => c.y));

    child.getBoundingClientRect = () =>
      ({ left: minX, top: minY, right: maxX, bottom: maxY, width: maxX - minX, height: maxY - minY, x: minX, y: minY, toJSON() {} }) as DOMRect;

    const origGCS = window.getComputedStyle.bind(window);
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el) => {
      if (el === parent) {
        return {
          transform: 'none',
          translate: 'none',
          rotate: 'none',
          scale: 'none',
          transformOrigin: '200px 200px',
          transformStyle: 'preserve-3d',
          perspective: '500px',
          perspectiveOrigin: '200px 200px',
        } as unknown as CSSStyleDeclaration;
      }
      if (el === child) {
        return {
          transform: `matrix3d(${new DOMMatrix().rotateAxisAngle(0, 1, 0, 45).toFloat64Array().join(',')})`,
          translate: 'none',
          rotate: 'none',
          scale: 'none',
          transformOrigin: '50px 50px',
          transformStyle: 'flat',
          perspective: 'none',
          perspectiveOrigin: '50% 50%',
        } as unknown as CSSStyleDeclaration;
      }
      return origGCS(el);
    });
    try {
      const proj = planarHomographyProjector(child);
      // Project true screen position of child's bottom-right corner (100, 100) back to local coords -> must recover (100, 100)
      const screenBR = projectTrue(100, 100);
      const localBR = proj.projectPoint(screenBR.x, screenBR.y);
      expect(localBR).not.toBeNull();
      expect(localBR?.x).toBeCloseTo(100, 1);
      expect(localBR?.y).toBeCloseTo(100, 1);
    } finally {
      spy.mockRestore();
      parent.remove();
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

  it('observeDevicePixelRatio guards non-finite DPR + Safari 15 -webkit-device-pixel-ratio fallback, and ink nulls stale presenter when API unavailable', async () => {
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

    // Re-attaching after detachment when navigator.ink is unavailable clears stale presenter
    const canvas = document.createElement('canvas');
    let inkAvailable = true;
    const fakePresenter = { updateInkTrailStartPoint: vi.fn() };
    const bridge = createDelegatedInkBridge(canvas, {});
    // First attach with a mock navigator.ink on ownerDocument.defaultView
    const navAny = window.navigator as unknown as Record<string, unknown>;
    const origInk = navAny['ink'];
    Object.defineProperty(window.navigator, 'ink', {
      configurable: true,
      get: () => (inkAvailable ? { requestPresenter: async () => fakePresenter } : undefined),
    });
    try {
      expect(await bridge.attach()).toBe(true);
      expect(bridge.isActive).toBe(true);
      inkAvailable = false;
      expect(await bridge.attach()).toBe(false);
      expect(bridge.isActive).toBe(false);
    } finally {
      if (origInk === undefined) delete navAny['ink'];
      else Object.defineProperty(window.navigator, 'ink', { value: origInk, configurable: true });
      bridge.dispose();
    }
  });

  it('planarHomographyProjector ignores HTMLAnchorElement.host on detached links and uses perspective ancestor padding-box for position:fixed', () => {
    // Detached <a> has getRootNode() === anchor itself, and anchor.host is a string (e.g. "example.com").
    // Give anchor perspective and attach a child so layoutOffsetWithin(child, anchor) actually calls offsetToDocument(anchor).
    const anchor = document.createElement('a');
    anchor.href = 'https://example.com/path';
    const anchorChild = document.createElement('div');
    anchor.appendChild(anchorChild);
    Object.defineProperty(anchor, 'offsetWidth', { value: 300, configurable: true });
    Object.defineProperty(anchor, 'offsetHeight', { value: 300, configurable: true });
    Object.defineProperty(anchor, 'offsetLeft', { value: 10, configurable: true });
    Object.defineProperty(anchor, 'offsetTop', { value: 15, configurable: true });
    Object.defineProperty(anchorChild, 'offsetWidth', { value: 100, configurable: true });
    Object.defineProperty(anchorChild, 'offsetHeight', { value: 100, configurable: true });
    Object.defineProperty(anchorChild, 'offsetLeft', { value: 40, configurable: true });
    Object.defineProperty(anchorChild, 'offsetTop', { value: 50, configurable: true });
    Object.defineProperty(anchorChild, 'offsetParent', { value: null, configurable: true });

    // Non-origin, bordered perspective parent -> display:contents shadow host -> position:fixed child with offsetParent: null
    const parent = document.createElement('div');
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const fixedChild = document.createElement('div');
    shadow.appendChild(fixedChild);
    parent.appendChild(host);
    document.body.appendChild(parent);

    Object.defineProperty(parent, 'offsetWidth', { value: 400, configurable: true });
    Object.defineProperty(parent, 'offsetHeight', { value: 400, configurable: true });
    Object.defineProperty(parent, 'offsetLeft', { value: 100, configurable: true });
    Object.defineProperty(parent, 'offsetTop', { value: 50, configurable: true });
    Object.defineProperty(parent, 'clientLeft', { value: 5, configurable: true });
    Object.defineProperty(parent, 'clientTop', { value: 5, configurable: true });
    Object.defineProperty(host, 'offsetLeft', { value: 120, configurable: true });
    Object.defineProperty(host, 'offsetTop', { value: 80, configurable: true });
    Object.defineProperty(host, 'clientLeft', { value: 10, configurable: true });
    Object.defineProperty(host, 'clientTop', { value: 10, configurable: true });
    Object.defineProperty(fixedChild, 'offsetWidth', { value: 100, configurable: true });
    Object.defineProperty(fixedChild, 'offsetHeight', { value: 100, configurable: true });
    Object.defineProperty(fixedChild, 'offsetLeft', { value: 20, configurable: true });
    Object.defineProperty(fixedChild, 'offsetTop', { value: 30, configurable: true });
    Object.defineProperty(fixedChild, 'offsetParent', { value: null, configurable: true });

    // Containing-block padding-box offset is (20 + 5, 30 + 5) = (25, 35) — NOT (-80, -20) from subtracting parent's document offset
    const pMat = new DOMMatrix();
    pMat.m34 = -1 / 500;
    const trueMat = new DOMMatrix()
      .translate(200, 200, 0)
      .multiply(pMat)
      .translate(-200, -200, 0)
      .translate(25, 35, 0)
      .translate(50, 50, 0)
      .rotateAxisAngle(0, 1, 0, 35)
      .translate(-50, -50, 0);
    const projectTrue = (u: number, v: number) => {
      const w = trueMat.m14 * u + trueMat.m24 * v + trueMat.m44;
      return {
        x: (trueMat.m11 * u + trueMat.m21 * v + trueMat.m41) / w,
        y: (trueMat.m12 * u + trueMat.m22 * v + trueMat.m42) / w,
      };
    };
    const corners = [projectTrue(0, 0), projectTrue(100, 0), projectTrue(0, 100), projectTrue(100, 100)];
    const minX = Math.min(...corners.map((c) => c.x));
    const maxX = Math.max(...corners.map((c) => c.x));
    const minY = Math.min(...corners.map((c) => c.y));
    const maxY = Math.max(...corners.map((c) => c.y));
    fixedChild.getBoundingClientRect = () =>
      ({ left: minX, top: minY, right: maxX, bottom: maxY, width: maxX - minX, height: maxY - minY, x: minX, y: minY, toJSON() {} }) as DOMRect;
    anchorChild.getBoundingClientRect = () =>
      ({ left: 40, top: 50, right: 140, bottom: 150, width: 100, height: 100, x: 40, y: 50, toJSON() {} }) as DOMRect;

    const origGCS = window.getComputedStyle.bind(window);
    let spy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((node) => {
        if (node === anchor) {
          return {
            transform: 'none',
            translate: 'none',
            rotate: 'none',
            scale: 'none',
            transformOrigin: '150px 150px',
            transformStyle: 'preserve-3d',
            perspective: '500px',
            perspectiveOrigin: '150px 150px',
          } as unknown as CSSStyleDeclaration;
        }
        if (node === anchorChild) {
          return {
            position: 'static',
            transform: 'none',
            translate: 'none',
            rotate: 'none',
            scale: 'none',
            transformOrigin: '50px 50px',
            transformStyle: 'flat',
            perspective: 'none',
            perspectiveOrigin: '50% 50%',
          } as unknown as CSSStyleDeclaration;
        }
        if (node === parent) {
          return {
            transform: 'none',
            translate: 'none',
            rotate: 'none',
            scale: 'none',
            transformOrigin: '200px 200px',
            transformStyle: 'preserve-3d',
            perspective: '500px',
            perspectiveOrigin: '200px 200px',
          } as unknown as CSSStyleDeclaration;
        }
        if (node === host) {
          return { display: 'contents' } as unknown as CSSStyleDeclaration;
        }
        if (node === fixedChild) {
          return {
            position: 'fixed',
            transform: `matrix3d(${new DOMMatrix().rotateAxisAngle(0, 1, 0, 35).toFloat64Array().join(',')})`,
            translate: 'none',
            rotate: 'none',
            scale: 'none',
            transformOrigin: '50px 50px',
            transformStyle: 'flat',
            perspective: 'none',
            perspectiveOrigin: '50% 50%',
          } as unknown as CSSStyleDeclaration;
        }
        return origGCS(node);
      });

      // Calls offsetToDocument(anchor) directly: must ignore string HTMLAnchorElement.host without throwing or adding NaN
      const anchorProj = planarHomographyProjector(anchorChild);
      const anchorPt = anchorProj.projectPoint(40, 50);
      expect(anchorPt).not.toBeNull();
      expect(anchorPt?.x).toBeCloseTo(0, 5);
      expect(anchorPt?.y).toBeCloseTo(0, 5);

      // Must place fixedChild at padding-box (25, 35) relative to parent's perspective origin
      const fixedProj = planarHomographyProjector(fixedChild);
      const screenBR = projectTrue(100, 100);
      const localBR = fixedProj.projectPoint(screenBR.x, screenBR.y);
      expect(localBR).not.toBeNull();
      expect(localBR?.x).toBeCloseTo(100, 1);
      expect(localBR?.y).toBeCloseTo(100, 1);
    } finally {
      spy?.mockRestore();
      parent.remove();
    }
  });

  it('planarHomographyProjector tracks fixed containing block across non-CB intermediates when offsetParent is null', () => {
    const defineBox = (
      el: HTMLElement,
      width: number,
      height: number,
      left: number,
      top: number,
      clientLeft: number,
      clientTop: number,
      offsetParent: HTMLElement | null,
    ) => {
      Object.defineProperty(el, 'offsetWidth', { value: width, configurable: true });
      Object.defineProperty(el, 'offsetHeight', { value: height, configurable: true });
      Object.defineProperty(el, 'offsetLeft', { value: left, configurable: true });
      Object.defineProperty(el, 'offsetTop', { value: top, configurable: true });
      Object.defineProperty(el, 'clientLeft', { value: clientLeft, configurable: true });
      Object.defineProperty(el, 'clientTop', { value: clientTop, configurable: true });
      Object.defineProperty(el, 'offsetParent', { value: offsetParent, configurable: true });
    };

    const g1 = document.createElement('div');
    const s1 = document.createElement('div');
    const f1 = document.createElement('div');
    s1.appendChild(f1);
    g1.appendChild(s1);

    const g2 = document.createElement('div');
    const p2 = document.createElement('div');
    const s2 = document.createElement('div');
    const f2 = document.createElement('div');
    s2.appendChild(f2);
    p2.appendChild(s2);
    g2.appendChild(p2);

    const pMat = new DOMMatrix();
    pMat.m34 = -1 / 500;
    const rot = new DOMMatrix().rotateAxisAngle(0, 1, 0, 30);
    // Un-centered local transform; composeNodeTransform wraps it with transformOrigin '200px 200px'
    const gLocal = pMat.multiply(rot);
    const gTransform = `matrix3d(${gLocal.toFloat64Array().join(',')})`;
    const trueMat = new DOMMatrix()
      .translate(200, 200, 0)
      .multiply(gLocal)
      .translate(-200, -200, 0)
      .translate(25, 35, 0);
    const projectTrue = (u: number, v: number) => {
      const w = trueMat.m14 * u + trueMat.m24 * v + trueMat.m44;
      return {
        x: (trueMat.m11 * u + trueMat.m21 * v + trueMat.m41) / w,
        y: (trueMat.m12 * u + trueMat.m22 * v + trueMat.m42) / w,
      };
    };
    const corners = [projectTrue(0, 0), projectTrue(100, 0), projectTrue(0, 100), projectTrue(100, 100)];
    const minX = Math.min(...corners.map((c) => c.x));
    const maxX = Math.max(...corners.map((c) => c.x));
    const minY = Math.min(...corners.map((c) => c.y));
    const maxY = Math.max(...corners.map((c) => c.y));
    const fixedRect = {
      left: minX,
      top: minY,
      right: maxX,
      bottom: maxY,
      width: maxX - minX,
      height: maxY - minY,
      x: minX,
      y: minY,
      toJSON() {},
    } as DOMRect;
    f1.getBoundingClientRect = () => fixedRect;
    f2.getBoundingClientRect = () => fixedRect;

    const origGCS = window.getComputedStyle.bind(window);
    let spy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      document.body.appendChild(g1);
      document.body.appendChild(g2);

      // Case 1: effectiveOp (g1) === s1.offsetParent
      defineBox(g1, 400, 400, 50, 40, 5, 5, document.body);
      defineBox(s1, 200, 200, 100, 60, 10, 8, g1);
      defineBox(f1, 100, 100, 20, 30, 0, 0, null);

      // Case 2: !f2.offsetParent && effectiveOp (g2) where g2 !== s2 && g2 !== s2.offsetParent (p2)
      defineBox(g2, 400, 400, 50, 40, 5, 5, document.body);
      defineBox(p2, 260, 260, 40, 20, 4, 3, g2);
      defineBox(s2, 200, 200, 60, 40, 10, 8, p2);
      defineBox(f2, 100, 100, 20, 30, 0, 0, null);

      const gStyle = {
        position: 'relative',
        transform: gTransform,
        translate: 'none',
        rotate: 'none',
        scale: 'none',
        transformOrigin: '200px 200px',
        transformStyle: 'flat',
        perspective: 'none',
        perspectiveOrigin: '50% 50%',
      } as unknown as CSSStyleDeclaration;
      const flatStyle = (position: string) =>
        ({
          position,
          transform: 'none',
          translate: 'none',
          rotate: 'none',
          scale: 'none',
          transformOrigin: '0px 0px',
          transformStyle: 'flat',
          perspective: 'none',
          perspectiveOrigin: '50% 50%',
        }) as unknown as CSSStyleDeclaration;

      spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((node) => {
        if (node === g1 || node === g2) return gStyle;
        if (node === p2) return flatStyle('relative');
        if (node === s1 || node === s2) return flatStyle('static');
        if (node === f1 || node === f2) return flatStyle('fixed');
        return origGCS(node);
      });

      const screenBR = projectTrue(100, 100);

      const proj1 = planarHomographyProjector(f1);
      const local1 = proj1.projectPoint(screenBR.x, screenBR.y);
      expect(local1).not.toBeNull();
      expect(local1?.x).toBeCloseTo(100, 1);
      expect(local1?.y).toBeCloseTo(100, 1);

      const proj2 = planarHomographyProjector(f2);
      const local2 = proj2.projectPoint(screenBR.x, screenBR.y);
      expect(local2).not.toBeNull();
      expect(local2?.x).toBeCloseTo(100, 1);
      expect(local2?.y).toBeCloseTo(100, 1);
    } finally {
      spy?.mockRestore();
      g1.remove();
      g2.remove();
    }
  });

  it('planarHomographyProjector handles will-change tokens, webkitBackdropFilter, contentVisibility, and scrolled fixed CBs', () => {
    const defineBox = (
      el: HTMLElement,
      width: number,
      height: number,
      left: number,
      top: number,
      clientLeft: number,
      clientTop: number,
      offsetParent: HTMLElement | null,
      scrollLeft = 0,
      scrollTop = 0,
    ) => {
      Object.defineProperty(el, 'offsetWidth', { value: width, configurable: true });
      Object.defineProperty(el, 'offsetHeight', { value: height, configurable: true });
      Object.defineProperty(el, 'offsetLeft', { value: left, configurable: true });
      Object.defineProperty(el, 'offsetTop', { value: top, configurable: true });
      Object.defineProperty(el, 'clientLeft', { value: clientLeft, configurable: true });
      Object.defineProperty(el, 'clientTop', { value: clientTop, configurable: true });
      Object.defineProperty(el, 'offsetParent', { value: offsetParent, configurable: true });
      Object.defineProperty(el, 'scrollLeft', { value: scrollLeft, configurable: true });
      Object.defineProperty(el, 'scrollTop', { value: scrollTop, configurable: true });
    };

    const pMat = new DOMMatrix();
    pMat.m34 = -1 / 500;
    const rot = new DOMMatrix().rotateAxisAngle(0, 1, 0, 30);
    const gLocal = pMat.multiply(rot);
    const gTransform = `matrix3d(${gLocal.toFloat64Array().join(',')})`;
    const gOrigin = new DOMMatrix().translate(200, 200, 0).multiply(gLocal).translate(-200, -200, 0);

    const makeCase = (tx: number, ty: number) => {
      const m = gOrigin.multiply(new DOMMatrix().translate(tx, ty, 0));
      const project = (u: number, v: number) => {
        const w = m.m14 * u + m.m24 * v + m.m44;
        return {
          x: (m.m11 * u + m.m21 * v + m.m41) / w,
          y: (m.m12 * u + m.m22 * v + m.m42) / w,
        };
      };
      const corners = [project(0, 0), project(100, 0), project(0, 100), project(100, 100)];
      const minX = Math.min(...corners.map((c) => c.x));
      const maxX = Math.max(...corners.map((c) => c.x));
      const minY = Math.min(...corners.map((c) => c.y));
      const maxY = Math.max(...corners.map((c) => c.y));
      const rect = {
        left: minX,
        top: minY,
        right: maxX,
        bottom: maxY,
        width: maxX - minX,
        height: maxY - minY,
        x: minX,
        y: minY,
        toJSON() {},
      } as DOMRect;
      return { rect, br: project(100, 100) };
    };

    // (25, 35): G padding-box (clientLeft=5, clientTop=5) + fixed (20, 30)
    const caseG = makeCase(25, 35);
    // (135, 103): G client (5,5) + M offset (100,60) + M client (10,8) + fixed (20,30)
    const caseM = makeCase(135, 103);
    // (25, 0): F_wrap (25, 35) + C offset (10, 15) - F_wrap scroll (10, 50)
    const caseC = makeCase(25, 0);

    const roots: HTMLElement[] = [];
    const makeRoot = (scrollLeft = 0, scrollTop = 0) => {
      const g = document.createElement('div');
      defineBox(g, 400, 400, 50, 40, 5, 5, document.body, scrollLeft, scrollTop);
      roots.push(g);
      return g;
    };

    // Case 1: will-change: transform-origin, perspective-origin must NOT establish a fixed CB
    const g1 = makeRoot();
    const m1 = document.createElement('div');
    const f1 = document.createElement('div');
    m1.appendChild(f1);
    g1.appendChild(m1);
    defineBox(m1, 200, 200, 100, 60, 10, 8, g1);
    defineBox(f1, 100, 100, 20, 30, 0, 0, null);
    f1.getBoundingClientRect = () => caseG.rect;

    // Case 2: Safari 15-17 webkitBackdropFilter MUST establish a fixed CB
    const g2 = makeRoot();
    const m2 = document.createElement('div');
    const f2 = document.createElement('div');
    m2.appendChild(f2);
    g2.appendChild(m2);
    defineBox(m2, 200, 200, 100, 60, 10, 8, g2);
    defineBox(f2, 100, 100, 20, 30, 0, 0, null);
    f2.getBoundingClientRect = () => caseM.rect;

    // Case 3: content-visibility: auto with contain: none MUST establish a fixed CB
    const g3 = makeRoot();
    const m3 = document.createElement('div');
    const f3 = document.createElement('div');
    m3.appendChild(f3);
    g3.appendChild(m3);
    defineBox(m3, 200, 200, 100, 60, 10, 8, g3);
    defineBox(f3, 100, 100, 20, 30, 0, 0, null);
    f3.getBoundingClientRect = () => caseM.rect;

    // Case 4: Scrolled fixed CB (G) and intermediates (P, S) must NOT leak scroll into fixed F4
    const g4 = makeRoot(20, 100);
    const p4 = document.createElement('div');
    const s4 = document.createElement('div');
    const f4 = document.createElement('div');
    s4.appendChild(f4);
    p4.appendChild(s4);
    g4.appendChild(p4);
    defineBox(p4, 260, 260, 40, 20, 4, 3, g4, 0, 40);
    defineBox(s4, 200, 200, 60, 40, 10, 8, p4, 0, 30);
    defineBox(f4, 100, 100, 20, 30, 0, 0, null);
    f4.getBoundingClientRect = () => caseG.rect;

    // Case 5: Scrolled G -> scrolled fixed F_wrap -> static child C (skips G scroll, subtracts F_wrap scroll)
    const g5 = makeRoot(20, 100);
    const fWrap = document.createElement('div');
    const c5 = document.createElement('div');
    fWrap.appendChild(c5);
    g5.appendChild(fWrap);
    defineBox(fWrap, 200, 200, 20, 30, 0, 0, null, 10, 50);
    defineBox(c5, 100, 100, 10, 15, 0, 0, fWrap);
    c5.getBoundingClientRect = () => caseC.rect;

    const gStyle = {
      position: 'relative',
      transform: gTransform,
      translate: 'none',
      rotate: 'none',
      scale: 'none',
      transformOrigin: '200px 200px',
      transformStyle: 'flat',
      perspective: 'none',
      perspectiveOrigin: '50% 50%',
    } as unknown as CSSStyleDeclaration;
    const baseStyle = (position: string, extra: Record<string, string | undefined> = {}) =>
      ({
        position,
        transform: 'none',
        translate: 'none',
        rotate: 'none',
        scale: 'none',
        transformOrigin: '0px 0px',
        transformStyle: 'flat',
        perspective: 'none',
        perspectiveOrigin: '50% 50%',
        filter: 'none',
        contain: 'none',
        willChange: 'auto',
        ...extra,
      }) as unknown as CSSStyleDeclaration;

    const origGCS = window.getComputedStyle.bind(window);
    let spy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      for (const r of roots) document.body.appendChild(r);
      spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((node) => {
        if (node === g1 || node === g2 || node === g3 || node === g4 || node === g5) return gStyle;
        if (node === m1) return baseStyle('static', { willChange: 'transform-origin, perspective-origin' });
        if (node === m2) return baseStyle('static', { backdropFilter: undefined, webkitBackdropFilter: 'blur(4px)' });
        if (node === m3) return baseStyle('static', { contentVisibility: 'auto', contain: 'none' });
        if (node === p4) return baseStyle('relative');
        if (node === s4 || node === c5) return baseStyle('static');
        if (node === f1 || node === f2 || node === f3 || node === f4 || node === fWrap) return baseStyle('fixed');
        return origGCS(node);
      });

      const expectRecoversBR = (el: Element, br: { x: number; y: number }) => {
        const pt = planarHomographyProjector(el).projectPoint(br.x, br.y);
        expect(pt).not.toBeNull();
        expect(pt?.x).toBeCloseTo(100, 1);
        expect(pt?.y).toBeCloseTo(100, 1);
      };

      expectRecoversBR(f1, caseG.br);
      expectRecoversBR(f2, caseM.br);
      expectRecoversBR(f3, caseM.br);
      expectRecoversBR(f4, caseG.br);
      expectRecoversBR(c5, caseC.br);
    } finally {
      spy?.mockRestore();
      for (const r of roots) r.remove();
    }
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
