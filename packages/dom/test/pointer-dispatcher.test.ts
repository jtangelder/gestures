// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { DirectContactFrame, InputFrame } from '@gestures/core';
import { getDocumentDispatcher } from '../src/dispatcher.js';
import { bindInputGuards } from '../src/plugins.js';
import { getElementState } from '../src/sensor-state.js';
import { pointerSensor } from '../src/sensors/pointer.js';

function makePointerEvent(
  type: string,
  init: Partial<PointerEventInit> & { pointerId?: number; pointerType?: string; isPrimary?: boolean } = {},
): PointerEvent {
  const ev = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    pointerId: 1,
    pointerType: 'touch',
    isPrimary: true,
    clientX: 0,
    clientY: 0,
    width: 10,
    height: 10,
    pressure: 0.5,
    button: 0,
    buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
    ...init,
  });
  return ev;
}

describe('DocumentDispatcher & BrowserPointerSensor (Task 11: T01–T09, T12, T33)', () => {
  it('lazily binds document/window listeners ONLY while contacts > 0 and aborts cleanly at 0', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    const frames: InputFrame[] = [];
    const disp = getDocumentDispatcher(document);

    expect(disp.isArmed).toBe(false);
    pointerSensor().connect(el, (f) => frames.push(f), ac.signal);
    expect(disp.isArmed).toBe(false);

    el.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 1, clientX: 20, clientY: 30 }));
    expect(disp.isArmed).toBe(true);
    expect(frames).toHaveLength(1);

    document.dispatchEvent(makePointerEvent('pointerup', { pointerId: 1, clientX: 20, clientY: 30 }));
    expect(disp.isArmed).toBe(false);
    expect(frames).toHaveLength(2);

    ac.abort();
    el.remove();
  });

  it('T02 & CB-10: preserves non-primary finger-walking and purges all leaked touches of same deviceKind on fresh primary down', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    const frames: DirectContactFrame[] = [];
    pointerSensor().connect(el, (f) => {
      if (f.kind === 'direct') frames.push(f);
    }, ac.signal);

    // Real finger-walk: Finger 1 (primary) down, Finger 2 (non-primary) down, Finger 1 lifts cleanly, Finger 3 (non-primary) joins #2
    el.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 1, isPrimary: true, clientX: 10, clientY: 10 }));
    el.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 2, isPrimary: false, clientX: 50, clientY: 10 }));
    document.dispatchEvent(makePointerEvent('pointerup', { pointerId: 1, isPrimary: true, clientX: 10, clientY: 10, buttons: 0 }));
    el.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 3, isPrimary: false, clientX: 90, clientY: 10 }));
    expect(frames.at(-1)?.active.map((c) => c.pointerId).sort()).toEqual([2, 3]);

    // Both non-primary #2 and #3 leak without pointerup; pen contact #10 is active; fresh touch #4 (isPrimary: true) lands
    // -> must reap BOTH leaked touches (#2 and #3) while keeping active pen #10 untouched!
    el.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 10, pointerType: 'pen', isPrimary: true, clientX: 30, clientY: 30 }));
    el.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 4, pointerType: 'touch', isPrimary: true, clientX: 70, clientY: 10 }));
    expect(frames.at(-1)?.active.map((c) => `${c.deviceKind}:${c.pointerId}`).sort()).toEqual(['pen:10', 'touch:4']);

    ac.abort();
    el.remove();
  });

  it('T03 & W01: synthesizes terminal cancel/lostpointercapture coords from last valid sample (never 0,0) and defaults altitudeAngle to pi/2', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    const frames: DirectContactFrame[] = [];
    pointerSensor().connect(el, (f) => {
      if (f.kind === 'direct') frames.push(f);
    }, ac.signal);

    el.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 0, pointerType: 'touch', clientX: 120, clientY: 240, pressure: 0 }));
    const downContact = frames[0]?.active[0];
    expect(downContact?.pointerId).toBe(0); // Firefox pointerId === 0 preserved!
    expect(downContact?.altitudeAngle).toBeCloseTo(Math.PI / 2, 6);
    expect(downContact?.hasPressure).toBe(false); // Safari pressure === 0 -> hasPressure: false

    // Browser fires pointercancel at bogus (0, 0) -> MUST synthesize (120, 240)!
    document.dispatchEvent(makePointerEvent('pointercancel', { pointerId: 0, pointerType: 'touch', clientX: 0, clientY: 0 }));
    const cancelFrame = frames.at(-1);
    expect(cancelFrame?.phase).toBe('cancel');
    expect(cancelFrame?.changed[0]?.x).toBe(120);
    expect(cancelFrame?.changed[0]?.y).toBe(240);
    expect(cancelFrame?.active).toHaveLength(0);

    ac.abort();
    el.remove();
  });

  it('handles mouse chorded buttons (phase: chord), eraser detection, window blur cleanup, and detached lostpointercapture reaping', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    const frames: DirectContactFrame[] = [];
    pointerSensor().connect(el, (f) => {
      if (f.kind === 'direct') frames.push(f);
    }, ac.signal);

    el.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 1, pointerType: 'pen', button: 0, buttons: 1, clientX: 40, clientY: 40 }));
    // Chorded barrel/eraser button press during active contact
    document.dispatchEvent(makePointerEvent('pointermove', { pointerId: 1, pointerType: 'pen', button: 5, buttons: 33, clientX: 42, clientY: 40 }));
    expect(frames.at(-1)?.phase).toBe('chord');
    expect(frames.at(-1)?.changed[0]?.isEraser).toBe(true);

    // Window blur cleans up all active contacts cleanly
    window.dispatchEvent(new Event('blur'));
    expect(frames.at(-1)?.phase).toBe('cancel');
    expect(frames.at(-1)?.active).toHaveLength(0);

    // Detached element reaped via document lostpointercapture without MutationObserver
    el.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 7, pointerType: 'touch', clientX: 80, clientY: 80 }));
    el.remove();
    const lpc = makePointerEvent('lostpointercapture', { pointerId: 7, pointerType: 'touch', clientX: 0, clientY: 0 });
    Object.defineProperty(lpc, 'target', { value: el });
    document.dispatchEvent(lpc);
    expect(frames.at(-1)?.phase).toBe('cancel');
    expect(frames.at(-1)?.changed[0]?.x).toBe(80);

    ac.abort();
  });

  it('does NOT cancel active touch contact when connected child loses implicit capture during surface capture handoff', () => {
    const surface = document.createElement('div');
    const child = document.createElement('strong');
    child.textContent = 'Center Card';
    surface.appendChild(child);
    document.body.appendChild(surface);

    const ac = new AbortController();
    const frames: DirectContactFrame[] = [];
    surface.setPointerCapture = () => {};
    pointerSensor().connect(surface, (f) => {
      if (f.kind === 'direct') frames.push(f);
    }, ac.signal);

    // Touch starts on child element (bubbles to surface)
    const down = makePointerEvent('pointerdown', { pointerId: 5, pointerType: 'touch', clientX: 100, clientY: 100 });
    Object.defineProperty(down, 'isTrusted', { value: true });
    child.dispatchEvent(down);
    const ep = frames.at(-1)?.active[0]?.epoch;
    expect(ep).toBeDefined();

    // Surface calls deferred setPointerCapture -> sets tr.captured = true -> browser fires lostpointercapture on CONNECTED child!
    if (ep !== undefined) getElementState(surface).captureCallbacks?.forEach((cb) => cb(ep));
    const childLpc = makePointerEvent('lostpointercapture', { pointerId: 5, pointerType: 'touch', clientX: 110, clientY: 100 });
    Object.defineProperties(childLpc, { target: { value: child }, isTrusted: { value: true } });
    document.dispatchEvent(childLpc);

    // Contact MUST remain active — NOT cancelled!
    expect(frames.at(-1)?.phase).toBe('down');
    const move = makePointerEvent('pointermove', { pointerId: 5, pointerType: 'touch', clientX: 140, clientY: 100 });
    Object.defineProperty(move, 'isTrusted', { value: true });
    document.dispatchEvent(move);
    expect(frames.at(-1)?.phase).toBe('move');
    expect(frames.at(-1)?.active).toHaveLength(1);

    // Subsequent lostpointercapture on a DETACHED child DOES reap/cancel (W5)
    child.remove();
    const detachedLpc = makePointerEvent('lostpointercapture', { pointerId: 5, pointerType: 'touch', clientX: 0, clientY: 0 });
    Object.defineProperties(detachedLpc, { target: { value: child }, isTrusted: { value: true } });
    document.dispatchEvent(detachedLpc);
    expect(frames.at(-1)?.phase).toBe('cancel');
    expect(frames.at(-1)?.changed[0]?.x).toBe(140);

    ac.abort();
    surface.remove();
  });

  it('caps active contacts at 32 via oldest-stale LRU eviction and ignores events during IME composition', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    const frames: DirectContactFrame[] = [];
    pointerSensor().connect(el, (f) => {
      if (f.kind === 'direct') frames.push(f);
    }, ac.signal);

    for (let i = 1; i <= 35; i++) {
      el.dispatchEvent(makePointerEvent('pointerdown', { pointerId: i, isPrimary: false, clientX: i, clientY: i }));
    }
    expect(frames.at(-1)?.active.length).toBe(32);

    // Clear via blur
    window.dispatchEvent(new Event('blur'));
    const beforeIme = frames.length;

    // IME composition suppresses pointerdown until compositionend when input guards are bound
    bindInputGuards(document, ac.signal);
    el.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    el.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 99, clientX: 10, clientY: 10 }));
    expect(frames.length).toBe(beforeIme);

    el.dispatchEvent(new Event('compositionend', { bubbles: true }));
    ac.abort();
    el.remove();
  });

  it('dispatches descendants before ancestors reliably with 3+ active surfaces and caches order across pointermoves', () => {
    const outer = document.createElement('div');
    const sibling = document.createElement('div');
    const inner = document.createElement('div');
    outer.appendChild(inner);
    document.body.append(outer, sibling);

    const dispatcher = getDocumentDispatcher(document);
    const order: string[] = [];
    const fnOuter = () => order.push('outer');
    const fnSibling = () => order.push('sibling');
    const fnInner = () => order.push('inner');

    // Insertion order [outer, sibling, inner]: non-transitive comparator left outer before inner in V8
    dispatcher.setActive(fnOuter, true, outer);
    dispatcher.setActive(fnSibling, true, sibling);
    dispatcher.setActive(fnInner, true, inner);

    const cmpSpy = vi.spyOn(outer, 'compareDocumentPosition');
    document.dispatchEvent(makePointerEvent('pointermove', { pointerId: 1, clientX: 10, clientY: 10 }));
    document.dispatchEvent(makePointerEvent('pointermove', { pointerId: 1, clientX: 20, clientY: 20 }));

    expect(order.indexOf('inner')).toBeLessThan(order.indexOf('outer'));
    // Order should be cached in setActive rather than re-sorting on every pointermove
    expect(cmpSpy).not.toHaveBeenCalled();

    dispatcher.setActive(fnOuter, false);
    dispatcher.setActive(fnSibling, false);
    dispatcher.setActive(fnInner, false);
    cmpSpy.mockRestore();
    outer.remove();
    sibling.remove();
  });
});
