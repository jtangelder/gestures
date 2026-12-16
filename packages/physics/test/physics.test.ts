import { describe, expect, it } from 'vitest';
import {
  applyFocalTransform,
  decayHitBoundary,
  IOS_DECEL_FAST,
  IOS_DECEL_NORMAL,
  OneEuroFilter2D,
  projectAndroidSpline,
  projectDecay,
  rubberBand,
  rubberBandInverse,
  sampleDecay,
  Spring,
  SPRING_BOUNCY,
  SPRING_SMOOTH,
  SPRING_SNAPPY,
} from '../src/index.js';

describe('Decay, Android Spline, Rubber-Band & Focal Camera (Task 9)', () => {
  it('projects iOS exponential decay and computes exact boundary collision in ms', () => {
    const landing = projectDecay(0, 1000, IOS_DECEL_NORMAL);
    expect(landing).toBeCloseTo(499.5, 0);

    const fastLanding = projectDecay(0, 1000, IOS_DECEL_FAST);
    expect(fastLanding).toBeCloseTo(99.5, 0);

    const hit = decayHitBoundary(0, 1000, 200, IOS_DECEL_NORMAL);
    expect(hit.hit).toBe(true);
    if (hit.hit) {
      expect(hit.timeMs).toBeGreaterThan(0);
      const atHit = sampleDecay(0, 1000, hit.timeMs, IOS_DECEL_NORMAL);
      expect(atHit.value).toBeCloseTo(200, 4);
      expect(atHit.velocity).toBeCloseTo(hit.velocity, 4);
    }

    const miss = decayHitBoundary(0, 100, 500, IOS_DECEL_NORMAL);
    expect(miss).toEqual({ hit: false });

    // sampleDecay at Infinity converges to asymptotic landing instead of snapping back to start
    const infSample = sampleDecay(0, 1000, Infinity, IOS_DECEL_NORMAL);
    expect(infSample.value).toBeCloseTo(landing, 6);
    expect(infSample.velocity).toBe(0);
  });

  it('computes Android OverScroller super-linear power-law spline defaulting to CSS 96 ppi', () => {
    const slow = projectAndroidSpline(1000);
    const fast = projectAndroidSpline(2000);
    // Distance scales as |v|^1.7363 (~3.33x for 2x velocity)
    expect(fast.distance / slow.distance).toBeCloseTo(Math.pow(2, 1.7363), 1);
    expect(fast.durationMs).toBeGreaterThan(slow.durationMs);
    // Default CSS 96 ppi produces longer web fling than mobile 160 ppi
    expect(slow.distance).toBeGreaterThan(projectAndroidSpline(1000, 0.015, 160).distance);
  });

  it('T34: rubberBandInverse inverts rubberBand within 1e-9 and clamps safely at |y| >= d and ±Infinity', () => {
    for (const x of [-400, -50, 0, 25, 180, 900]) {
      const b = rubberBand(x, 500, 0.55);
      const inv = rubberBandInverse(b, 500, 0.55);
      expect(inv).toBeCloseTo(x, 9);
    }
    // Singularity guard when |y| >= d and symmetric ±Infinity
    expect(Number.isFinite(rubberBandInverse(500, 500, 0.55))).toBe(true);
    expect(Number.isFinite(rubberBandInverse(999, 500, 0.55))).toBe(true);
    expect(Number.isFinite(rubberBandInverse(-999, 500, 0.55))).toBe(true);
    expect(rubberBandInverse(500, 500, 0.55)).toBeGreaterThan(0);
    expect(rubberBandInverse(-500, 500, 0.55)).toBeLessThan(0);
    expect(rubberBandInverse(Infinity, 500, 0.55)).toBeGreaterThan(0);
    expect(rubberBandInverse(-Infinity, 500, 0.55)).toBeLessThan(0);
    expect(Number.isFinite(rubberBandInverse(500, 500, 1e-308))).toBe(true);
  });

  it('T18: applyFocalTransform clamps scale BEFORE solving translation and supports optional FocalDelta fields', () => {
    const start = { x: 0, y: 0, scale: 4, rotationRad: 0 };
    // Already at maxScale=4, user keeps pinching outward at focal (150, 150) without panning
    const next = applyFocalTransform(
      start,
      { focalX: 150, focalY: 150, deltaScale: 1.5 },
      { minScale: 0.5, maxScale: 4 },
    );
    expect(next.scale).toBe(4);
    expect(next.x).toBeCloseTo(0, 10);
    expect(next.y).toBeCloseTo(0, 10);

    // Zooming 2x around world point (100, 50) keeps focal pinned on screen
    const zoomed = applyFocalTransform(
      { x: 0, y: 0, scale: 1, rotationRad: 0 },
      { prevFocalX: 100, prevFocalY: 50, focalX: 100, focalY: 50, deltaScale: 2, deltaRotationRad: 0 },
      { minScale: 0.5, maxScale: 4 },
    );
    expect(zoomed.scale).toBe(2);
    expect(zoomed.x).toBeCloseTo(-100, 10);
    expect(zoomed.y).toBeCloseTo(-50, 10);
  });
});

