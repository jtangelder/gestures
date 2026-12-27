import { describe, expect, it } from 'vitest';
import { GestureSession } from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import { pan } from '@gestures/recognizers';
import { withPhysics, type MotionOptions } from '../src/index.js';

describe('@gestures/physics package-level regressions', () => {
  it('guards re-entrant session.updateOptions during owned replaceMotionOptions', () => {
    const clock = createManualClock(0);
    const ref: { session?: GestureSession } = {};
    let triggerReentrant = false;
    const innerSeenSlops: number[] = [];

    const innerPan = pan({ slopPx: 4 });
    const spyPan: typeof innerPan = {
      ...innerPan,
      get policy() {
        return innerPan.policy;
      },
      get config() {
        return innerPan.config;
      },
      updateOptions(next) {
        if (typeof next['slopPx'] === 'number') innerSeenSlops.push(next['slopPx']);
        innerPan.updateOptions?.(next);
      },
    } as typeof innerPan;

    const reentrantOpts: MotionOptions = {
      bounds: () => {
        if (triggerReentrant) {
          triggerReentrant = false;
          // Re-entrant updateOptions with newer inner recognizer option slopPx: 25
          ref.session?.updateOptions({
            gestures: withPhysics(pan({ slopPx: 25 }), { bounds: { x: [-100, 100] } }),
          });
        }
        return { x: [-100, 100] };
      },
    };

    const session = new GestureSession({
      clock,
      gestures: withPhysics(spyPan, { bounds: { x: [-50, 50] } }),
    });
    ref.session = session;

    // Activate motion controller lazily so replaceMotionOptions() executes on updateOptions()
    const c1 = {
      epoch: 1 as never,
      pointerId: 1,
      deviceKind: 'touch' as const,
      isPrimary: true,
      x: 10,
      y: 10,
      width: 10,
      height: 10,
      pressure: 0.5,
      hasPressure: false,
      altitudeAngle: Math.PI / 2,
      azimuthAngle: 0,
      tiltX: 0,
      tiltY: 0,
      twist: 0,
      tangentialPressure: 0,
      button: 0,
      buttons: 1,
      isEraser: false,
      timeStamp: 0,
      isTrusted: true,
    };
    session.dispatch({
      kind: 'direct',
      phase: 'down',
      timeStamp: 0,
      active: [c1],
      changed: [c1],
      coalesced: [c1],
      predicted: [],
      isTrusted: true,
      modifiers: 0,
    });
    const c2 = { ...c1, x: 30, timeStamp: 16 };
    session.dispatch({
      kind: 'direct',
      phase: 'move',
      timeStamp: 16,
      active: [c2],
      changed: [c2],
      coalesced: [c2],
      predicted: [],
      isTrusted: true,
      modifiers: 0,
    });
    const c3 = { ...c2, timeStamp: 32 };
    session.dispatch({
      kind: 'direct',
      phase: 'up',
      timeStamp: 32,
      active: [],
      changed: [c3],
      coalesced: [c3],
      predicted: [],
      isTrusted: true,
      modifiers: 0,
    });

    triggerReentrant = true;
    // Outer updateOptions has stale slopPx: 9; during replaceMotionOptions, bounds() fires re-entrant updateOptions(slopPx: 25)
    session.updateOptions({
      gestures: withPhysics(pan({ slopPx: 9 }), reentrantOpts),
    });

    expect(triggerReentrant).toBe(false);
    // Inner update (25) must NOT be overwritten by stale outer update (9)
    expect(innerPan.config?.['slopPx']).toBe(25);
    expect(innerSeenSlops.at(-1)).toBe(25);
    session.dispose();
  });
});
