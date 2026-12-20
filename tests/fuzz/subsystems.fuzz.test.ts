// @vitest-environment happy-dom
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  asContactEpoch,
  exclusive,
  GestureSession,
  race,
  simultaneous,
  type DirectContact,
  type DirectContactFrame,
  type GestureSnapshot,
  type InputFrame,
  type SurfacePolicyRequirements,
} from '@gestures/core';
import {
  MultiTouchGeometry,
  shortestAngleDelta,
  sphericalToTilt,
  tiltToSpherical,
  type ContactPosition,
} from '@gestures/core/geometry';
import { createManualClock } from '@gestures/core/testing';
import { impulse, lsq2Restricted, VelocityEngine, wlsq2Central } from '@gestures/core/velocity';
import {
  analyzeAnomalies,
  parseDomTrace,
  parseTrace,
  replayTrace,
  serializeTrace,
  TraceParseError,
  type DomTraceEntry,
} from '@gestures/devtools';
import {
  a11ySensor,
  attach,
  attachSurface,
  hoverSensor,
  inputGuardsPlugin,
  pointerSensor,
  rafSchedulePlugin,
  selectionArbiterPlugin,
  trackpadSensor,
  webkitGestureSensor,
  type TouchActionMode,
} from '@gestures/dom';
import { applySurfacePolicy, type PolicyLease } from '../../packages/dom/src/policy.js';
import { computeContentRect, contentRectProjector, planarHomographyProjector } from '@gestures/dom/projectors';
import { createMotion, withPhysics, type MotionState, type MotionTicker } from '@gestures/physics/motion';
import {
  asyncRecognizer,
  edge,
  hold,
  pan,
  pinch,
  quickScale,
  rotate,
  swipe,
  tap,
  transform,
  withPalmGuard,
} from '@gestures/recognizers';
import { runCoreTrace } from '../harness/trace.js';
import { fuzzOptions } from './config.js';
import { arbChaoticTrace } from './generators.js';
import { GestureOracle } from './oracle.js';

/** Realistic viewport/screen coordinate in CSS pixels. */
const arbScreenCoord = fc.double({ min: -100, max: 1600, noNaN: true, noDefaultInfinity: true });

