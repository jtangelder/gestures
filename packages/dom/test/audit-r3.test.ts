// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { CoordinateProjector, GestureSnapshot, IndirectManipulationFrame, InputFrame } from '@gestures/core';
import { pan, swipe, tap } from '@gestures/recognizers';
import { attach } from '../src/attach.js';
import { getDocumentCoordinator } from '../src/coordinator.js';
import { getDocumentDispatcher } from '../src/dispatcher.js';
import { coordinatorPlugin } from '../src/plugins/coordinator-plugin.js';
import { inputGuardsPlugin } from '../src/plugins/input-guards.js';
import { rafSchedulePlugin } from '../src/plugins/raf-schedule.js';
import { surfacePolicyPlugin } from '../src/plugins/surface-policy.js';
import { viewportMetricsPlugin } from '../src/plugins/viewport-metrics.js';
import { acquireKeyModifiers, getElementState } from '../src/sensor-state.js';
import { a11ySensor } from '../src/sensors/a11y.js';
import { forceTouchSensor } from '../src/sensors/force-touch.js';
import { pointerLockSensor } from '../src/sensors/pointer-lock.js';
import { pointerSensor } from '../src/sensors/pointer.js';
import { trackpadSensor } from '../src/sensors/trackpad.js';
import { webkitGestureSensor } from '../src/sensors/webkit-gesture.js';

function makeWheel(init: WheelEventInit & { timeStamp?: number }): WheelEvent {
  const { timeStamp, ...rest } = init;
  const ev = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...rest });
  if (init.ctrlKey !== undefined && ev.ctrlKey !== init.ctrlKey) {
    Object.defineProperty(ev, 'ctrlKey', { value: init.ctrlKey, configurable: true });
  }
  if (timeStamp !== undefined) {
    Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
  }
  return ev;
}

function makePointer(
  type: string,
  init: PointerEventInit & { timeStamp?: number; isTrusted?: boolean },
): PointerEvent {
  const { timeStamp, isTrusted, ...rest } = init;
  const ev = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true,
    buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
    button: 0,
    ...rest,
  });
  if (timeStamp !== undefined) Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
  if (isTrusted !== undefined) Object.defineProperty(ev, 'isTrusted', { value: isTrusted, configurable: true });
  return ev;
}

