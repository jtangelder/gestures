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
  OneEuroFilter2D,
  rubberBand,
  rubberBandInverse,
  Spring,
} from '@gestures/physics';
import { hold, pan, pinch, quickScale, rotate, swipe, tap, transform } from '@gestures/recognizers';

function assertAllNumbersFinite(obj: unknown): void {
  if (typeof obj === 'number') {
    expect(Number.isFinite(obj)).toBe(true);
    return;
  }
  if (obj && typeof obj === 'object') {
    for (const v of Object.values(obj as Record<string, unknown>)) {
      if (typeof v === 'number') expect(Number.isFinite(v)).toBe(true);
    }
  }
}

describe('T41: 10,000-run fast-check property fuzzing (Zero NaN, Zero Stuck State, Zero Crashes)', () => {
  it('fuzzes GestureSession + all built-in recognizers across 5,000 chaotic multi-modal event sequences', () => {
    const stepArb = fc.record({
      kind: fc.constantFrom<'down' | 'move' | 'up' | 'cancel' | 'wheel' | 'pinch' | 'semantic' | 'tick'>(
        'down', 'move', 'up', 'cancel', 'wheel', 'pinch', 'semantic', 'tick',
      ),
      id: fc.integer({ min: 1, max: 4 }),
      x: fc.double({ min: -500, max: 1500, noNaN: true, noDefaultInfinity: true }),
      y: fc.double({ min: -500, max: 1500, noNaN: true, noDefaultInfinity: true }),
      dt: fc.integer({ min: -5, max: 120 }),
      scale: fc.double({ min: 0.5, max: 2.0, noNaN: true, noDefaultInfinity: true }),
    });

    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 1, maxLength: 18 }), (steps) => {
        const clock = createManualClock(0);
        const session = new GestureSession({
          clock,
          metrics: { width: 400, height: 400 },
          gestures: race(
            exclusive(tap({ taps: 2 }), tap({ taps: 1 })),
            simultaneous(pan({ axis: 'lock', breakoutDistancePx: 25 }), pinch(), rotate()),
            swipe(),
            hold({ delayMs: 200 }),
            quickScale(),
            transform({ minScale: 0.25, maxScale: 4 }),
          ),
          onEmit: (ev) => {
            assertAllNumbersFinite(ev.payload);
          },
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
        expect(session.isActive).toBe(false);
        session.dispose();
        expect(session.isDisposed).toBe(true);
      }),
      { numRuns: 5000 },
    );
  });

  it('fuzzes @gestures/physics invariants across 5,000 arbitrary parameter combinations', () => {
    fc.assert(
      fc.property(
        fc.double({ min: -5000, max: 5000, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 1, max: 2000, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: -2, max: 2, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0.01, max: 5, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0, max: 10, noNaN: true, noDefaultInfinity: true }),
        (offset, dim, bounce, duration, t) => {
          const b = rubberBand(offset, dim, 0.55);
          expect(Number.isFinite(b)).toBe(true);
          expect(Math.abs(b)).toBeLessThan(dim);
          const inv = rubberBandInverse(b, dim, 0.55);
          expect(Number.isFinite(inv)).toBe(true);
          expect(Math.abs(inv - offset)).toBeLessThan(1e-5 * Math.max(1, Math.abs(offset)));

          const sp = new Spring({ duration, bounce, from: 0, to: 100, velocity: offset });
          const sample = sp.evaluate(t);
          expect(Number.isFinite(sample.value)).toBe(true);
          expect(Number.isFinite(sample.velocity)).toBe(true);

          const cam = applyFocalTransform(
            { x: 0, y: 0, scale: 4, rotationRad: 0 },
            { prevFocalX: 100, prevFocalY: 100, focalX: 100, focalY: 100, deltaScale: 2, deltaRotationRad: 0 },
            { minScale: 0.5, maxScale: 4 },
          );
          expect(cam.x).toBeCloseTo(0, 8);
          expect(cam.y).toBeCloseTo(0, 8);

          const f = new OneEuroFilter2D();
          const p1 = f.filter(t * 100, offset, dim);
          const p2 = f.filter(t * 100, offset + 10, dim + 10); // duplicate timestamp guard
          expect(Number.isFinite(p1.x) && Number.isFinite(p2.x)).toBe(true);
        },
      ),
      { numRuns: 5000 },
    );
  });
});
