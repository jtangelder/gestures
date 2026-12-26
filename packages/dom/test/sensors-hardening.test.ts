// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';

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
import {
  type ContactEpoch,
  type CoordinateProjector,
  type DirectContactFrame,
  type IndirectDeltaFrame,
  type IndirectManipulationFrame,
  type IndirectScrollFrame,
  type InputFrame,
  type SemanticActionFrame,
} from '@gestures/core';
import { pan, pinch, tap } from '@gestures/recognizers';
import {
  a11ySensor,
  attach,
  attachSurface,
  forceTouchSensor,
  hoverSensor,
  pointerLockSensor,
  pointerSensor,
  trackpadSensor,
  webkitGestureSensor,
} from '../src/index.js';
import { getDocumentCoordinator } from '../src/coordinator.js';
import { getDocumentDispatcher } from '../src/dispatcher.js';
import { bindDismiss, requestSmartPointerLock } from '../src/helpers.js';
import {
  acquireKeyModifiers,
  getElementState,
  getLastDocumentTouchTime,
  getOwnerDocument,
  getOwnerWindow,
  isEditableElement,
  isTextEditableElement,
  readTextDirection,
  recordDocumentTouchTime,
} from '../src/sensor-state.js';
import {
  makePointer,
  makeWheel,
  pe,
  touchPe,
  we,
} from './dom-test-helpers.js';