describe('Subsystem Fuzzing: Real-Life Geometry, Velocity, Projectors, Sensors, Policy, Async & Devtools', () => {
  // =========================================================================
  // 1. CORE GEOMETRY: MultiTouchGeometry, shortestAngleDelta, stylus tilt
  // =========================================================================

  it('fuzzes MultiTouchGeometry rigid similarity recovery, permutation invariance, INV-5 finger-change rebase, INV-8 continuity, and stylus tilt round-trips', () => {
    // 1a. Exact rigid similarity recovery (2-5 fingers) + contact array permutation invariance
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 5 }),
        fc.double({ min: -200, max: 200, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: -200, max: 200, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0.4, max: 3.0, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: -Math.PI * 2.5, max: Math.PI * 2.5, noNaN: true, noDefaultInfinity: true }),
        fc.integer({ min: 4, max: 10 }),
        (nContacts, tx, ty, targetScale, targetRot, steps) => {
          const base: ContactPosition[] = [];
          let cx0 = 0;
          let cy0 = 0;
          for (let i = 0; i < nContacts; i++) {
            const a = (i * 2 * Math.PI) / nContacts + 0.3;
            const r = 45 + (i % 2) * 18;
            const px = 200 + Math.cos(a) * r;
            const py = 200 + Math.sin(a) * r;
            base.push({ epoch: asContactEpoch(i + 1), x: px, y: py });
            cx0 += px;
            cy0 += py;
          }
          cx0 /= nContacts;
          cy0 /= nContacts;

          const runOrder = (reverse: boolean) => {
            const geom = new MultiTouchGeometry({ minSpanPx: 12 });
            const order = (pts: ContactPosition[]) => (reverse ? [...pts].reverse() : pts);
            let sumDx = 0;
            let sumDy = 0;
            let prodS = 1;
            let prodRms = 1;
            let sumRot = 0;

            const s0 = geom.update(order(base));
            sumDx += s0.deltaX;
            sumDy += s0.deltaY;
            prodS *= s0.deltaScale;
            prodRms *= s0.deltaRmsScale;
            sumRot += s0.deltaRotationRad;

            let last = s0;
            for (let k = 1; k <= steps; k++) {
              const frac = k / steps;
              const sc = 1 + (targetScale - 1) * frac;
              const rot = targetRot * frac;
              const cos = Math.cos(rot);
              const sin = Math.sin(rot);
              const framePts = base.map((p) => {
                const ux = p.x - cx0;
                const uy = p.y - cy0;
                return {
                  epoch: p.epoch,
                  x: cx0 + tx * frac + (ux * cos - uy * sin) * sc,
                  y: cy0 + ty * frac + (ux * sin + uy * cos) * sc,
                };
              });
              last = geom.update(order(framePts));
              sumDx += last.deltaX;
              sumDy += last.deltaY;
              prodS *= last.deltaScale;
              prodRms *= last.deltaRmsScale;
              sumRot += last.deltaRotationRad;
            }
            // INV-8 on MultiTouchGeometry itself
            expect(sumDx).toBeCloseTo(last.totalX, 5);
            expect(sumDy).toBeCloseTo(last.totalY, 5);
            expect(prodS).toBeCloseTo(last.scale, 5);
            expect(prodRms).toBeCloseTo(last.rmsScale, 5);
            expect(sumRot).toBeCloseTo(last.rotationRad, 5);
            return last;
          };

          const fwd = runOrder(false);
          const rev = runOrder(true);
          expect(fwd.totalX).toBeCloseTo(tx, 4);
          expect(fwd.totalY).toBeCloseTo(ty, 4);
          expect(fwd.scale).toBeCloseTo(targetScale, 4);
          expect(fwd.rmsScale).toBeCloseTo(targetScale, 4);
          expect(fwd.rotationRad).toBeCloseTo(targetRot, 4);
          // Contact array permutation invariance
          expect(rev.totalX).toBeCloseTo(fwd.totalX, 6);
          expect(rev.totalY).toBeCloseTo(fwd.totalY, 6);
          expect(rev.scale).toBeCloseTo(fwd.scale, 6);
          expect(rev.rmsScale).toBeCloseTo(fwd.rmsScale, 6);
          expect(rev.rotationRad).toBeCloseTo(fwd.rotationRad, 6);
        },
      ),
      fuzzOptions(100, { seedOffset: 60 }),
    );

    // 1b. Realistic 0..5 finger joins, moves, drops, and pinched-together finger spread
    type GeomOp =
      | { readonly kind: 'join'; readonly id: number; readonly x: number; readonly y: number }
      | { readonly kind: 'move'; readonly id: number; readonly x: number; readonly y: number }
      | { readonly kind: 'drop'; readonly id: number }
      | { readonly kind: 'collapse' };

    const arbGeomOp: fc.Arbitrary<GeomOp> = fc.oneof(
      fc.record({ kind: fc.constant('join' as const), id: fc.integer({ min: 1, max: 5 }), x: arbScreenCoord, y: arbScreenCoord }),
      fc.record({ kind: fc.constant('move' as const), id: fc.integer({ min: 1, max: 5 }), x: arbScreenCoord, y: arbScreenCoord }),
      fc.record({ kind: fc.constant('drop' as const), id: fc.integer({ min: 1, max: 5 }) }),
      fc.constant<GeomOp>({ kind: 'collapse' }),
    );

    fc.assert(
      fc.property(fc.array(arbGeomOp, { minLength: 5, maxLength: 30 }), (ops) => {
        const geom = new MultiTouchGeometry({ minSpanPx: 16 });
        const live = new Map<number, ContactPosition>();
        let sumDx = 0;
        let sumDy = 0;
        let prodS = 1;
        let prodRms = 1;
        let sumRot = 0;

        for (const op of ops) {
          const prevLive = new Map(live);
          if (op.kind === 'join') {
            live.set(op.id, { epoch: asContactEpoch(op.id), x: op.x, y: op.y });
          } else if (op.kind === 'move' && live.has(op.id)) {
            live.set(op.id, { epoch: asContactEpoch(op.id), x: op.x, y: op.y });
          } else if (op.kind === 'drop') {
            live.delete(op.id);
          } else if (op.kind === 'collapse' && live.size >= 2) {
            for (const [k] of live) live.set(k, { epoch: asContactEpoch(k), x: 150, y: 150 });
          }

          const snap = geom.update([...live.values()]);
          expect(Number.isFinite(snap.centroidX) && Number.isFinite(snap.centroidY)).toBe(true);
          expect(snap.span).toBeGreaterThanOrEqual(0);
          expect(snap.scale).toBeGreaterThan(0);
          expect(snap.deltaScale).toBeGreaterThan(0);
          expect(snap.rmsScale).toBeGreaterThan(0);
          expect(snap.deltaRmsScale).toBeGreaterThan(0);

          // INV-5: pure finger join or drop with unchanged surviving contacts must produce zero centroid jump
          if ((op.kind === 'join' || op.kind === 'drop') && prevLive.size > 0 && live.size > 0) {
            const allSurvivingUnchanged = [...live.entries()].every(([id, pt]) => {
              const prev = prevLive.get(id);
              return !prev || (Object.is(prev.x, pt.x) && Object.is(prev.y, pt.y));
            });
            if (allSurvivingUnchanged) {
              expect(Math.abs(snap.deltaX)).toBeLessThan(1e-6);
              expect(Math.abs(snap.deltaY)).toBeLessThan(1e-6);
            }
          }

          sumDx += snap.deltaX;
          sumDy += snap.deltaY;
          prodS *= snap.deltaScale;
          prodRms *= snap.deltaRmsScale;
          sumRot += snap.deltaRotationRad;

          expect(Math.abs(sumDx - snap.totalX)).toBeLessThan(1e-3 * Math.max(1, Math.abs(snap.totalX)));
          expect(Math.abs(sumDy - snap.totalY)).toBeLessThan(1e-3 * Math.max(1, Math.abs(snap.totalY)));
          expect(Math.abs(prodS - snap.scale)).toBeLessThan(1e-3 * Math.max(1, snap.scale));
          expect(Math.abs(prodRms - snap.rmsScale)).toBeLessThan(1e-3 * Math.max(1, snap.rmsScale));
          expect(Math.abs(sumRot - snap.rotationRad)).toBeLessThan(1e-3 * Math.max(1, Math.abs(snap.rotationRad)));
        }
      }),
      fuzzOptions(120, { seedOffset: 61 }),
    );

    // 1c. shortestAngleDelta wraparound & W3C stylus tilt <-> spherical round-trip
    fc.assert(
      fc.property(
        fc.integer({ min: -85, max: 85 }),
        fc.integer({ min: -85, max: 85 }),
        fc.double({ min: -Math.PI * 10, max: Math.PI * 10, noNaN: true, noDefaultInfinity: true }),
        (tx, ty, rawAngle) => {
          const d = shortestAngleDelta(rawAngle);
          expect(d).toBeGreaterThan(-Math.PI);
          expect(d).toBeLessThanOrEqual(Math.PI);

          const sph = tiltToSpherical(tx, ty);
          expect(sph.altitudeAngle).toBeGreaterThanOrEqual(0);
          expect(sph.altitudeAngle).toBeLessThanOrEqual(Math.PI / 2 + 1e-9);
          expect(sph.azimuthAngle).toBeGreaterThanOrEqual(0);
          expect(sph.azimuthAngle).toBeLessThan(Math.PI * 2 + 1e-9);

          const back = sphericalToTilt(sph.altitudeAngle, sph.azimuthAngle);
          expect(Math.abs(back.tiltX - tx)).toBeLessThanOrEqual(1);
          expect(Math.abs(back.tiltY - ty)).toBeLessThanOrEqual(1);
        },
      ),
      fuzzOptions(120, { seedOffset: 62 }),
    );
  });

  // =========================================================================
  // 2. CORE VELOCITY: VelocityEngine + lsq2Restricted / impulse / wlsq2Central
  // =========================================================================

  it('fuzzes VelocityEngine & all 3 strategies across 30-240 Hz constant velocity, pauses, duplicate timestamps, direction reversals, and ring wraparound', () => {
    const strategies = [lsq2Restricted, impulse, wlsq2Central] as const;

    // 2a. Constant 2D velocity recovery across 30-240 Hz & ring buffer wraparound (>32 samples)
    fc.assert(
      fc.property(
        fc.constantFrom(0, 1, 2),
        fc.double({ min: -2400, max: 2400, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: -2400, max: 2400, noNaN: true, noDefaultInfinity: true }),
        fc.integer({ min: 4, max: 20 }),
        fc.integer({ min: 5, max: 45 }),
        (stratIdx, vxTrue, vyTrue, dtMs, count) => {
          fc.pre(Math.hypot(vxTrue, vyTrue) >= 120);
          const engine = new VelocityEngine({
            strategy: strategies[stratIdx]?.(),
            minSpeedPxPerSec: 20,
            maxSpeedPxPerSec: 6000,
          });
          for (let i = 0; i < count; i++) {
            const t = i * dtMs;
            engine.addSample(t, 100 + vxTrue * (t / 1000), 200 + vyTrue * (t / 1000));
          }
          const est = engine.compute((count - 1) * dtMs);
          expect(est.speed).toBeCloseTo(Math.hypot(est.vx, est.vy), 5);
          expect(Math.abs(est.vx - vxTrue)).toBeLessThan(Math.max(15, Math.abs(vxTrue) * 0.08));
          expect(Math.abs(est.vy - vyTrue)).toBeLessThan(Math.max(15, Math.abs(vyTrue) * 0.08));
        },
      ),
      fuzzOptions(100, { seedOffset: 63 }),
    );

    // 2b. Realistic irregular digitizer streams: 1ms quantized duplicate timestamps, mid-drag pauses, mouse lift gaps, reversals
    fc.assert(
      fc.property(
        fc.constantFrom(0, 1, 2),
        fc.array(
          fc.record({
            dt: fc.oneof(fc.integer({ min: 0, max: 25 }), fc.constant(0), fc.constant(55), fc.constant(120)),
            dx: fc.double({ min: -60, max: 60, noNaN: true, noDefaultInfinity: true }),
            dy: fc.double({ min: -60, max: 60, noNaN: true, noDefaultInfinity: true }),
          }),
          { minLength: 3, maxLength: 45 },
        ),
        fc.boolean(),
        (stratIdx, samples, isMouse) => {
          const strat = (strategies[stratIdx] as (typeof strategies)[number])();
          const engine = new VelocityEngine({
            strategy: strat,
            horizonMs: 100,
            assumeStoppedMs: 40,
            mouseLiftGapMs: 65,
            minSampleGapMs: 1,
            minSpeedPxPerSec: 10,
            maxSpeedPxPerSec: 5000,
          });

          let t = 0;
          let x = 200;
          let y = 200;
          for (const s of samples) {
            t += s.dt;
            x += s.dx;
            y += s.dy;
            engine.addSample(t, x, y);
            const est = engine.compute(t, isMouse);
            expect(Number.isFinite(est.vx) && Number.isFinite(est.vy) && Number.isFinite(est.speed)).toBe(true);
            expect(est.speed).toBeGreaterThanOrEqual(0);
            expect(est.speed).toBeLessThanOrEqual(5000 + 1e-6);
            expect(est.speed).toBeCloseTo(Math.hypot(est.vx, est.vy), 4);
          }
          // After a real pause > max(assumeStoppedMs, mouseLiftGapMs), velocity MUST decay to zero
          const stopped = engine.compute(t + 100, isMouse);
          expect(stopped).toEqual({ vx: 0, vy: 0, speed: 0 });
        },
      ),
      fuzzOptions(120, { seedOffset: 64 }),
    );
  });

  // =========================================================================
  // 3. DOM PROJECTORS: planarHomographyProjector & contentRectProjector
  // =========================================================================

  it('fuzzes planarHomographyProjector 3D perspective + zoom round-trips and contentRectProjector contain/cover/fill edge & clamp accuracy', () => {
    const dummyEl = document.createElement('div');

    // 3a. Planar Homography: realistic CSS 3D perspective + affine + CSS zoom round-trip
    fc.assert(
      fc.property(
        fc.double({ min: 0.5, max: 2.5, noNaN: true, noDefaultInfinity: true }), // zoom
        fc.double({ min: 0.5, max: 2.5, noNaN: true, noDefaultInfinity: true }), // scaleX
        fc.double({ min: 0.5, max: 2.5, noNaN: true, noDefaultInfinity: true }), // scaleY
        fc.double({ min: -Math.PI, max: Math.PI, noNaN: true, noDefaultInfinity: true }), // rotZ
        fc.double({ min: -1e-3, max: 1e-3, noNaN: true, noDefaultInfinity: true }), // perspX (m14)
        fc.double({ min: -1e-3, max: 1e-3, noNaN: true, noDefaultInfinity: true }), // perspY (m24)
        fc.double({ min: -300, max: 300, noNaN: true, noDefaultInfinity: true }), // tx
        fc.double({ min: -300, max: 300, noNaN: true, noDefaultInfinity: true }), // ty
        fc.double({ min: -180, max: 180, noNaN: true, noDefaultInfinity: true }), // u
        fc.double({ min: -180, max: 180, noNaN: true, noDefaultInfinity: true }), // v
        (zoom, sx, sy, rot, m14, m24, tx, ty, u, v) => {
          const cos = Math.cos(rot);
          const sin = Math.sin(rot);
          const m11 = cos * sx;
          const m12 = sin * sx;
          const m21 = -sin * sy;
          const m22 = cos * sy;
          const m44 = 1;
          const wFwd = m14 * u + m24 * v + m44;
          fc.pre(wFwd > 0.15);

          const m = [m11, m12, 0, m14, m21, m22, 0, m24, 0, 0, 1, 0, tx, ty, 0, m44];
          const proj = planarHomographyProjector(dummyEl, { getMatrix: () => m, getZoom: () => zoom });

          const clientX = ((m11 * u + m21 * v + tx) / wFwd) * zoom;
          const clientY = ((m12 * u + m22 * v + ty) / wFwd) * zoom;

          const back = proj.projectPoint(clientX, clientY);
          expect(back).not.toBeNull();
          expect(back?.x).toBeCloseTo(u, 4);
          expect(back?.y).toBeCloseTo(v, 4);
        },
      ),
      fuzzOptions(120, { seedOffset: 65 }),
    );

    // 3b. contentRectProjector & computeContentRect: realistic media boxes, exact border hits, gutter hits, & clamping
    fc.assert(
      fc.property(
        fc.constantFrom<'contain' | 'cover' | 'fill'>('contain', 'cover', 'fill'),
        fc.integer({ min: 40, max: 1200 }),
        fc.integer({ min: 40, max: 900 }),
        fc.integer({ min: 40, max: 1920 }),
        fc.integer({ min: 40, max: 1080 }),
        fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
        (fit, bw, bh, iw, ih, fracX, fracY) => {
          const el = document.createElement('div');
          el.getBoundingClientRect = () =>
            ({ left: 20, top: 30, width: bw, height: bh, right: 20 + bw, bottom: 30 + bh, x: 20, y: 30, toJSON: () => ({}) }) as DOMRect;
          const proj = contentRectProjector(el, { fit, intrinsicWidth: iw, intrinsicHeight: ih });
          const rect = computeContentRect(bw, bh, iw, ih, fit);

          // Exact forward -> inverse mapping inside rendered content rect (including exact borders 0 & 1)
          const targetIx = fracX * iw;
          const targetIy = fracY * ih;
          const clientX = 20 + rect.x + targetIx * rect.scaleX;
          const clientY = 30 + rect.y + targetIy * rect.scaleY;
          const p = proj.projectPoint(clientX, clientY, false);
          expect(p).not.toBeNull();
          expect(p?.x).toBeCloseTo(targetIx, 4);
          expect(p?.y).toBeCloseTo(targetIy, 4);

          // Exact outer corners of the rendered content rect must NEVER be rejected as gutter due to ULP rounding
          expect(proj.projectPoint(20 + rect.x, 30 + rect.y, false)).not.toBeNull();
          expect(proj.projectPoint(20 + rect.x + rect.width, 30 + rect.y + rect.height, false)).not.toBeNull();

          // Out-of-bounds clamped projection stays strictly within [0, iw] x [0, ih]
          const clampedMin = proj.projectPoint(20 + rect.x - 200, 30 + rect.y - 200, true);
          const clampedMax = proj.projectPoint(20 + rect.x + rect.width + 200, 30 + rect.y + rect.height + 200, true);
          expect(clampedMin).toEqual({ x: 0, y: 0 });
          expect(clampedMax).toEqual({ x: iw, y: ih });

          // Letterbox gutter rejection in contain mode when box has visible gutter
          if (fit === 'contain' && rect.x > 5) {
            expect(proj.projectPoint(20 + rect.x * 0.5, 30 + bh * 0.5, false)).toBeNull();
          }
        },
      ),
      fuzzOptions(120, { seedOffset: 67 }),
    );
  });

  // =========================================================================
  // 4. DOM SENSORS, RAF SCHEDULE PLUGIN, & MULTI-LEASE SURFACE POLICY
  // =========================================================================

  describe('DOM sensors, rafSchedulePlugin, and multi-lease SurfacePolicy fuzzing', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(1000);
    });

    afterEach(() => {
      vi.useRealTimers();
      document.body.replaceChildren();
      document.documentElement.style.removeProperty('user-select');
      document.documentElement.style.removeProperty('-webkit-user-select');
      delete (window as unknown as { GestureEvent?: unknown }).GestureEvent;
    });

    it('fuzzes trackpadSensor & webkitGestureSensor with realistic wheel/ctrl/shift/momentum/Safari GestureEvent streams and INV-8 continuity', () => {
      type IndirectCmd =
        | { readonly kind: 'wheel'; readonly dx: number; readonly dy: number; readonly deltaMode: 0 | 1 | 2; readonly ctrl: boolean; readonly shift: boolean; readonly dt: number }
        | { readonly kind: 'safari_pinch'; readonly steps: number; readonly endScale: number; readonly endRotDeg: number; readonly pairedWheel: boolean; readonly interruptBlur: boolean }
        | { readonly kind: 'blur' };

      const arbIndirectCmd: fc.Arbitrary<IndirectCmd> = fc.oneof(
        {
          weight: 6,
          arbitrary: fc.record({
            kind: fc.constant('wheel' as const),
            dx: fc.double({ min: -120, max: 120, noNaN: true, noDefaultInfinity: true }),
            dy: fc.double({ min: -120, max: 120, noNaN: true, noDefaultInfinity: true }),
            deltaMode: fc.constantFrom<0 | 1 | 2>(0, 0, 0, 1, 2),
            ctrl: fc.boolean(),
            shift: fc.boolean(),
            dt: fc.integer({ min: 4, max: 180 }),
          }),
        },
        {
          weight: 3,
          arbitrary: fc.record({
            kind: fc.constant('safari_pinch' as const),
            steps: fc.integer({ min: 2, max: 8 }),
            endScale: fc.double({ min: 0.3, max: 3.5, noNaN: true, noDefaultInfinity: true }),
            endRotDeg: fc.double({ min: -120, max: 120, noNaN: true, noDefaultInfinity: true }),
            pairedWheel: fc.boolean(),
            interruptBlur: fc.boolean(),
          }),
        },
        { weight: 1, arbitrary: fc.constant<IndirectCmd>({ kind: 'blur' }) },
      );

      (window as unknown as { GestureEvent?: unknown }).GestureEvent = Event;

      fc.assert(
        fc.property(fc.array(arbIndirectCmd, { minLength: 3, maxLength: 16 }), (cmds) => {
          const el = document.createElement('div');
          document.body.appendChild(el);
          const gestures = race(
            simultaneous(pan({ axis: 'both', acceptWheel: true }), pinch({ acceptIndirect: true }), rotate({ acceptIndirect: true })),
            transform({ minScale: 0.2, maxScale: 5 }),
          );
          const oracle = new GestureOracle(gestures);
          const handle = attach(el, {
            sensors: [pointerSensor(), trackpadSensor({ idleTimeoutMs: 120 }), webkitGestureSensor()],
            gestures,
            onEmit: oracle.onEmit,
          });

          const dispatchSafari = (type: 'gesturestart' | 'gesturechange' | 'gestureend', scale: number, rotation: number) => {
            const ev = new Event(type, { bubbles: true, cancelable: true }) as Event & {
              scale: number;
              rotation: number;
              clientX: number;
              clientY: number;
            };
            ev.scale = scale;
            ev.rotation = rotation;
            ev.clientX = 140;
            ev.clientY = 140;
            el.dispatchEvent(ev);
          };

          try {
            for (const cmd of cmds) {
              if (cmd.kind === 'blur') {
                window.dispatchEvent(new Event('blur'));
                continue;
              }
              if (cmd.kind === 'wheel') {
                vi.advanceTimersByTime(cmd.dt);
                el.dispatchEvent(
                  new WheelEvent('wheel', {
                    bubbles: true,
                    cancelable: true,
                    deltaX: cmd.dx,
                    deltaY: cmd.dy,
                    deltaMode: cmd.deltaMode,
                    ctrlKey: cmd.ctrl,
                    shiftKey: cmd.shift,
                    clientX: 120,
                    clientY: 120,
                  }),
                );
              } else {
                // Realistic Safari macOS trackpad pinch+rotate + optional paired ctrl+wheel that MUST be suppressed
                vi.advanceTimersByTime(16);
                dispatchSafari('gesturestart', 1, 0);
                for (let i = 1; i <= cmd.steps; i++) {
                  vi.advanceTimersByTime(12);
                  const frac = i / cmd.steps;
                  const s = 1 + (cmd.endScale - 1) * frac;
                  const r = cmd.endRotDeg * frac;
                  dispatchSafari('gesturechange', s, r);
                  if (cmd.pairedWheel) {
                    el.dispatchEvent(
                      new WheelEvent('wheel', {
                        bubbles: true,
                        cancelable: true,
                        deltaY: -12,
                        ctrlKey: true,
                        clientX: 140,
                        clientY: 140,
                      }),
                    );
                  }
                }
                if (cmd.interruptBlur) {
                  window.dispatchEvent(new Event('blur'));
                } else {
                  vi.advanceTimersByTime(12);
                  dispatchSafari('gestureend', cmd.endScale, cmd.endRotDeg);
                }
              }
            }
            vi.advanceTimersByTime(250);
            oracle.assertAll({ checkQuiescence: true, session: handle.session });
          } finally {
            handle.dispose();
            el.remove();
          }
        }),
        fuzzOptions(100, { seedOffset: 68 }),
      );
    });

    it('fuzzes rafSchedulePlugin() delta coalescing across rapid multi-move bursts, interleaved semantic nudges, and pre-rAF ended/cancelled', () => {
      type BurstStep =
        | { readonly kind: 'move'; readonly dx: number; readonly dy: number }
        | { readonly kind: 'semantic'; readonly dx: number; readonly dy: number }
        | { readonly kind: 'flush_raf' };

      fc.assert(
        fc.property(
          fc.array(
            fc.oneof(
              { weight: 5, arbitrary: fc.record({ kind: fc.constant('move' as const), dx: fc.integer({ min: -25, max: 25 }), dy: fc.integer({ min: -25, max: 25 }) }) },
              { weight: 2, arbitrary: fc.record({ kind: fc.constant('semantic' as const), dx: fc.integer({ min: -15, max: 15 }).filter((n) => n !== 0), dy: fc.integer({ min: -15, max: 15 }) }) },
              { weight: 2, arbitrary: fc.constant<BurstStep>({ kind: 'flush_raf' }) },
            ),
            { minLength: 3, maxLength: 18 },
          ),
          fc.boolean(),
          (steps, endByCancel) => {
            const el = document.createElement('div');
            document.body.appendChild(el);
            const rafQueue: FrameRequestCallback[] = [];
            const origRaf = window.requestAnimationFrame;
            const origCaf = window.cancelAnimationFrame;
            window.requestAnimationFrame = (cb) => {
              rafQueue.push(cb);
              return rafQueue.length;
            };
            window.cancelAnimationFrame = () => {
              rafQueue.length = 0;
            };
            const flushRaf = () => {
              const batch = rafQueue.splice(0);
              for (const cb of batch) cb(performance.now());
            };

            let sumDx = 0;
            let sumDy = 0;
            let lastTotalX = 0;
            let lastTotalY = 0;
            let endSeen = false;
            const changeOrder: number[] = [];

            const handle = attach(el, {
              sensors: [],
              plugins: [rafSchedulePlugin()],
              gestures: pan({
                id: 'raf-pan',
                axis: 'both',
                slopPx: 4,
                onChange: (p) => {
                  expect(endSeen).toBe(false);
                  sumDx += p.deltaX;
                  sumDy += p.deltaY;
                  lastTotalX = p.totalX;
                  lastTotalY = p.totalY;
                  changeOrder.push(p.timeStamp);
                },
                onEnd: (p) => {
                  endSeen = true;
                  sumDx += p.deltaX;
                  sumDy += p.deltaY;
                  lastTotalX = p.totalX;
                  lastTotalY = p.totalY;
                },
                onCancel: () => {
                  endSeen = true;
                },
              }),
            });

            try {
              let x = 100;
              let y = 100;
              let t = 10;
              const sendDirect = (phase: DirectContactFrame['phase']) => {
                t += 8;
                const pt: DirectContact = {
                  epoch: asContactEpoch(1),
                  pointerId: 1,
                  deviceKind: 'touch',
                  isPrimary: true,
                  x,
                  y,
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
                  buttons: phase === 'up' || phase === 'cancel' ? 0 : 1,
                  isEraser: false,
                  timeStamp: t,
                  isTrusted: true,
                };
                handle.session.dispatch({
                  kind: 'direct',
                  phase,
                  timeStamp: t,
                  active: phase === 'up' || phase === 'cancel' ? [] : [pt],
                  changed: [pt],
                  coalesced: [pt],
                  predicted: [],
                  isTrusted: true,
                  modifiers: 0,
                });
              };

              sendDirect('down');
              x += 12;
              sendDirect('move');

              for (const s of steps) {
                if (s.kind === 'flush_raf') {
                  flushRaf();
                } else if (s.kind === 'move') {
                  x += s.dx;
                  y += s.dy;
                  sendDirect('move');
                } else {
                  t += 8;
                  handle.trigger({ action: 'nudge', deltaX: s.dx, deltaY: s.dy }, { timeStamp: t, isTrusted: true });
                }
              }

              sendDirect(endByCancel ? 'cancel' : 'up');
              flushRaf();

              // Timestamps delivered to onChange MUST be monotonically non-decreasing (no semantic overtaking queued direct)
              for (let i = 1; i < changeOrder.length; i++) {
                expect(changeOrder[i] as number).toBeGreaterThanOrEqual(changeOrder[i - 1] as number);
              }
              if (!endByCancel) {
                expect(sumDx).toBeCloseTo(lastTotalX, 4);
                expect(sumDy).toBeCloseTo(lastTotalY, 4);
              }
            } finally {
              handle.dispose();
              window.requestAnimationFrame = origRaf;
              window.cancelAnimationFrame = origCaf;
              el.remove();
            }
          },
        ),
        fuzzOptions(100, { seedOffset: 69 }),
      );
    });

    it('fuzzes multi-lease applySurfacePolicy() across 2 elements, !important styles, update/setActive/release, and mid-drag window.blur root lock integrity', () => {
      type PolicyAction =
        | { readonly kind: 'acquire'; readonly elIdx: 0 | 1; readonly slot: number; readonly mode: TouchActionMode; readonly sel: 'none' | 'while-active' | 'surface'; readonly claimX: boolean; readonly claimY: boolean }
        | { readonly kind: 'active'; readonly elIdx: 0 | 1; readonly slot: number; readonly active: boolean }
        | { readonly kind: 'update'; readonly elIdx: 0 | 1; readonly slot: number; readonly mode: TouchActionMode; readonly sel: 'none' | 'while-active' | 'surface' }
        | { readonly kind: 'release'; readonly elIdx: 0 | 1; readonly slot: number }
        | { readonly kind: 'blur' };

      const arbMode = fc.constantFrom<TouchActionMode>('auto', 'pan-y', 'pan-x', 'manual');
      const arbSel = fc.constantFrom<'none' | 'while-active' | 'surface'>('none', 'while-active', 'surface');
      const arbPolicyAct: fc.Arbitrary<PolicyAction> = fc.oneof(
        {
          weight: 3,
          arbitrary: fc.record({
            kind: fc.constant('acquire' as const),
            elIdx: fc.constantFrom<0 | 1>(0, 1),
            slot: fc.integer({ min: 0, max: 2 }),
            mode: arbMode,
            sel: arbSel,
            claimX: fc.boolean(),
            claimY: fc.boolean(),
          }),
        },
        {
          weight: 6,
          arbitrary: fc.record({
            kind: fc.constant('active' as const),
            elIdx: fc.constantFrom<0 | 1>(0, 1),
            slot: fc.integer({ min: 0, max: 2 }),
            active: fc.boolean(),
          }),
        },
        {
          weight: 2,
          arbitrary: fc.record({
            kind: fc.constant('update' as const),
            elIdx: fc.constantFrom<0 | 1>(0, 1),
            slot: fc.integer({ min: 0, max: 2 }),
            mode: arbMode,
            sel: arbSel,
          }),
        },
        {
          weight: 3,
          arbitrary: fc.record({
            kind: fc.constant('release' as const),
            elIdx: fc.constantFrom<0 | 1>(0, 1),
            slot: fc.integer({ min: 0, max: 2 }),
          }),
        },
        { weight: 4, arbitrary: fc.constant<PolicyAction>({ kind: 'blur' }) },
      );

      fc.assert(
        fc.property(fc.array(arbPolicyAct, { minLength: 10, maxLength: 35 }), (actions) => {
          document.documentElement.style.setProperty('user-select', 'text', 'important');
          const els = [document.createElement('div'), document.createElement('div')] as const;
          els[0].style.setProperty('touch-action', 'pan-y', 'important');
          els[0].style.setProperty('user-select', 'auto', 'important');
          els[1].style.setProperty('touch-action', 'manipulation');
          document.body.append(els[0], els[1]);

          interface TrackedLease {
            lease: PolicyLease;
            active: boolean;
            sel: 'none' | 'while-active' | 'surface';
          }
          const slots: [Map<number, TrackedLease>, Map<number, TrackedLease>] = [new Map(), new Map()];
          for (const idx of [0, 1] as const) {
            const lease = applySurfacePolicy(els[idx], { claimPanX: true, suppressSelection: 'while-active' }, { touchActionMode: 'auto' });
            slots[idx].set(0, { lease, active: false, sel: 'while-active' });
          }
          const elLockedAfterBlur = [false, false];

          const wantsRootLock = (elIdx: 0 | 1) => {
            const m = slots[elIdx];
            const anyAct = [...m.values()].some((l) => l.active);
            const anySel = [...m.values()].some((l) => l.sel === 'surface' || (l.sel === 'while-active' && anyAct));
            return anyAct && anySel;
          };

          try {
            for (const act of actions) {
              if (act.kind === 'blur') {
                window.dispatchEvent(new Event('blur'));
                elLockedAfterBlur[0] = false;
                elLockedAfterBlur[1] = false;
                expect(document.documentElement.style.getPropertyValue('user-select')).toBe('text');
                expect(document.documentElement.style.getPropertyPriority('user-select')).toBe('important');
                continue;
              }
              const map = slots[act.elIdx];
              const el = els[act.elIdx];
              if (act.kind === 'acquire') {
                if (map.has(act.slot)) continue;
                const req: SurfacePolicyRequirements = {
                  claimPanX: act.claimX,
                  claimPanY: act.claimY,
                  suppressSelection: act.sel,
                };
                const lease = applySurfacePolicy(el, req, { touchActionMode: act.mode });
                map.set(act.slot, { lease, active: false, sel: act.sel });
              } else if (act.kind === 'active') {
                const entry = map.get(act.slot);
                if (!entry) continue;
                const prevWant = wantsRootLock(act.elIdx);
                entry.active = act.active;
                entry.lease.setActive(act.active);
                const nextWant = wantsRootLock(act.elIdx);
                if (!prevWant && nextWant) elLockedAfterBlur[act.elIdx] = true;
                else if (prevWant && !nextWant) elLockedAfterBlur[act.elIdx] = false;
              } else if (act.kind === 'update') {
                const entry = map.get(act.slot);
                if (!entry) continue;
                const prevWant = wantsRootLock(act.elIdx);
                entry.sel = act.sel;
                entry.lease.update({ claimPanX: true, suppressSelection: act.sel }, { touchActionMode: act.mode });
                const nextWant = wantsRootLock(act.elIdx);
                if (!prevWant && nextWant) elLockedAfterBlur[act.elIdx] = true;
                else if (prevWant && !nextWant) elLockedAfterBlur[act.elIdx] = false;
              } else if (act.kind === 'release') {
                const entry = map.get(act.slot);
                if (!entry) continue;
                entry.lease.release();
                map.delete(act.slot);
                if (!wantsRootLock(act.elIdx)) elLockedAfterBlur[act.elIdx] = false;
              }

              if (elLockedAfterBlur[0] || elLockedAfterBlur[1]) {
                expect(document.documentElement.style.getPropertyValue('user-select')).toBe('none');
              }
            }

            // Release all remaining leases -> exact pre-attach inline styles AND !important MUST be restored
            for (const idx of [0, 1] as const) {
              for (const entry of slots[idx].values()) entry.lease.release();
              slots[idx].clear();
            }
            expect(els[0].style.getPropertyValue('touch-action')).toBe('pan-y');
            expect(els[0].style.getPropertyPriority('touch-action')).toBe('important');
            expect(els[0].style.getPropertyValue('user-select')).toBe('auto');
            expect(els[0].style.getPropertyPriority('user-select')).toBe('important');
            expect(els[1].style.getPropertyValue('touch-action')).toBe('manipulation');
            expect(document.documentElement.style.getPropertyValue('user-select')).toBe('text');
            expect(document.documentElement.style.getPropertyPriority('user-select')).toBe('important');
          } finally {
            for (const idx of [0, 1] as const) {
              for (const entry of slots[idx].values()) entry.lease.release();
            }
            els[0].remove();
            els[1].remove();
            document.documentElement.style.removeProperty('user-select');
            document.documentElement.style.removeProperty('-webkit-user-select');
          }
        }),
        fuzzOptions(120, { seedOffset: 70 }),
      );
    });
  });

  // =========================================================================
  // 5. ASYNC RECOGNIZER ADAPTER: Out-of-order Promises, Decimation, & Cancels
  // =========================================================================

  it('fuzzes asyncRecognizer() under rapid back-to-back strokes, out-of-order promise resolution/rejection, >1024-point decimation, and mid-flight dispose()', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            pointCount: fc.oneof(fc.integer({ min: 2, max: 12 }), fc.constant(1100)),
            cancelMid: fc.boolean(),
            resolveOrder: fc.integer({ min: 0, max: 10 }),
            reject: fc.boolean(),
            result: fc.constantFrom<string | null>('circle', 'check', null),
          }),
          { minLength: 2, maxLength: 6 },
        ),
        fc.boolean(),
        async (strokes, disposeBeforeResolve) => {
          const pending: Array<{
            strokeIdx: number;
            order: number;
            reject: boolean;
            result: string | null;
            resolve: (v: string | null) => void;
            fail: (e: Error) => void;
          }> = [];
          const emitted: string[] = [];
          const errors: string[] = [];
          let currentStrokeIdx = 0;

          const rec = asyncRecognizer<string>({
            minPoints: 4,
            classify: (pts) => {
              expect(pts.length).toBeLessThanOrEqual(1024);
              const idx = currentStrokeIdx;
              const spec = strokes[idx] as (typeof strokes)[number];
              return new Promise<string | null>((resolve, fail) => {
                pending.push({ strokeIdx: idx, order: spec.resolveOrder, reject: spec.reject, result: spec.result, resolve, fail });
              });
            },
            onRecognize: (r) => emitted.push(r),
            onError: (err) => errors.push(String(err)),
          });

          const session = new GestureSession({ gestures: rec });
          let t = 0;
          let expectedLastWinning: { result: string | null; reject: boolean } | null = null;

          try {
            for (let s = 0; s < strokes.length; s++) {
              currentStrokeIdx = s;
              const st = strokes[s] as (typeof strokes)[number];
              const epoch = asContactEpoch(s + 1);
              t += 20;
              const mk = (x: number, y: number, ts: number): DirectContact => ({
                epoch,
                pointerId: s + 1,
                deviceKind: 'pen',
                isPrimary: true,
                x,
                y,
                width: 2,
                height: 2,
                pressure: 0.6,
                hasPressure: true,
                altitudeAngle: Math.PI / 2,
                azimuthAngle: 0,
                tiltX: 0,
                tiltY: 0,
                twist: 0,
                tangentialPressure: 0,
                button: 0,
                buttons: 1,
                isEraser: false,
                timeStamp: ts,
                isTrusted: true,
              });

              const c0 = mk(10, 10, t);
              session.dispatch({ kind: 'direct', phase: 'down', timeStamp: t, active: [c0], changed: [c0], coalesced: [c0], predicted: [], isTrusted: true, modifiers: 0 });
              expectedLastWinning = null;

              for (let i = 1; i < st.pointCount - 1; i++) {
                t += 2;
                const ci = mk(10 + i, 10 + (i % 5), t);
                session.dispatch({ kind: 'direct', phase: 'move', timeStamp: t, active: [ci], changed: [ci], coalesced: [ci], predicted: [], isTrusted: true, modifiers: 0 });
              }
              t += 2;
              const endPt = mk(50, 50, t);
              if (st.cancelMid) {
                session.dispatch({ kind: 'direct', phase: 'cancel', timeStamp: t, active: [], changed: [endPt], coalesced: [endPt], predicted: [], isTrusted: true, modifiers: 0 });
              } else {
                session.dispatch({ kind: 'direct', phase: 'up', timeStamp: t, active: [], changed: [endPt], coalesced: [endPt], predicted: [], isTrusted: true, modifiers: 0 });
                if (st.pointCount >= 4) {
                  expectedLastWinning = { result: st.result, reject: st.reject };
                }
              }
            }

            if (disposeBeforeResolve) session.dispose();

            const scrambled = [...pending].sort((a, b) => a.order - b.order);
            for (const p of scrambled) {
              if (p.reject) p.fail(new Error(`boom-${p.strokeIdx}`));
              else p.resolve(p.result);
            }
            await Promise.resolve();
            await Promise.resolve();

            if (disposeBeforeResolve || !expectedLastWinning) {
              expect(emitted).toEqual([]);
            } else if (expectedLastWinning.reject) {
              expect(emitted).toEqual([]);
              expect(errors).toHaveLength(1);
            } else if (expectedLastWinning.result !== null) {
              expect(emitted).toEqual([expectedLastWinning.result]);
            } else {
              expect(emitted).toEqual([]);
            }
          } finally {
            session.dispose();
          }
        },
      ),
      fuzzOptions(50, { seedOffset: 71 }),
    );
  });

  // =========================================================================
  // 6. DEVTOOLS: serializeTrace / parseTrace / replayTrace Determinism & Anomalies
  // =========================================================================

  it('fuzzes devtools serializeTrace -> parseTrace -> replayTrace exact determinism, malformed JSONL parsing, and analyzeAnomalies()', () => {
    // 6a. Exact live vs serialized-replay determinism invariant
    fc.assert(
      fc.property(
        arbChaoticTrace({
          maxPointers: 3,
          minSteps: 5,
          maxSteps: 16,
          pointerTypes: ['touch', 'pen', 'mouse'],
          allowMalformed: false,
          includeWheel: true,
        }),
        (actions) => {
          const buildGestures = () =>
            race(
              exclusive(tap({ id: 'dbl', taps: 2 }), tap({ id: 'sgl', taps: 1 })),
              simultaneous(pan({ id: 'pan', axis: 'both', slopPx: 8 }), pinch({ id: 'pinch' }), rotate({ id: 'rotate' })),
              swipe({ id: 'swipe' }),
              hold({ id: 'hold', delayMs: 180 }),
            );

          const recordedFrames: InputFrame[] = [];
          const liveEmits: GestureSnapshot[] = [];
          const liveClock = createManualClock(0);
          const liveSession = new GestureSession({
            clock: liveClock,
            gestures: buildGestures(),
            onEmit: (ev) => liveEmits.push(ev),
          });
          const origDispatch = liveSession.dispatch.bind(liveSession);
          const spySession = {
            ...liveSession,
            dispatch(frame: InputFrame) {
              recordedFrames.push({ ...frame, nativeEvent: { secretPii: true } } as InputFrame);
              return origDispatch(frame);
            },
          } as unknown as GestureSession;

          try {
            runCoreTrace(spySession, liveClock, actions, { autoFinish: true, settleMs: 360 });
          } finally {
            liveSession.dispose();
          }

          const jsonl = serializeTrace(recordedFrames);
          expect(jsonl).not.toContain('secretPii');
          expect(jsonl).not.toContain('nativeEvent');

          const parsed = parseTrace(jsonl, { mode: 'strict' });
          expect(parsed).toHaveLength(recordedFrames.length);

          // Replaying parsed trace on a fresh GestureSession MUST emit the EXACT same GestureSnapshot[]
          const replayEmits: GestureSnapshot[] = [];
          const replayClock = createManualClock(0);
          const replaySession = new GestureSession({
            clock: replayClock,
            gestures: buildGestures(),
            onEmit: (ev) => replayEmits.push(ev),
          });
          try {
            replayTrace(parsed, replaySession, replayClock, { flushMs: 360 });
          } finally {
            replaySession.dispose();
          }

          expect(replayEmits).toEqual(liveEmits);
        },
      ),
      fuzzOptions(60, { seedOffset: 72 }),
    );

    // 6b. Truncated/corrupted JSONL log files in strict vs lenient parser mode
    const arbLogLine = fc.oneof(
      fc.string({ minLength: 0, maxLength: 80 }),
      fc.constantFrom(
        '{"v":2,"frame":{"kind":"direct"}}',
        '{"v":1,"frame":{"kind":"unknown","timeStamp":0,"isTrusted":true}}',
        '{"v":1,"frame":{"kind":"direct","phase":"down","timeStamp":null,"isTrusted":true,"active":[],"changed":[],"coalesced":[],"predicted":[],"modifiers":0}}',
        '[]',
        'null',
        '{"__proto__":{"polluted":true}}',
        '{"v":1,"meta":"not-an-object"}',
        '{"type":"pointerdown","timeStamp":"bad","isTrusted":true,"defaultPrevented":false}',
      ),
    );

    fc.assert(
      fc.property(fc.array(arbLogLine, { minLength: 1, maxLength: 8 }), (lines) => {
        const text = lines.join('\n');
        expect(Array.isArray(parseTrace(text, { mode: 'lenient' }))).toBe(true);
        expect(Array.isArray(parseDomTrace(text, { mode: 'lenient' }).entries)).toBe(true);
        expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();

        for (const runStrict of [() => parseTrace(text, { mode: 'strict' }), () => parseDomTrace(text, { mode: 'strict' })]) {
          try {
            runStrict();
          } catch (err) {
            expect(err).toBeInstanceOf(TraceParseError);
          }
        }
      }),
      fuzzOptions(100, { seedOffset: 73 }),
    );

    // 6c. analyzeAnomalies() on realistic broken/quirky DOM trace logs (stuck pointers, missing up, timestamp jitter)
    const arbDomEntry: fc.Arbitrary<DomTraceEntry> = fc.record({
      type: fc.constantFrom('pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture', 'wheel', 'gesturestart', 'gestureend', 'dragstart', 'selectstart'),
      timeStamp: fc.double({ min: 0, max: 10000, noNaN: true, noDefaultInfinity: true }),
      pointerId: fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined }),
      pointerType: fc.option(fc.constantFrom('touch', 'mouse', 'pen'), { nil: undefined }),
      clientX: fc.option(arbScreenCoord, { nil: undefined }),
      clientY: fc.option(arbScreenCoord, { nil: undefined }),
      pressure: fc.option(fc.constantFrom(0, 0.5, 1), { nil: undefined }),
      coalescedCount: fc.option(fc.integer({ min: 0, max: 16 }), { nil: undefined }),
      ctrlKey: fc.option(fc.boolean(), { nil: undefined }),
      isTrusted: fc.boolean(),
      defaultPrevented: fc.boolean(),
    }) as fc.Arbitrary<DomTraceEntry>;

    fc.assert(
      fc.property(fc.array(arbDomEntry, { minLength: 1, maxLength: 30 }), fc.boolean(), (entries, includeOpen) => {
        const anomalies = analyzeAnomalies(entries, { includeOpenContacts: includeOpen });
        expect(Array.isArray(anomalies)).toBe(true);
        for (const a of anomalies) {
          expect(typeof a.code).toBe('string');
          expect(a.severity === 'warn' || a.severity === 'error').toBe(true);
          expect(typeof a.message).toBe('string');
        }
      }),
      fuzzOptions(100, { seedOffset: 74 }),
    );
  });

  // =========================================================================
  // 7. GRANULAR STATEFUL PHYSICS FUZZER: MotionController + withPhysics
  // =========================================================================

  it('fuzzes stateful MotionController + withPhysics sequences (re-entrancy, partial retargets, deep overscroll grab, sibling taps)', () => {
    type MotionAction =
      | { readonly kind: 'grab' }
      | { readonly kind: 'move'; readonly dx: number; readonly dy: number; readonly ds: number }
      | { readonly kind: 'fling'; readonly vx: number; readonly vy: number }
      | { readonly kind: 'animateX'; readonly x: number }
      | { readonly kind: 'jumpX'; readonly x: number }
      | { readonly kind: 'step'; readonly dt: number }
      | { readonly kind: 'stop' }
      | { readonly kind: 'siblingTap' };

    const arbAction: fc.Arbitrary<MotionAction> = fc.oneof(
      fc.constant<MotionAction>({ kind: 'grab' }),
      fc.record({
        kind: fc.constant('move' as const),
        dx: fc.integer({ min: -160, max: 160 }),
        dy: fc.integer({ min: -160, max: 160 }),
        ds: fc.constantFrom(0.8, 1, 1.25),
      }),
      fc.record({
        kind: fc.constant('fling' as const),
        vx: fc.integer({ min: -3600, max: 3600 }),
        vy: fc.integer({ min: -3600, max: 3600 }),
      }),
      fc.record({ kind: fc.constant('animateX' as const), x: fc.integer({ min: -250, max: 250 }) }),
      fc.record({ kind: fc.constant('jumpX' as const), x: fc.integer({ min: -250, max: 250 }) }),
      fc.record({ kind: fc.constant('step' as const), dt: fc.integer({ min: 8, max: 32 }) }),
      fc.constant<MotionAction>({ kind: 'stop' }),
      fc.constant<MotionAction>({ kind: 'siblingTap' }),
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 25, max: 100 }),
        fc.constantFrom<'none' | 'retarget' | 'grab' | 'stop'>('none', 'retarget', 'grab', 'stop'),
        fc.array(arbAction, { minLength: 5, maxLength: 25 }),
        (rubberDim, reentrantMode, actions) => {
          let nowMs = 0;
          let seq = 0;
          const pending = new Map<number, (t: number) => void>();
          const ticker: MotionTicker = {
            now: () => nowMs,
            requestFrame(cb) {
              const id = ++seq;
              pending.set(id, cb);
              return id;
            },
            cancelFrame(id) {
              pending.delete(id);
            },
          };
          const stepTicker = (dt: number) => {
            nowMs += dt;
            const batch = [...pending.entries()];
            pending.clear();
            for (const [, cb] of batch) cb(nowMs);
          };

          let reentrantFired = false;
          const motion = createMotion({
            bounds: { x: [-200, 200], y: [-200, 200], scale: [0.5, 3] },
            rubberBand: rubberDim,
            ticker,
            onUpdate: (s) => {
              if (reentrantMode === 'none' || reentrantFired || s.phase === 'dragging' || s.phase === 'idle') return;
              reentrantFired = true;
              if (reentrantMode === 'retarget') motion.animateTo({ x: 0 });
              else if (reentrantMode === 'grab') motion.grab();
              else motion.stop();
            },
            onSettle: (s) => {
              // Settled state MUST always be idle with zero residual velocity
              expect(s.phase).toBe('idle');
              expect(s.vx).toBe(0);
              expect(s.vy).toBe(0);
            },
          });

          const session = new GestureSession({
            gestures: [withPhysics(pinch(), motion), tap()],
          });

          const checkInvariants = () => {
            const st: MotionState = motion.state;
            expect(pending.size).toBeLessThanOrEqual(1);
            expect(Number.isFinite(st.x) && Number.isFinite(st.y) && Number.isFinite(st.scale)).toBe(true);
            if (st.phase === 'idle') {
              expect(pending.size).toBe(0);
              expect(st.vx).toBe(0);
              expect(st.vy).toBe(0);
            } else if (st.phase === 'dragging') {
              expect(pending.size).toBe(0);
              expect(st.vx).toBe(0);
              expect(st.vy).toBe(0);
            } else {
              expect(pending.size).toBe(1);
            }
          };

          let tapTs = 1000;
          try {
            for (const act of actions) {
              if (act.kind === 'grab') {
                motion.grab();
              } else if (act.kind === 'move') {
                motion.move({ deltaX: act.dx, deltaY: act.dy, deltaScale: act.ds });
              } else if (act.kind === 'fling') {
                motion.fling({ vx: act.vx, vy: act.vy });
              } else if (act.kind === 'animateX') {
                motion.animateTo({ x: act.x });
              } else if (act.kind === 'jumpX') {
                motion.jumpTo({ x: act.x });
              } else if (act.kind === 'step') {
                stepTicker(act.dt);
              } else if (act.kind === 'stop') {
                motion.stop();
              } else {
                const phaseBefore = motion.state.phase;
                const pendingBefore = pending.size;
                tapTs += 40;
                const c: DirectContact = {
                  epoch: asContactEpoch(tapTs),
                  pointerId: 1,
                  deviceKind: 'touch',
                  isPrimary: true,
                  x: 50,
                  y: 50,
                  width: 14,
                  height: 14,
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
                  timeStamp: tapTs,
                  isTrusted: true,
                };
                session.dispatch({ kind: 'direct', phase: 'down', timeStamp: tapTs, active: [c], changed: [c], coalesced: [c], predicted: [], isTrusted: true, modifiers: 0 });
                session.dispatch({ kind: 'direct', phase: 'up', timeStamp: tapTs + 10, active: [], changed: [{ ...c, buttons: 0, timeStamp: tapTs + 10 }], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
                // An unrelated sibling 1F tap MUST NEVER stop a running withPhysics(pinch()) animation
                if (phaseBefore === 'decaying' || phaseBefore === 'settling') {
                  expect(motion.state.phase).toBe(phaseBefore);
                  expect(pending.size).toBe(pendingBefore);
                }
              }
              checkInvariants();
            }

            // Explicit session.dispose() MUST always stop any pending physics loop
            session.dispose();
            expect(pending.size).toBe(0);
            expect(motion.state.phase).toBe('idle');
          } finally {
            session.dispose();
            motion.dispose();
          }
        },
      ),
      fuzzOptions(100, { seedOffset: 75 }),
    );
  });

  // =========================================================================
  // 8. GRANULAR RECOGNIZER EDGE-CASE FUZZER: Palm flattening, slop=0, partial cancel, semantic mid-gesture
  // =========================================================================

  it('fuzzes recognizer boundary invariants (flattening palms, slop=0 zero-move, 2F tap partial cancel, mid-gesture semantic zoom/rotate, early pan breakout)', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(0, 20, 40), // touchDeferralMs
        fc.integer({ min: 95, max: 160 }), // flattened palm width > 90
        fc.integer({ min: 5, max: 35 }), // flatten time ms
        fc.double({ min: 1.15, max: 2.5, noNaN: true, noDefaultInfinity: true }), // semantic zoomFactor
        fc.double({ min: 0.15, max: 1.0, noNaN: true, noDefaultInfinity: true }), // semantic deltaRotationRad
        fc.integer({ min: 12, max: 24 }), // breakoutDistancePx
        (deferralMs, palmWidth, flattenMs, semZoom, semRot, breakoutPx) => {
          const mkPt = (id: number, x: number, y: number, t: number, width = 16, active = true): DirectContact => ({
            epoch: asContactEpoch(id),
            pointerId: id,
            deviceKind: 'touch',
            isPrimary: id === 1,
            x,
            y,
            width,
            height: width,
            pressure: active ? 0.5 : 0,
            hasPressure: false,
            altitudeAngle: Math.PI / 2,
            azimuthAngle: 0,
            tiltX: 0,
            tiltY: 0,
            twist: 0,
            tangentialPressure: 0,
            button: 0,
            buttons: active ? 1 : 0,
            isEraser: false,
            timeStamp: t,
            isTrusted: true,
          });
          const mkDf = (phase: DirectContactFrame['phase'], t: number, active: DirectContact[], changed = active): DirectContactFrame => ({
            kind: 'direct',
            phase,
            timeStamp: t,
            active,
            changed,
            coalesced: [],
            predicted: [],
            isTrusted: true,
            modifiers: 0,
          });

          // 8a. Flattening palm must NEVER fire a ghost hold after lift
          const clock = createManualClock(0);
          let ghostHolds = 0;
          const sPalm = new GestureSession({
            clock,
            gestures: withPalmGuard(hold({ delayMs: 250, onStart: () => ghostHolds++ }), {
              touchDeferralMs: deferralMs,
              maxTouchDiameterPx: 90,
            }),
          });
          sPalm.dispatch(mkDf('down', 0, [mkPt(1, 100, 100, 0, 20)]));
          clock.advance(flattenMs);
          sPalm.dispatch(mkDf('move', flattenMs, [mkPt(1, 100, 100, flattenMs, palmWidth)]));
          clock.advance(60);
          sPalm.dispatch(mkDf('up', flattenMs + 60, [], [mkPt(1, 100, 100, flattenMs + 60, palmWidth, false)]));
          clock.advance(350);
          expect(ghostHolds).toBe(0);
          sPalm.dispose();

          // 8b. Zero-move under slopPx: 0 must NOT fail edge() or quickScale()
          let edgeBegan = 0;
          const sEdge = new GestureSession({
            metrics: { width: 320, height: 320 },
            gestures: edge({ edge: 'left', slopPx: 0, onStart: () => edgeBegan++ }),
          });
          sEdge.dispatch(mkDf('down', 0, [mkPt(1, 6, 120, 0)]));
          sEdge.dispatch(mkDf('move', 8, [mkPt(1, 6, 120, 8)]));
          sEdge.dispatch(mkDf('move', 16, [mkPt(1, 36, 120, 16)]));
          expect(edgeBegan).toBe(1);
          sEdge.dispose();

          let qsBegan = 0;
          const sQs = new GestureSession({ gestures: quickScale({ dragSlopPx: 0, onStart: () => qsBegan++ }) });
          sQs.dispatch(mkDf('down', 0, [mkPt(1, 120, 120, 0)]));
          sQs.dispatch(mkDf('up', 20, [], [mkPt(1, 120, 120, 20, 16, false)]));
          sQs.dispatch(mkDf('down', 80, [mkPt(2, 120, 120, 80)]));
          sQs.dispatch(mkDf('move', 88, [mkPt(2, 120, 120, 88)]));
          sQs.dispatch(mkDf('move', 96, [mkPt(2, 120, 150, 96)]));
          expect(qsBegan).toBe(1);
          sQs.dispose();

          // 8c. Partial finger cancel on 2F tap must NEVER recognize
          let tap2 = 0;
          const sTap2 = new GestureSession({ gestures: tap({ pointers: 2, onRecognize: () => tap2++ }) });
          const c1 = mkPt(1, 80, 80, 0);
          const c2 = mkPt(2, 140, 80, 5);
          sTap2.dispatch(mkDf('down', 0, [c1], [c1]));
          sTap2.dispatch(mkDf('down', 5, [c1, c2], [c2]));
          sTap2.dispatch(mkDf('cancel', 15, [c1], [c2]));
          sTap2.dispatch(mkDf('up', 25, [], [mkPt(1, 80, 80, 25, 16, false)]));
          expect(tap2).toBe(0);
          sTap2.dispose();

          // 8d. Mid-gesture semantic zoom & rotate must NEVER reverse on subsequent direct move
          let lastPinchDelta = 0;
          let lastRotDelta = 0;
          const sSem = new GestureSession({
            gestures: simultaneous(
              pinch({ slopPx: 2, scaleSlop: 0.01, onChange: (p) => { lastPinchDelta = p.deltaScale; } }),
              rotate({ minAngleDeg: 2, arcSlopPx: 2, onChange: (p) => { lastRotDelta = p.deltaRotationRad; } }),
            ),
          });
          sSem.dispatch(mkDf('down', 0, [mkPt(1, 0, 0, 0), mkPt(2, 100, 0, 0)]));
          sSem.dispatch(mkDf('move', 16, [mkPt(1, 0, 0, 16), mkPt(2, 130, 40, 16)]));
          sSem.dispatch({ kind: 'semantic', action: 'zoom', scaleFactor: semZoom, timeStamp: 20, isTrusted: true });
          sSem.dispatch({ kind: 'semantic', action: 'rotate', deltaRotationRad: semRot, timeStamp: 22, isTrusted: true });
          sSem.dispatch(mkDf('move', 32, [mkPt(1, 0, 0, 32), mkPt(2, 132, 46, 32)]));
          expect(lastPinchDelta).toBeGreaterThan(1);
          expect(lastRotDelta).toBeGreaterThan(0);
          sSem.dispose();

          // 8e. Sticky-rail early breakout must NEVER jump backwards on the orthogonal axis
          let breakoutDy = 0;
          const sPan = new GestureSession({
            gestures: pan({
              axis: 'lock',
              slopPx: 10,
              catchUpDistancePx: 32,
              breakoutDistancePx: breakoutPx,
              onChange: (p) => { breakoutDy = p.deltaY; },
            }),
          });
          sPan.dispatch(mkDf('down', 0, [mkPt(1, 0, 0, 0)]));
          sPan.dispatch(mkDf('move', 16, [mkPt(1, 10, 5, 16)]));
          sPan.dispatch(mkDf('move', 32, [mkPt(1, 10, 5 + breakoutPx + 2, 32)]));
          expect(breakoutDy).toBeGreaterThanOrEqual(0);
          sPan.dispose();
        },
      ),
      fuzzOptions(80, { seedOffset: 76 }),
    );
  });

  // =========================================================================
  // 9. GRANULAR DOM PLUGIN & SENSOR FUZZER: Missed up, A11y, IME detach, Manual policy, Selection arbiter
  // =========================================================================

  it('fuzzes DOM plugin/sensor boundary invariants (missed pointerup, a11y AT click after drag, detached IME, manual touch-action, selectionArbiter + hover)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 20, max: 550 }), // delay between mouse pointerup and AT click (< 600ms)
        fc.integer({ min: 5, max: 90 }), // post-compositionend delay (< 100ms)
        fc.constantFrom('none', 'pan-x', 'pan-y', 'manipulation'), // user manual touch-action value
        (atDelayMs, postImeMs, userTouchAction) => {
          const el = document.createElement('div');
          el.style.touchAction = 'auto';
          const childInput = document.createElement('input');
          el.appendChild(childInput);
          document.body.appendChild(el);

          const mkEv = (type: string, init: PointerEventInit, ts: number, trusted = true) => {
            const ev = new PointerEvent(type, { bubbles: true, cancelable: true, ...init });
            Object.defineProperty(ev, 'timeStamp', { value: ts, configurable: true });
            Object.defineProperty(ev, 'isTrusted', { value: trusted, configurable: true });
            return ev;
          };

          const seenFrames: string[] = [];
          const taps: string[] = [];
          const handle = attachSurface(el, {
            touchActionMode: 'manual',
            sensors: [pointerSensor(), hoverSensor(), a11ySensor()],
            plugins: [inputGuardsPlugin(), selectionArbiterPlugin()],
            onFrame: (f) => {
              if (f.kind === 'direct') seenFrames.push(f.phase);
            },
            gestures: [pan({ slopPx: 5 }), tap({ onRecognize: (p) => taps.push(p.deviceKind) })],
          });

          try {
            el.style.touchAction = userTouchAction;

            // 9a. Missed pointerup on mouse followed by fresh primary click must still recognize tap
            el.dispatchEvent(mkEv('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, pressure: 0.5, clientX: 10, clientY: 10 }, 10));
            el.dispatchEvent(mkEv('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, pressure: 0.5, clientX: 12, clientY: 12 }, 100));
            el.dispatchEvent(mkEv('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 0, pressure: 0, clientX: 12, clientY: 12 }, 120));
            expect(taps).toContain('mouse');

            // 9b. Real mouse drag ending on el (pressure: 0) followed by AT click within 600ms must emit semantic tap
            taps.length = 0;
            el.dispatchEvent(mkEv('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, pressure: 0.5, clientX: 10, clientY: 10 }, 200));
            el.dispatchEvent(mkEv('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: -1, buttons: 1, pressure: 0.5, clientX: 60, clientY: 10 }, 220));
            el.dispatchEvent(mkEv('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 0, pressure: 0, clientX: 60, clientY: 10 }, 240));
            const atClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 });
            Object.defineProperty(atClick, 'isTrusted', { value: true });
            Object.defineProperty(atClick, 'timeStamp', { value: 240 + atDelayMs });
            el.dispatchEvent(atClick);
            expect(taps).toEqual(['semantic']);

            // 9c. Click on editable child + IME compositionend + input detach must not leave yielded stuck or block document
            const cs = new CompositionEvent('compositionstart', { bubbles: true });
            Object.defineProperty(cs, 'timeStamp', { value: 1000 });
            childInput.dispatchEvent(cs);
            const ce = new CompositionEvent('compositionend', { bubbles: true });
            Object.defineProperty(ce, 'timeStamp', { value: 1005 });
            childInput.dispatchEvent(ce);
            childInput.dispatchEvent(mkEv('pointerdown', { pointerId: 2, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, pressure: 0.5, clientX: 10, clientY: 10 }, 1006));
            document.dispatchEvent(mkEv('pointerup', { pointerId: 2, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 0, pressure: 0, clientX: 10, clientY: 10 }, 1008));
            childInput.remove();

            seenFrames.length = 0;
            el.dispatchEvent(mkEv('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, buttons: 0, pressure: 0, clientX: 40, clientY: 40 }, 1010));
            expect(seenFrames).toContain('hover');

            const t1 = 1005 + Math.floor(postImeMs / 2);
            const t2 = 1005 + postImeMs;
            el.dispatchEvent(mkEv('pointerdown', { pointerId: 3, pointerType: 'touch', isPrimary: true, buttons: 1, clientX: 40, clientY: 40 }, t1));
            document.dispatchEvent(mkEv('pointerup', { pointerId: 3, pointerType: 'touch', isPrimary: true, buttons: 0, clientX: 40, clientY: 40 }, t1 + 2));
            el.dispatchEvent(mkEv('pointerdown', { pointerId: 4, pointerType: 'touch', isPrimary: true, buttons: 1, clientX: 40, clientY: 40 }, t2));
            document.dispatchEvent(mkEv('pointerup', { pointerId: 4, pointerType: 'touch', isPrimary: true, buttons: 0, clientX: 40, clientY: 40 }, t2 + 2));
            expect(seenFrames.filter((p) => p === 'down')).toHaveLength(2);
          } finally {
            handle.dispose();
          }

          // 9d. Manual touch-action preserved on dispose
          expect(el.style.touchAction).toBe(userTouchAction);
          el.remove();
        },
      ),
      fuzzOptions(60, { seedOffset: 77 }),
    );
  });
});

