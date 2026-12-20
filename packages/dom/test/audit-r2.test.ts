// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { ContactEpoch, CoordinateProjector, DirectContactFrame, IndirectDeltaFrame, IndirectScrollFrame, InputFrame, SemanticActionFrame } from '@gestures/core';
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
import { bindDismiss, observeDevicePixelRatio, onScrollEnd } from '../src/helpers.js';
import {
  getDocumentTouchCount,
  getElementState,
  getLastDocumentTouchTime,
  getOwnerDocument,
  getOwnerWindow,
  isEditableElement,
  isTextEditableElement,
  recordDocumentTouchTime,
} from '../src/sensor-state.js';

function pe(
  type: string,
  init: PointerEventInit & {
    timeStamp?: number;
    altitudeAngle?: number;
    azimuthAngle?: number;
    persistentDeviceId?: number;
    coalesced?: PointerEvent[];
  } = {},
): PointerEvent {
  const { timeStamp, altitudeAngle, azimuthAngle, persistentDeviceId, coalesced, ...rest } = init;
  const ev = new PointerEvent(type, { bubbles: true, cancelable: true, ...rest });
  if (timeStamp !== undefined) Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
  if (altitudeAngle !== undefined) Object.defineProperty(ev, 'altitudeAngle', { value: altitudeAngle, configurable: true });
  if (azimuthAngle !== undefined) Object.defineProperty(ev, 'azimuthAngle', { value: azimuthAngle, configurable: true });
  if (persistentDeviceId !== undefined) {
    Object.defineProperty(ev, 'persistentDeviceId', { value: persistentDeviceId, configurable: true });
  }
  if (coalesced !== undefined) {
    Object.defineProperty(ev, 'getCoalescedEvents', { value: () => coalesced, configurable: true });
  }
  return ev;
}

function we(init: WheelEventInit & { timeStamp?: number } = {}): WheelEvent {
  const { timeStamp, ...rest } = init;
  const ev = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...rest });
  if (init.ctrlKey !== undefined && ev.ctrlKey !== init.ctrlKey) {
    Object.defineProperty(ev, 'ctrlKey', { value: init.ctrlKey, configurable: true });
  }
  if (init.shiftKey !== undefined && ev.shiftKey !== init.shiftKey) {
    Object.defineProperty(ev, 'shiftKey', { value: init.shiftKey, configurable: true });
  }
  if (timeStamp !== undefined) Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
  return ev;
}