describe('DOM sensors, key modifiers, and dispatcher edge cases', () => {
  it('trackpadSensor binds wheel lazily based on requireTick1Wheel and unbinds when no longer needed', () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const added: string[] = [];
    const origAdd = target.addEventListener.bind(target);
    target.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
      added.push(type);
      return origAdd(type, listener, opts);
    }) as typeof target.addEventListener;

    const handle = attachSurface(target, {
      gestures: [tap()],
    });

    // tap() does not set requireTick1Wheel -> zero wheel listener attached
    expect(added.filter((t) => t === 'wheel')).toHaveLength(0);

    // Updating to pan() requests requireTick1Wheel -> binds wheel listener dynamically
    const deltas: number[] = [];
    handle.update({
      gestures: [
        pan({
          onChange(e) {
            deltas.push(e.deltaY);
          },
        }),
      ],
    });
    expect(added.filter((t) => t === 'wheel')).toHaveLength(1);

    target.dispatchEvent(
      new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        deltaMode: 0,
        deltaX: 0,
        deltaY: 24,
      }),
    );
    expect(deltas.length).toBeGreaterThan(0);

    // Updating back to tap() unbinds wheel listener so subsequent wheel events are ignored
    const prevCount = deltas.length;
    handle.update({ gestures: [tap()] });
    target.dispatchEvent(
      new WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        deltaMode: 0,
        deltaX: 0,
        deltaY: 24,
      }),
    );
    expect(deltas.length).toBe(prevCount);

    handle.dispose();
    target.remove();
  });

  it('trackpadSensor still binds immediately when used standalone without attached sessions', () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const ac = new AbortController();
    const frames: unknown[] = [];
    trackpadSensor({ idleTimeoutMs: 50 }).connect(target, (f) => frames.push(f), ac.signal);

    const ev = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      deltaMode: 0,
      deltaX: 0,
      deltaY: 16,
    });
    Object.defineProperty(ev, 'ctrlKey', { value: true });
    target.dispatchEvent(ev);
    expect(frames.length).toBe(1);

    ac.abort();
    target.remove();
  });

  it('sensor-state: editable/text-editable detection across Text nodes, contenteditable islands, and input types', () => {
    const host = document.createElement('div');
    host.setAttribute('contenteditable', 'true');
    const child = document.createElement('span');
    const txt = document.createTextNode('hello');
    child.appendChild(txt);
    const island = document.createElement('div');
    island.setAttribute('contenteditable', 'false');
    const islandText = document.createTextNode('locked');
    island.appendChild(islandText);
    const inherited = document.createElement('span');
    inherited.setAttribute('contenteditable', 'inherit');
    host.append(child, island, inherited);
    document.body.appendChild(host);

    expect(getOwnerDocument(host)).toBe(document);
    expect(getOwnerWindow(host)).toBe(window);
    expect(isEditableElement(txt)).toBe(true);
    expect(isEditableElement(inherited)).toBe(true);
    expect(isEditableElement(island)).toBe(false);
    expect(isEditableElement(islandText)).toBe(false);

    const plaintext = document.createElement('div');
    plaintext.setAttribute('contenteditable', 'plaintext-only');
    expect(isEditableElement(plaintext)).toBe(true);
    expect(isTextEditableElement(plaintext)).toBe(true);

    const textInput = document.createElement('input');
    textInput.type = 'search';
    const checkInput = document.createElement('input');
    checkInput.type = 'checkbox';
    const rangeInput = document.createElement('input');
    rangeInput.type = 'range';
    const selectEl = document.createElement('select');

    expect(isEditableElement(checkInput)).toBe(true);
    expect(isTextEditableElement(textInput)).toBe(true);
    expect(isTextEditableElement(checkInput)).toBe(false);
    expect(isTextEditableElement(rangeInput)).toBe(false);
    expect(isTextEditableElement(selectEl)).toBe(false);

    const isolatedDoc = document.implementation.createHTMLDocument('touch-time');
    recordDocumentTouchTime(isolatedDoc, 1234);
    expect(getLastDocumentTouchTime(isolatedDoc)).toBe(1234);

    host.remove();
  });

  it('pointerSensor: >=4ms coalesced downsampling, stylus telemetry/eraser/pressure, chord release, projection clamp, LRU cancel', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const clampArgs: Array<boolean | undefined> = [];
    const projector: CoordinateProjector = {
      id: 'test-ptr-clamp',
      projectPoint: (x, y, clamp) => {
        clampArgs.push(clamp);
        return { x, y };
      },
      projectDelta: (x1, y1, x2, y2) => ({ dx: x2 - x1, dy: y2 - y1 }),
      invalidate: () => {},
    };

    const frames: DirectContactFrame[] = [];
    const handle = attach(el, {
      projector,
      sensors: [pointerSensor()],
      gestures: pan(),
      onFrame: (f) => {
        if (f.kind === 'direct') frames.push(f);
      },
    });

    // 1. Apple Pencil USB-C pressure===0 fallback -> 0.5 (hasPressure: false), altitudeAngle===0 w/ zero tilt -> PI/2, persistentDeviceId > 0, sticky eraser on up
    el.dispatchEvent(
      pe('pointerdown', {
        pointerId: 10,
        pointerType: 'pen',
        isPrimary: true,
        clientX: 10,
        clientY: 10,
        button: 5,
        buttons: 32,
        pressure: 0,
        altitudeAngle: 0,
        tiltX: 0,
        tiltY: 0,
        persistentDeviceId: 777,
        timeStamp: 100,
      }),
    );
    expect(clampArgs[0]).toBe(false);
    expect(getElementState(el).activePenCount).toBe(1);
    const downContact = frames[0]?.changed[0];
    expect(downContact?.pressure).toBe(0.5);
    expect(downContact?.hasPressure).toBe(false);
    expect(downContact?.altitudeAngle).toBeCloseTo(Math.PI / 2, 5);
    expect(downContact?.isEraser).toBe(true);
    expect(downContact?.persistentDeviceId).toBe(777);

    // 2. 40 coalesced samples at 0.5ms spacing -> time-bucketed retaining oldest [0] and newest [last]
    const samples: PointerEvent[] = [];
    for (let i = 0; i < 40; i++) {
      samples.push(
        pe('pointermove', {
          pointerId: 10,
          pointerType: 'pen',
          isPrimary: true,
          clientX: 10 + i,
          clientY: 10,
          buttons: 32,
          pressure: 0.7,
          tiltX: 30,
          tiltY: 0,
          persistentDeviceId: 0, // dropped by coalesced child -> should inherit 777
          timeStamp: 101 + i * 0.5,
        }),
      );
    }
    el.dispatchEvent(
      pe('pointermove', {
        pointerId: 10,
        pointerType: 'pen',
        isPrimary: true,
        clientX: 49,
        clientY: 10,
        buttons: 32,
        pressure: 0.7,
        tiltX: 30,
        tiltY: 0,
        altitudeAngle: Math.PI / 3,
        persistentDeviceId: 777,
        coalesced: samples,
        timeStamp: 120.5,
      }),
    );
    expect(clampArgs[1]).toBe(true);
    const moveFrame = frames[1];
    expect(moveFrame).toBeDefined();
    expect(moveFrame?.coalesced.length).toBeLessThanOrEqual(32);
    expect(moveFrame?.coalesced[0]?.x).toBe(10); // oldest retained!
    expect(moveFrame?.coalesced.at(-1)?.x).toBe(49); // newest retained!
    expect(moveFrame?.coalesced[0]?.persistentDeviceId).toBe(777);
    expect(moveFrame?.coalesced[0]?.isEraser).toBe(true);
    expect(moveFrame?.changed[0]?.hasPressure).toBe(true);
    expect(moveFrame?.changed[0]?.altitudeAngle).toBeCloseTo(Math.PI / 3, 2);

    // Sticky eraser preserved on pointerup even when buttons drops to 0 and button is 0
    el.dispatchEvent(
      pe('pointerup', {
        pointerId: 10,
        pointerType: 'pen',
        isPrimary: true,
        clientX: 49,
        clientY: 10,
        button: 0,
        buttons: 0,
        pressure: 0,
        timeStamp: 130,
      }),
    );
    expect(frames[2]?.changed[0]?.isEraser).toBe(true);
    expect(getElementState(el).activePenCount).toBe(0);

    // 3. chord release of startMask button on pointermove emits 'up'
    frames.length = 0;
    el.dispatchEvent(pe('pointerdown', { pointerId: 20, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, button: 0, buttons: 1, timeStamp: 200 }));
    el.dispatchEvent(pe('pointermove', { pointerId: 20, pointerType: 'mouse', isPrimary: true, clientX: 5, clientY: 0, button: 2, buttons: 3, timeStamp: 210 }));
    expect(frames.at(-1)?.phase).toBe('chord');
    el.dispatchEvent(pe('pointermove', { pointerId: 20, pointerType: 'mouse', isPrimary: true, clientX: 8, clientY: 0, button: 0, buttons: 2, timeStamp: 220 }));
    expect(frames.at(-1)?.phase).toBe('up');
    expect(frames.at(-1)?.active.length).toBe(0);

    // 4. LRU eviction at 33rd contact emits explicit cancel frame for victim
    frames.length = 0;
    for (let i = 1; i <= 33; i++) {
      el.dispatchEvent(pe('pointerdown', { pointerId: 100 + i, pointerType: 'touch', isPrimary: i === 1, clientX: i, clientY: i, buttons: 1, timeStamp: 300 + i }));
    }
    const cancelFrames = frames.filter((f) => f.phase === 'cancel');
    expect(cancelFrames.length).toBe(1);
    expect(cancelFrames[0]?.changed[0]?.pointerId).toBe(101);
    expect(cancelFrames[0]?.cancelReason).toBe('platform-cancel');

    handle.dispose();
    el.remove();
  });

  it('trackpadSensor: Shift+Wheel horizontal scroll, blur/visibility cancel, null projection guard', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    let allowProject = false;
    const projector: CoordinateProjector = {
      id: 'test-trackpad-null',
      projectPoint: (x, y) => (allowProject ? { x, y } : null),
      projectDelta: (x1, y1, x2, y2) => ({ dx: x2 - x1, dy: y2 - y1 }),
      invalidate: () => {},
    };

    const frames: IndirectScrollFrame[] = [];
    const handle = attach(el, {
      projector,
      sensors: [trackpadSensor()],
      gestures: pan({ axis: 'both', acceptWheel: true }),
      onFrame: (f) => {
        if (f.kind === 'indirect' && f.modality === 'scroll') frames.push(f);
      },
    });

    // null projection when idle rejects before preventDefault()
    const rejected = we({ deltaX: 0, deltaY: 20, deltaMode: 0, timeStamp: 10 });
    el.dispatchEvent(rejected);
    expect(rejected.defaultPrevented).toBe(false);
    expect(frames.length).toBe(0);

    // Shift + vertical wheel maps to horizontal deltaX
    allowProject = true;
    const shiftWheel = we({ deltaX: 0, deltaY: 40, shiftKey: true, deltaMode: 0, timeStamp: 20 });
    el.dispatchEvent(shiftWheel);
    expect(shiftWheel.defaultPrevented).toBe(true);
    expect(frames[0]?.deltaX).toBe(40);
    expect(frames[0]?.deltaY).toBe(0);

    // window blur cancels active wheel session immediately
    window.dispatchEvent(new Event('blur'));
    expect(frames.at(-1)?.phase).toBe('cancel');

    handle.dispose();
    el.remove();
  });

  it('hoverSensor: document-wide post-touch suppression and activePenCount suppression', () => {
    const el1 = document.createElement('div');
    const el2 = document.createElement('div');
    document.body.append(el1, el2);

    const hoverFrames: DirectContactFrame[] = [];
    const h1 = attach(el1, { sensors: [pointerSensor()], gestures: tap() });
    const h2 = attach(el2, {
      sensors: [pointerSensor(), hoverSensor()],
      gestures: tap(),
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'hover') hoverFrames.push(f);
      },
    });

    // Touch on el1 suppresses synthetic mouse hover on el2 within 500ms (document-wide)
    el1.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 5, clientY: 5, buttons: 1, timeStamp: 1000 }));
    el1.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 5, clientY: 5, buttons: 0, timeStamp: 1020 }));
    el2.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 10, clientY: 10, buttons: 0, timeStamp: 1200 }));
    expect(hoverFrames.length).toBe(0);

    // After 500ms, mouse hover resumes
    el2.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 12, clientY: 12, buttons: 0, timeStamp: 1600 }));
    expect(hoverFrames.length).toBe(1);

    // active pen contact suppresses concurrent iPadOS split-pipeline pen hover
    el2.dispatchEvent(pe('pointerdown', { pointerId: 3, pointerType: 'pen', isPrimary: true, clientX: 12, clientY: 12, buttons: 1, timeStamp: 1700 }));
    el2.dispatchEvent(pe('pointermove', { pointerId: 4, pointerType: 'pen', isPrimary: false, clientX: 14, clientY: 14, buttons: 0, timeStamp: 1710 }));
    expect(hoverFrames.length).toBe(1);

    h1.dispose();
    h2.dispose();
    el1.remove();
    el2.remove();
  });

  it('pointerLockSensor & forceTouchSensor: NaN/(0,0) guard, moveBefore lock check, blur/pagehide cancel', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    let lockedEl: Element | null = el;
    Object.defineProperty(document, 'pointerLockElement', {
      get: () => lockedEl,
      configurable: true,
    });

    const deltaFrames: IndirectDeltaFrame[] = [];
    const hLock = attach(el, {
      sensors: [pointerLockSensor()],
      gestures: pan({ acceptDelta: true }),
      onFrame: (f) => {
        if (f.kind === 'indirect' && f.modality === 'delta') deltaFrames.push(f);
      },
    });

    // Drop NaN and initial (0, 0) ping before seenFirstMove
    const zeroEv = pe('pointermove', { timeStamp: 10 });
    Object.defineProperty(zeroEv, 'movementX', { value: 0 });
    Object.defineProperty(zeroEv, 'movementY', { value: 0 });
    document.dispatchEvent(zeroEv);
    const nanEv = pe('pointermove', { timeStamp: 12 });
    Object.defineProperty(nanEv, 'movementX', { value: Number.NaN });
    Object.defineProperty(nanEv, 'movementY', { value: 5 });
    document.dispatchEvent(nanEv);
    expect(deltaFrames.length).toBe(0);

    // Real small move passes
    const goodEv = pe('pointermove', { timeStamp: 20 });
    Object.defineProperty(goodEv, 'movementX', { value: 12 });
    Object.defineProperty(goodEv, 'movementY', { value: -4 });
    document.dispatchEvent(goodEv);
    expect(deltaFrames.length).toBe(1);

    // window blur cancels active pointer-lock session
    window.dispatchEvent(new Event('blur'));
    expect(deltaFrames.at(-1)?.phase).toBe('cancel');

    // Re-lock and verify synchronous lock drop detection
    lockedEl = el;
    document.dispatchEvent(new Event('pointerlockchange'));
    lockedEl = null;
    const afterDrop = pe('pointermove', { timeStamp: 40 });
    Object.defineProperty(afterDrop, 'movementX', { value: 5 });
    Object.defineProperty(afterDrop, 'movementY', { value: 0 });
    document.dispatchEvent(afterDrop);
    expect(deltaFrames.at(-1)?.phase).toBe('end');

    hLock.dispose();

    // Force Touch pagehide cancel
    const forceFrames: InputFrame[] = [];
    const hForce = attach(el, {
      sensors: [forceTouchSensor()],
      gestures: tap(),
      onFrame: (f) => forceFrames.push(f),
    });
    const fStart = new MouseEvent('webkitmouseforcechanged', { bubbles: true, buttons: 1 });
    Object.defineProperty(fStart, 'webkitForce', { value: 1.5 });
    el.dispatchEvent(fStart);
    window.dispatchEvent(new Event('pagehide'));
    expect(forceFrames.at(-1)).toMatchObject({ kind: 'indirect', modality: 'force', phase: 'cancel' });

    hForce.dispose();
    el.remove();
    delete (document as { pointerLockElement?: Element | null }).pointerLockElement;
  });

  it('a11ySensor & bindDismiss: nested button check + AT click dedup, slider RTL/Page/Home/End + CloseWatcher', () => {
    const el = document.createElement('div');
    el.setAttribute('role', 'slider');
    el.setAttribute('aria-orientation', 'horizontal');
    el.setAttribute('dir', 'rtl');
    const btn = document.createElement('button');
    const icon = document.createElement('span');
    btn.appendChild(icon);
    el.appendChild(btn);
    document.body.appendChild(el);

    const semanticFrames: SemanticActionFrame[] = [];
    let taps = 0;
    const handle = attach(el, {
      sensors: [pointerSensor(), a11ySensor()],
      gestures: tap({ onRecognize: () => taps++ }),
      onFrame: (f) => {
        if (f.kind === 'semantic') semanticFrames.push(f);
      },
    });

    // Click on <span> inside <button> is not hijacked by outer surface (ancestor walk)
    icon.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    expect(taps).toBe(0);

    // Physical touch tap followed by click fires tap strictly ONCE (deduped via pendingPointerClickTime)
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 100 }));
    el.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 10, clientY: 10, buttons: 0, timeStamp: 140 }));
    const physClick = new MouseEvent('click', { bubbles: true, detail: 1 });
    Object.defineProperty(physClick, 'timeStamp', { value: 160 });
    el.dispatchEvent(physClick);
    expect(taps).toBe(1);

    // Orphan AT click only 100ms later (<600ms!) still succeeds because pendingPointerClickTime was consumed
    const atClick = new MouseEvent('click', { bubbles: true, detail: 1 });
    Object.defineProperty(atClick, 'timeStamp', { value: 260 });
    el.dispatchEvent(atClick);
    expect(taps).toBe(2);

    // RTL horizontal slider keeps ArrowRight physical +24 (logical -24 decrease), maps ArrowUp/PageUp to -step/-pageStep toward RTL max (logical +increase), and supports Home/End
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true, cancelable: true }));
    expect(semanticFrames.at(-5)).toMatchObject({ action: 'nudge', deltaX: 24, deltaY: 0 });
    expect(semanticFrames.at(-4)).toMatchObject({ action: 'nudge', deltaX: -24, deltaY: 0 });
    expect(semanticFrames.at(-3)).toMatchObject({ action: 'nudge', boundary: 'min' });
    expect(semanticFrames.at(-2)).toMatchObject({ action: 'nudge', boundary: 'max' });
    expect(semanticFrames.at(-1)).toMatchObject({ action: 'nudge', deltaX: -96, deltaY: 0 });

    // defaultPrevented keydown is ignored
    const prevented = new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true });
    prevented.preventDefault();
    const countBefore = semanticFrames.length;
    el.dispatchEvent(prevented);
    expect(semanticFrames.length).toBe(countBefore);

    // bindDismiss falls back to Escape when CloseWatcher is unavailable and removes signal listener on cleanup
    const dismissed = vi.fn();
    const ac = new AbortController();
    const dismissRemoveSpy = vi.spyOn(ac.signal, 'removeEventListener');
    const stopDismiss = bindDismiss(window, dismissed, { signal: ac.signal });
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(dismissed).toHaveBeenCalledTimes(1);
    stopDismiss();
    expect(dismissRemoveSpy).toHaveBeenCalledWith('abort', expect.any(Function));

    handle.dispose();
    el.remove();
  });

  it('webkitGestureSensor rejects null projection before preventDefault and lazily binds only when GestureEvent is needed', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const origGE = Object.getOwnPropertyDescriptor(window, 'GestureEvent');
    Object.defineProperty(window, 'GestureEvent', { value: function GestureEvent() {}, configurable: true });

    const addSpy = vi.spyOn(el, 'addEventListener');
    const hTap = attach(el, {
      sensors: [pointerSensor(), webkitGestureSensor()],
      gestures: tap(),
    });
    // tap-only surface must not register passive:false gesturestart/gesturechange on iOS WebKit
    expect(addSpy.mock.calls.some(([t]) => t === 'gesturestart')).toBe(false);

    // Updating gestures to pinch() dynamically binds GestureEvent listeners; reverting to tap() unbinds them
    hTap.update({ gestures: pinch() });
    expect(addSpy.mock.calls.some(([t]) => t === 'gesturestart')).toBe(true);
    hTap.dispose();
    addSpy.mockRestore();

    const projector: CoordinateProjector = {
      id: 'test-wk-null',
      projectPoint: () => null,
      projectDelta: () => ({ dx: 0, dy: 0 }),
      invalidate: () => {},
    };
    const handle = attach(el, {
      projector,
      sensors: [webkitGestureSensor()],
      gestures: pinch(),
    });

    const ev = new Event('gesturestart', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'scale', { value: 1 });
    Object.defineProperty(ev, 'rotation', { value: 0 });
    Object.defineProperty(ev, 'clientX', { value: 0 });
    Object.defineProperty(ev, 'clientY', { value: 0 });
    el.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);

    handle.dispose();
    el.remove();
    if (origGE) Object.defineProperty(window, 'GestureEvent', origGE);
    else delete (window as { GestureEvent?: unknown }).GestureEvent;
  });

  it('trackpadSensor and webkitGestureSensor apply key-tracked Shift modifiers and keep momentum wheel ticks default-prevented', () => {
    const origGE = Object.getOwnPropertyDescriptor(window, 'GestureEvent');
    const wheelEl = document.createElement('div');
    document.body.appendChild(wheelEl);
    const wheelFrames: InputFrame[] = [];
    let hWheel: ReturnType<typeof attach> | undefined;

    try {
      Object.defineProperty(window, 'GestureEvent', { value: function GestureEvent() {}, configurable: true });
      // iPadOS Shift+Wheel with event.shiftKey === false (via window keydown) swaps vertical wheel to horizontal,
      // quantized +1px tail [24, 18, 19, 14, 15] classifies momentum, and momentum ticks stay preventDefault()-ed after pan intercepts
      hWheel = attach(wheelEl, {
        sensors: [trackpadSensor({ idleTimeoutMs: 200 }), webkitGestureSensor()],
        gestures: [pan({ axis: 'x' }), pinch()],
        onFrame: (f) => wheelFrames.push(f),
      });
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true }));
      const shiftWheel = new WheelEvent('wheel', { deltaX: 0, deltaY: 24, deltaMode: 0, shiftKey: false, bubbles: true, cancelable: true });
      Object.defineProperty(shiftWheel, 'timeStamp', { value: 10 });
      wheelEl.dispatchEvent(shiftWheel);
      expect(shiftWheel.defaultPrevented).toBe(true);
      expect(wheelFrames[0]).toMatchObject({ kind: 'indirect', modality: 'scroll', deltaX: 24, deltaY: 0, modifiers: 1 });

      // Quantized +1px tail on horizontal wheel -> classifies isMomentum: true AND still calls preventDefault() even with default acceptMomentum: false
      const tailDeltas = [18, 19, 14, 15];
      let lastMomEv!: WheelEvent;
      for (const [idx, dx] of tailDeltas.entries()) {
        const w = new WheelEvent('wheel', { deltaX: dx, deltaY: 0, deltaMode: 0, bubbles: true, cancelable: true });
        Object.defineProperty(w, 'timeStamp', { value: 26 + idx * 16 });
        wheelEl.dispatchEvent(w);
        lastMomEv = w;
      }
      const lastWheelFrame = wheelFrames.at(-1);
      expect(lastWheelFrame).toMatchObject({ kind: 'indirect', modality: 'scroll', isMomentum: true });
      expect(lastMomEv.defaultPrevented).toBe(true);

      // Safari GestureEvent also inherits tracked Shift modifier bitmask (MOD_SHIFT = 1)
      const gStart = new Event('gesturestart', { bubbles: true, cancelable: true });
      Object.defineProperty(gStart, 'scale', { value: 1 });
      Object.defineProperty(gStart, 'rotation', { value: 0 });
      Object.defineProperty(gStart, 'timeStamp', { value: 200 });
      wheelEl.dispatchEvent(gStart);
      expect(wheelFrames.at(-1)).toMatchObject({ kind: 'indirect', modality: 'pinch', modifiers: 1 });
      const gEnd = new Event('gestureend', { bubbles: true, cancelable: true });
      Object.defineProperty(gEnd, 'scale', { value: 1 });
      Object.defineProperty(gEnd, 'rotation', { value: 0 });
      Object.defineProperty(gEnd, 'timeStamp', { value: 220 });
      wheelEl.dispatchEvent(gEnd);
    } finally {
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', bubbles: true }));
      hWheel?.dispose();
      wheelEl.remove();
      if (origGE) Object.defineProperty(window, 'GestureEvent', origGE);
      else delete (window as { GestureEvent?: unknown }).GestureEvent;
    }
  });

  it('pointerSensor preserves lastPointerType on null-projected pointerdown and reaps all multi-touch contacts on detached child lostpointercapture', () => {
    const surface = document.createElement('div');
    const childCard = document.createElement('div');
    surface.appendChild(childCard);
    document.body.appendChild(surface);
    getElementState(surface).lastPointerType = 'pen';
    let allowProject = false;
    const directFrames: DirectContactFrame[] = [];
    let hPtr: ReturnType<typeof attach> | undefined;
    try {
      hPtr = attach(surface, {
        projector: {
          id: 'test-ptr-null',
          projectPoint: (x, y) => (allowProject ? { x, y } : null),
          projectDelta: (x0, y0, x1, y1) => ({ dx: x1 - x0, dy: y1 - y0 }),
          invalidate: () => {},
        },
        sensors: [pointerSensor()],
        gestures: pinch(),
        onFrame: (f) => {
          if (f.kind === 'direct') directFrames.push(f);
        },
      });
      surface.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 10 }));
      expect(getElementState(surface).lastPointerType).toBe('pen');

      allowProject = true;
      childCard.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 20 }));
      childCard.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'touch', isPrimary: false, clientX: 60, clientY: 10, buttons: 1, timeStamp: 24 }));
      expect(directFrames.at(-1)?.active).toHaveLength(2);
      // Unmount childCard while surface stays connected; WebKit fires lostpointercapture only for pointerId 1
      childCard.remove();
      const lostEv = pe('lostpointercapture', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 0, clientY: 0, buttons: 0, timeStamp: 32 });
      Object.defineProperty(lostEv, 'target', { value: document });
      document.dispatchEvent(lostEv);
      expect(directFrames.at(-1)?.phase).toBe('cancel');
      expect(directFrames.at(-1)?.active).toHaveLength(0);
    } finally {
      hPtr?.dispose();
      surface.remove();
    }
  });

  it('forceTouchSensor ignores untrusted window mouseup while a trusted force-touch session is active', () => {
    const surface = document.createElement('div');
    document.body.appendChild(surface);
    const forceFrames: InputFrame[] = [];
    let hForce: ReturnType<typeof attach> | undefined;
    try {
      hForce = attach(surface, {
        sensors: [forceTouchSensor()],
        gestures: tap(),
        onFrame: (f) => forceFrames.push(f),
      });
      const fDown = new MouseEvent('webkitmouseforcedown', { bubbles: true, buttons: 1, clientX: 20, clientY: 20 });
      Object.defineProperty(fDown, 'webkitForce', { value: 2 });
      Object.defineProperty(fDown, 'isTrusted', { value: true });
      surface.dispatchEvent(fDown);
      expect(forceFrames).toHaveLength(1);
      // Untrusted synthetic mouseup on window must not kill active trusted Force Touch
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      expect(forceFrames).toHaveLength(1);
      const trustedUp = new MouseEvent('mouseup', { bubbles: true });
      Object.defineProperty(trustedUp, 'isTrusted', { value: true });
      window.dispatchEvent(trustedUp);
      expect(forceFrames.at(-1)).toMatchObject({ kind: 'indirect', modality: 'force', phase: 'end' });
    } finally {
      hForce?.dispose();
      surface.remove();
    }
  });

  it('DocumentCoordinator active barrier cancels blocked inner surface without firing onStart or onChange', () => {
    const outer = document.createElement('div');
    const inner = document.createElement('div');
    outer.appendChild(inner);
    document.body.appendChild(outer);
    const coord = getDocumentCoordinator(document);
    let innerStarts = 0;
    let innerChanges = 0;
    let hOuter: ReturnType<typeof attachSurface> | undefined;
    let hInner: ReturnType<typeof attachSurface> | undefined;
    let hSpy: ReturnType<typeof attach> | undefined;
    let capturedEpoch: ContactEpoch | null = null;
    try {
      hOuter = attachSurface(outer, { gestures: pan({ slopPx: 50 }) });
      hInner = attachSurface(inner, {
        gestures: pan({
          slopPx: 4,
          onStart: () => { innerStarts++; },
          onChange: () => { innerChanges++; },
        }),
      });
      hSpy = attach(inner, {
        sensors: [pointerSensor()],
        gestures: tap(),
        onFrame: (f) => {
          if (f.kind === 'direct' && f.phase === 'down') capturedEpoch = f.changed[0]?.epoch ?? null;
        },
      });
      inner.dispatchEvent(pe('pointerdown', { pointerId: 9, pointerType: 'touch', isPrimary: true, clientX: 50, clientY: 50, buttons: 1, timeStamp: 10 }));
      if (capturedEpoch !== null) coord.registerBarrier(capturedEpoch, hOuter.session.surfaceId);
      document.dispatchEvent(pe('pointermove', { pointerId: 9, pointerType: 'touch', isPrimary: true, clientX: 70, clientY: 50, buttons: 1, timeStamp: 26 }));
      expect(innerStarts).toBe(0);
      expect(innerChanges).toBe(0);
    } finally {
      if (capturedEpoch !== null && hOuter) coord.releaseBarrier(capturedEpoch, hOuter.session.surfaceId);
      hSpy?.dispose();
      hInner?.dispose();
      hOuter?.dispose();
      outer.remove();
    }
  });

  it('detects Shadow DOM host dir="rtl" for inner role="slider" and handles ArrowUp on horizontal pan', () => {
    const host = document.createElement('div');
    host.setAttribute('dir', 'rtl');
    document.body.appendChild(host);
    const sr = host.attachShadow({ mode: 'open' });
    const shadowSlider = document.createElement('div');
    shadowSlider.setAttribute('role', 'slider');
    shadowSlider.tabIndex = 0;
    sr.appendChild(shadowSlider);
    let logicalStep = 0;
    let hShadow: ReturnType<typeof attachSurface> | undefined;
    try {
      hShadow = attachSurface(shadowSlider, {
        gestures: pan({
          axis: 'x',
          onChange: (p) => { logicalStep += p.logical.inlineHandle; },
        }),
      });
      shadowSlider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      expect(logicalStep).toBe(24);
    } finally {
      hShadow?.dispose();
      host.remove();
    }
  });

  it('pointerSensor purges stale mouse/pen pointerdown instead of emitting a bogus chord while preserving genuine secondary-button chords', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const phases: string[] = [];
    let taps = 0;
    const handle = attach(el, {
      sensors: [pointerSensor()],
      onFrame: (f) => {
        if (f.kind === 'direct') phases.push(`${f.phase}:ep${f.active[0]?.epoch ?? f.changed[0]?.epoch}`);
      },
      gestures: tap({ onRecognize: () => taps++ }),
    });

    // 1. Left-button down where pointerup is missed (e.g. released outside window), followed by a fresh left click
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX: 10, clientY: 10, timeStamp: 0 }));
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX: 15, clientY: 15, timeStamp: 500 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 0, clientX: 15, clientY: 15, timeStamp: 520 }));
    expect(taps).toBe(1);
    expect(phases.some((p) => p.startsWith('chord:'))).toBe(false);
    // Fresh click must mint a distinct epoch after cancelling the stale one
    const downEpochs = phases.filter((p) => p.startsWith('down:'));
    expect(downEpochs).toHaveLength(2);
    expect(downEpochs[0]).not.toBe(downEpochs[1]);

    // 2. Genuine chord (primary button 1 still held while secondary button 2 joins -> buttons === 3) still emits 'chord' on same epoch
    phases.length = 0;
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX: 20, clientY: 20, timeStamp: 600 }));
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 2, buttons: 3, clientX: 20, clientY: 20, timeStamp: 620 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 0, clientX: 20, clientY: 20, timeStamp: 640 }));
    expect(phases[1]?.startsWith('chord:')).toBe(true);
    expect(phases[0]?.split(':')[1]).toBe(phases[1]?.split(':')[1]);

    handle.dispose();
    el.remove();
  });

  it('a11ySensor does not flag real mouse pointerup as virtual or drop subsequent keyboard/AT clicks after drags or nested button clicks', () => {
    const card = document.createElement('div');
    const nestedBtn = document.createElement('button');
    card.appendChild(nestedBtn);
    document.body.appendChild(card);

    const taps: string[] = [];
    const handle = attachSurface(card, {
      gestures: [pan({ slopPx: 5 }), tap({ onRecognize: (p) => taps.push(p.deviceKind) })],
    });

    const trustedPe = (type: string, x: number, y: number, t: number, pressure: number, buttons: number) => {
      const ev = pe(type, {
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        clientX: x,
        clientY: y,
        width: 1,
        height: 1,
        pressure,
        button: 0,
        buttons,
        detail: 0,
        timeStamp: t,
      });
      Object.defineProperty(ev, 'isTrusted', { value: true });
      return ev;
    };

    // 1. Real mouse drag ending with pointerup on card (pressure: 0, detail: 0) -> post-drag click suppressed -> AT click 200ms later must fire
    card.dispatchEvent(trustedPe('pointerdown', 10, 10, 10, 0.5, 1));
    card.dispatchEvent(trustedPe('pointermove', 50, 10, 30, 0.5, 1));
    card.dispatchEvent(trustedPe('pointerup', 50, 10, 50, 0, 0));
    const postDragClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, clientX: 50, clientY: 10 });
    Object.defineProperty(postDragClick, 'isTrusted', { value: true });
    Object.defineProperty(postDragClick, 'timeStamp', { value: 52 });
    card.dispatchEvent(postDragClick);

    const atClick1 = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 });
    Object.defineProperty(atClick1, 'isTrusted', { value: true });
    Object.defineProperty(atClick1, 'timeStamp', { value: 250 });
    card.dispatchEvent(atClick1);
    expect(taps).toEqual(['semantic']);

    // 2. Real mouse click on nested <button> followed by AT click on card within 600ms must not drop the AT click
    taps.length = 0;
    nestedBtn.dispatchEvent(trustedPe('pointerdown', 10, 10, 1000, 0.5, 1));
    nestedBtn.dispatchEvent(trustedPe('pointerup', 10, 10, 1020, 0, 0));
    const btnClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
    Object.defineProperty(btnClick, 'isTrusted', { value: true });
    Object.defineProperty(btnClick, 'timeStamp', { value: 1022 });
    nestedBtn.dispatchEvent(btnClick);

    const atClick2 = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 });
    Object.defineProperty(atClick2, 'isTrusted', { value: true });
    Object.defineProperty(atClick2, 'timeStamp', { value: 1200 });
    card.dispatchEvent(atClick2);
    expect(taps).toContain('semantic');

    // 3. Genuine VoiceOver/TalkBack virtual pointerdown (mouse, 1x1, pressure: 0, detail: 0) + click must still deduplicate
    const el2 = document.createElement('div');
    document.body.appendChild(el2);
    const dedupTaps: string[] = [];
    const h2 = attach(el2, {
      sensors: [pointerSensor(), a11ySensor()],
      gestures: tap({ onRecognize: (p) => dedupTaps.push(p.deviceKind) }),
    });
    el2.dispatchEvent(trustedPe('pointerdown', 10, 10, 2000, 0, 1));
    el2.dispatchEvent(trustedPe('pointerup', 10, 10, 2010, 0, 0));
    const pairedAtClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 });
    Object.defineProperty(pairedAtClick, 'isTrusted', { value: true });
    Object.defineProperty(pairedAtClick, 'timeStamp', { value: 2015 });
    el2.dispatchEvent(pairedAtClick);
    expect(dedupTaps).toEqual(['mouse']);

    h2.dispose();
    el2.remove();
    handle.dispose();
    card.remove();
  });

  it('trackpadSensor skips zero-delta Tick #0, marks Safari suppressed wheel claimed, latches preventDefault across scroll ticks, classifies 40px Ctrl+wheel, skips Ctrl+horizontal wheel, and resets momentum on orthogonal turn', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    // zero-delta non-ctrl wheel must not latch scrollIntercepted=false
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

    // Safari paired wheel(ctrlKey) suppression must mark claimedIndirect so ancestor does not double-consume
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

    // Once scrollIntercepted is latched true on Tick #1, subsequent scroll ticks keep preventDefault() and claimedIndirect even if shouldInterceptWheel returns passthrough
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

    // 40px Ctrl+wheel discrete, Ctrl+horizontal ignored, orthogonal axis turn resets momentum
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
    // silent cross-document adoption cancels in-flight contacts cleanly instead of stranding session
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

    // webkitGestureSensor guards untrusted gesturestart during active trusted session and preserves prevScale on <=0/NaN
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

    // acquireKeyModifiers preserves Shift when releasing Left Shift while Right Shift stays held, and tracks AltGraph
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

    // detached composition target must auto-recover composing latch
    imeInput.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    imeInput.remove();
    slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    expect(frames.length).toBe(1);

    // repeat Enter/Space must not fire repeated semantic tap
    const lenBeforeRep = frames.length;
    slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }));
    slider.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', repeat: true, bubbles: true, cancelable: true }));
    expect(frames.length).toBe(lenBeforeRep);

    // ArrowRight/ArrowLeft on vertical slider move along Y (-step / +step matching ArrowUp/ArrowDown)
    slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    const rightFrame = frames.at(-1);
    expect(rightFrame?.kind === 'semantic' && rightFrame.action === 'nudge' && rightFrame.deltaX).toBe(0);
    expect(rightFrame?.kind === 'semantic' && rightFrame.action === 'nudge' && rightFrame.deltaY).toBe(-10);

    slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    const leftFrame = frames.at(-1);
    expect(leftFrame?.kind === 'semantic' && leftFrame.action === 'nudge' && leftFrame.deltaX).toBe(0);
    expect(leftFrame?.kind === 'semantic' && leftFrame.action === 'nudge' && leftFrame.deltaY).toBe(10);

    // virtual pointerup on nested <button> without click must not swallow subsequent orphan AT click on container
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
    const lastAt = frames.at(-1);
    expect(lastAt?.kind === 'semantic' && lastAt.action).toBe('tap');

    ac.abort();
    slider.remove();
  });

  it('forceTouchSensor uses capture release, ignores non-mouse/auxiliary release, preserves cancel coords; pointerLockSensor uses capture move and checks lock on pointerlockerror; dispatcher skips deactivated listeners', () => {
    // forceTouchSensor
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
    // Touch pointerup must not end mouse force touch
    window.dispatchEvent(makePointer('pointerup', { pointerType: 'touch', button: 0, buttons: 0 }));
    expect(fFrames.some((f) => f.phase === 'end')).toBe(false);
    // Auxiliary button mouseup while primary (buttons & 1) is still held must not end force touch
    window.dispatchEvent(makePointer('pointerup', { pointerType: 'mouse', button: 2, buttons: 1 }));
    expect(fFrames.some((f) => f.phase === 'end')).toBe(false);
    // pointercancel with zeroed (0,0) coordinates (stopped by child) must cancel via capture AND preserve (123, 456)
    child.dispatchEvent(makePointer('pointercancel', { pointerType: 'mouse', clientX: 0, clientY: 0 }));
    const cancelFrame = fFrames.at(-1);
    expect(cancelFrame?.phase).toBe('cancel');
    expect(cancelFrame?.modality === 'force' && cancelFrame.x).toBe(123);
    expect(cancelFrame?.modality === 'force' && cancelFrame.y).toBe(456);
    ac.abort();

    // pointerLockSensor capture-phase move & pointerlockerror while still locked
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
    // Rejected duplicate requestPointerLock fires pointerlockerror while still locked -> must not cancel
    document.dispatchEvent(new Event('pointerlockerror'));
    // Child stops propagation of pointermove -> capture listener on document still receives delta
    const mv = new MouseEvent('pointermove', { bubbles: true });
    Object.defineProperties(mv, { movementX: { value: 15 }, movementY: { value: -5 } });
    el.dispatchEvent(mv);
    expect(plFrames).toHaveLength(1);
    expect(plFrames[0]?.modality === 'delta' && plFrames[0].deltaX).toBe(15);
    Object.defineProperty(document, 'pointerLockElement', { value: null, configurable: true });
    document.dispatchEvent(new Event('pointerlockchange'));
    plAc.abort();

    // DocumentDispatcher skips listeners deactivated mid-dispatch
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

  it('sensors guard signal.aborted after re-entrant sink() disposal (pointer, force-touch, webkit-gesture, trackpad)', () => {
    // 3a: pointerSensor re-entrant dispose inside cancelContacts on duplicate primary down
    const el1 = document.createElement('div');
    document.body.appendChild(el1);
    const frames1: InputFrame[] = [];
    const ac1 = new AbortController();
    pointerSensor().connect(
      el1,
      (f) => {
        frames1.push(f);
        if (f.kind === 'direct' && f.phase === 'cancel') ac1.abort();
      },
      ac1.signal,
    );
    el1.dispatchEvent(touchPe('pointerdown', { pointerId: 1, isPrimary: true, clientX: 10, clientY: 10 }));
    // Second primary down purges pointerId 1 via cancelContacts -> handler aborts -> must not emit 'down' after abort
    el1.dispatchEvent(touchPe('pointerdown', { pointerId: 2, isPrimary: true, clientX: 20, clientY: 20 }));
    expect(frames1.map((f) => (f.kind === 'direct' ? f.phase : ''))).toEqual(['down', 'cancel']);
    el1.remove();

    // 3b: forceTouchSensor re-entrant dispose inside emit('start') must not arm lingering release listeners
    const el2 = document.createElement('div');
    document.body.appendChild(el2);
    const frames2: InputFrame[] = [];
    const ac2 = new AbortController();
    forceTouchSensor().connect(
      el2,
      (f) => {
        frames2.push(f);
        ac2.abort();
      },
      ac2.signal,
    );
    const fe = new MouseEvent('webkitmouseforcechanged', { bubbles: true, buttons: 1 });
    Object.defineProperty(fe, 'webkitForce', { value: 1.5 });
    el2.dispatchEvent(fe);
    // Window pointerup must not trigger an 'end' frame because releaseAc was never armed after abort
    window.dispatchEvent(touchPe('pointerup', { pointerType: 'mouse', button: 0, buttons: 0 }));
    expect(frames2.length).toBe(1);
    el2.remove();

    // 3c: webkitGestureSensor re-entrant dispose inside cancelActive on overlapping gesturestart
    const prevGE = (window as unknown as Record<string, unknown>)['GestureEvent'];
    (window as unknown as Record<string, unknown>)['GestureEvent'] = Event;
    try {
      const el3 = document.createElement('div');
      document.body.appendChild(el3);
      const frames3: InputFrame[] = [];
      const ac3 = new AbortController();
      webkitGestureSensor().connect(
        el3,
        (f) => {
          frames3.push(f);
          if (f.kind === 'indirect' && f.phase === 'cancel') ac3.abort();
        },
        ac3.signal,
      );
      const g1 = Object.assign(new Event('gesturestart', { bubbles: true, cancelable: true }), { scale: 1, rotation: 0, clientX: 10, clientY: 10 });
      const g2 = Object.assign(new Event('gesturestart', { bubbles: true, cancelable: true }), { scale: 1, rotation: 0, clientX: 10, clientY: 10 });
      el3.dispatchEvent(g1);
      el3.dispatchEvent(g2);
      expect(frames3.map((f) => (f.kind === 'indirect' ? f.phase : ''))).toEqual(['start', 'cancel']);
      el3.remove();
    } finally {
      if (prevGE === undefined) delete (window as unknown as Record<string, unknown>)['GestureEvent'];
      else (window as unknown as Record<string, unknown>)['GestureEvent'] = prevGE;
    }

    // 3d: trackpadSensor re-entrant dispose inside finishSession('end') on mode switch scroll -> ctrl+wheel pinch
    const el4 = document.createElement('div');
    document.body.appendChild(el4);
    const frames4: InputFrame[] = [];
    const h4 = attach(el4, {
      gestures: pan({ acceptWheel: true }),
      sensors: [trackpadSensor({ idleTimeoutMs: 150 })],
      onFrame: (f) => {
        frames4.push(f);
        if (f.kind === 'indirect' && f.phase === 'end') h4.dispose();
      },
    });
    el4.dispatchEvent(new WheelEvent('wheel', { deltaY: 20, deltaMode: 0, bubbles: true, cancelable: true }));
    const ctrlWheel = new WheelEvent('wheel', { deltaY: -10, deltaMode: 0, bubbles: true, cancelable: true });
    Object.defineProperty(ctrlWheel, 'ctrlKey', { value: true });
    el4.dispatchEvent(ctrlWheel);
    expect(frames4.map((f) => (f.kind === 'indirect' ? `${f.modality}:${f.phase}` : ''))).toEqual(['scroll:start', 'scroll:end']);
    el4.remove();
  });

  it('forceTouchSensor ignores zero-force webkitmouseforcechanged when idle and finishes cleanly when active without primary button', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const frames: InputFrame[] = [];
    const ac = new AbortController();
    forceTouchSensor().connect(el, (f) => frames.push(f), ac.signal);

    // Zero-force hover/release event while idle must not start a session
    const zeroIdle = new MouseEvent('webkitmouseforcechanged', { bubbles: true, buttons: 0 });
    Object.defineProperty(zeroIdle, 'webkitForce', { value: 0 });
    el.dispatchEvent(zeroIdle);
    expect(frames).toEqual([]);

    // Start real force touch, then receive zero-force with buttons === 0 -> must emit 'end', not 'move'
    const press = new MouseEvent('webkitmouseforcechanged', { bubbles: true, buttons: 1 });
    Object.defineProperty(press, 'webkitForce', { value: 1.2 });
    el.dispatchEvent(press);
    const release = new MouseEvent('webkitmouseforcechanged', { bubbles: true, buttons: 0 });
    Object.defineProperty(release, 'webkitForce', { value: 0 });
    el.dispatchEvent(release);
    expect(frames.map((f) => (f.kind === 'indirect' ? f.phase : ''))).toEqual(['start', 'end']);

    ac.abort();
    el.remove();
  });

  it('nested forceTouchSensor deduplicates bubbling webkitmouseforce* events via claimedIndirect', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    const parentFrames: InputFrame[] = [];
    const childFrames: InputFrame[] = [];
    const ac = new AbortController();
    forceTouchSensor().connect(parent, (f) => parentFrames.push(f), ac.signal);
    forceTouchSensor().connect(child, (f) => childFrames.push(f), ac.signal);

    const ev = new MouseEvent('webkitmouseforcechanged', { bubbles: true, buttons: 1 });
    Object.defineProperty(ev, 'webkitForce', { value: 1.5 });
    child.dispatchEvent(ev);

    expect(childFrames.length).toBe(1);
    expect(parentFrames.length).toBe(0);

    ac.abort();
    parent.remove();
  });

  it('nested a11ySensor deduplicates committed AT clicks while letting non-tap children bubble to parent tap', () => {
    // 7a: tap child inside tap parent -> only child fires
    const p1 = document.createElement('div');
    const c1 = document.createElement('div');
    p1.appendChild(c1);
    document.body.appendChild(p1);
    const hits1: string[] = [];
    const hp1 = attach(p1, { gestures: tap({ onRecognize: () => hits1.push('parent') }), sensors: [a11ySensor()] });
    const hc1 = attach(c1, { gestures: tap({ onRecognize: () => hits1.push('child') }), sensors: [a11ySensor()] });
    c1.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    expect(hits1).toEqual(['child']);
    hc1.dispose();
    hp1.dispose();
    p1.remove();

    // 7b: pan-only child inside tap parent -> AT click bubbles to parent tap
    const p2 = document.createElement('div');
    const c2 = document.createElement('div');
    p2.appendChild(c2);
    document.body.appendChild(p2);
    const hits2: string[] = [];
    const hp2 = attach(p2, { gestures: tap({ onRecognize: () => hits2.push('parent') }), sensors: [a11ySensor()] });
    const hc2 = attach(c2, { gestures: pan(), sensors: [a11ySensor()] });
    c2.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    expect(hits2).toEqual(['parent']);
    hc2.dispose();
    hp2.dispose();
    p2.remove();
  });

  it('acquireKeyModifiers clears stuck modifier bits on unprevented contextmenu and reconciles on non-modifier key events', () => {
    const [mask, release] = acquireKeyModifiers(document);
    // Simulate Meta keydown whose keyup was swallowed by OS shortcut
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true }));
    expect(mask()).toBe(8);
    // Subsequent normal key event with metaKey: false must reconcile stuck Meta bit
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', metaKey: false }));
    expect(mask()).toBe(0);

    // Simulate Control held when an unprevented native contextmenu opens
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true }));
    expect(mask()).toBe(2);
    document.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(mask()).toBe(0);
    release();
  });

  it('readTextDirection honors explicit CSS direction: ltr override inside a [dir="rtl"] ancestor', () => {
    const parent = document.createElement('div');
    parent.setAttribute('dir', 'rtl');
    const child = document.createElement('div');
    child.style.direction = 'ltr';
    parent.appendChild(child);
    document.body.appendChild(parent);

    expect(readTextDirection(child)).toBe('ltr');
    expect(readTextDirection(parent)).toBe('rtl');
    parent.remove();
  });

  it('trackpadSensor classifies wheel momentum in CSS px before projector scales deltas', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const momentums: boolean[] = [];
    // Projector that shrinks CSS-px deltas by 1/50x (like zoomed-in world coordinates)
    const shrinkProjector = {
      id: 'shrink',
      invalidate() {},
      projectPoint: (x: number, y: number) => ({ x: x / 50, y: y / 50 }),
      projectDelta: (px: number, py: number, cx: number, cy: number) => ({ dx: (cx - px) / 50, dy: (cy - py) / 50 }),
    };
    const handle = attach(el, {
      gestures: pan({ acceptWheel: true, acceptMomentum: true }),
      projector: shrinkProjector,
      sensors: [trackpadSensor()],
      onFrame: (f) => {
        if (f.kind === 'indirect' && f.modality === 'scroll' && f.phase !== 'end') {
          momentums.push(f.isMomentum);
        }
      },
    });
    // Strong user flick (deltaY = 20, 15, 10, then re-accelerating to 30px!):
    // In CSS px: 20 -> 15 -> 10 (decelerating, momentum=true) -> 30 (> 10*1.25 AND > 4px, momentum resets to false!).
    // If classified AFTER 1/50 scaling, 30/50 = 0.6 <= 4px so momentum would STAY stuck true
    for (const dy of [20, 15, 10, 6, 30]) {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: dy, deltaMode: 0, bubbles: true, cancelable: true }));
    }
    expect(momentums[3]).toBe(true);
    expect(momentums[4]).toBe(false);

    handle.dispose();
    el.remove();
  });

  it('dispatcher uses capture phase so child stopPropagation() never strands active pointers, and cancels non-touch drags on unprevented contextmenu', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    // Simulate a hostile third-party child widget halting bubble-phase propagation (React 17-19 / third-party pattern)
    const thirdPartyHalt = Event.prototype.stopPropagation;
    child.addEventListener('pointermove', (e) => thirdPartyHalt.call(e));
    child.addEventListener('pointerup', (e) => thirdPartyHalt.call(e));

    const phases: string[] = [];
    const handle = attach(parent, {
      sensors: [pointerSensor()],
      gestures: pan({
        axis: 'both',
        slopPx: 0,
        onStart: () => phases.push('start'),
        onChange: () => phases.push('change'),
        onEnd: () => phases.push('end'),
        onCancel: (c) => phases.push(`cancel:${c.reason}`),
      }),
    });

    child.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 10 }));
    child.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 25, clientY: 0, buttons: 1, timeStamp: 26 }));
    child.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 25, clientY: 0, buttons: 0, timeStamp: 42 }));
    expect(phases).toEqual(['start', 'change', 'end']);

    // Unprevented mouse contextmenu cancels active drag
    phases.length = 0;
    parent.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 100 }));
    parent.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 20, clientY: 0, buttons: 1, timeStamp: 116 }));
    parent.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(phases).toEqual(['start', 'change', 'cancel:platform-cancel']);

    handle.dispose();
    parent.remove();
  });

  it('pointerSensor preserves multi-touch detach cancel-all, releases pointer capture, handles empty pointerType as unknown, keeps newest 32 coalesced, and guards null projection', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    const frames: InputFrame[] = [];

    const hasCapture = vi.fn(() => true);
    const releaseCapture = vi.fn();
    Object.assign(el, {
      setPointerCapture: vi.fn(),
      hasPointerCapture: hasCapture,
      releasePointerCapture: releaseCapture,
    });

    pointerSensor().connect(el, (f) => frames.push(f), ac.signal);

    // Empty pointerType -> 'unknown'
    const unknownDown = pe('pointerdown', { pointerId: 9, pointerType: '', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 5 });
    Object.defineProperty(unknownDown, 'isTrusted', { value: true });
    el.dispatchEvent(unknownDown);
    const firstDown = frames.at(-1);
    expect(firstDown?.kind === 'direct' && firstDown.changed[0]?.deviceKind).toBe('unknown');

    // Explicit capture & release on pointerup
    const epoch = firstDown?.kind === 'direct' ? firstDown.changed[0]?.epoch : undefined;
    expect(epoch).toBeDefined();
    if (epoch !== undefined) {
      for (const cb of getElementState(el).captureCallbacks ?? []) cb(epoch);
    }
    const unknownUp = pe('pointerup', { pointerId: 9, pointerType: '', isPrimary: true, clientX: 10, clientY: 10, buttons: 0, timeStamp: 20 });
    Object.defineProperty(unknownUp, 'isTrusted', { value: true });
    document.dispatchEvent(unknownUp);
    expect(releaseCapture).toHaveBeenCalledWith(9);

    // Detaching target while 2 touches are active cancels both contacts
    frames.length = 0;
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 100 }));
    el.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'touch', isPrimary: false, clientX: 50, clientY: 10, buttons: 1, timeStamp: 105 }));
    el.remove();
    document.dispatchEvent(pe('lostpointercapture', { pointerId: 1, pointerType: 'touch', timeStamp: 110 }));
    const last = frames.at(-1);
    expect(last?.kind === 'direct' && last.phase === 'cancel' && last.changed.length).toBe(2);
    expect(last?.kind === 'direct' && last.active.length).toBe(0);

    // Null projection retains previous coordinates instead of teleporting to raw clientX/clientY
    document.body.appendChild(el);
    let failProj = false;
    getElementState(el).projector = {
      id: 'test',
      invalidate() {},
      projectPoint: (x, y) => (failProj ? null : { x: x * 2, y: y * 2 }),
      projectDelta: () => ({ dx: 0, dy: 0 }),
    };
    el.dispatchEvent(pe('pointerdown', { pointerId: 3, pointerType: 'touch', isPrimary: true, clientX: 10, clientY: 20, buttons: 1, timeStamp: 200 }));
    failProj = true;
    document.dispatchEvent(pe('pointermove', { pointerId: 3, pointerType: 'touch', isPrimary: true, clientX: 999, clientY: 999, buttons: 1, timeStamp: 216 }));
    const moved = frames.at(-1);
    expect(moved?.kind === 'direct' && moved.changed[0]?.x).toBe(20);
    expect(moved?.kind === 'direct' && moved.changed[0]?.y).toBe(40);

    ac.abort();
    el.remove();
  });

  it('trackpadSensor handles Chrome Linux momentum:false fallback, Tick-#1 passthrough latch, nested dedup, and zero-delta ctrl+wheel guard', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    const parentFrames: InputFrame[] = [];
    const childFrames: InputFrame[] = [];
    const ac = new AbortController();

    // Child only intercepts horizontal scroll; parent intercepts everything
    getElementState(child).shouldInterceptWheel = (f) => (f.modality === 'scroll' && Math.abs(f.deltaX) > Math.abs(f.deltaY) ? 'intercept' : 'passthrough');
    getElementState(parent).shouldInterceptWheel = () => 'intercept';

    trackpadSensor({ idleTimeoutMs: 100 }).connect(child, (f) => childFrames.push(f), ac.signal);
    trackpadSensor({ idleTimeoutMs: 100 }).connect(parent, (f) => parentFrames.push(f), ac.signal);

    // 1. Nested dedup: horizontal wheel claimed by child must not also drive parent
    const hEv = we({ deltaX: 30, deltaY: 0, timeStamp: 10 });
    child.dispatchEvent(hEv);
    expect(hEv.defaultPrevented).toBe(true);
    expect(childFrames).toHaveLength(1);
    expect(parentFrames).toHaveLength(0);

    // 2. Chrome Linux emits momentum: false on all ticks -> lethargy fallback must still detect deceleration
    const el = document.createElement('div');
    document.body.appendChild(el);
    const elFrames: InputFrame[] = [];
    getElementState(el).shouldInterceptWheel = () => 'intercept';
    trackpadSensor({ idleTimeoutMs: 200 }).connect(el, (f) => elFrames.push(f), ac.signal);
    for (const [i, dy] of [40, 32, 24, 16, 10].entries()) {
      el.dispatchEvent(we({ deltaX: 0, deltaY: dy, momentum: false, timeStamp: 100 + i * 16 }));
    }
    const lastScroll = elFrames.at(-1);
    expect(lastScroll?.kind === 'indirect' && lastScroll.modality === 'scroll' && lastScroll.isMomentum).toBe(true);

    // 3. Zero-delta ctrl+wheel (macOS smartMagnify / kGesturePinchEnd) is ignored
    const lenBefore = elFrames.length;
    el.dispatchEvent(we({ ctrlKey: true, deltaX: 0, deltaY: 0, timeStamp: 300 }));
    expect(elFrames.length).toBe(lenBefore);

    ac.abort();
    parent.remove();
    el.remove();
  });

  it('a11ySensor ignores Ctrl/Meta/Alt shortcuts and IME composition, activates Space/Enter on div[tabindex=0], and only prevents Escape when active', () => {
    const el = document.createElement('div');
    el.tabIndex = 0;
    document.body.appendChild(el);
    const seen: SemanticActionFrame[] = [];
    const ac = new AbortController();

    a11ySensor().connect(el, (f) => {
      if (f.kind === 'semantic') seen.push(f);
    }, ac.signal);

    // Ctrl+ '=' (browser zoom) and Alt+ArrowLeft (browser back) must not be hijacked
    const ctrlZoom = new KeyboardEvent('keydown', { key: '=', ctrlKey: true, bubbles: true, cancelable: true });
    const altBack = new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true });
    el.dispatchEvent(ctrlZoom);
    el.dispatchEvent(altBack);
    expect(ctrlZoom.defaultPrevented).toBe(false);
    expect(altBack.defaultPrevented).toBe(false);
    expect(seen).toHaveLength(0);

    // IME composing keydown is ignored
    const imeKey = new KeyboardEvent('keydown', { key: 'ArrowRight', isComposing: true, bubbles: true, cancelable: true });
    el.dispatchEvent(imeKey);
    expect(seen).toHaveLength(0);

    // Enter / Space on non-native focusable div[tabindex=0] triggers semantic tap
    const enterEv = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    el.dispatchEvent(enterEv);
    expect(enterEv.defaultPrevented).toBe(true);
    expect(seen.at(-1)?.action).toBe('tap');

    // Escape when no session is active does not call preventDefault() (lets native dialogs close)
    const escEv = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    el.dispatchEvent(escEv);
    expect(escEv.defaultPrevented).toBe(false);

    ac.abort();
    el.remove();
  });

  it('hoverSensor excludes touch by default, forceTouchSensor ends on window pointerup, and pointerLockSensor drops late first warp & handles void requestPointerLock', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();

    // 1. hoverSensor excludes touch by default
    const hoverFrames: InputFrame[] = [];
    hoverSensor().connect(el, (f) => hoverFrames.push(f), ac.signal);
    el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'touch', buttons: 0, clientX: 10, clientY: 10, timeStamp: 10 }));
    el.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', buttons: 0, clientX: 20, clientY: 20, timeStamp: 20 }));
    expect(hoverFrames).toHaveLength(1);
    expect(hoverFrames[0]?.kind === 'direct' && hoverFrames[0].changed[0]?.deviceKind).toBe('mouse');

    // 2. forceTouchSensor emits end on window pointerup while active
    const forceFrames: InputFrame[] = [];
    forceTouchSensor().connect(el, (f) => forceFrames.push(f), ac.signal);
    el.dispatchEvent(Object.assign(new Event('webkitmouseforcechanged', { bubbles: true }), { webkitForce: 1.5, buttons: 1, clientX: 5, clientY: 5 }));
    window.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', buttons: 0, timeStamp: 50 }));
    const lastForce = forceFrames.at(-1);
    expect(lastForce?.kind === 'indirect' && lastForce.phase).toBe('end');

    // 3. requestSmartPointerLock handles Safari void return cleanly
    (el as unknown as { requestPointerLock: () => void }).requestPointerLock = vi.fn(() => undefined);
    await expect(requestSmartPointerLock(el)).resolves.toBeUndefined();

    // 4. pointerLockSensor drops first-move warp even if >50ms elapsed after lock
    const plFrames: InputFrame[] = [];
    pointerLockSensor().connect(el, (f) => plFrames.push(f), ac.signal);
    Object.defineProperty(document, 'pointerLockElement', { value: el, configurable: true });
    document.dispatchEvent(new Event('pointerlockchange'));
    const lateWarp = new MouseEvent('pointermove', { bubbles: true });
    Object.defineProperties(lateWarp, { movementX: { value: 600 }, movementY: { value: 0 }, timeStamp: { value: 500 } });
    document.dispatchEvent(lateWarp);
    expect(plFrames).toHaveLength(0);
    Object.defineProperty(document, 'pointerLockElement', { value: null, configurable: true });
    document.dispatchEvent(new Event('pointerlockchange'));

    ac.abort();
    el.remove();
  });

  it('wheel start after a failed pointer stream cleanly intercepts and closes, and Tick-#1 passthrough never leaks into sink', async () => {
    vi.useFakeTimers();
    try {
      const el = document.createElement('div');
      document.body.appendChild(el);
      const states: string[] = [];

      const handle = attach(el, {
        sensors: [pointerSensor(), trackpadSensor({ idleTimeoutMs: 80 })],
        gestures: pan({ axis: 'both' }),
        onEmit: (snap) => states.push(`${snap.kind}:${snap.state}`),
      });

      // Right-button mouse down puts pan() into terminal 'failed' state without going live
      el.dispatchEvent(
        pe('pointerdown', {
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          button: 2,
          buttons: 2,
          clientX: 40,
          clientY: 40,
          timeStamp: 10,
        }),
      );

      // Fresh wheel start must still intercept, begin pan, and cleanly close after idleTimeoutMs
      const wheelEv = we({ deltaX: 20, deltaY: -30, timeStamp: 25 });
      el.dispatchEvent(wheelEv);
      expect(wheelEv.defaultPrevented).toBe(true);
      expect(states).toEqual(['pan:began']);

      vi.advanceTimersByTime(100);
      expect(states).toEqual(['pan:began', 'pan:ended']);
      expect(handle.session.isActive).toBe(false);

      // Separate element: Tick-#1 passthrough must not leak into sink(frame)
      const pt = document.createElement('div');
      document.body.appendChild(pt);
      const ac = new AbortController();
      const leaked: InputFrame[] = [];
      getElementState(pt).shouldInterceptWheel = () => 'passthrough';
      trackpadSensor({ idleTimeoutMs: 80 }).connect(pt, (f) => leaked.push(f), ac.signal);
      const ptWheel = we({ deltaX: 0, deltaY: 30, timeStamp: 200 });
      pt.dispatchEvent(ptWheel);
      expect(ptWheel.defaultPrevented).toBe(false);
      expect(leaked).toHaveLength(0);

      ac.abort();
      handle.dispose();
      el.remove();
      pt.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('never calls projector.sync() inside wheel and guards synchronous lostpointercapture re-entrancy', () => {
    // 1. wheel must never call projector.sync() (zero hot-path reflows); cold pointerenter may sync instead
    const el = document.createElement('div');
    document.body.appendChild(el);
    let syncCalls = 0;
    const spyProjector = {
      id: 'spy',
      invalidate() {},
      sync() {
        syncCalls++;
      },
      projectPoint(x: number, y: number) {
        return { x, y };
      },
      projectDelta(px: number, py: number, cx: number, cy: number) {
        return { dx: cx - px, dy: cy - py };
      },
    };
    const hWheel = attach(el, {
      sensors: [trackpadSensor()],
      gestures: pan({ acceptWheel: true }),
      projector: spyProjector,
    });
    syncCalls = 0;
    // Cold pointerenter when idle may sync the projector
    el.dispatchEvent(new Event('pointerenter'));
    expect(syncCalls).toBe(1);
    // Wheel events must never call projector.sync()
    el.dispatchEvent(we({ deltaX: 0, deltaY: 20, deltaMode: 0, timeStamp: 10 }));
    el.dispatchEvent(we({ deltaX: 0, deltaY: 20, deltaMode: 0, timeStamp: 26 }));
    expect(syncCalls).toBe(1);
    hWheel.dispose();

    // 2. Synchronous lostpointercapture fired during releasePointerCapture must not re-enter with stale contact state
    const capEl = document.createElement('div');
    document.body.appendChild(capEl);
    const phases: string[] = [];
    capEl.setPointerCapture = vi.fn();
    capEl.hasPointerCapture = () => true;
    capEl.releasePointerCapture = (pid: number) => {
      capEl.dispatchEvent(pe('lostpointercapture', { pointerId: pid, pointerType: 'touch', isPrimary: true, timeStamp: 32 }));
    };
    const hCap = attach(capEl, {
      sensors: [pointerSensor()],
      gestures: pan({ slopPx: 5 }),
      onFrame: (f) => {
        if (f.kind === 'direct') phases.push(f.phase);
      },
    });
    capEl.dispatchEvent(pe('pointerdown', { pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 0 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: 25, clientY: 0, buttons: 1, timeStamp: 16 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: 25, clientY: 0, buttons: 0, timeStamp: 32 }));
    // Exactly one up and zero spurious cancel from synchronous lostpointercapture
    expect(phases).toEqual(['down', 'move', 'up']);
    hCap.dispose();
    capEl.remove();
    el.remove();
  });
});
