// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IndirectManipulationFrame, InputFrame } from '@gestures/core';
import { getElementState } from '../src/sensor-state.js';
import { forceTouchSensor } from '../src/sensors/force-touch.js';
import { pointerLockSensor, requestSmartPointerLock } from '../src/sensors/pointer-lock.js';
import { trackpadSensor } from '../src/sensors/trackpad.js';
import { webkitGestureSensor } from '../src/sensors/webkit-gesture.js';

const origGestureEventDesc = Object.getOwnPropertyDescriptor(window, 'GestureEvent');
const origPointerLockDesc = Object.getOwnPropertyDescriptor(document, 'pointerLockElement');

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (origGestureEventDesc) Object.defineProperty(window, 'GestureEvent', origGestureEventDesc);
  else delete (window as unknown as Record<string, unknown>)['GestureEvent'];
  if (origPointerLockDesc) Object.defineProperty(document, 'pointerLockElement', origPointerLockDesc);
  else delete (document as unknown as Record<string, unknown>)['pointerLockElement'];
});

function makeWheel(init: WheelEventInit): WheelEvent {
  const ev = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
  if (init.ctrlKey !== undefined && ev.ctrlKey !== init.ctrlKey) {
    Object.defineProperty(ev, 'ctrlKey', { value: init.ctrlKey, configurable: true });
  }
  return ev;
}