describe('@gestures/dom Round 2 audit fixes (Ch. 32-39)', () => {
  it('sensor-state: editable/text-editable detection across Text nodes, contenteditable islands, and input types (W108/W112/W119)', () => {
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

  it('attach.adopt() and pointerSensor cross-realm rebinding cleanly migrate documents and cancel on pointerlockchange (W119/W125/T78)', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const invalidate = vi.fn();
    const projector: CoordinateProjector = {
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

    // Pointer lock change while armed cancels active direct drag with 'environment-change' (W125)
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

  it('pointerSensor: W101 >=4ms coalesced downsampling, W115 stylus telemetry/eraser/pressure, W7 chord release, T82 clamp, W124 LRU cancel', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const clampArgs: Array<boolean | undefined> = [];
    const projector: CoordinateProjector = {
      projectPoint: (x, y, clamp) => {
        clampArgs.push(clamp);
        return { x, y };
      },
      projectDelta: (x1, y1, x2, y2) => ({ dx: x2 - x1, dy: y2 - y1 }),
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

    // 1. W115: Apple Pencil USB-C pressure===0 fallback -> 0.5 (hasPressure: false), altitudeAngle===0 w/ zero tilt -> PI/2, persistentDeviceId > 0, sticky eraser on up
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

    // 2. W101: 40 coalesced samples at 0.5ms spacing -> time-bucketed retaining oldest [0] and newest [last]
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

    // 3. W7 / W115: chord release of startMask button on pointermove emits 'up'
    frames.length = 0;
    el.dispatchEvent(pe('pointerdown', { pointerId: 20, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, button: 0, buttons: 1, timeStamp: 200 }));
    el.dispatchEvent(pe('pointermove', { pointerId: 20, pointerType: 'mouse', isPrimary: true, clientX: 5, clientY: 0, button: 2, buttons: 3, timeStamp: 210 }));
    expect(frames.at(-1)?.phase).toBe('chord');
    el.dispatchEvent(pe('pointermove', { pointerId: 20, pointerType: 'mouse', isPrimary: true, clientX: 8, clientY: 0, button: 0, buttons: 2, timeStamp: 220 }));
    expect(frames.at(-1)?.phase).toBe('up');
    expect(frames.at(-1)?.active.length).toBe(0);

    // 4. W124: LRU eviction at 33rd contact emits explicit cancel frame for victim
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

  it('trackpadSensor: W98 Shift+Wheel horizontal scroll, W125 blur/visibility cancel, T82 null projection guard', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    let allowProject = false;
    const projector: CoordinateProjector = {
      projectPoint: (x, y) => (allowProject ? { x, y } : null),
      projectDelta: (x1, y1, x2, y2) => ({ dx: x2 - x1, dy: y2 - y1 }),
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

    // T82: null projection when idle rejects before preventDefault()
    const rejected = we({ deltaX: 0, deltaY: 20, deltaMode: 0, timeStamp: 10 });
    el.dispatchEvent(rejected);
    expect(rejected.defaultPrevented).toBe(false);
    expect(frames.length).toBe(0);

    // W98: Shift + vertical wheel maps to horizontal deltaX
    allowProject = true;
    const shiftWheel = we({ deltaX: 0, deltaY: 40, shiftKey: true, deltaMode: 0, timeStamp: 20 });
    el.dispatchEvent(shiftWheel);
    expect(shiftWheel.defaultPrevented).toBe(true);
    expect(frames[0]?.deltaX).toBe(40);
    expect(frames[0]?.deltaY).toBe(0);

    // W125: window blur cancels active wheel session immediately
    window.dispatchEvent(new Event('blur'));
    expect(frames.at(-1)?.phase).toBe('cancel');

    handle.dispose();
    el.remove();
  });

  it('hoverSensor: W16 document-wide post-touch suppression and W114 activePenCount suppression', () => {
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

    // Touch on el1 suppresses synthetic mouse hover on el2 within 500ms (W16 document-wide)
    el1.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 5, clientY: 5, buttons: 1, timeStamp: 1000 }));
    el1.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 5, clientY: 5, buttons: 0, timeStamp: 1020 }));
    el2.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 10, clientY: 10, buttons: 0, timeStamp: 1200 }));
    expect(hoverFrames.length).toBe(0);

    // After 500ms, mouse hover resumes
    el2.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 12, clientY: 12, buttons: 0, timeStamp: 1600 }));
    expect(hoverFrames.length).toBe(1);

    // W114: active pen contact suppresses concurrent iPadOS split-pipeline pen hover
    el2.dispatchEvent(pe('pointerdown', { pointerId: 3, pointerType: 'pen', isPrimary: true, clientX: 12, clientY: 12, buttons: 1, timeStamp: 1700 }));
    el2.dispatchEvent(pe('pointermove', { pointerId: 4, pointerType: 'pen', isPrimary: false, clientX: 14, clientY: 14, buttons: 0, timeStamp: 1710 }));
    expect(hoverFrames.length).toBe(1);

    h1.dispose();
    h2.dispose();
    el1.remove();
    el2.remove();
  });

  it('pointerLockSensor & forceTouchSensor: W123 NaN/(0,0) guard, W121 moveBefore lock check, W125 blur/pagehide cancel', () => {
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

    // Drop NaN and initial (0, 0) ping before seenFirstMove (W123)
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

    // W125: window blur cancels active pointer-lock session
    window.dispatchEvent(new Event('blur'));
    expect(deltaFrames.at(-1)?.phase).toBe('cancel');

    // Re-lock and verify W121 synchronous lock drop detection
    lockedEl = el;
    document.dispatchEvent(new Event('pointerlockchange'));
    lockedEl = null;
    const afterDrop = pe('pointermove', { timeStamp: 40 });
    Object.defineProperty(afterDrop, 'movementX', { value: 5 });
    Object.defineProperty(afterDrop, 'movementY', { value: 0 });
    document.dispatchEvent(afterDrop);
    expect(deltaFrames.at(-1)?.phase).toBe('end');

    hLock.dispose();

    // Force Touch pagehide cancel (W125)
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

  it('a11ySensor & bindDismiss: W104 nested button check + AT click dedup, W107 slider RTL/Page/Home/End + CloseWatcher', () => {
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

    // Click on <span> inside <button> is NOT hijacked by outer surface (W104 ancestor walk)
    icon.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    expect(taps).toBe(0);

    // Physical touch tap followed by click fires tap strictly ONCE (deduped via pendingPointerClickTime)
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 100 }));
    el.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 10, clientY: 10, buttons: 0, timeStamp: 140 }));
    const physClick = new MouseEvent('click', { bubbles: true, detail: 1 });
    Object.defineProperty(physClick, 'timeStamp', { value: 160 });
    el.dispatchEvent(physClick);
    expect(taps).toBe(1);

    // Orphan AT click only 100ms later (<600ms!) still succeeds because pendingPointerClickTime was consumed!
    const atClick = new MouseEvent('click', { bubbles: true, detail: 1 });
    Object.defineProperty(atClick, 'timeStamp', { value: 260 });
    el.dispatchEvent(atClick);
    expect(taps).toBe(2);

    // W107 / CB-12: RTL horizontal slider keeps ArrowRight physical +24 (logical -24 decrease), maps ArrowUp/PageUp to -step/-pageStep toward RTL max (logical +increase), and supports Home/End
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

    // defaultPrevented keydown is ignored (W107)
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

  it('motion: onScrollEnd visualViewport check and observeDevicePixelRatio', () => {
    vi.useFakeTimers();
    const fakeVV = new EventTarget();
    const cb = vi.fn();
    // Simulate a window that HAS onscrollend, while visualViewport does NOT (WebKit bug 300493)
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

  it('webkitGestureSensor rejects null projection before preventDefault (T82) and lazily binds only when GestureEvent is needed (CB-02)', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const origGE = Object.getOwnPropertyDescriptor(window, 'GestureEvent');
    Object.defineProperty(window, 'GestureEvent', { value: function GestureEvent() {}, configurable: true });

    const addSpy = vi.spyOn(el, 'addEventListener');
    const hTap = attach(el, {
      sensors: [pointerSensor(), webkitGestureSensor()],
      gestures: tap(),
    });
    // CB-02 / W47: tap-only surface MUST NOT register passive:false gesturestart/gesturechange on iOS WebKit
    expect(addSpy.mock.calls.some(([t]) => t === 'gesturestart')).toBe(false);

    // Updating gestures to pinch() dynamically binds GestureEvent listeners; reverting to tap() unbinds them
    hTap.update({ gestures: pinch() });
    expect(addSpy.mock.calls.some(([t]) => t === 'gesturestart')).toBe(true);
    hTap.dispose();
    addSpy.mockRestore();

    const projector: CoordinateProjector = {
      projectPoint: () => null,
      projectDelta: () => ({ dx: 0, dy: 0 }),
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

  it('CB-08 / CB-10 / CB-11 / CB-12: key-tracked modifiers & momentum latch, detached child multi-touch reap & untrusted indirect lock-in, barrier cancel, and Shadow DOM RTL slider', () => {
    const origGE = Object.getOwnPropertyDescriptor(window, 'GestureEvent');
    Object.defineProperty(window, 'GestureEvent', { value: function GestureEvent() {}, configurable: true });

    // 1. CB-08: iPadOS Shift+Wheel with event.shiftKey === false (via window keydown) swaps vertical wheel to horizontal,
    // quantized +1px tail [24, 18, 19, 14, 15] classifies momentum, and momentum ticks stay preventDefault()-ed after pan intercepts!
    const wheelEl = document.createElement('div');
    document.body.appendChild(wheelEl);
    const wheelFrames: InputFrame[] = [];
    const hWheel = attach(wheelEl, {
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
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', bubbles: true }));
    hWheel.dispose();
    wheelEl.remove();

    // 2. CB-10: Rejected null-projected pointerdown does not mutate lastPointerType; detached child lostpointercapture reaps ALL multi-touch contacts;
    // trusted force-touch ignores untrusted window mouseup
    const surface = document.createElement('div');
    const childCard = document.createElement('div');
    surface.appendChild(childCard);
    document.body.appendChild(surface);
    getElementState(surface).lastPointerType = 'pen';
    let allowProject = false;
    const directFrames: DirectContactFrame[] = [];
    const hPtr = attach(surface, {
      projector: {
        projectPoint: (x, y) => (allowProject ? { x, y } : null),
        projectDelta: (x0, y0, x1, y1) => ({ dx: x1 - x0, dy: y1 - y0 }),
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
    hPtr.dispose();

    const forceFrames: InputFrame[] = [];
    const hForce = attach(surface, {
      sensors: [forceTouchSensor()],
      gestures: tap(),
      onFrame: (f) => forceFrames.push(f),
    });
    const fDown = new MouseEvent('webkitmouseforcedown', { bubbles: true, buttons: 1, clientX: 20, clientY: 20 });
    Object.defineProperty(fDown, 'webkitForce', { value: 2 });
    Object.defineProperty(fDown, 'isTrusted', { value: true });
    surface.dispatchEvent(fDown);
    expect(forceFrames).toHaveLength(1);
    // Untrusted synthetic mouseup on window MUST NOT kill active trusted Force Touch
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    expect(forceFrames).toHaveLength(1);
    const trustedUp = new MouseEvent('mouseup', { bubbles: true });
    Object.defineProperty(trustedUp, 'isTrusted', { value: true });
    window.dispatchEvent(trustedUp);
    expect(forceFrames.at(-1)).toMatchObject({ kind: 'indirect', modality: 'force', phase: 'end' });
    hForce.dispose();
    surface.remove();

    // 3. CB-11: DocumentCoordinator active barrier cancels blocked surface cleanly without firing onStart/onChange split-brain
    const outer = document.createElement('div');
    const inner = document.createElement('div');
    outer.appendChild(inner);
    document.body.appendChild(outer);
    const coord = getDocumentCoordinator(document);
    let innerStarts = 0;
    let innerChanges = 0;
    const hOuter = attachSurface(outer, { gestures: pan({ slopPx: 50 }) });
    const hInner = attachSurface(inner, {
      gestures: pan({
        slopPx: 4,
        onStart: () => { innerStarts++; },
        onChange: () => { innerChanges++; },
      }),
    });
    let capturedEpoch: ContactEpoch | null = null;
    const hSpy = attach(inner, {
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
    if (capturedEpoch !== null) coord.releaseBarrier(capturedEpoch, hOuter.session.surfaceId);
    hSpy.dispose();
    hInner.dispose();
    hOuter.dispose();
    outer.remove();

    // 4. CB-12: Shadow DOM host dir="rtl" is detected by inner role="slider" and horizontal pan({ axis: 'x' }) responds to ArrowUp
    const host = document.createElement('div');
    host.setAttribute('dir', 'rtl');
    document.body.appendChild(host);
    const sr = host.attachShadow({ mode: 'open' });
    const shadowSlider = document.createElement('div');
    shadowSlider.setAttribute('role', 'slider');
    shadowSlider.tabIndex = 0;
    sr.appendChild(shadowSlider);
    let logicalStep = 0;
    const hShadow = attachSurface(shadowSlider, {
      gestures: pan({
        axis: 'x',
        onChange: (p) => { logicalStep += p.logical.inlineHandle; },
      }),
    });
    shadowSlider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    expect(logicalStep).toBe(24);
    hShadow.dispose();
    host.remove();

    if (origGE) Object.defineProperty(window, 'GestureEvent', origGE);
    else delete (window as { GestureEvent?: unknown }).GestureEvent;
  });
});
