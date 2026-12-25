import { describe, expect, it } from 'vitest';
import { asContactEpoch, asRecognizerId, exclusive, GestureSession, race, simultaneous, type Recognizer } from '../../src/index.js';
import { MultiTouchGeometry, projectLogicalAxes } from '../../src/geometry.js';
import { VelocityEngine } from '../../src/velocity.js';
import { createDirectContact, createManualClock } from '../../src/testing.js';

function makeContact(pointerId: number, x: number, y: number, epoch = pointerId) {
  return createDirectContact({ epoch: asContactEpoch(epoch), pointerId, x, y, deviceKind: 'touch', isPrimary: pointerId === 1 });
}

function makeSimpleRecognizer(
  id: string,
  opts: { activateOnMove?: boolean; activateOnUp?: boolean; failOnUp?: boolean } = {},
): Recognizer<{ value: number }> {
  return {
    id: asRecognizerId(id),
    kind: id,
    policy: {},
    onFrame(frame) {
      if (frame.kind === 'direct') {
        if (frame.phase === 'down') return { state: 'possible' };
        if (frame.phase === 'move') {
          if (opts.activateOnMove) return { state: 'began', payload: { value: frame.timeStamp } };
          return { state: 'possible' };
        }
        if (frame.phase === 'up') {
          if (opts.failOnUp) return { state: 'failed' };
          if (opts.activateOnUp) return { state: 'ended', payload: { value: frame.timeStamp } };
          return { state: 'ended', payload: { value: frame.timeStamp } };
        }
      }
      return { state: 'idle' };
    },
    onCancel() {},
    reset() {},
  };
}