describe('Analytical Spring & Vector-Coupled 2D 1-Euro Filter (Task 10)', () => {
  it('evaluates underdamped, critical, and overdamped springs stably in ms across large dt stalls', () => {
    const smooth = new Spring({ ...SPRING_SMOOTH, from: 0, to: 100, velocity: 0 });
    const snappy = new Spring({ ...SPRING_SNAPPY, from: 0, to: 100, velocity: 200 });
    const bouncy = new Spring({ ...SPRING_BOUNCY, from: 0, to: 100, velocity: 0 });
    const over = new Spring({ durationMs: 500, bounce: -0.5, from: 0, to: 100, velocity: 0 });

    // Large 3000ms stall never explodes (closed-form analytical)
    for (const s of [smooth, snappy, bouncy, over]) {
      const end = s.evaluate(3000);
      expect(end.value).toBeCloseTo(100, 2);
      expect(end.done).toBe(true);
    }

    // Clamp extreme bounce >= 1 or <= -1 cleanly
    const clampedHigh = new Spring({ durationMs: 400, bounce: 2.0, from: 0, to: 100 });
    const clampedLow = new Spring({ durationMs: 400, bounce: -2.0, from: 0, to: 100 });
    expect(Number.isFinite(clampedHigh.evaluate(200).value)).toBe(true);
    expect(Number.isFinite(clampedLow.evaluate(200).value)).toBe(true);

    // C1 continuous retargeting preserves position and velocity (and exposes .to)
    const mid = snappy.evaluate(120);
    snappy.retarget(250, 120);
    expect(snappy.to).toBe(250);
    const after = snappy.evaluate(0);
    expect(after.value).toBeCloseTo(mid.value, 6);
    expect(after.velocity).toBeCloseTo(mid.velocity, 6);

    // Retarget with explicit velocity override and NaN guard
    snappy.retarget(Number.NaN, 50, 300);
    expect(snappy.to).toBe(250);
    expect(snappy.evaluate(0).velocity).toBe(300);

    // Reduced motion snaps immediately
    const rm = new Spring({ ...SPRING_BOUNCY, from: 0, to: 100, reducedMotion: true });
    expect(rm.evaluate(1)).toEqual({ value: 100, velocity: 0, done: true });
  });

  it('guards dt <= 0 without poisoning 2D 1-Euro filter state and couples X/Y isotropically', () => {
    const f = new OneEuroFilter2D({ minCutoff: 1.0, beta: 0.005 });
    expect(f.filter({ x: 10, y: 10, timeStamp: 0 })).toEqual({ x: 10, y: 10 });
    // Duplicate / negative timestamps return prior state cleanly (zero NaN!)
    expect(f.filter({ x: 50, y: 50, timeStamp: 0 })).toEqual({ x: 10, y: 10 });
    expect(f.filter({ x: 80, y: 80, timeStamp: -5 })).toEqual({ x: 10, y: 10 });

    // 45 deg diagonal movement yields identical X and Y filtered coordinates (isotropic!)
    let out = { x: 10, y: 10 };
    for (let i = 1; i <= 10; i++) {
      out = f.filter({ x: 10 + i * 20, y: 10 + i * 20, timeStamp: i * 16 });
      expect(out.x).toBeCloseTo(out.y, 10);
      expect(Number.isFinite(out.x)).toBe(true);
    }

    // NaN guard and reset() zeroing internal coordinates
    expect(f.filter({ x: 100, y: 100, timeStamp: Number.NaN })).toEqual(out);
    f.reset();
    expect(f.filter({ x: Number.NaN, y: Number.NaN, timeStamp: 0 })).toEqual({ x: 0, y: 0 });
    expect(f.filter({ x: 42, y: 43, timeStamp: 0 })).toEqual({ x: 42, y: 43 });
  });

  it('covers boundary/degenerate inputs across decay, rubber-band, camera, and spring', () => {
    expect(sampleDecay(5, 100, -1000)).toEqual({ value: 5, velocity: 100 });
    expect(decayHitBoundary(10, 50, 10)).toEqual({ hit: true, timeMs: 0, velocity: 50 });
    expect(decayHitBoundary(10, 0, 20)).toEqual({ hit: false });
    expect(decayHitBoundary(10, -50, 20)).toEqual({ hit: false });
    expect(projectAndroidSpline(0)).toEqual({ distance: 0, durationMs: 0 });
    expect(projectAndroidSpline(Number.NaN)).toEqual({ distance: 0, durationMs: 0 });
    expect(projectAndroidSpline(1000, 1e308, 96)).toEqual({ distance: 0, durationMs: 0 });

    expect(rubberBand(0, 100)).toBe(0);
    expect(rubberBand(50, 0)).toBe(0);
    expect(rubberBandInverse(0, 100)).toBe(0);
    expect(rubberBandInverse(50, -10)).toBe(0);

    const rot = applyFocalTransform(
      { x: 0, y: 0, scale: 0, rotationRad: 0 },
      { prevFocalX: 10, prevFocalY: 0, focalX: 10, focalY: 0, deltaScale: 1, deltaRotationRad: Math.PI / 2 },
    );
    expect(rot.rotationRad).toBeCloseTo(Math.PI / 2, 10);

    const settled = new Spring({ from: 10, to: 10 });
    expect(settled.evaluate(0)).toEqual({ value: 10, velocity: 0, done: true });
    const mid = new Spring({ from: 0, to: 100 }).evaluate(50);
    expect(mid.done).toBe(false);
    expect(new OneEuroFilter2D().filter({ x: 1, y: 2, timeStamp: 10 })).toEqual({ x: 1, y: 2 });
  });

  it('matches frozen WWDC23 presets and guards NaN/Infinity/overflow across all physics primitives', () => {
    // Apple WWDC23 SwiftUI .snappy default is durationMs=500, bounce=0.15 and frozen
    expect(SPRING_SNAPPY).toEqual({ durationMs: 500, bounce: 0.15 });
    expect(Object.isFrozen(SPRING_SMOOTH)).toBe(true);
    expect(Object.isFrozen(SPRING_SNAPPY)).toBe(true);
    expect(Object.isFrozen(SPRING_BOUNCY)).toBe(true);

    // Spring underflow, NaN precision, and hostile inputs never produce NaN or fail to settle
    for (const s of [
      new Spring({ ...SPRING_SNAPPY, from: 0, to: 100 }),
      new Spring({ ...SPRING_SMOOTH, from: 0, to: 100 }),
      new Spring({ durationMs: 500, bounce: -0.5, from: 0, to: 100 }),
      new Spring({ durationMs: Number.NaN, bounce: Number.NaN, precision: Number.NaN, velocityPrecision: -1, from: 0, to: 100 }),
    ]) {
      expect(s.evaluate(Infinity)).toEqual({ value: 100, velocity: 0, done: true });
      expect(s.evaluate(1e308)).toEqual({ value: 100, velocity: 0, done: true });
      const nanRes = s.evaluate(Number.NaN);
      expect(Number.isFinite(nanRes.value)).toBe(true);
      expect(Number.isFinite(nanRes.velocity)).toBe(true);
    }

    // OneEuroFilter2D survives sub-femtosecond dt and non-positive/NaN cutoffs (falling back to 1.0Hz so output moves!)
    const euroTiny = new OneEuroFilter2D({ minCutoff: 0, beta: -1, dCutoff: 0 });
    euroTiny.filter({ x: 0, y: 0, timeStamp: 0 });
    const tinyOut = euroTiny.filter({ x: 1e10, y: 1e10, timeStamp: 1e-305 });
    expect(Number.isFinite(tinyOut.x)).toBe(true);
    expect(Number.isFinite(tinyOut.y)).toBe(true);
    const nextOut = euroTiny.filter({ x: 100, y: 100, timeStamp: 16 });
    expect(Number.isFinite(nextOut.x)).toBe(true);
    expect(nextOut.x).toBeGreaterThan(0);

    // rubberBand & rubberBandInverse never overflow to Infinity/NaN on huge offsets or NaN args
    expect(rubberBand(1e306, 500, 0.55)).toBeCloseTo(500, 6);
    expect(rubberBand(Infinity, 500, 0.55)).toBeCloseTo(500, 6);
    expect(rubberBand(100, Number.NaN, 0.55)).toBe(0);
    expect(rubberBand(100, 500, Number.NaN)).toBe(0);
    expect(rubberBandInverse(1e306, 500, 0.55)).toBeGreaterThan(0);
    expect(Number.isFinite(rubberBandInverse(1e306, 500, 0.55))).toBe(true);
    expect(rubberBandInverse(50, Number.NaN, 0.55)).toBe(0);

    // decayHitBoundary & projectAndroidSpline reject NaN and non-positive friction/ppi
    expect(decayHitBoundary(0, Number.NaN, 100)).toEqual({ hit: false });
    expect(decayHitBoundary(Number.NaN, 100, 100)).toEqual({ hit: false });
    expect(decayHitBoundary(0, 100, 50, Number.NaN)).toEqual({ hit: false });
    expect(projectAndroidSpline(1000, -0.01, 160)).toEqual({ distance: 0, durationMs: 0 });
    expect(projectAndroidSpline(1000, Number.NaN, 160)).toEqual({ distance: 0, durationMs: 0 });
    expect(projectAndroidSpline(1000, 0.015, 0)).toEqual({ distance: 0, durationMs: 0 });
    expect(projectAndroidSpline(1000, 0.015, Number.NaN)).toEqual({ distance: 0, durationMs: 0 });

    // applyFocalTransform clamps minScale >= 1e-4 and sanitizes non-finite camera & focal fields
    const cam = applyFocalTransform(
      { x: Number.NaN, y: Infinity, scale: Number.NaN, rotationRad: Number.NaN },
      { focalX: Number.NaN, focalY: Infinity, deltaScale: Number.NaN, deltaRotationRad: Number.NaN },
      { minScale: -5, maxScale: 4 },
    );
    expect(cam.scale).toBe(1);
    expect(cam.rotationRad).toBe(0);
    expect(Number.isFinite(cam.x)).toBe(true);
    expect(Number.isFinite(cam.y)).toBe(true);
    const camNegScale = applyFocalTransform(
      { x: 0, y: 0, scale: 1, rotationRad: 0 },
      { prevFocalX: 0, prevFocalY: 0, focalX: 0, focalY: 0, deltaScale: -2, deltaRotationRad: 0 },
      { minScale: -5 },
    );
    expect(camNegScale.scale).toBe(1);
  });
});
