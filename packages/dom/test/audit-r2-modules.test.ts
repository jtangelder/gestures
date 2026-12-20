// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { DirectContact, DirectContactFrame } from '@gestures/core';
import { asContactEpoch } from '@gestures/core';
import { normalizeStylusContact } from '@gestures/core/geometry';
import { hold, pan, tap } from '@gestures/recognizers';
import {
  attach,
  inputGuardsPlugin,
  pointerSensor,
  rafSchedulePlugin,
  selectionArbiterPlugin,
  standardPlugins,
  standardSensors,
  surfacePolicyPlugin,
  viewportMetricsPlugin,
  viewportStabilizerPlugin,
} from '../src/index.js';
import {
  createDelegatedInkBridge,
  dismissKeyboardWithoutJump,
  focusInputSynchronously,
  isPointInOrNearActiveSelection,
} from '../src/helpers.js';
import { applySurfacePolicy } from '../src/policy.js';
import { computeContentRect, contentRectProjector } from '../src/projectors.js';
import { getElementState } from '../src/sensor-state.js';
import { createViewportKeyboardStabilizer } from '../src/viewport-stabilizer.js';

function pe(type: string, init: PointerEventInit & { timeStamp?: number } = {}): PointerEvent {
  const { timeStamp, ...rest } = init;
  const ev = new PointerEvent(type, { bubbles: true, cancelable: true, ...rest });
  if (timeStamp !== undefined) Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
  return ev;
}

