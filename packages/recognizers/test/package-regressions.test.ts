import { describe, expect, it } from 'vitest';
import {
  GestureSession,
  type GestureSnapshot,
  type IndirectPinchFrame,
  type IndirectRotateFrame,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import {
  hold,
  PalmGuard,
  pan,
  pinch,
  rotate,
  swipe,
  tap,
  transform,
  withPalmGuard,
} from '../src/index.js';
import { makeContact, makeDirectFrame } from './helpers.js';

describe('@gestures/recognizers package-level regressions', () => {
  it('Finding 6: PalmGuard.filterSeedContacts mid-dispatch does not break #lastFrame cache for simultaneous siblings', () => {
    const guard = new PalmGuard({ penOnly: true, allowMultiTouchDuringCooldown: true });
    const f1 = makeContact(100, 100, 0, 1, { width: 10, height: 10 });
    const f2 = makeContact(200, 100, 0, 2, { width: 10, height: 10 });
    // Rescued 2-finger touch
    guard.filterFrame(makeDirectFrame('down', 0, [f1, f2], [f1, f2]));
    // Finger 2 lifts while f1 remains active, then f1 lifts (active=[f1], changed=[f1])
    guard.filterFrame(makeDirectFrame('up', 10, [f1], [f2]));
    const lastUpFrame = makeDirectFrame('up', 20, [f1], [f1]);
    const filtered1 = guard.filterFrame(lastUpFrame);
    expect(filtered1).not.toBeNull();
    // Mid-dispatch onActivate calls filterSeedContacts with the memoized frame.active
    guard.filterSeedContacts(lastUpFrame.active, 20);
    // Sibling calling filterFrame with the SAME frame MUST hit #lastFrame cache and NOT get null
    const filtered2 = guard.filterFrame(lastUpFrame);
    expect(filtered2).toBe(filtered1);
  });

  it('Finding 7: withPalmGuard does not cancel indirect pinch on unrelated direct palm/pen frame', () => {
    const clock = createManualClock(0);
    const events: GestureSnapshot[] = [];
    const s = new GestureSession({
      clock,
      gestures: withPalmGuard(pinch({ scaleSlop: 0.01 }), { penCooldownMs: 300 }),
      onEmit: (snap) => events.push(snap),
    });

    // Prior 1F touch puts an epoch in passedEpochs
    const t1 = makeContact(50, 50, 0, 1);
    s.dispatch(makeDirectFrame('down', 0, [t1]));
    // Start indirect pinch (Safari gesturestart yields 'possible' while idle)
    const startPinch: IndirectPinchFrame = {
      kind: 'indirect',
      modality: 'pinch',
      phase: 'start',
      timeStamp: 10,
      x: 100,
      y: 100,
      deltaScale: 1,
      scale: 1,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    };
    s.dispatch(startPinch);
    // Move indirect pinch slightly to go live
    s.dispatch({ ...startPinch, phase: 'move', timeStamp: 20, deltaScale: 1.2, scale: 1.2 });
    expect(events.some((e) => e.state === 'began')).toBe(true);

    // Unrelated pen contact arrives while t1 is still in active — must NOT cancel indirect pinch
    const pen = makeContact(50, 50, 25, 2, { deviceKind: 'pen' });
    s.dispatch(makeDirectFrame('down', 25, [t1, pen], [pen]));
    expect(events.some((e) => e.state === 'cancelled')).toBe(false);

    // End indirect pinch cleanly
    s.dispatch({ ...startPinch, phase: 'end', timeStamp: 40, deltaScale: 1, scale: 1.2 });
    expect(events.some((e) => e.state === 'ended')).toBe(true);

    // Also test indirect 'possible' (before 'began') followed by a pen frame stripping the prior 1F touch
    const events2: GestureSnapshot[] = [];
    const s2 = new GestureSession({
      clock: createManualClock(0),
      gestures: withPalmGuard(pinch({ scaleSlop: 0.2 }), { penCooldownMs: 300 }),
      onEmit: (snap) => events2.push(snap),
    });
    const t10 = makeContact(50, 50, 0, 10);
    const pen11 = makeContact(50, 50, 15, 11, { deviceKind: 'pen' });
    s2.dispatch(makeDirectFrame('down', 0, [t10]));
    s2.dispatch({ ...startPinch, timeStamp: 10 }); // possible (idle -> possible)
    s2.dispatch(makeDirectFrame('down', 15, [t10, pen11], [pen11]));
    s2.dispatch({ ...startPinch, phase: 'move', timeStamp: 25, deltaScale: 1.5, scale: 1.5 });
    expect(events2.some((e) => e.state === 'began')).toBe(true);
    s.dispose();
    s2.dispose();
  });

  it('Finding 8: multi-pointer pan/transform/tap/hold/swipe reject previously-held disallowed mouse button on 2nd touch', () => {
    const rightMouse = makeContact(10, 10, 0, 1, { deviceKind: 'mouse', button: 2, buttons: 2 });
    const touch2 = makeContact(100, 10, 10, 2, { deviceKind: 'touch', button: 0, buttons: 1 });
    const rightMouseMove = makeContact(10, 10, 20, 1, { deviceKind: 'mouse', button: 2, buttons: 2 });
    const touch2Move = makeContact(150, 10, 20, 2, { deviceKind: 'touch', button: 0, buttons: 1 });

    // pan
    {
      const clock = createManualClock(0);
      const began: GestureSnapshot[] = [];
      const s = new GestureSession({
        clock,
        gestures: pan({ pointers: 2, buttons: [0], slopPx: 0 }),
        onEmit: (e) => began.push(e),
      });
      s.dispatch(makeDirectFrame('down', 0, [rightMouse]));
      s.dispatch(makeDirectFrame('down', 10, [rightMouse, touch2], [touch2]));
      s.dispatch(makeDirectFrame('move', 20, [rightMouseMove, touch2Move], [touch2Move]));
      expect(began.some((e) => e.state === 'began')).toBe(false);
    }

    // transform (2-finger with disallowed mouse button already held)
    {
      const clock = createManualClock(0);
      const began: GestureSnapshot[] = [];
      const s = new GestureSession({
        clock,
        gestures: transform({ allowSinglePointerPan: false, buttons: [0], slopPx: 0 }),
        onEmit: (e) => began.push(e),
      });
      s.dispatch(makeDirectFrame('down', 0, [rightMouse]));
      s.dispatch(makeDirectFrame('down', 10, [rightMouse, touch2], [touch2]));
      s.dispatch(makeDirectFrame('move', 20, [rightMouseMove, touch2Move], [touch2Move]));
      expect(began.some((e) => e.state === 'began')).toBe(false);
    }

    // tap
    {
      const clock = createManualClock(0);
      const ended: GestureSnapshot[] = [];
      const s = new GestureSession({
        clock,
        gestures: tap({ pointers: 2, buttons: [0] }),
        onEmit: (e) => ended.push(e),
      });
      s.dispatch(makeDirectFrame('down', 0, [rightMouse]));
      s.dispatch(makeDirectFrame('down', 10, [rightMouse, touch2], [touch2]));
      s.dispatch(makeDirectFrame('up', 20, [rightMouse], [touch2]));
      s.dispatch(makeDirectFrame('up', 25, [], [rightMouse]));
      expect(ended.some((e) => e.state === 'ended')).toBe(false);
    }

    // hold
    {
      const clock = createManualClock(0);
      const began: GestureSnapshot[] = [];
      const s = new GestureSession({
        clock,
        gestures: hold({ pointers: 2, buttons: [0], delayMs: 50 }),
        onEmit: (e) => began.push(e),
      });
      s.dispatch(makeDirectFrame('down', 0, [rightMouse]));
      s.dispatch(makeDirectFrame('down', 10, [rightMouse, touch2], [touch2]));
      clock.advance(100);
      expect(began.some((e) => e.state === 'began')).toBe(false);
    }

    // swipe
    {
      const clock = createManualClock(0);
      const ended: GestureSnapshot[] = [];
      const s = new GestureSession({
        clock,
        gestures: swipe({ pointers: 2, buttons: [0], minDistancePx: 10, minVelocityPxPerSec: 10 }),
        onEmit: (e) => ended.push(e),
      });
      s.dispatch(makeDirectFrame('down', 0, [rightMouse]));
      s.dispatch(makeDirectFrame('down', 10, [rightMouse, touch2], [touch2]));
      s.dispatch(makeDirectFrame('move', 20, [rightMouseMove, touch2Move], [touch2Move]));
      s.dispatch(makeDirectFrame('up', 30, [rightMouseMove], [touch2Move]));
      s.dispatch(makeDirectFrame('up', 35, [], [rightMouseMove]));
      expect(ended.some((e) => e.state === 'ended')).toBe(false);
    }
  });

  it('Finding 9: rotate locks indirectModality on non-closing indirect frames', () => {
    const clock = createManualClock(0);
    const events: GestureSnapshot[] = [];
    const s = new GestureSession({
      clock,
      gestures: rotate({ arcSlopPx: 1 }),
      onEmit: (e) => events.push(e),
    });

    const pinchStart: IndirectPinchFrame = {
      kind: 'indirect',
      modality: 'pinch',
      phase: 'start',
      timeStamp: 0,
      x: 100,
      y: 100,
      deltaScale: 1,
      scale: 1,
      deltaRotationRad: 0,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    };
    s.dispatch(pinchStart);
    s.dispatch({ ...pinchStart, phase: 'move', timeStamp: 10, deltaRotationRad: 0.2 });
    const beganCount = events.filter((e) => e.state === 'began').length;
    expect(beganCount).toBe(1);

    const changedBefore = events.filter((e) => e.state === 'changed').length;
    const wrongModality: IndirectRotateFrame = {
      kind: 'indirect',
      modality: 'rotate',
      phase: 'move',
      timeStamp: 20,
      x: 100,
      y: 100,
      rotationRad: 0.5,
      deltaRotationRad: 0.5,
      isTrusted: true,
      modifiers: 0,
    };
    s.dispatch(wrongModality);
    expect(events.filter((e) => e.state === 'changed').length).toBe(changedBefore);
    s.dispose();
  });

  it('Finding 10: ignored non-hover frames do not taint trusted gestures to isTrusted: false', () => {
    const untrustedPinch: IndirectPinchFrame = {
      kind: 'indirect',
      modality: 'pinch',
      phase: 'move',
      timeStamp: 5,
      x: 0,
      y: 0,
      deltaScale: 1,
      scale: 1,
      isDiscrete: false,
      isTrusted: false,
      modifiers: 0,
    };

    // tap with untrusted indirect frame
    {
      const events: GestureSnapshot[] = [];
      const s = new GestureSession({
        clock: createManualClock(0),
        gestures: tap(),
        onEmit: (e) => events.push(e),
      });
      s.dispatch(makeDirectFrame('down', 0, [makeContact(10, 10, 0, 1)]));
      s.dispatch(untrustedPinch);
      s.dispatch(makeDirectFrame('up', 20, [], [makeContact(10, 10, 20, 1)]));
      const endEv = events.find((e) => e.state === 'ended');
      expect(endEv?.isTrusted).toBe(true);
    }

    // hold with untrusted indirect frame
    {
      const clock = createManualClock(0);
      const events: GestureSnapshot[] = [];
      const s = new GestureSession({
        clock,
        gestures: hold({ delayMs: 50 }),
        onEmit: (e) => events.push(e),
      });
      s.dispatch(makeDirectFrame('down', 0, [makeContact(10, 10, 0, 1)]));
      s.dispatch(untrustedPinch);
      clock.advance(60);
      const beganEv = events.find((e) => e.state === 'began');
      expect(beganEv?.isTrusted).toBe(true);
    }

    // swipe with untrusted indirect frame
    {
      const events: GestureSnapshot[] = [];
      const s = new GestureSession({
        clock: createManualClock(0),
        gestures: swipe({ minDistancePx: 20, minVelocityPxPerSec: 10 }),
        onEmit: (e) => events.push(e),
      });
      s.dispatch(makeDirectFrame('down', 0, [makeContact(10, 10, 0, 1)]));
      s.dispatch(untrustedPinch);
      s.dispatch(makeDirectFrame('move', 16, [makeContact(60, 10, 16, 1)]));
      s.dispatch(makeDirectFrame('up', 25, [], [makeContact(80, 10, 25, 1)]));
      const endEv = events.find((e) => e.state === 'ended');
      expect(endEv?.isTrusted).toBe(true);
    }

    // pan with untrusted blocked mouse down while touch is held
    {
      const events: GestureSnapshot[] = [];
      const s = new GestureSession({
        clock: createManualClock(0),
        gestures: pan({ buttons: [0], slopPx: 10 }),
        onEmit: (e) => events.push(e),
      });
      const c1 = makeContact(10, 10, 0, 1);
      const badMouse = makeContact(20, 20, 5, 2, { deviceKind: 'mouse', button: 2, buttons: 2, isTrusted: false });
      s.dispatch(makeDirectFrame('down', 0, [c1]));
      s.dispatch(makeDirectFrame('down', 5, [c1, badMouse], [badMouse], { isTrusted: false }));
      s.dispatch(makeDirectFrame('up', 10, [c1], [badMouse]));
      s.dispatch(makeDirectFrame('move', 20, [makeContact(50, 10, 20, 1)]));
      const beganEv = events.find((e) => e.state === 'began');
      expect(beganEv?.isTrusted).toBe(true);
    }

    // withPalmGuard(pan) with untrusted palm-rejected direct frame
    {
      const events: GestureSnapshot[] = [];
      const s = new GestureSession({
        clock: createManualClock(0),
        gestures: withPalmGuard(pan({ slopPx: 10 }), { maxTouchDiameterPx: 40 }),
        onEmit: (e) => events.push(e),
      });
      const c1 = makeContact(10, 10, 0, 1);
      const palm = makeContact(200, 200, 5, 2, { width: 80, height: 80, isTrusted: false });
      s.dispatch(makeDirectFrame('down', 0, [c1]));
      s.dispatch(makeDirectFrame('down', 5, [c1, palm], [palm], { isTrusted: false }));
      s.dispatch(makeDirectFrame('up', 10, [c1], [palm]));
      s.dispatch(makeDirectFrame('move', 20, [makeContact(50, 10, 20, 1)]));
      const beganEv = events.find((e) => e.state === 'began');
      expect(beganEv?.isTrusted).toBe(true);
    }
  });

  it('Finding 11: tap().onDispose cancels active timers when disposed directly or via withPalmGuard', () => {
    const cancelled: number[] = [];
    let nextId = 1;
    const ctx = {
      surfaceId: 1 as never,
      metrics: { width: 400, height: 400, visualScale: 1, reducedMotion: false, direction: 'ltr' as const },
      scheduleTimer: () => nextId++ as never,
      cancelTimer: (id: number) => cancelled.push(id),
      yieldBoundary: () => false,
      requestCapture: () => {},
      syncPolicy: () => {},
    };

    const guardedTap = withPalmGuard(tap());
    guardedTap.onFrame(makeDirectFrame('down', 0, [makeContact(10, 10, 0, 1)]), ctx);
    expect(cancelled.length).toBe(0);
    guardedTap.onDispose?.();
    expect(cancelled).toEqual([1]);
  });
});
