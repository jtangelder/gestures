import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  asContactEpoch,
  exclusive,
  GestureSession,
  race,
  simultaneous,
  type DirectContact,
  type InputFrame,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import {
  applyFocalTransform,
  decayHitBoundary,
  OneEuroFilter2D,
  projectAndroidSpline,
  projectDecay,
  rubberBand,
  rubberBandInverse,
  Spring,
} from '@gestures/physics';
import { hold, pan, pinch, quickScale, rotate, swipe, tap, transform } from '@gestures/recognizers';
import { GestureOracle } from './oracle.js';

describe('T41: 10,000-run fast-check property fuzzing (Zero NaN, Zero Stuck State, Zero Crashes)', () => {
  it('fuzzes GestureSession + GestureOracle across 5,000 chaotic multi-modal event sequences (including hostile NaN/Infinity)', () => {
    const arbHostileCoord = fc.oneof(
      { weight: 20, arbitrary: fc.double({ min: -500, max: 1500, noNaN: true, noDefaultInfinity: true }) },
      { weight: 1, arbitrary: fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e308) },
    );
    const stepArb = fc.record({
      kind: fc.constantFrom<'down' | 'move' | 'up' | 'cancel' | 'wheel' | 'pinch' | 'semantic' | 'tick'>(
        'down', 'move', 'up', 'cancel', 'wheel', 'pinch', 'semantic', 'tick',
      ),
      id: fc.integer({ min: 1, max: 4 }),
      x: arbHostileCoord,
      y: arbHostileCoord,
      dt: fc.integer({ min: -5, max: 120 }),
      scale: fc.oneof(
        { weight: 20, arbitrary: fc.double({ min: 0.5, max: 2.0, noNaN: true, noDefaultInfinity: true }) },
        { weight: 1, arbitrary: fc.constantFrom(0, -1, Number.NaN, Number.POSITIVE_INFINITY) },
      ),
    });

    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 1, maxLength: 18 }), (steps) => {
        const clock = createManualClock(0);
        const gestures = race(
          exclusive(tap({ taps: 2 }), tap({ taps: 1 })),
          simultaneous(pan({ axis: 'lock', breakoutDistancePx: 25 }), pinch(), rotate()),
          swipe(),
          hold({ delayMs: 200 }),
          quickScale(),
          transform({ minScale: 0.25, maxScale: 4 }),
        );
        const oracle = new GestureOracle(gestures);
        const session = new GestureSession({
          clock,
          metrics: { width: 400, height: 400 },
          gestures,
          onEmit: oracle.onEmit,
        });

        const active = new Map<number, DirectContact>();
        let t = 0;

        for (const s of steps) {
          t = Math.max(0, t + s.dt);
          if (s.kind === 'tick') {
            clock.advance(Math.max(0, s.dt));
            continue;
          }
          clock.set(Math.max(clock.now(), t));

          if (s.kind === 'wheel') {
            session.dispatch({
              kind: 'indirect',
              modality: 'scroll',
              phase: 'move',
              timeStamp: t,
              x: s.x,
              y: s.y,
              deltaX: s.x * 0.05,
              deltaY: s.y * 0.05,
              isMomentum: false,
              isDiscrete: false,
              isTrusted: true,
              modifiers: 0,
            });
            continue;
          }
          if (s.kind === 'pinch') {
            session.dispatch({
              kind: 'indirect',
              modality: 'pinch',
              phase: 'move',
              timeStamp: t,
              x: s.x,
              y: s.y,
              deltaScale: s.scale,
              scale: s.scale,
              isDiscrete: false,
              isTrusted: true,
              modifiers: 2,
            });
            continue;
          }
          if (s.kind === 'semantic') {
            const sem: InputFrame = { kind: 'semantic', action: 'nudge', deltaX: 10, deltaY: -10, timeStamp: t, isTrusted: true };
            session.dispatch(sem);
            continue;
          }

          const pt: DirectContact = {
            epoch: asContactEpoch(s.id),
            pointerId: s.id,
            deviceKind: 'touch',
            isPrimary: s.id === 1,
            x: s.x,
            y: s.y,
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
            buttons: s.kind === 'up' || s.kind === 'cancel' ? 0 : 1,
            isEraser: false,
            timeStamp: t,
            isTrusted: true,
          };

          if (s.kind === 'down' || s.kind === 'move') active.set(s.id, pt);
          else active.delete(s.id);

          session.dispatch({
            kind: 'direct',
            phase: s.kind,
            timeStamp: t,
            changed: [pt],
            active: [...active.values()],
            coalesced: [pt],
            predicted: [],
            isTrusted: true,
            modifiers: 0,
          });
        }

        // Terminal cleanup: release all remaining pointers + advance timers -> MUST return to non-active!
        if (active.size > 0) {
          const remaining = [...active.values()];
          active.clear();
          session.dispatch({
            kind: 'direct',
            phase: 'cancel',
            timeStamp: t + 10,
            changed: remaining,
            active: [],
            coalesced: remaining,
            predicted: [],
            isTrusted: true,
            modifiers: 0,
          });
        }
        session.dispatch({
          kind: 'indirect',
          modality: 'scroll',
          phase: 'end',
          timeStamp: t + 20,
          x: 0,
          y: 0,
          deltaX: 0,
          deltaY: 0,
          isMomentum: false,
          isDiscrete: false,
          isTrusted: true,
          modifiers: 0,
        });
        session.dispatch({
          kind: 'indirect',
          modality: 'pinch',
          phase: 'end',
          timeStamp: t + 25,
          x: 0,
          y: 0,
          deltaScale: 1,
          scale: 1,
          isDiscrete: false,
          isTrusted: true,
          modifiers: 2,
        });
        clock.advance(1000);
        oracle.assertAll({ checkQuiescence: true, session });
        session.dispose();
        expect(session.isDisposed).toBe(true);
      }),
      { numRuns: 5000 },
    );
  });

  it('fuzzes @gestures/physics invariants across 5,000 randomized + hostile parameter combinations', () => {
    const arbHostile = fc.oneof(
      { weight: 10, arbitrary: fc.double({ min: -5000, max: 5000, noNaN: true, noDefaultInfinity: true }) },
      { weight: 1, arbitrary: fc.constantFrom(0, -0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e308) },
    );

    fc.assert(
      fc.property(
        fc.double({ min: -5000, max: 5000, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 1, max: 2000, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: -2, max: 2, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0.01, max: 5, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0, max: 10, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0.1, max: 10, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: -Math.PI, max: Math.PI, noNaN: true, noDefaultInfinity: true }),
        arbHostile,
        (offset, dim, bounce, duration, t, deltaScale, deltaRot, hostile) => {
          // 1. Rubber-band round-trip & asymptote invariants
          const b = rubberBand(offset, dim, 0.55);
          expect(Number.isFinite(b)).toBe(true);
          expect(Math.abs(b)).toBeLessThan(dim);
          const inv = rubberBandInverse(b, dim, 0.55);
          expect(Number.isFinite(inv)).toBe(true);
          expect(Math.abs(inv - offset)).toBeLessThan(1e-5 * Math.max(1, Math.abs(offset)));
          expect(Number.isFinite(rubberBand(hostile, dim, 0.55))).toBe(true);
          expect(Number.isFinite(rubberBandInverse(hostile, dim, 0.55))).toBe(true);

          // 2. Spring stability across regular and hostile params
          const sp = new Spring({ durationMs: duration * 1000, bounce, from: 0, to: 100, velocity: offset });
          const sample = sp.evaluate(t * 1000);
          expect(Number.isFinite(sample.value)).toBe(true);
          expect(Number.isFinite(sample.velocity)).toBe(true);
          const spHostile = new Spring({ durationMs: hostile, bounce: hostile, from: hostile, to: 0, velocity: hostile });
          const hs = spHostile.evaluate(hostile);
          expect(Number.isFinite(hs.value) && Number.isFinite(hs.velocity)).toBe(true);

          // 3. Randomized applyFocalTransform invariants (scale bounds, finite output, zero drift at clamped ceiling)
          const minScale = 0.25;
          const maxScale = 4;
          const cam = applyFocalTransform(
            { x: offset * 0.1, y: dim * 0.1, scale: Math.min(maxScale, Math.max(minScale, duration)), rotationRad: bounce },
            {
              prevFocalX: offset * 0.05,
              prevFocalY: dim * 0.05,
              focalX: offset * 0.05 + 10,
              focalY: dim * 0.05 - 5,
              deltaScale,
              deltaRotationRad: deltaRot,
            },
            { minScale, maxScale },
          );
          expect(Number.isFinite(cam.x) && Number.isFinite(cam.y)).toBe(true);
          expect(cam.scale).toBeGreaterThanOrEqual(minScale - 1e-9);
          expect(cam.scale).toBeLessThanOrEqual(maxScale + 1e-9);
          expect(Number.isFinite(cam.rotationRad)).toBe(true);

          // Zero focal drift when scale is already at ceiling and focal point does not move
          const clampedCam = applyFocalTransform(
            { x: offset * 0.1, y: dim * 0.1, scale: maxScale, rotationRad: 0 },
            { prevFocalX: dim, prevFocalY: offset, focalX: dim, focalY: offset, deltaScale: 2, deltaRotationRad: 0 },
            { minScale, maxScale },
          );
          expect(clampedCam.x).toBeCloseTo(offset * 0.1, 6);
          expect(clampedCam.y).toBeCloseTo(dim * 0.1, 6);

          // 4. Decay & Android spline finiteness under hostile inputs
          expect(Number.isFinite(projectDecay(hostile, offset))).toBe(true);
          const hit = decayHitBoundary(0, offset, dim);
          if (hit.hit) {
            expect(Number.isFinite(hit.timeMs) && Number.isFinite(hit.velocity)).toBe(true);
          }
          const spl = projectAndroidSpline(hostile);
          expect(Number.isFinite(spl.distance) && Number.isFinite(spl.durationMs)).toBe(true);

          // 5. OneEuroFilter2D duplicate timestamp & hostile input guards
          const f = new OneEuroFilter2D();
          const p1 = f.filter({ x: offset, y: dim, timeStamp: t * 100 });
          const p2 = f.filter({ x: offset + 10, y: dim + 10, timeStamp: t * 100 });
          const p3 = f.filter({ x: hostile, y: hostile, timeStamp: hostile });
          expect(Number.isFinite(p1.x) && Number.isFinite(p2.x) && Number.isFinite(p3.x)).toBe(true);
        },
      ),
      { numRuns: 5000 },
    );
  });
});