describe('Slice R2-3: Policy, Plugins, and Opt-In Modules (Ch. 32-39)', () => {
  it('W105: attach + standardSensors + standardPlugins + opt-in plugins registers ZERO touchstart/touchmove/touchend listeners', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const added: string[] = [];
    const origElAdd = Element.prototype.addEventListener;
    const origDocAdd = Document.prototype.addEventListener;
    const origWinAdd = window.addEventListener.bind(window);
    const elSpy = vi.spyOn(Element.prototype, 'addEventListener').mockImplementation(function (this: Element, type, ...rest) {
      added.push(String(type));
      return origElAdd.call(this, type, ...rest);
    });
    const docSpy = vi.spyOn(Document.prototype, 'addEventListener').mockImplementation(function (this: Document, type, ...rest) {
      added.push(String(type));
      return origDocAdd.call(this, type, ...rest);
    });
    const winSpy = vi.spyOn(window, 'addEventListener').mockImplementation((type, ...rest) => {
      added.push(String(type));
      return origWinAdd(type, ...rest);
    });

    const handle = attach(el, {
      sensors: standardSensors(),
      plugins: [...standardPlugins(), selectionArbiterPlugin(), viewportStabilizerPlugin()],
      gestures: [pan(), tap(), hold()],
    });

    const touchListeners = added.filter((t) => t === 'touchstart' || t === 'touchmove' || t === 'touchend' || t === 'touchcancel');
    expect(touchListeners).toEqual([]);

    handle.dispose();
    elSpy.mockRestore();
    docSpy.mockRestore();
    winSpy.mockRestore();
    el.remove();
  });

  it('SurfacePolicy: RootSelectionLock (-webkit-user-select + selectstart), W104 keyboard contextmenu, WP07 pen contextmenu, WM08 dblclick, W97 middle-click, W100 side buttons, W110 selectionYielded dragstart', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const lease = applySurfacePolicy(
      el,
      {
        claimPanX: true,
        suppressSelection: 'while-active',
        suppressTouchContextMenu: true,
        suppressNativeDrag: 'surface',
        suppressMiddleClickAutoscroll: true,
      },
      { suppressSideButtonNavigation: true },
    );

    // Activate drag -> acquires RootSelectionLock on documentElement (W108 / W109 / T72)
    lease.setActive(true);
    expect(document.documentElement.style.getPropertyValue('user-select')).toBe('none');
    expect(document.documentElement.style.getPropertyValue('-webkit-user-select')).toBe('none');
    const selEv = new Event('selectstart', { bubbles: true, cancelable: true });
    document.dispatchEvent(selEv);
    expect(selEv.defaultPrevented).toBe(true);

    // Deactivate drag -> releases RootSelectionLock cleanly
    lease.setActive(false);
    expect(document.documentElement.style.getPropertyValue('user-select')).toBe('');
    expect(document.documentElement.style.getPropertyValue('-webkit-user-select')).toBe('');

    // W104: Keyboard/AT contextmenu with pointerType === '' is NEVER swallowed even after touch!
    getElementState(el).lastPointerType = 'touch';
    const kbCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    Object.defineProperty(kbCtx, 'pointerType', { value: '' });
    el.dispatchEvent(kbCtx);
    expect(kbCtx.defaultPrevented).toBe(false);

    // WP07: Pen press-and-hold contextmenu IS suppressed
    const penCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    Object.defineProperty(penCtx, 'pointerType', { value: 'pen' });
    el.dispatchEvent(penCtx);
    expect(penCtx.defaultPrevented).toBe(true);

    // WM08 / T66: Double-click selection suppressed on non-editable gesture surface
    const dblDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, detail: 2 });
    el.dispatchEvent(dblDown);
    expect(dblDown.defaultPrevented).toBe(true);

    // W97 / T63: Middle-click autoscroll suppressed
    const midDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 1 });
    el.dispatchEvent(midDown);
    expect(midDown.defaultPrevented).toBe(true);

    // W100 / T67: Side mouse buttons (3 & 4) navigation suppressed
    const sideUp = new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 3 });
    el.dispatchEvent(sideUp);
    expect(sideUp.defaultPrevented).toBe(true);

    // W110 / T71: selectionYielded lets native dragstart proceed for selected text
    getElementState(el).selectionYielded = true;
    const dragEv = new Event('dragstart', { bubbles: true, cancelable: true });
    el.dispatchEvent(dragEv);
    expect(dragEv.defaultPrevented).toBe(false);
    getElementState(el).selectionYielded = false;

    lease.release();
    el.remove();
  });

  it('surfacePolicyPlugin: W96 post-drag click suppression with setTimeout(0) disarm & keyboard click preservation, plus emit lease sync', async () => {
    vi.useFakeTimers();
    const el = document.createElement('div');
    const childBtn = document.createElement('button');
    el.appendChild(childBtn);
    document.body.appendChild(el);

    const clicks: string[] = [];
    childBtn.addEventListener('click', (ev) => {
      if (!ev.defaultPrevented) clicks.push(`detail:${ev.detail}`);
    });

    const handle = attach(el, {
      sensors: [pointerSensor()],
      plugins: [surfacePolicyPlugin()],
      gestures: [pan({ axis: 'both', slopPx: 4 }), hold({ delayMs: 50 })],
    });

    // 1. Desktop mouse drag -> post-drag physical click (detail: 1) MUST be suppressed (W96 / T62)
    childBtn.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, button: 0, buttons: 1, timeStamp: 10 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, buttons: 1, timeStamp: 26 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, button: 0, buttons: 0, timeStamp: 42 }));

    const postDragClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
    childBtn.dispatchEvent(postDragClick);
    expect(postDragClick.defaultPrevented).toBe(true);
    expect(clicks).toEqual([]);

    // 2. Subsequent drag whose pointerup happens off-target (no physical click): keyboard click (detail: 0) is NEVER swallowed, and macrotask disarms
    childBtn.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, button: 0, buttons: 1, timeStamp: 100 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, buttons: 1, timeStamp: 116 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, button: 0, buttons: 0, timeStamp: 132 }));

    const kbClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 });
    childBtn.dispatchEvent(kbClick);
    expect(kbClick.defaultPrevented).toBe(false);
    expect(clicks).toEqual(['detail:0']);

    // Macrotask disarms armed suppressor so next normal click succeeds
    vi.advanceTimersByTime(1);
    const laterClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
    childBtn.dispatchEvent(laterClick);
    expect(laterClick.defaultPrevented).toBe(false);
    expect(clicks).toEqual(['detail:0', 'detail:1']);

    handle.dispose();
    el.remove();
    vi.useRealTimers();
  });

  it('viewportMetricsPlugin defers projector.invalidate() while active (W113) and inputGuardsPlugin yields editable descendants & detached IME targets (W108/W119)', () => {
    const el = document.createElement('div');
    const input = document.createElement('input');
    el.appendChild(input);
    document.body.appendChild(el);

    const invalidate = vi.fn();
    const panStarts = vi.fn();
    const handle = attach(el, {
      projector: {
        projectPoint: (x, y) => ({ x, y }),
        projectDelta: (x1, y1, x2, y2) => ({ dx: x2 - x1, dy: y2 - y1 }),
        invalidate,
      },
      sensors: [pointerSensor()],
      plugins: [viewportMetricsPlugin(), inputGuardsPlugin()],
      gestures: pan({ axis: 'both', slopPx: 4, onStart: panStarts }),
    });

    // W108: Pointerdown starting inside nested <input> yields cleanly (never starts parent pan)
    input.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 10 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, buttons: 1, timeStamp: 20 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, buttons: 0, timeStamp: 30 }));
    expect(panStarts).not.toHaveBeenCalled();

    // Detached IME target auto-resets composing so surface never permanently deadlocks
    const tempInput = document.createElement('input');
    document.body.appendChild(tempInput);
    tempInput.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    tempInput.remove();
    el.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 100 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 25, clientY: 0, buttons: 1, timeStamp: 116 }));
    expect(panStarts).toHaveBeenCalledTimes(1);

    // W113: window resize while drag is active defers projector.invalidate() until drag finishes / scrollend
    invalidate.mockClear();
    window.dispatchEvent(new Event('resize'));
    expect(invalidate).not.toHaveBeenCalled();
    document.dispatchEvent(pe('pointerup', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 25, clientY: 0, buttons: 0, timeStamp: 132 }));
    expect(invalidate).toHaveBeenCalledTimes(1);

    handle.dispose();
    el.remove();
  });

  it('rafSchedulePlugin binds requestAnimationFrame/cancelAnimationFrame to owner window', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    let boundToWindow = false;
    const origRaf = window.requestAnimationFrame;
    const origCaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = function (this: unknown, cb: FrameRequestCallback) {
      boundToWindow = Object.is(this, window);
      cb(16);
      return 42;
    };
    window.cancelAnimationFrame = vi.fn();

    const moves: number[] = [];
    const handle = attach(el, {
      sensors: [pointerSensor()],
      plugins: [rafSchedulePlugin()],
      gestures: pan({ axis: 'both', slopPx: 0, onChange: (p) => moves.push(p.deltaX) }),
    });

    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 10 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 10, clientY: 0, buttons: 1, timeStamp: 20 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 25, clientY: 0, buttons: 1, timeStamp: 30 }));
    expect(boundToWindow).toBe(true);
    expect(moves.length).toBeGreaterThan(0);

    handle.dispose();
    window.requestAnimationFrame = origRaf;
    window.cancelAnimationFrame = origCaf;
    el.remove();
  });

  it('selection.ts: selectionArbiterPlugin yields on active selection / selectionchange and respects handleSelector (W108/W110/T71)', () => {
    const el = document.createElement('div');
    const handleEl = document.createElement('div');
    handleEl.className = 'drag-handle';
    el.appendChild(handleEl);
    document.body.appendChild(el);

    const mockRange = {
      getClientRects: () => [{ left: 50, top: 50, right: 150, bottom: 70 }],
      getBoundingClientRect: () => ({ left: 50, top: 50, right: 150, bottom: 70 }),
    };
    const origGetSel = document.getSelection.bind(document);
    vi.spyOn(document, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => mockRange,
      removeAllRanges: vi.fn(),
    } as unknown as Selection);

    // Hit inside active selection or within 44px touch handle zone returns true
    expect(isPointInOrNearActiveSelection(document, 100, 60)).toBe(true);
    expect(isPointInOrNearActiveSelection(document, 20, 60, { handleZonePx: 44 })).toBe(true);
    expect(isPointInOrNearActiveSelection(document, 300, 300, { handleZonePx: 44 })).toBe(false);

    const starts: string[] = [];
    const handle = attach(el, {
      sensors: [pointerSensor()],
      plugins: [selectionArbiterPlugin({ handleSelector: '.drag-handle' })],
      gestures: pan({ axis: 'both', slopPx: 4, onStart: () => starts.push('pan') }),
    });

    // Pointer inside active selection yields completely
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 100, clientY: 60, buttons: 1, timeStamp: 10 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 160, clientY: 60, buttons: 1, timeStamp: 26 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 160, clientY: 60, buttons: 0, timeStamp: 42 }));
    expect(starts).toEqual([]);

    // Pointer on explicit .drag-handle outside selection proceeds normally
    handleEl.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'touch', isPrimary: true, clientX: 300, clientY: 300, buttons: 1, timeStamp: 60 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'touch', isPrimary: true, clientX: 350, clientY: 300, buttons: 1, timeStamp: 76 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 2, pointerType: 'touch', isPrimary: true, clientX: 350, clientY: 300, buttons: 0, timeStamp: 92 }));
    expect(starts).toEqual(['pan']);

    handle.dispose();
    vi.restoreAllMocks();
    expect(origGetSel).toBeDefined();
    el.remove();
  });

  it('viewport-stabilizer.ts: compensates mid-gesture visualViewport shift with suppressVelocity, removes signal listener on dispose, & provides focus/dismiss helpers', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    // Mock pinch-zoom-safe visualViewport
    const vv = Object.assign(new EventTarget(), {
      width: 390,
      height: 844,
      offsetLeft: 0,
      offsetTop: 0,
      scale: 1,
    });
    const origVV = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });

    const snapshots: number[] = [];
    const ac = new AbortController();
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');
    const stab = createViewportKeyboardStabilizer(window, {
      onChange: (st) => snapshots.push(st.keyboardHeight),
      signal: ac.signal,
    });

    // Keyboard opens -> height shrinks by 300px while scale === 1
    vv.height = 544;
    vv.offsetTop = 100;
    vv.dispatchEvent(new Event('resize'));
    expect(stab.state.isKeyboardOpen).toBe(true);
    expect(stab.state.keyboardHeight).toBe(300);
    expect(snapshots.at(-1)).toBe(300);

    // Pinch-zoom (scale > 1.01) MUST NOT falsely report keyboard open
    vv.height = 422;
    vv.scale = 2;
    vv.dispatchEvent(new Event('resize'));
    expect(stab.state.keyboardHeight).toBe(300); // unchanged during pinch zoom!
    stab.dispose();
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));

    // Plugin shifts coordinates & sets suppressVelocity when viewport shifts mid-drag
    vv.height = 844;
    vv.offsetTop = 0;
    vv.scale = 1;
    const frames: DirectContactFrame[] = [];
    const handle = attach(el, {
      sensors: [pointerSensor()],
      plugins: [viewportStabilizerPlugin()],
      gestures: pan({ axis: 'both', slopPx: 0 }),
      onFrame: (f) => {
        if (f.kind === 'direct') frames.push(f);
      },
    });

    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 100, clientY: 200, buttons: 1, timeStamp: 10 }));
    // Mid-drag viewport jump (offsetTop shifts +80)
    vv.offsetTop = 80;
    vv.dispatchEvent(new Event('scroll'));
    document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 100, clientY: 120, buttons: 1, timeStamp: 26 }));
    const shifted = frames.at(-1);
    expect(shifted?.suppressVelocity).toBe(true);
    expect(shifted?.changed[0]?.y).toBeCloseTo(200, 1);

    // focusInputSynchronously & dismissKeyboardWithoutJump
    const textInput = document.createElement('input');
    textInput.type = 'text';
    document.body.appendChild(textInput);
    const focusSpy = vi.spyOn(textInput, 'focus');
    const blurSpy = vi.spyOn(textInput, 'blur');
    focusInputSynchronously(textInput);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    Object.defineProperty(document, 'activeElement', { value: textInput, configurable: true });
    expect(dismissKeyboardWithoutJump(document)).toBe(true);
    expect(blurSpy).toHaveBeenCalled();

    handle.dispose();
    textInput.remove();
    el.remove();
    if (origVV) Object.defineProperty(window, 'visualViewport', origVV);
    else delete (window as { visualViewport?: unknown }).visualViewport;
  });

  it('content-rect.ts: letterboxed object-fit contain/cover/fill projection, clamping, and zero hot-path reflows (T82)', () => {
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
    // Invalidate + hot-path projectPoint NEVER triggers layout reflow; sync() refreshes cache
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

    // Untrusted event is ignored (W117)
    const untrusted = pe('pointermove', { clientX: 5, clientY: 5 });
    expect(bridge.update(untrusted, '#000', 0)).toBe(false);
    expect(updateTrail).not.toHaveBeenCalled();

    // Trusted event clamps diameter <= 0 up to >= 1
    const trusted = pe('pointermove', { clientX: 5, clientY: 5 });
    Object.defineProperty(trusted, 'isTrusted', { value: true });
    expect(bridge.update(trusted, '#000', 0)).toBe(true);
    expect(updateTrail).toHaveBeenCalledWith(trusted, { color: '#000', diameter: 1 });

    // CB-13: Transient updateInkTrailStartPoint throw returns false for that frame WITHOUT permanently killing bridge.isActive
    updateTrail.mockImplementationOnce(() => {
      throw new Error('InvalidStateError');
    });
    expect(bridge.update(trusted, 'invalid-var', 2)).toBe(false);
    expect(bridge.isActive).toBe(true);
    expect(bridge.update(trusted, '#000', 2)).toBe(true);

    bridge.dispose();
    expect(bridge.isActive).toBe(false);

    // Async dispose race: disposing while requestPresenter() is in flight MUST NOT resurrect presenter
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
});
