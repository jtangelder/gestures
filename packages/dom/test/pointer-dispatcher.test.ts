// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { DirectContactFrame, InputFrame } from '@gestures/core';
import { getDocumentDispatcher } from '../src/dispatcher.js';
import { bindInputGuards } from '../src/plugins/input-guards.js';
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

describe('DocumentDispatcher & BrowserPointerSensor', () => {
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

  it('preserves non-primary finger-walking and purges all leaked touches of same deviceKind on fresh primary down', () => {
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
    // -> must reap both leaked touches (#2 and #3) while keeping active pen #10 untouched
    el.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 10, pointerType: 'pen', isPrimary: true, clientX: 30, clientY: 30 }));
    el.dispatchEvent(makePointerEvent('pointerdown', { pointerId: 4, pointerType: 'touch', isPrimary: true, clientX: 70, clientY: 10 }));
    expect(frames.at(-1)?.active.map((c) => `${c.deviceKind}:${c.pointerId}`).sort()).toEqual(['pen:10', 'touch:4']);

    ac.abort();
    el.remove();
  });

  it('synthesizes terminal cancel/lostpointercapture coords from last valid sample (never 0,0) and defaults altitudeAngle to pi/2', () => {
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

    // Browser fires pointercancel at bogus (0, 0) -> must synthesize (120, 240)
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

    // Surface calls deferred setPointerCapture -> sets tr.captured = true -> browser fires lostpointercapture on CONNECTED child
    if (ep !== undefined) getElementState(surface).captureCallbacks?.forEach((cb) => cb(ep));
    const childLpc = makePointerEvent('lostpointercapture', { pointerId: 5, pointerType: 'touch', clientX: 110, clientY: 100 });
    Object.defineProperties(childLpc, { target: { value: child }, isTrusted: { value: true } });
    document.dispatchEvent(childLpc);

    // Contact must remain active — not cancelled
    expect(frames.at(-1)?.phase).toBe('down');
    const move = makePointerEvent('pointermove', { pointerId: 5, pointerType: 'touch', clientX: 140, clientY: 100 });
    Object.defineProperty(move, 'isTrusted', { value: true });
    document.dispatchEvent(move);
    expect(frames.at(-1)?.phase).toBe('move');
    expect(frames.at(-1)?.active).toHaveLength(1);

    // Subsequent lostpointercapture on a DETACHED child DOES reap/cancel
    child.remove();
    const detachedLpc = makePointerEvent('lostpointercapture', { pointerId: 5, pointerType: 'touch', clientX: 0, clientY: 0 });
    Object.defineProperties(detachedLpc, { target: { value: child }, isTrusted: { value: true } });
    document.dispatchEvent(detachedLpc);
    expect(frames.at(-1)?.phase).toBe('cancel');
    expect(frames.at(-1)?.changed[0]?.x).toBe(140);

    ac.abort();
    surface.remove();
  });

  it('does NOT cancel active touch drag when a touched child is replaced/detached while the surface still holds pointer capture', () => {
    const surface = document.createElement('div');
    const child = document.createElement('div');
    surface.appendChild(child);
    document.body.appendChild(surface);

    const ac = new AbortController();
    const frames: DirectContactFrame[] = [];
    surface.setPointerCapture = () => {};
    surface.hasPointerCapture = (id: number) => id === 9;
    pointerSensor().connect(surface, (f) => {
      if (f.kind === 'direct') frames.push(f);
    }, ac.signal);

    const down = makePointerEvent('pointerdown', { pointerId: 9, pointerType: 'touch', clientX: 20, clientY: 20, buttons: 1 });
    Object.defineProperty(down, 'isTrusted', { value: true });
    child.dispatchEvent(down);
    const ep = frames.at(-1)?.active[0]?.epoch;
    if (ep !== undefined) getElementState(surface).captureCallbacks?.forEach((cb) => cb(ep));

    // Re-render swaps child out under the finger while surface still holds capture
    child.remove();
    const lpc = makePointerEvent('lostpointercapture', { pointerId: 9, pointerType: 'touch', clientX: 0, clientY: 0, buttons: 0 });
    Object.defineProperties(lpc, { target: { value: child }, isTrusted: { value: true } });
    document.dispatchEvent(lpc);

    // Must NOT cancel — drag keeps running to pointerup
    expect(frames.some((f) => f.phase === 'cancel')).toBe(false);
    const move = makePointerEvent('pointermove', { pointerId: 9, pointerType: 'touch', clientX: 80, clientY: 20, buttons: 1 });
    Object.defineProperty(move, 'isTrusted', { value: true });
    document.dispatchEvent(move);
    const up = makePointerEvent('pointerup', { pointerId: 9, pointerType: 'touch', clientX: 80, clientY: 20, buttons: 0 });
    Object.defineProperty(up, 'isTrusted', { value: true });
    document.dispatchEvent(up);
    expect(frames.map((f) => f.phase)).toEqual(['down', 'move', 'up']);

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

  it('ref-counts pointer capture across sibling handles on one element and skips projector.sync on Finger-2 pointerdown', async () => {
    const { getElementState } = await import('../src/sensor-state.js');
    const el = document.createElement('div');
    document.body.appendChild(el);
    let syncs = 0;
    const elState = getElementState(el);
    elState.projector = {
      id: 'proj',
      projectPoint: (x, y) => ({ x, y }),
      projectDelta: (x0, y0, x1, y1) => ({ dx: x1 - x0, dy: y1 - y0 }),
      invalidate: () => {},
      sync: () => {
        syncs++;
      },
    };
    const captured = new Set<number>();
    const setCap = vi.fn((id: number) => captured.add(id));
    const relCap = vi.fn((id: number) => captured.delete(id));
    const hasCap = vi.fn((id: number) => captured.has(id));
    el.setPointerCapture = setCap;
    el.releasePointerCapture = relCap;
    el.hasPointerCapture = hasCap;

    const acA = new AbortController();
    const acB = new AbortController();
    let epoch: number | undefined;
    pointerSensor().connect(el, (f) => {
      if (f.kind === 'direct' && f.phase === 'down' && epoch === undefined) epoch = f.changed[0]?.epoch;
    }, acA.signal);
    pointerSensor().connect(el, () => {}, acB.signal);

    const trustedDown = (pointerId: number, isPrimary: boolean, clientX: number) => {
      const ev = makePointerEvent('pointerdown', { pointerId, pointerType: 'touch', isPrimary, clientX, clientY: 10, buttons: 1 });
      Object.defineProperty(ev, 'isTrusted', { value: true });
      return ev;
    };
    // Finger-1 syncs projector; Finger-2 does NOT call projector.sync()
    el.dispatchEvent(trustedDown(1, true, 10));
    expect(syncs).toBe(2); // once per handle while each handle has contactsByKey.size === 0
    syncs = 0;
    el.dispatchEvent(trustedDown(2, false, 40));
    expect(syncs).toBe(0);

    // Both handles capture pointerId 1; disposing Handle A must NOT release capture while Handle B holds it
    elState.captureCallbacks?.forEach((cb) => cb(epoch as never));
    expect(setCap).toHaveBeenCalledTimes(2);
    expect(captured.has(1)).toBe(true);

    acA.abort();
    expect(relCap).not.toHaveBeenCalled();
    expect(captured.has(1)).toBe(true);

    acB.abort();
    expect(relCap).toHaveBeenCalledWith(1);
    expect(captured.has(1)).toBe(false);
    el.remove();
  });
});
