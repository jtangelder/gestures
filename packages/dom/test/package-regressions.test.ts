// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { asContactEpoch, asSurfaceId, type CoordinateProjector, type InputFrame } from '@gestures/core';
import { pan, pinch } from '@gestures/recognizers';
import { DocumentCoordinator } from '../src/coordinator.js';
import { attach, attachSurface, hoverSensor, pointerSensor, trackpadSensor, viewportMetricsPlugin, webkitGestureSensor } from '../src/index.js';
import { applySurfacePolicy } from '../src/policy.js';
import { pe, we } from './dom-test-helpers.js';

function makeScaleProjector(id: string, mult: number): CoordinateProjector & { invalidates: number; syncs: number } {
  const proj = {
    id,
    invalidates: 0,
    syncs: 0,
    projectPoint(x: number, y: number) {
      return { x: x * mult, y: y * mult };
    },
    projectDelta(x0: number, y0: number, x1: number, y1: number) {
      return { dx: (x1 - x0) * mult, dy: (y1 - y0) * mult };
    },
    invalidate() {
      proj.invalidates++;
    },
    sync() {
      proj.syncs++;
    },
  };
  return proj;
}

describe('@gestures/dom package-level regressions', () => {
  it('Finding 12: sibling attach() handles on the same element each use their own projector across sensors and viewportMetricsPlugin', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const p1 = makeScaleProjector('p1', 2);
    const p2 = makeScaleProjector('p2', 5);
    const frames1: InputFrame[] = [];
    const frames2: InputFrame[] = [];

    const h1 = attach(el, {
      gestures: pan({ slopPx: 0 }),
      projector: p1,
      sensors: [pointerSensor(), trackpadSensor(), hoverSensor(), webkitGestureSensor()],
      plugins: [viewportMetricsPlugin()],
      onFrame: (f) => frames1.push(f),
    });
    const h2 = attach(el, {
      gestures: pan({ slopPx: 0 }),
      projector: p2,
      sensors: [pointerSensor(), trackpadSensor(), hoverSensor(), webkitGestureSensor()],
      plugins: [viewportMetricsPlugin()],
      onFrame: (f) => frames2.push(f),
    });

    // pointerSensor
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, clientX: 10, clientY: 20, timeStamp: 1 }));
    el.dispatchEvent(pe('pointerup', { pointerId: 1, clientX: 10, clientY: 20, timeStamp: 10 }));
    const d1 = frames1.find((f) => f.kind === 'direct' && f.phase === 'down');
    const d2 = frames2.find((f) => f.kind === 'direct' && f.phase === 'down');
    expect(d1?.kind === 'direct' ? d1.changed[0]?.x : -1).toBe(20);
    expect(d2?.kind === 'direct' ? d2.changed[0]?.x : -1).toBe(50);

    // hoverSensor
    el.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', buttons: 0, clientX: 7, clientY: 9, timeStamp: 1000 }));
    const hv1 = frames1.find((f) => f.kind === 'direct' && f.phase === 'hover');
    const hv2 = frames2.find((f) => f.kind === 'direct' && f.phase === 'hover');
    expect(hv1?.kind === 'direct' ? hv1.changed[0]?.x : -1).toBe(14);
    expect(hv2?.kind === 'direct' ? hv2.changed[0]?.x : -1).toBe(35);

    // viewportMetricsPlugin scroll invalidation notifies BOTH p1 and p2 independently while idle
    const inv1Before = p1.invalidates;
    const inv2Before = p2.invalidates;
    document.dispatchEvent(new Event('scroll'));
    expect(p1.invalidates).toBeGreaterThan(inv1Before);
    expect(p2.invalidates).toBeGreaterThan(inv2Before);

    // trackpadSensor
    el.dispatchEvent(we({ deltaX: 10, deltaY: 20, deltaMode: 0, clientX: 10, clientY: 10, timeStamp: 1050 }));
    const w1 = frames1.find((f) => f.kind === 'indirect' && f.modality === 'scroll');
    const w2 = frames2.find((f) => f.kind === 'indirect' && f.modality === 'scroll');
    expect(w1?.kind === 'indirect' && w1.modality === 'scroll' ? w1.deltaX : -1).toBe(20);
    expect(w2?.kind === 'indirect' && w2.modality === 'scroll' ? w2.deltaX : -1).toBe(50);

    h1.dispose();
    h2.dispose();
    el.remove();
  });

  it('Finding 13: auto directional lease + pan-y pinch lease intersect to touch-action: pan-y and arm conditional touch guard', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const leaseAuto = applySurfacePolicy(el, { claimPanX: true }, { touchActionMode: 'auto' });
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');

    const leasePanY = applySurfacePolicy(el, { claimPinchZoom: true }, { touchActionMode: 'pan-y' });
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');

    // Touch scroll guard MUST be armed so 2-finger pinch calls preventDefault on touchstart
    const touchEv = new Event('touchstart', { bubbles: true, cancelable: true });
    Object.defineProperty(touchEv, 'touches', {
      value: [
        { target: el, clientX: 10, clientY: 10 },
        { target: el, clientX: 80, clientY: 10 },
      ],
    });
    el.dispatchEvent(touchEv);
    expect(touchEv.defaultPrevented).toBe(true);

    leasePanY.release();
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');
    leaseAuto.release();
    expect(el.style.getPropertyValue('touch-action')).toBe('');
    el.remove();
  });

  it('Finding 14: syncTouchScrollGuard rebinds ownerDocument visibility listeners across handle.adopt()', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const docB = document.implementation.createHTMLDocument('child');

    const h1 = attachSurface(el, {
      gestures: pinch(),
      touchActionMode: 'pan-y',
    });
    const h2 = attachSurface(el, {
      gestures: pinch(),
      touchActionMode: 'pan-y',
    });

    // Move element into docB and adopt both handles
    docB.adoptNode(el);
    docB.body.appendChild(el);
    h1.adopt();
    h2.adopt();

    // Arm touchLock via 2F touchstart
    const tStart = new Event('touchstart', { bubbles: true, cancelable: true });
    Object.defineProperty(tStart, 'touches', {
      value: [
        { target: el, clientX: 10, clientY: 10 },
        { target: el, clientX: 80, clientY: 10 },
      ],
    });
    el.dispatchEvent(tStart);
    expect(tStart.defaultPrevented).toBe(true);

    // Trigger visibilitychange = hidden on docB -> must reset touchLock
    Object.defineProperty(docB, 'visibilityState', { value: 'hidden', configurable: true });
    docB.dispatchEvent(new Event('visibilitychange'));

    // Next 1F touchmove must NOT be locked (defaultPrevented === false)
    const tMove = new Event('touchmove', { bubbles: true, cancelable: true });
    Object.defineProperty(tMove, 'touches', { value: [{ target: el, clientX: 10, clientY: 50 }] });
    el.dispatchEvent(tMove);
    expect(tMove.defaultPrevented).toBe(false);

    // Re-arm touchLock and fire visibilitychange on OLD document -> must NOT affect docB guard
    const tStart2 = new Event('touchstart', { bubbles: true, cancelable: true });
    Object.defineProperty(tStart2, 'touches', {
      value: [
        { target: el, clientX: 10, clientY: 10 },
        { target: el, clientX: 80, clientY: 10 },
      ],
    });
    el.dispatchEvent(tStart2);
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    const tMove2 = new Event('touchmove', { bubbles: true, cancelable: true });
    Object.defineProperty(tMove2, 'touches', { value: [{ target: el, clientX: 10, clientY: 50 }] });
    el.dispatchEvent(tMove2);
    expect(tMove2.defaultPrevented).toBe(true);

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    Object.defineProperty(docB, 'visibilityState', { value: 'visible', configurable: true });
    h1.dispose();
    h2.dispose();
    el.remove();
  });

  it('DocumentCoordinator.canClaim matches claim when an existing owner re-claims behind a late peer barrier', () => {
    const coord = new DocumentCoordinator();
    const elA = document.createElement('div');
    const elB = document.createElement('div');
    const owner = asSurfaceId(101);
    const peer = asSurfaceId(102);
    const ep = asContactEpoch(7);
    const noop = { onDeny: () => {}, onPreempt: () => {}, onYieldReceive: () => false };
    const offA = coord.registerSurface(elA, owner, noop);
    const offB = coord.registerSurface(elB, peer, noop);

    expect(coord.claim(ep, owner, { minContacts: 1 })).toBe('claimed');
    coord.registerBarrier(ep, peer);

    // Existing owner can still re-claim its own epoch despite a late barrier from peer
    expect(coord.canClaim(ep, owner, { minContacts: 1 })).toBe(true);
    expect(coord.claim(ep, owner, { minContacts: 1 })).toBe('claimed');
    // Third surface is still blocked by peer's barrier
    const elC = document.createElement('div');
    const third = asSurfaceId(103);
    const offC = coord.registerSurface(elC, third, noop);
    expect(coord.canClaim(ep, third, { minContacts: 1 })).toBe(false);
    expect(coord.claim(ep, third, { minContacts: 1 })).toBe('waiting-barrier');

    offA();
    offB();
    offC();
  });
});