describe('Round 3 DOM sensor & plugin regressions', () => {
  it('trackpadSensor skips zero-delta Tick #0, marks Safari suppressed wheel claimed, latches preventDefault across scroll ticks, classifies 40px Ctrl+wheel, skips Ctrl+horizontal wheel, and resets momentum on orthogonal turn', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    // #25: zero-delta non-ctrl wheel must NOT latch scrollIntercepted=false
    const hChild = attach(child, {
      gestures: pan({ axis: 'x', slopPx: 0 }),
      sensors: [trackpadSensor({ idleTimeoutMs: 500 })],
    });
    const zeroEv = makeWheel({ deltaX: 0, deltaY: 0, deltaMode: 0, timeStamp: 10 });
    child.dispatchEvent(zeroEv);
    expect(zeroEv.defaultPrevented).toBe(false);
    const realEv = makeWheel({ deltaX: 25, deltaY: 0, deltaMode: 0, timeStamp: 20 });
    child.dispatchEvent(realEv);
    expect(realEv.defaultPrevented).toBe(true);
    hChild.dispose();

    // #26: Safari paired wheel(ctrlKey) suppression must mark claimedIndirect so ancestor does not double-consume
    const parentFrames: InputFrame[] = [];
    const ac = new AbortController();
    trackpadSensor({ idleTimeoutMs: 500 }).connect(child, () => {}, ac.signal);
    trackpadSensor({ idleTimeoutMs: 500 }).connect(parent, (f) => parentFrames.push(f), ac.signal);
    getElementState(child).safariGestureActive = true;
    const safariWheel = makeWheel({ ctrlKey: true, deltaY: -10, deltaMode: 0, timeStamp: 30 });
    child.dispatchEvent(safariWheel);
    expect(safariWheel.defaultPrevented).toBe(true);
    expect(parentFrames).toHaveLength(0);
    getElementState(child).safariGestureActive = false;
    ac.abort();

    // #27: Once scrollIntercepted is latched true on Tick #1, subsequent scroll ticks keep preventDefault() and claimedIndirect even if shouldInterceptWheel returns passthrough
    const ac2 = new AbortController();
    const pFrames: InputFrame[] = [];
    let tick = 0;
    getElementState(child).shouldInterceptWheel = () => (tick++ === 0 ? 'intercept' : 'passthrough');
    trackpadSensor({ idleTimeoutMs: 500 }).connect(child, () => {}, ac2.signal);
    trackpadSensor({ idleTimeoutMs: 500 }).connect(parent, (f) => pFrames.push(f), ac2.signal);
    const t1 = makeWheel({ deltaX: 20, deltaY: 0, timeStamp: 100 });
    child.dispatchEvent(t1);
    const t2 = makeWheel({ deltaX: 2, deltaY: 0, timeStamp: 110 });
    child.dispatchEvent(t2);
    expect(t1.defaultPrevented).toBe(true);
    expect(t2.defaultPrevented).toBe(true);
    expect(pFrames).toHaveLength(0);
    getElementState(child).shouldInterceptWheel = null;
    ac2.abort();

    // #38a, #38b, #38c: 40px Ctrl+wheel discrete, Ctrl+horizontal ignored, orthogonal axis turn resets momentum
    const ac3 = new AbortController();
    const f3: IndirectManipulationFrame[] = [];
    getElementState(child).shouldInterceptWheel = () => 'intercept';
    trackpadSensor({ idleTimeoutMs: 500 }).connect(
      child,
      (f) => {
        if (f.kind === 'indirect') f3.push(f);
      },
      ac3.signal,
    );
    // Physical Control held + 40px notch -> discrete
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true }));
    child.dispatchEvent(makeWheel({ ctrlKey: true, deltaY: -40, deltaMode: 0, timeStamp: 200 }));
    const discPinch = f3.at(-1);
    expect(discPinch?.modality === 'pinch' && discPinch.isDiscrete).toBe(true);
    // Ctrl + horizontal wheel (deltaY === 0) -> ignored
    const lenBeforeHoriz = f3.length;
    child.dispatchEvent(makeWheel({ ctrlKey: true, deltaX: 30, deltaY: 0, deltaMode: 0, timeStamp: 210 }));
    expect(f3).toHaveLength(lenBeforeHoriz);
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control', ctrlKey: false }));

    // Orthogonal turn during decelerating scroll must reset momentum
    child.dispatchEvent(makeWheel({ deltaX: 0, deltaY: 40, deltaMode: 0, timeStamp: 300 }));
    child.dispatchEvent(makeWheel({ deltaX: 0, deltaY: 30, deltaMode: 0, timeStamp: 310 }));
    child.dispatchEvent(makeWheel({ deltaX: 0, deltaY: 20, deltaMode: 0, timeStamp: 320 }));
    child.dispatchEvent(makeWheel({ deltaX: 0, deltaY: 12, deltaMode: 0, timeStamp: 330 }));
    const decelFrame = f3.at(-1);
    expect(decelFrame?.modality === 'scroll' && decelFrame.isMomentum).toBe(true);
    // Sudden orthogonal horizontal scroll (smaller magnitude 8 <= 12) must reset lethargyMomentum to false
    child.dispatchEvent(makeWheel({ deltaX: 8, deltaY: 0, deltaMode: 0, timeStamp: 340 }));
    const orthoFrame = f3.at(-1);
    expect(orthoFrame?.modality === 'scroll' && orthoFrame.isMomentum).toBe(false);

    getElementState(child).shouldInterceptWheel = null;
    ac3.abort();
    parent.remove();
  });

  it('pointerSensor cancels active contacts on silent cross-document adoption, webkitGestureSensor guards active trusted gesturestart & NaN/0 scale, and acquireKeyModifiers handles dual Shift keys', () => {
    // #28: silent cross-document adoption cancels in-flight contacts cleanly instead of stranding session
    const el = document.createElement('div');
    document.body.appendChild(el);
    const frames: InputFrame[] = [];
    const ac = new AbortController();
    pointerSensor().connect(el, (f) => frames.push(f), ac.signal);
    el.dispatchEvent(makePointer('pointerdown', { pointerId: 1, clientX: 10, clientY: 10, timeStamp: 10 }));
    const otherDoc = document.implementation.createHTMLDocument('other');
    otherDoc.body.appendChild(otherDoc.adoptNode(el));
    el.dispatchEvent(makePointer('pointerdown', { pointerId: 2, clientX: 20, clientY: 20, timeStamp: 20 }));
    expect(frames.some((f) => f.kind === 'direct' && f.phase === 'cancel' && f.cancelReason === 'environment-change')).toBe(
      true,
    );
    ac.abort();

    // #29 & #39: webkitGestureSensor guards untrusted gesturestart during active trusted session and preserves prevScale on <=0/NaN
    const wEl = document.createElement('div');
    document.body.appendChild(wEl);
    const win = window as unknown as Record<string, unknown>;
    const prevG = win['GestureEvent'];
    win['GestureEvent'] = function GestureEvent() {};
    const wFrames: IndirectManipulationFrame[] = [];
    const wAc = new AbortController();
    webkitGestureSensor().connect(
      wEl,
      (f) => {
        if (f.kind === 'indirect') wFrames.push(f);
      },
      wAc.signal,
    );
    const gs1 = Object.assign(new Event('gesturestart', { bubbles: true, cancelable: true }), {
      scale: 1,
      rotation: 0,
      clientX: 10,
      clientY: 10,
    });
    Object.defineProperty(gs1, 'isTrusted', { value: true });
    wEl.dispatchEvent(gs1);
    const gc1 = Object.assign(new Event('gesturechange', { bubbles: true, cancelable: true }), {
      scale: 2,
      rotation: 30,
      clientX: 10,
      clientY: 10,
    });
    Object.defineProperty(gc1, 'isTrusted', { value: true });
    wEl.dispatchEvent(gc1);
    // Untrusted gesturestart during active trusted session must be ignored
    const bogusStart = Object.assign(new Event('gesturestart', { bubbles: true, cancelable: true }), {
      scale: 1,
      rotation: 0,
      clientX: 10,
      clientY: 10,
    });
    Object.defineProperty(bogusStart, 'isTrusted', { value: false });
    const countBeforeBogus = wFrames.length;
    wEl.dispatchEvent(bogusStart);
    expect(wFrames).toHaveLength(countBeforeBogus);
    // Zero/NaN scale on mid-stream gesturechange must preserve prevScale (deltaScale === 1), not snap to 1
    const badScale = Object.assign(new Event('gesturechange', { bubbles: true, cancelable: true }), {
      scale: 0,
      rotation: Number.NaN,
      clientX: 10,
      clientY: 10,
    });
    Object.defineProperty(badScale, 'isTrusted', { value: true });
    wEl.dispatchEvent(badScale);
    const afterBad = wFrames.at(-1);
    expect(afterBad?.modality === 'pinch' && afterBad.scale).toBe(2);
    expect(afterBad?.modality === 'pinch' && afterBad.deltaScale).toBe(1);
    expect(afterBad?.modality === 'pinch' && afterBad.deltaRotationRad).toBe(0);
    // Trusted overlapping gesturestart must cancel previous session before starting new one
    const gs2 = Object.assign(new Event('gesturestart', { bubbles: true, cancelable: true }), {
      scale: 1,
      rotation: 0,
      clientX: 15,
      clientY: 15,
    });
    Object.defineProperty(gs2, 'isTrusted', { value: true });
    wEl.dispatchEvent(gs2);
    expect(wFrames.at(-2)?.phase).toBe('cancel');
    expect(wFrames.at(-1)?.phase).toBe('start');
    wAc.abort();
    if (prevG === undefined) delete win['GestureEvent'];
    else win['GestureEvent'] = prevG;
    wEl.remove();

    // #37: acquireKeyModifiers preserves Shift when releasing Left Shift while Right Shift stays held, and tracks AltGraph
    const [readMask, releaseMask] = acquireKeyModifiers(document);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', shiftKey: true }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', shiftKey: true }));
    expect(readMask() & 1).toBe(1);
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', shiftKey: false }));
    expect(readMask() & 1).toBe(0);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'AltGraph', altKey: true }));
    expect(readMask() & 4).toBe(4);
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'AltGraph', altKey: false }));
    expect(readMask() & 4).toBe(0);
    releaseMask();
  });

  it('a11ySensor recovers detached IME composition, skips repeat Enter/Space tap, maps ArrowLeft/Right on vertical slider, and ignores nested button virtual pointerups', () => {
    const slider = document.createElement('div');
    slider.setAttribute('role', 'slider');
    slider.setAttribute('aria-orientation', 'vertical');
    const nestedBtn = document.createElement('button');
    slider.appendChild(nestedBtn);
    const imeInput = document.createElement('input');
    slider.appendChild(imeInput);
    document.body.appendChild(slider);

    const frames: InputFrame[] = [];
    const ac = new AbortController();
    a11ySensor({ stepPx: 10 }).connect(slider, (f) => frames.push(f), ac.signal);

    // #30: detached composition target must auto-recover composing latch
    imeInput.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    imeInput.remove();
    slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    expect(frames.length).toBe(1);

    // #36a: repeat Enter/Space must not fire repeated semantic tap
    const lenBeforeRep = frames.length;
    slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }));
    slider.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', repeat: true, bubbles: true, cancelable: true }));
    expect(frames.length).toBe(lenBeforeRep);

    // #36b: ArrowRight/ArrowLeft on vertical slider move along Y (-step / +step matching ArrowUp/ArrowDown)
    slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    const rightFrame = frames.at(-1);
    expect(rightFrame?.kind === 'semantic' && rightFrame.action === 'nudge' && rightFrame.deltaX).toBe(0);
    expect(rightFrame?.kind === 'semantic' && rightFrame.action === 'nudge' && rightFrame.deltaY).toBe(-10);

    slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    const leftFrame = frames.at(-1);
    expect(leftFrame?.kind === 'semantic' && leftFrame.action === 'nudge' && leftFrame.deltaX).toBe(0);
    expect(leftFrame?.kind === 'semantic' && leftFrame.action === 'nudge' && leftFrame.deltaY).toBe(10);

    // #36c: virtual pointerup on nested <button> without click must NOT swallow subsequent orphan AT click on container
    const vDown = makePointer('pointerdown', { pointerId: -1, pointerType: '', timeStamp: 100, isTrusted: true });
    nestedBtn.dispatchEvent(vDown);
    const vUp = makePointer('pointerup', { pointerId: -1, pointerType: '', timeStamp: 110, isTrusted: true });
    nestedBtn.dispatchEvent(vUp);
    const atClick = new MouseEvent('click', { bubbles: true, detail: 0 });
    Object.defineProperty(atClick, 'timeStamp', { value: 120 });
    Object.defineProperty(atClick, 'isTrusted', { value: true });
    const beforeAt = frames.length;
    slider.dispatchEvent(atClick);
    expect(frames.length).toBe(beforeAt + 1);
    expect(frames.at(-1)?.kind === 'semantic' && frames.at(-1)?.action).toBe('tap');

    ac.abort();
    slider.remove();
  });

  it('forceTouchSensor uses capture release, ignores non-mouse/auxiliary release, preserves cancel coords; pointerLockSensor uses capture move and checks lock on pointerlockerror; dispatcher skips deactivated listeners', () => {
    // #31a & #31b: forceTouchSensor
    const el = document.createElement('div');
    const child = document.createElement('div');
    el.appendChild(child);
    document.body.appendChild(el);
    // Child stops propagation on pointerup/pointercancel
    const thirdPartyHalt = Event.prototype.stopPropagation;
    child.addEventListener('pointerup', (e) => thirdPartyHalt.call(e));
    child.addEventListener('pointercancel', (e) => thirdPartyHalt.call(e));

    const fFrames: IndirectManipulationFrame[] = [];
    const ac = new AbortController();
    forceTouchSensor().connect(
      el,
      (f) => {
        if (f.kind === 'indirect') fFrames.push(f);
      },
      ac.signal,
    );
    el.dispatchEvent(
      Object.assign(new Event('webkitmouseforcechanged', { bubbles: true }), {
        webkitForce: 1.5,
        buttons: 1,
        clientX: 123,
        clientY: 456,
      }),
    );
    // Touch pointerup must NOT end mouse force touch
    window.dispatchEvent(makePointer('pointerup', { pointerType: 'touch', button: 0, buttons: 0 }));
    expect(fFrames.some((f) => f.phase === 'end')).toBe(false);
    // Auxiliary button mouseup while primary (buttons & 1) is still held must NOT end force touch
    window.dispatchEvent(makePointer('pointerup', { pointerType: 'mouse', button: 2, buttons: 1 }));
    expect(fFrames.some((f) => f.phase === 'end')).toBe(false);
    // pointercancel with zeroed (0,0) coordinates (stopped by child) must cancel via capture AND preserve (123, 456)
    child.dispatchEvent(makePointer('pointercancel', { pointerType: 'mouse', clientX: 0, clientY: 0 }));
    const cancelFrame = fFrames.at(-1);
    expect(cancelFrame?.phase).toBe('cancel');
    expect(cancelFrame?.x).toBe(123);
    expect(cancelFrame?.y).toBe(456);
    ac.abort();

    // #40: pointerLockSensor capture-phase move & pointerlockerror while still locked
    const plFrames: IndirectManipulationFrame[] = [];
    const plAc = new AbortController();
    el.addEventListener('pointermove', (e) => thirdPartyHalt.call(e));
    pointerLockSensor().connect(
      el,
      (f) => {
        if (f.kind === 'indirect') plFrames.push(f);
      },
      plAc.signal,
    );
    Object.defineProperty(document, 'pointerLockElement', { value: el, configurable: true });
    document.dispatchEvent(new Event('pointerlockchange'));
    // Rejected duplicate requestPointerLock fires pointerlockerror while still locked -> must NOT cancel
    document.dispatchEvent(new Event('pointerlockerror'));
    // Child stops propagation of pointermove -> capture listener on document still receives delta!
    const mv = new MouseEvent('pointermove', { bubbles: true });
    Object.defineProperties(mv, { movementX: { value: 15 }, movementY: { value: -5 } });
    el.dispatchEvent(mv);
    expect(plFrames).toHaveLength(1);
    expect(plFrames[0]?.modality === 'delta' && plFrames[0].deltaX).toBe(15);
    Object.defineProperty(document, 'pointerLockElement', { value: null, configurable: true });
    document.dispatchEvent(new Event('pointerlockchange'));
    plAc.abort();

    // #44: DocumentDispatcher skips listeners deactivated mid-dispatch
    const disp = getDocumentDispatcher(document);
    let secondCalled = false;
    const sub2 = () => {
      secondCalled = true;
    };
    const sub1 = () => {
      disp.setActive(sub2, false);
    };
    disp.setActive(sub1, true, child);
    disp.setActive(sub2, true, el);
    disp.broadcastCancel('window-blur', 100);
    expect(secondCalled).toBe(false);
    disp.setActive(sub1, false);
    disp.setActive(sub2, false);

    el.remove();
  });

  it('coordinatorPlugin isolates semantic/indirect emits from direct epoch and re-anchors same-ms boundary yields; surfacePolicyPlugin does not suppress click on denied swipe', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    // #32: semantic/indirect gesture on parent must NOT be denied by a held touch claimed by child
    let semanticTaps = 0;
    const hParent = attach(parent, {
      gestures: tap({ onRecognize: () => { semanticTaps++; } }),
      sensors: [pointerSensor(), a11ySensor()],
      plugins: [coordinatorPlugin()],
    });
    const hChild = attach(child, {
      gestures: pan({ slopPx: 0 }),
      sensors: [pointerSensor()],
      plugins: [coordinatorPlugin()],
    });
    child.dispatchEvent(makePointer('pointerdown', { pointerType: 'touch', clientX: 0, clientY: 0, timeStamp: 10 }));
    document.dispatchEvent(makePointer('pointermove', { pointerType: 'touch', clientX: 20, clientY: 0, timeStamp: 20 }));
    // Child now owns the touch epoch; trigger semantic keyboard tap on parent
    parent.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(semanticTaps).toBe(1);
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'touch', clientX: 20, clientY: 0, timeStamp: 30 }));
    hChild.dispose();
    hParent.dispose();

    // #33: same-timestamp pointerdown + yielding pointermove re-anchors without double-counting
    const parentPanDeltas: number[] = [];
    const hAnc = attach(parent, {
      gestures: pan({ axis: 'x', slopPx: 0, catchUpDistancePx: 0, onChange: (p) => parentPanDeltas.push(p.deltaX) }),
      sensors: [pointerSensor()],
      plugins: [coordinatorPlugin()],
    });
    const yieldingChild = {
      id: 'yield-child' as never,
      kind: 'yield-child',
      policy: {},
      reset() {},
      onCancel() {},
      onFrame(frame: InputFrame, ctx: { yieldBoundary(dx: number, dy: number, t?: number, trusted?: boolean): boolean }) {
        if (frame.kind === 'direct' && frame.phase === 'move') {
          const c = frame.active[0];
          if (c) ctx.yieldBoundary(c.x, c.y, frame.timeStamp, frame.isTrusted);
          return { state: 'failed' as const };
        }
        return { state: 'possible' as const };
      },
    };
    const hDesc = attach(child, {
      gestures: yieldingChild,
      sensors: [pointerSensor()],
      plugins: [coordinatorPlugin()],
    });
    child.dispatchEvent(makePointer('pointerdown', { pointerType: 'mouse', clientX: 0, clientY: 0, timeStamp: 100 }));
    // Move with IDENTICAL timestamp 100ms triggers boundary yield from child -> ancestor
    document.dispatchEvent(makePointer('pointermove', { pointerType: 'mouse', clientX: 30, clientY: 0, timeStamp: 100 }));
    // Total accumulated delta on ancestor should be 30 (from the semantic yield), NOT 60 (double-counted)!
    expect(parentPanDeltas.reduce((a, b) => a + b, 0)).toBe(30);
    // Subsequent move to x=45 should add only +15 (total 45)
    document.dispatchEvent(makePointer('pointermove', { pointerType: 'mouse', clientX: 45, clientY: 0, timeStamp: 110 }));
    expect(parentPanDeltas.reduce((a, b) => a + b, 0)).toBe(45);
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'mouse', clientX: 45, clientY: 0, timeStamp: 120 }));
    hDesc.dispose();
    hAnc.dispose();

    // #34: denied discrete swipe must NOT suppress trailing mouse click
    const hSwipe = attach(child, {
      gestures: swipe({ direction: 'right', minDistancePx: 10, minVelocityPxPerMs: 0.05 }),
      sensors: [pointerSensor()],
      plugins: [coordinatorPlugin(), surfacePolicyPlugin()],
    });
    // Pre-claim epoch from a different surface so hSwipe's discrete end is denied by coordinatorPlugin
    const coord = getDocumentCoordinator(document);
    const blockerId = 'blocker-surface' as ReturnType<typeof hSwipe.session.surfaceId.toString> as typeof hSwipe.session.surfaceId;
    const unsubBlocker = coord.registerSurface(parent, blockerId, {
      onDeny: () => {},
      onPreempt: () => {},
    });
    child.dispatchEvent(makePointer('pointerdown', { pointerType: 'mouse', clientX: 0, clientY: 0, timeStamp: 200 }));
    const activeEpoch = [...(getElementState(child).sessions ?? [])].length > 0;
    expect(activeEpoch).toBe(true);
    // Have parent claim ownership during the stroke via another attached pan
    const hWinner = attach(parent, {
      gestures: pan({ slopPx: 0 }),
      sensors: [pointerSensor()],
      plugins: [coordinatorPlugin()],
    });
    // Restart stroke cleanly with both attached
    document.dispatchEvent(makePointer('pointercancel', { pointerType: 'mouse', timeStamp: 205 }));
    child.dispatchEvent(makePointer('pointerdown', { pointerType: 'mouse', clientX: 0, clientY: 0, timeStamp: 300 }));
    document.dispatchEvent(makePointer('pointermove', { pointerType: 'mouse', clientX: 50, clientY: 0, timeStamp: 320 }));
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'mouse', clientX: 80, clientY: 0, timeStamp: 340 }));
    // Click on child should NOT be suppressed by hSwipe (whose swipe was denied by hWinner)
    let clickSawDefaultPrevented = false;
    const clickEv = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
    parent.addEventListener('click', (e) => {
      clickSawDefaultPrevented = e.defaultPrevented;
    });
    child.dispatchEvent(clickEv);
    // Note: hWinner itself is on parent without surfacePolicyPlugin, so only hSwipe could suppress click
    expect(clickSawDefaultPrevented).toBe(false);
    expect(clickEv.defaultPrevented).toBe(false);
    unsubBlocker();
    hWinner.dispose();
    hSwipe.dispose();
    parent.remove();
  });

  it('inputGuardsPlugin ignores non-modal dialog toggle and tracks same-tick showModal(); rafSchedulePlugin flushes onChange before onEmit(ended); viewportMetricsPlugin defers during mouse press and falls back without scrollend', () => {
    vi.useFakeTimers();
    const box = document.createElement('div');
    document.body.appendChild(box);

    // #35a: non-modal <dialog> toggle must NOT cancel active drag
    let cancelled = false;
    const hBox = attach(box, {
      gestures: pan({ slopPx: 0, onCancel: () => { cancelled = true; } }),
      sensors: [pointerSensor()],
      plugins: [inputGuardsPlugin()],
    });
    box.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 10 }));
    document.dispatchEvent(makePointer('pointermove', { clientX: 20, clientY: 0, timeStamp: 20 }));
    const nonModal = document.createElement('dialog');
    document.body.appendChild(nonModal);
    const toggleEv = Object.assign(new Event('toggle', { bubbles: false }), { newState: 'open' });
    nonModal.dispatchEvent(toggleEv);
    expect(cancelled).toBe(false);
    document.dispatchEvent(makePointer('pointerup', { clientX: 20, clientY: 0, timeStamp: 30 }));
    nonModal.remove();

    // #41: same-tick stacked modal B opened before toggle fires must block pointers inside earlier modal A
    const modalA = document.createElement('dialog');
    const modalB = document.createElement('dialog');
    const btnInA = document.createElement('div');
    modalA.appendChild(btnInA);
    document.body.appendChild(modalA);
    document.body.appendChild(modalB);
    modalA.matches = (sel: string) => sel === ':modal';
    modalB.matches = (sel: string) => sel === ':modal';
    // Register modalA via toggle first
    modalA.dispatchEvent(Object.assign(new Event('toggle'), { newState: 'open' }));
    // Now modalB opens synchronously (before its toggle event fires); stub querySelectorAll to return [modalA, modalB]
    const origQsa = document.querySelectorAll.bind(document);
    vi.spyOn(document, 'querySelectorAll').mockImplementation((sel: string) =>
      sel === 'dialog:modal' ? ([modalA, modalB] as unknown as NodeListOf<Element>) : origQsa(sel),
    );
    const blockedInA = getDocumentDispatcher(document).isBlocked(makePointer('pointerdown', {}), btnInA);
    expect(blockedInA).toBe(true);
    vi.restoreAllMocks();
    modalA.remove();
    modalB.remove();
    hBox.dispose();

    // #42: rafSchedulePlugin flushes queued onChange BEFORE onEmit receives 'ended'
    const events: string[] = [];
    const hRaf = attach(box, {
      gestures: pan({
        slopPx: 0,
        onChange: () => events.push('onChange'),
        onEnd: () => events.push('onEnd'),
      }),
      sensors: [pointerSensor()],
      plugins: [rafSchedulePlugin()],
      onEmit: (snap: GestureSnapshot) => events.push(`onEmit:${snap.state}`),
    });
    box.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 100 }));
    document.dispatchEvent(makePointer('pointermove', { clientX: 10, clientY: 0, timeStamp: 110 }));
    document.dispatchEvent(makePointer('pointermove', { clientX: 25, clientY: 0, timeStamp: 120 }));
    events.length = 0;
    document.dispatchEvent(makePointer('pointerup', { clientX: 25, clientY: 0, timeStamp: 130 }));
    expect(events).toEqual(['onChange', 'onEmit:ended', 'onEnd']);
    hRaf.dispose();

    // #43: viewportMetricsPlugin defers sync during mouse pointerdown before commit AND falls back when scrollend is absent
    let syncCalls = 0;
    const proj: CoordinateProjector = {
      id: 'test',
      projectPoint: (x, y) => ({ x, y }),
      projectDelta: (x0, y0, x1, y1) => ({ dx: x1 - x0, dy: y1 - y0 }),
      invalidate: () => {},
      sync: () => {
        syncCalls++;
      },
    };
    const hVm = attach(box, {
      gestures: pan({ slopPx: 100 }),
      sensors: [pointerSensor()],
      projector: proj,
      plugins: [viewportMetricsPlugin()],
    });
    syncCalls = 0;
    // Active mouse press (not yet past 100px slop, so session.isActive is false)
    box.dispatchEvent(makePointer('pointerdown', { pointerType: 'mouse', clientX: 0, clientY: 0, timeStamp: 200 }));
    syncCalls = 0;
    document.dispatchEvent(new Event('scrollend'));
    expect(syncCalls).toBe(0); // Must defer during active mouse press!
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'mouse', clientX: 0, clientY: 0, timeStamp: 210 }));
    // Trigger scroll without scrollend (Safari < 26.2) -> fallback timer syncs once idle
    syncCalls = 0;
    document.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(200);
    expect(syncCalls).toBeGreaterThanOrEqual(1);
    hVm.dispose();

    vi.useRealTimers();
    box.remove();
  });
});