describe('Trackpad, WebKit Gesture, Force Touch & Pointer Lock Sensors', () => {
  it('reads deltaMode BEFORE deltaX/Y, sync Tick-#1 preventDefault, smooth vs discrete pinch, and native momentum', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    const frames: IndirectManipulationFrame[] = [];
    const readOrder: string[] = [];

    getElementState(el).shouldInterceptWheel = (f) => (f.modality === 'pinch' || Math.abs(f.deltaX) > Math.abs(f.deltaY) ? 'intercept' : 'passthrough');

    trackpadSensor({ idleTimeoutMs: 50 }).connect(el, (f) => {
      if (f.kind === 'indirect') frames.push(f);
    }, ac.signal);

    // Firefox deltaMode lazy-mutation guard: deltaMode must be accessed before deltaX / deltaY
    const wEv = makeWheel({ deltaX: 0, deltaY: 0, deltaMode: 0 });
    Object.defineProperties(wEv, {
      deltaMode: { get: () => { readOrder.push('deltaMode'); return 0; } },
      deltaX: { get: () => { readOrder.push('deltaX'); return -25; } },
      deltaY: { get: () => { readOrder.push('deltaY'); return 2; } },
    });
    el.dispatchEvent(wEv);
    expect(readOrder[0]).toBe('deltaMode');
    expect(wEv.defaultPrevented).toBe(true); // Sync Tick-#1 interception!
    expect(frames[0]?.modality).toBe('scroll');

    // Smooth trackpad ctrl+wheel pinch must close the preceding scroll session before starting pinch
    const pinchEv = makeWheel({ ctrlKey: true, deltaY: -20, deltaMode: 0 });
    el.dispatchEvent(pinchEv);
    expect(pinchEv.defaultPrevented).toBe(true);
    const prevEnd = frames.at(-2);
    expect(prevEnd?.modality).toBe('scroll');
    expect(prevEnd?.phase).toBe('end');
    const pf = frames.at(-1);
    expect(pf?.modality).toBe('pinch');
    expect(pf?.phase).toBe('start');
    if (pf?.modality === 'pinch') {
      expect(pf.isDiscrete).toBe(false);
      expect(pf.deltaScale).toBeCloseTo(Math.exp(20 / 100), 5);
    }

    // Discrete mouse wheel zoom (DOM_DELTA_LINE = 1) -> exact 1.12 step
    const discEv = makeWheel({ ctrlKey: true, deltaY: -3, deltaMode: 1 });
    el.dispatchEvent(discEv);
    const df = frames.at(-1);
    expect(df?.modality).toBe('pinch');
    if (df?.modality === 'pinch') {
      expect(df.isDiscrete).toBe(true);
      expect(df.deltaScale).toBeCloseTo(1.12, 5);
    }

    // Native Chrome 151+ WheelEvent.momentum classification (supports both string enum and boolean forms)
    const momEv = makeWheel({ deltaX: -10, deltaY: 0, deltaMode: 0 });
    Object.defineProperty(momEv, 'momentum', { value: 'update' });
    el.dispatchEvent(momEv);
    expect(frames.at(-2)?.modality).toBe('pinch');
    expect(frames.at(-2)?.phase).toBe('end');
    const mf = frames.at(-1);
    expect(mf?.modality === 'scroll' && mf.isMomentum).toBe(true);

    // Boolean false momentum (Chromium) must not be misclassified as momentum; boolean true must be momentum
    const nonMomBool = makeWheel({ deltaX: -12, deltaY: 0, deltaMode: 0 });
    Object.defineProperty(nonMomBool, 'momentum', { value: false });
    el.dispatchEvent(nonMomBool);
    const fNonMom = frames.at(-1);
    expect(fNonMom?.modality === 'scroll' && fNonMom.isMomentum).toBe(false);

    const momBool = makeWheel({ deltaX: -8, deltaY: 0, deltaMode: 0 });
    Object.defineProperty(momBool, 'momentum', { value: true });
    el.dispatchEvent(momBool);
    const fMom = frames.at(-1);
    expect(fMom?.modality === 'scroll' && fMom.isMomentum).toBe(true);

    ac.abort();
    el.remove();
  });

  it('WebKitGestureSensor checks GestureEvent in window, suppresses paired wheel double-zoom, and respects touch exclusion', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    const frames: InputFrame[] = [];

    // Mock Safari GestureEvent constructor on window
    const win = window as unknown as Record<string, unknown>;
    const prevGesture = win['GestureEvent'];
    win['GestureEvent'] = function GestureEvent() {};

    webkitGestureSensor().connect(el, (f) => frames.push(f), ac.signal);
    trackpadSensor().connect(el, (f) => frames.push(f), ac.signal);

    // gesturestart sets safariGestureActive latch
    const gs = new Event('gesturestart', { bubbles: true, cancelable: true });
    Object.assign(gs, { scale: 1, rotation: 0, clientX: 50, clientY: 60 });
    el.dispatchEvent(gs);
    expect(getElementState(el).safariGestureActive).toBe(true);

    // Paired Safari wheel(ctrlKey) must be suppressed -> zero double-zoom
    const beforeLen = frames.length;
    el.dispatchEvent(makeWheel({ ctrlKey: true, deltaY: -15 }));
    expect(frames.length).toBe(beforeLen);

    // gesturechange emits scale + CW radians rotation
    const gc = new Event('gesturechange', { bubbles: true, cancelable: true });
    Object.assign(gc, { scale: 1.5, rotation: 90, clientX: 50, clientY: 60 });
    el.dispatchEvent(gc);
    const last = frames.at(-1);
    expect(last?.kind === 'indirect' && last.modality === 'pinch' && last.deltaRotationRad).toBeCloseTo(Math.PI / 2, 5);

    // gestureend clears latch
    el.dispatchEvent(Object.assign(new Event('gestureend', { bubbles: true, cancelable: true }), { scale: 1.5, rotation: 90, clientX: 50, clientY: 60 }));
    expect(getElementState(el).safariGestureActive).toBe(false);

    // Touch exclusion: while activeTouchCount > 0, Safari GestureEvent is ignored
    getElementState(el).activeTouchCount = 2;
    const lenBeforeTouch = frames.length;
    el.dispatchEvent(Object.assign(new Event('gesturestart', { bubbles: true, cancelable: true }), { scale: 1, rotation: 0, clientX: 50, clientY: 60 }));
    expect(frames.length).toBe(lenBeforeTouch);

    ac.abort();
    if (prevGesture === undefined) delete win['GestureEvent'];
    else win['GestureEvent'] = prevGesture;
    el.remove();
  });

  it('ForceTouchSensor prevents Look Up and ignores MouseForceUp zero-spike while buttons & 1 is held', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    const frames: IndirectManipulationFrame[] = [];

    forceTouchSensor().connect(el, (f) => {
      if (f.kind === 'indirect') frames.push(f);
    }, ac.signal);

    const willBegin = new Event('webkitmouseforcewillbegin', { bubbles: true, cancelable: true });
    el.dispatchEvent(willBegin);
    expect(willBegin.defaultPrevented).toBe(true);

    // Force down to stage 2
    el.dispatchEvent(Object.assign(new Event('webkitmouseforcechanged', { bubbles: true }), { webkitForce: 2.2, buttons: 1, clientX: 10, clientY: 10 }));
    const fForce = frames.at(-1);
    expect(fForce?.modality === 'force' && fForce.stage).toBe(2);

    // webkitmouseforceup with webkitForce === 0 while buttons & 1 is STILL pressed -> ignored
    const countBefore = frames.length;
    el.dispatchEvent(Object.assign(new Event('webkitmouseforceup', { bubbles: true }), { webkitForce: 0, buttons: 1, clientX: 10, clientY: 10 }));
    expect(frames.length).toBe(countBefore);

    ac.abort();
    el.remove();
  });

  it('PointerLockSensor falls back on NotSupportedError for unadjustedMovement and clamps first-50ms warp spikes >300px', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    const frames: IndirectManipulationFrame[] = [];

    // Fallback test: first call with unadjustedMovement throws NotSupportedError -> retries plain
    const reqMock = vi.fn((opts?: { unadjustedMovement?: boolean }) => {
      if (opts?.unadjustedMovement) return Promise.reject(Object.assign(new Error('unsupported'), { name: 'NotSupportedError' }));
      return Promise.resolve();
    });
    (el as unknown as { requestPointerLock: typeof reqMock }).requestPointerLock = reqMock;
    await requestSmartPointerLock(el);
    expect(reqMock).toHaveBeenCalledTimes(2);

    // Warp spike guard test
    pointerLockSensor().connect(el, (f) => {
      if (f.kind === 'indirect') frames.push(f);
    }, ac.signal);

    Object.defineProperty(document, 'pointerLockElement', { value: el, configurable: true });
    document.dispatchEvent(new Event('pointerlockchange'));

    // Huge 900px warp within 50ms of lock -> dropped
    const warp = new MouseEvent('pointermove', { bubbles: true });
    Object.defineProperties(warp, { movementX: { value: 900 }, movementY: { value: 0 } });
    document.dispatchEvent(warp);
    expect(frames).toHaveLength(0);

    // Normal 12px relative movement -> emitted
    const normal = new MouseEvent('pointermove', { bubbles: true });
    Object.defineProperties(normal, { movementX: { value: 12 }, movementY: { value: -4 } });
    document.dispatchEvent(normal);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.modality === 'delta' && frames[0].deltaX).toBe(12);

    Object.defineProperty(document, 'pointerLockElement', { value: null, configurable: true });
    document.dispatchEvent(new Event('pointerlockchange'));
    ac.abort();
    el.remove();
  });
});