describe('Core geometry, velocity, and arbitration browser/OS quirks', () => {
  it('never produces NaN or Infinity when two-finger liftoff reports coincident (0-span) coordinates (iOS Safari)', () => {
    const geom = new MultiTouchGeometry();
    geom.update([makeContact(1, 100, 100), makeContact(2, 200, 100)]);
    const step = geom.update([makeContact(1, 150, 100), makeContact(2, 150, 100)]);

    expect(Number.isFinite(step.scale)).toBe(true);
    expect(Number.isFinite(step.rotationRad)).toBe(true);
    expect(Number.isFinite(step.deltaScale)).toBe(true);
    expect(Number.isFinite(step.deltaRotationRad)).toBe(true);
  });

  it('keeps scale === 1.0 when rotating an equilateral triangle or square at fixed radius (avoids Android MAD scale inflation)', () => {
    for (const sides of [3, 4]) {
      const geom = new MultiTouchGeometry();
      const radius = 100;
      const makePolygon = (angleOffset: number) =>
        Array.from({ length: sides }, (_, i) => {
          const theta = angleOffset + (i * 2 * Math.PI) / sides;
          return makeContact(i + 1, Math.cos(theta) * radius, Math.sin(theta) * radius);
        });

      geom.update(makePolygon(0));
      const step = geom.update(makePolygon(Math.PI / 4));
      expect(step.scale).toBeCloseTo(1, 6);
    }
  });

  it('unwraps rotation continuously across the +/- 180 degree branch cut in both directions', () => {
    const geom = new MultiTouchGeometry();
    const angle = (rad: number) => [
      makeContact(1, Math.cos(rad) * 100, Math.sin(rad) * 100),
      makeContact(2, -Math.cos(rad) * 100, -Math.sin(rad) * 100),
    ];

    geom.update(angle(Math.PI - 0.1));
    const ccw = geom.update(angle(-Math.PI + 0.1));
    expect(ccw.deltaRotationRad).toBeCloseTo(0.2, 5);

    geom.reset();
    geom.update(angle(-Math.PI + 0.1));
    const cw = geom.update(angle(Math.PI - 0.1));
    expect(cw.deltaRotationRad).toBeCloseTo(-0.2, 5);
  });

  it('avoids cumulative floating-point drift across 1000+ actual finger-count re-anchors', () => {
    const geom = new MultiTouchGeometry();
    geom.update([makeContact(1, 100, 100, 1), makeContact(2, 200, 100, 2)]);
    for (let i = 0; i < 1000; i++) {
      // Alternate between 3-finger and 2-finger sets with fresh epochs to trigger genuine anchor rebases
      const thirdEpoch = 10 + i;
      const add = geom.update([
        makeContact(1, 100, 100, 1),
        makeContact(2, 200, 100, 2),
        makeContact(3, 150, 200, thirdEpoch),
      ]);
      expect(add.deltaScale).toBeCloseTo(1, 12);
      expect(add.deltaRotationRad).toBeCloseTo(0, 12);
      const lift = geom.update([makeContact(1, 100, 100, 1), makeContact(2, 200, 100, 2)]);
      expect(lift.deltaScale).toBeCloseTo(1, 12);
      expect(lift.deltaRotationRad).toBeCloseTo(0, 12);
    }
    const final = geom.update([makeContact(1, 100, 100, 1), makeContact(2, 200, 100, 2)]);
    expect(final.scale).toBeCloseTo(1, 9);
    expect(final.rotationRad).toBeCloseTo(0, 9);
  });

  it('handles duplicate 1 ms coarsened timestamps without returning NaN or Infinity velocity (Firefox and Safari)', () => {
    const vel = new VelocityEngine();
    vel.addSample(100, 0, 0);
    vel.addSample(100, 10, 0);
    vel.addSample(101, 20, 0);
    const out = vel.compute(101);

    expect(Number.isFinite(out.vx)).toBe(true);
    expect(Number.isFinite(out.vy)).toBe(true);
  });

  it('zeroes velocity when contact pauses past the 40 ms stop timeout before release (macOS three-finger drag and paused flick)', () => {
    const vel = new VelocityEngine();
    for (let i = 0; i <= 5; i++) {
      vel.addSample(i * 16, i * 10, 0);
    }
    const out = vel.compute(5 * 16 + 55);
    expect(out.vx).toBe(0);
    expect(out.vy).toBe(0);
  });

  it('preserves strong positive fling velocity despite asymmetric capacitive lift-off peel within the last 8 ms', () => {
    const vel = new VelocityEngine();
    for (let i = 0; i <= 6; i++) {
      vel.addSample(i * 10, i * 12, 0); // +1200 px/s rightward drag
    }
    // Sudden -4 px backwards centroid peel on final lift-off sample 5 ms later
    vel.addSample(65, 68, 0);
    const out = vel.compute(65);
    expect(out.vx).toBeGreaterThan(500);
  });

  it('survives negative or non-monotonic timestamps without throwing or producing NaN', () => {
    const vel = new VelocityEngine();
    vel.addSample(100, 0, 0);
    vel.addSample(80, 15, 0);
    vel.addSample(96, 30, 0);
    const out = vel.compute(96);

    expect(Number.isFinite(out.vx)).toBe(true);
    expect(Number.isFinite(out.vy)).toBe(true);
  });

  it('projects horizontal and vertical writing-mode axes consistently for RTL and vertical-rl surfaces', () => {
    const rtl = projectLogicalAxes(10, 5, 'horizontal-tb', 'rtl');
    expect(rtl.inlineHandle).toBe(-10);
    expect(rtl.blockHandle).toBe(5);

    const verticalRl = projectLogicalAxes(10, 20, 'vertical-rl', 'ltr');
    expect(verticalRl.inlineHandle).toBe(20);
    expect(verticalRl.blockHandle).toBe(-10);
  });

  it('defers exclusive lower-priority emissions while blocker is possible, flushing on blocker failure and dropping on blocker commit', () => {
    const runExclusive = (blockerFails: boolean) => {
      const clock = createManualClock();
      const events: string[] = [];
      const blocker = makeSimpleRecognizer('blocker', blockerFails ? { failOnUp: true } : { activateOnUp: true });
      const fallback = makeSimpleRecognizer('fallback', { activateOnMove: true });
      const session = new GestureSession({
        clock,
        gestures: exclusive(blocker, fallback),
        onEmit(snap) {
          events.push(`${snap.kind}:${snap.state}`);
        },
      });
      const c = makeContact(1, 0, 0);
      session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, changed: [c], active: [c], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
      // fallback triggers 'began' on move, but blocker is still 'possible' -> fallback must stay deferred
      session.dispatch({ kind: 'direct', phase: 'move', timeStamp: 16, changed: [c], active: [c], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
      expect(events).toEqual([]);

      session.dispatch({ kind: 'direct', phase: 'up', timeStamp: 32, changed: [c], active: [], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
      session.dispose();
      return events;
    };

    // Blocker fails -> deferred fallback events flush cleanly
    expect(runExclusive(true)).toEqual(['fallback:began', 'fallback:ended']);
    // Blocker commits -> deferred fallback is cancelled and never emitted
    expect(runExclusive(false)).toEqual(['blocker:ended']);
  });

  it('allows simultaneous(A, B) to run together while cancelling competing C in race(simultaneous(A, B), C)', () => {
    const clock = createManualClock();
    const began: string[] = [];
    const session = new GestureSession({
      clock,
      gestures: race(
        simultaneous(
          makeSimpleRecognizer('A', { activateOnMove: true }),
          makeSimpleRecognizer('B', { activateOnMove: true }),
        ),
        makeSimpleRecognizer('C', { activateOnMove: true }),
      ),
      onEmit(snap) {
        if (snap.state === 'began') began.push(snap.kind);
      },
    });
    const c = makeContact(1, 0, 0);
    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, changed: [c], active: [c], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'move', timeStamp: 16, changed: [c], active: [c], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });

    expect(began).toEqual(['A', 'B']);
    expect(began).not.toContain('C');
    session.dispose();
  });
});
