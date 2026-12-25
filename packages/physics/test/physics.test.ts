import { describe, expect, it } from 'vitest';
import {
  applyFocalTransform,
  decayHitBoundary,
  IOS_DECEL_FAST,
  IOS_DECEL_NORMAL,
  OneEuroFilter,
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

describe('Decay, Android Spline, Rubber-Band & Focal Camera', () => {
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

  it('rubberBandInverse inverts rubberBand within 1e-9 and clamps safely at |y| >= d', () => {
    for (const x of [-400, -50, 0, 25, 180, 900]) {
      const b = rubberBand(x, 500, 0.55);
      const inv = rubberBandInverse(b, 500, 0.55);
      expect(inv).toBeCloseTo(x, 9);
    }
    // Singularity guard when |y| >= d (e.g. direct overscroll equal to or beyond dimension)
    expect(Number.isFinite(rubberBandInverse(500, 500, 0.55))).toBe(true);
    expect(Number.isFinite(rubberBandInverse(999, 500, 0.55))).toBe(true);
    expect(Number.isFinite(rubberBandInverse(-999, 500, 0.55))).toBe(true);
    expect(rubberBandInverse(500, 500, 0.55)).toBeGreaterThan(0);
    expect(rubberBandInverse(-500, 500, 0.55)).toBeLessThan(0);
  });

  it('applyFocalTransform clamps scale BEFORE solving translation and supports optional FocalDelta fields', () => {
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

describe('Analytical Spring & Vector-Coupled 2D 1-Euro Filter', () => {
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

    // Retarget with explicit velocity override
    snappy.retarget(180, 50, 300);
    expect(snappy.to).toBe(180);
    expect(snappy.evaluate(0).velocity).toBe(300);

    // Reduced motion snaps immediately
    const rm = new Spring({ ...SPRING_BOUNCY, from: 0, to: 100, reducedMotion: true });
    expect(rm.evaluate(1)).toEqual({ value: 100, velocity: 0, done: true });
  });

  it('guards dt <= 0 without poisoning 2D 1-Euro filter state and couples X/Y isotropically', () => {
    const f = new OneEuroFilter2D({ minCutoff: 1.0, beta: 0.005 });
    expect(f.filter({ x: 10, y: 10, timeStamp: 0 })).toEqual({ x: 10, y: 10 });
    // Duplicate / negative timestamps return prior state cleanly
    expect(f.filter({ x: 50, y: 50, timeStamp: 0 })).toEqual({ x: 10, y: 10 });
    expect(f.filter({ x: 80, y: 80, timeStamp: -5 })).toEqual({ x: 10, y: 10 });

    // 45 deg diagonal movement yields identical X and Y filtered coordinates (isotropic!)
    let out = { x: 10, y: 10 };
    for (let i = 1; i <= 10; i++) {
      out = f.filter({ x: 10 + i * 20, y: 10 + i * 20, timeStamp: i * 16 });
      expect(out.x).toBeCloseTo(out.y, 10);
      expect(Number.isFinite(out.x)).toBe(true);
    }

    // reset() clears filter state so next sample becomes fresh anchor
    f.reset();
    expect(f.filter({ x: 42, y: 43, timeStamp: 0 })).toEqual({ x: 42, y: 43 });
  });

  it('covers boundary/degenerate inputs across decay, rubber-band, camera, and spring', () => {
    expect(sampleDecay(5, 100, -1000)).toEqual({ value: 5, velocity: 100 });
    expect(decayHitBoundary(10, 50, 10)).toEqual({ hit: true, timeMs: 0, velocity: 50 });
    expect(decayHitBoundary(10, 0, 20)).toEqual({ hit: false });
    expect(decayHitBoundary(10, -50, 20)).toEqual({ hit: false });
    expect(projectAndroidSpline(0)).toEqual({ distance: 0, durationMs: 0 });
    expect(projectAndroidSpline(1000, -0.01, 160)).toEqual({ distance: 0, durationMs: 0 });
    expect(projectAndroidSpline(1000, 0.015, 0)).toEqual({ distance: 0, durationMs: 0 });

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

  it('matches frozen WWDC23 presets and handles long idle stalls, high-rate dt, and minScale clamps cleanly', () => {
    // Apple WWDC23 SwiftUI .snappy default is durationMs=500, bounce=0.15 and frozen
    expect(SPRING_SNAPPY).toEqual({ durationMs: 500, bounce: 0.15 });
    expect(Object.isFrozen(SPRING_SMOOTH)).toBe(true);
    expect(Object.isFrozen(SPRING_SNAPPY)).toBe(true);
    expect(Object.isFrozen(SPRING_BOUNCY)).toBe(true);

    // Long elapsed tab-return times settle cleanly to target without numerical explosion
    for (const s of [
      new Spring({ ...SPRING_SNAPPY, from: 0, to: 100 }),
      new Spring({ ...SPRING_SMOOTH, from: 0, to: 100 }),
      new Spring({ durationMs: 500, bounce: -0.5, from: 0, to: 100 }),
      new Spring({ durationMs: 500, bounce: 0, precision: -1, velocityPrecision: -1, from: 0, to: 100 }),
    ]) {
      expect(s.evaluate(100_000)).toEqual({ value: 100, velocity: 0, done: true });
      expect(s.evaluate(-10)).toEqual({ value: 0, velocity: 0, done: false });
    }

    // OneEuroFilter2D handles high-refresh sub-ms dt and non-positive cutoff fallbacks cleanly
    const euroTiny = new OneEuroFilter2D({ minCutoff: 0, beta: -1, dCutoff: 0 });
    euroTiny.filter({ x: 0, y: 0, timeStamp: 0 });
    const tinyOut = euroTiny.filter({ x: 100, y: 100, timeStamp: 0.001 });
    expect(Number.isFinite(tinyOut.x) && Number.isFinite(tinyOut.y)).toBe(true);
    const nextOut = euroTiny.filter({ x: 100, y: 100, timeStamp: 16 });
    expect(nextOut.x).toBeGreaterThan(0);

    // applyFocalTransform clamps negative minScale and ignores non-positive deltaScale
    const camNegScale = applyFocalTransform(
      { x: 0, y: 0, scale: 1, rotationRad: 0 },
      { prevFocalX: 0, prevFocalY: 0, focalX: 0, focalY: 0, deltaScale: -2, deltaRotationRad: 0 },
      { minScale: -5 },
    );
    expect(camNegScale.scale).toBe(1);

    // 1D OneEuroFilter smooths noisy scalar streams, handles dt <= 0, and resets cleanly
    const f1d = new OneEuroFilter({ minCutoff: 1.0, beta: 0.01 });
    expect(f1d.filter(10, 0)).toBe(10);
    expect(f1d.filter(99, 0)).toBe(10); // dt <= 0 ignored
    const smooth = f1d.filter(20, 16);
    expect(smooth).toBeGreaterThan(10);
    expect(smooth).toBeLessThan(20);
    f1d.reset();
    expect(f1d.filter(42, 100)).toBe(42);

    // Non-finite options and samples must never poison or freeze OneEuroFilter2D
    const euroInf = new OneEuroFilter2D({ dCutoff: Infinity, minCutoff: Infinity, beta: Infinity });
    euroInf.filter({ x: 0, y: 0, timeStamp: 0 });
    expect(euroInf.filter({ x: 10, y: 0, timeStamp: 16 }).x).toBeGreaterThan(0);

    const euroNan = new OneEuroFilter2D();
    euroNan.filter({ x: 0, y: 0, timeStamp: 0 });
    expect(euroNan.filter({ x: NaN, y: 0, timeStamp: 16 })).toEqual({ x: 0, y: 0 });
    expect(euroNan.filter({ x: 5, y: 5, timeStamp: Infinity })).toEqual({ x: 0, y: 0 });
    const recovered = euroNan.filter({ x: 10, y: 5, timeStamp: 32 });
    expect(Number.isFinite(recovered.x) && recovered.x > 0).toBe(true);
    expect(Number.isFinite(recovered.y) && recovered.y > 0).toBe(true);
  });

  it('guards Spring and applyFocalTransform against NaN/Infinity inputs and zero precision spin (C7, R12)', () => {
    // Non-finite durationMs / bounce / velocity / timeMs settle cleanly instead of spinning done: false forever
    const infDur = new Spring({ durationMs: Infinity, from: 0, to: 100 });
    expect(infDur.evaluate(5000).done).toBe(true);
    const nanDur = new Spring({ durationMs: Number.NaN, bounce: Number.NaN, from: 0, to: 100 });
    expect(nanDur.evaluate(5000).done).toBe(true);
    expect(Number.isFinite(nanDur.evaluate(16).value)).toBe(true);
    const nanFrom = new Spring({ from: Number.NaN, to: 50 });
    expect(nanFrom.evaluate(0)).toEqual({ value: 50, velocity: 0, done: true });
    const nanTime = new Spring({ from: 0, to: 100 });
    expect(nanTime.evaluate(Number.NaN).done).toBe(true);

    // precision: 0 + velocityPrecision: 0 with high bounce must still settle within reasonable time
    const zeroPrec = new Spring({ durationMs: 300, bounce: 0.9, from: 0, to: 100, precision: 0, velocityPrecision: 0 });
    expect(zeroPrec.evaluate(30_000).done).toBe(true);

    // applyFocalTransform ignores Infinity deltaScale (no NaN translation when focal === state)
    const camInf = applyFocalTransform(
      { x: 10, y: 20, scale: 1, rotationRad: 0 },
      { focalX: 10, focalY: 20, deltaScale: Infinity },
    );
    expect(Number.isFinite(camInf.x)).toBe(true);
    expect(Number.isFinite(camInf.y)).toBe(true);
    expect(camInf.scale).toBe(1);

    // rubberBand / rubberBandInverse return finite analytical limits when dimension is Infinity and 0 on NaN
    expect(rubberBand(-0.5, Infinity)).toBeCloseTo(-0.275, 6);
    expect(rubberBand(10, Infinity, 0.5)).toBeCloseTo(5, 6);
    expect(rubberBand(Number.NaN, 80)).toBe(0);
    expect(rubberBand(10, Number.NaN)).toBe(0);
    expect(rubberBandInverse(-0.275, Infinity)).toBeCloseTo(-0.5, 6);
    expect(rubberBandInverse(Number.NaN, 80)).toBe(0);
  });
});

