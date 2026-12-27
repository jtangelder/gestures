import { describe, expect, it } from 'vitest';
import { createManualClock } from '../src/testing.js';
import { impulse, lsq2Restricted, VelocityEngine } from '../src/velocity.js';

describe('ClockScheduler (ManualClock)', () => {
  it('fires timers in strict chronological order and supports cancellation', () => {
    const clock = createManualClock(100);
    const fired: string[] = [];

    clock.schedule(50, () => fired.push('b'));
    const canceled = clock.schedule(30, () => fired.push('cancel-me'));
    clock.schedule(20, () => fired.push('a'));

    clock.cancel(canceled);
    clock.advance(19);
    expect(fired).toEqual([]);

    clock.advance(1);
    expect(fired).toEqual(['a']);
    expect(clock.now()).toBe(120);

    clock.advance(30);
    expect(fired).toEqual(['a', 'b']);
    expect(clock.now()).toBe(150);
  });
});

describe('VelocityEngine', () => {
  it('estimates constant 1000 px/s across 60, 120, and 240 Hz for all strategies', () => {
    for (const strategy of [lsq2Restricted(), impulse()]) {
      for (const hz of [60, 120, 240]) {
        const dt = 1000 / hz;
        const tracker = new VelocityEngine({ strategy });
        for (let i = 0; i < 12; i++) {
          const t = i * dt;
          tracker.addSample(t, t, 0); // 1 px/ms = 1000 px/s
        }
        const v = tracker.compute();
        expect(v.vx).toBeCloseTo(1000, -1);
        expect(v.vy).toBeCloseTo(0, 3);
        expect(v.speed).toBeCloseTo(1000, -1);
      }
    }
  });

  it('handles duplicate timestamps (dt === 0) without NaN or Infinity', () => {
    for (const strategy of [lsq2Restricted(), impulse()]) {
      const tracker = new VelocityEngine({ strategy });
      tracker.addSample(10, 0, 0);
      tracker.addSample(10, 5, 0);
      tracker.addSample(20, 15, 0);
      tracker.addSample(20, 20, 0);
      tracker.addSample(30, 30, 0);
      const v = tracker.compute();
      expect(Number.isFinite(v.vx)).toBe(true);
      expect(Number.isFinite(v.vy)).toBe(true);
      expect(v.vx).toBeGreaterThan(0);
    }
  });

  it('resets velocity to 0 after pausing > 40 ms before pointerup', () => {
    const tracker = new VelocityEngine({ strategy: lsq2Restricted() });
    for (let i = 0; i < 6; i++) {
      tracker.addSample(i * 10, i * 10, 0);
    }
    tracker.endSample(105); // 55 ms pause after last sample at 50 ms
    const v = tracker.compute(105);
    expect(v.vx).toBe(0);
    expect(v.vy).toBe(0);
    expect(v.speed).toBe(0);
  });

  it('supports macOS 3-finger drag lift gap when mouseLiftGapMs is configured', () => {
    const tracker = new VelocityEngine({
      strategy: lsq2Restricted(),
      mouseLiftGapMs: 350,
    });
    for (let i = 0; i < 6; i++) {
      tracker.addSample(i * 10, i * 10, 0);
    }
    tracker.endSample(300, true); // 250 ms macOS 3-finger drag release gap
    const v = tracker.compute(300, true);
    expect(v.vx).toBeCloseTo(1000, -1);
  });

  it('discards capacitive lift-off peel on endSample so fling direction never flips', () => {
    const tracker = new VelocityEngine({ strategy: lsq2Restricted() });
    for (let i = 0; i < 8; i++) {
      tracker.addSample(i * 8, i * 8, 0); // +1000 px/s
    }
    // Caller calls endSample (not addSample with pointerup coords)
    tracker.endSample(62);
    const v = tracker.compute(62);
    expect(v.vx).toBeGreaterThan(800);
  });

  it('lsq2Restricted suppresses backward whiplash when final deceleration curves negative', () => {
    const tracker = new VelocityEngine({ strategy: lsq2Restricted() });
    // Moving steadily right (+x), then abrupt tiny backward peel sample at end
    tracker.addSample(0, 0, 0);
    tracker.addSample(10, 15, 0);
    tracker.addSample(20, 30, 0);
    tracker.addSample(30, 45, 0);
    tracker.addSample(40, 60, 0);
    tracker.addSample(48, 52, 0); // sudden -8px peel-off spike
    const v = tracker.compute();
    expect(v.vx).toBeGreaterThanOrEqual(0);
  });

  it('ignores non-monotonic negative timestamps safely', () => {
    const tracker = new VelocityEngine({ strategy: impulse() });
    tracker.addSample(100, 0, 0);
    tracker.addSample(110, 10, 0);
    tracker.addSample(90, 500, 0); // out-of-order anomaly
    tracker.addSample(120, 20, 0);
    const v = tracker.compute();
    expect(v.vx).toBeCloseTo(1000, -1);
  });

  it('clamps diagonal velocity by Euclidean norm (preserving direction) and zeroes below minSpeedPxPerSec', () => {
    const tracker = new VelocityEngine({ strategy: lsq2Restricted(), minSpeedPxPerSec: 50, maxSpeedPxPerSec: 8000 });
    for (let i = 0; i < 6; i++) {
      // 10000 px/s on both X and Y -> raw speed 14142 px/s along 45 deg
      tracker.addSample(i * 10, i * 100, i * 100);
    }
    const fast = tracker.compute();
    expect(fast.speed).toBeCloseTo(8000, 2);
    expect(fast.vx).toBeCloseTo(fast.vy, 2);

    tracker.reset();
    tracker.addSample(0, 0, 0);
    tracker.addSample(50, 1, 0); // 20 px/s < 50 minSpeedPxPerSec
    const slow = tracker.compute();
    expect(slow.speed).toBe(0);
    expect(slow.vx).toBe(0);
  });

  it('keeps LSQ2 quadratic exactness on short 120/240/1000 Hz accelerating flicks (dimensionless det)', () => {
    for (const [hz, samples] of [
      [120, 5],
      [240, 8],
      [1000, 25],
    ] as const) {
      const tracker = new VelocityEngine({ strategy: lsq2Restricted(), minSampleGapMs: 0.5 });
      const dtMs = 1000 / hz;
      for (let i = 0; i < samples; i++) {
        const tMs = i * dtMs;
        const tSec = tMs * 0.001;
        tracker.addSample(tMs, 0.5 * 20_000 * tSec * tSec, 0);
      }
      const expected = 20_000 * ((samples - 1) * dtMs * 0.001);
      expect(tracker.compute().vx).toBeCloseTo(expected, 0);
    }
  });

  it('does not starve VelocityEngine on >1000 Hz / sub-minGapMs polling bursts', () => {
    const tracker = new VelocityEngine({ strategy: lsq2Restricted() });
    for (let i = 0; i <= 100; i++) {
      tracker.addSample(i * 0.5, i * 1, 0); // 2000 px/s at 2000 Hz
    }
    expect(tracker.compute().vx).toBeCloseTo(2000, 0);
  });

  it('applies 2D dot-product anti-whiplash in VelocityEngine so curved J-flings preserve tangential heading', () => {
    const tracker = new VelocityEngine({ strategy: lsq2Restricted() });
    for (let i = 0; i <= 8; i++) {
      const tMs = i * 10;
      const t = tMs * 0.001;
      tracker.addSample(tMs, 1000 * t - 10_000 * t * t, 2000 * t);
    }
    const v = tracker.compute();
    expect(v.vx).toBeCloseTo(-600, 0);
    expect(v.vy).toBeCloseTo(2000, 0);
  });

  it('wraps 32-slot ring buffer cleanly over 50+ samples across +X/-X/+Y/-Y within 1 px/s', () => {
    for (const [vxTrue, vyTrue] of [
      [1000, 0],
      [-1000, 0],
      [0, 1200],
      [0, -1200],
    ] as const) {
      const tracker = new VelocityEngine({ strategy: lsq2Restricted() });
      for (let i = 0; i < 60; i++) {
        const tMs = i * 4;
        tracker.addSample(tMs, (vxTrue * tMs) / 1000, (vyTrue * tMs) / 1000);
      }
      const v = tracker.compute();
      expect(v.vx).toBeCloseTo(vxTrue, 0);
      expect(v.vy).toBeCloseTo(vyTrue, 0);
    }
  });

  it('preserves trailing sample within minSampleGapMs, deduplicates dt===0 when minSampleGapMs===0, and guards non-finite solveLsq', () => {
    // 1. Trailing sample with 0 < dt < minSampleGapMs is preserved rather than discarded
    const veTrail = new VelocityEngine({ minSampleGapMs: 4 });
    veTrail.addSample(0, 0, 0);
    veTrail.addSample(4, 4, 0);
    veTrail.addSample(7.5, 100, 0);
    expect(veTrail.compute(7.5).vx).toBeGreaterThan(2000);

    // 2. minSampleGapMs: 0 still overwrites duplicate timestamps (dt === 0) in place
    const veZeroGap = new VelocityEngine({ minSampleGapMs: 0 });
    veZeroGap.addSample(0, 0, 0);
    veZeroGap.addSample(0, 10, 0);
    veZeroGap.addSample(10, 20, 0);
    expect(veZeroGap.compute(10).vx).toBeCloseTo(1000, 1);

    // 3. Direct lsq2Restricted().compute() with count <= 4 returns finite 0 on Infinity samples
    const res = lsq2Restricted().compute(new Float64Array([0, 10]), new Float64Array([0, Infinity]), 2, 10);
    expect(res).toBe(0);
  });

  it('replaces the last committed sample with a sub-minGapMs pending tail instead of appending a tiny-dt spike', () => {
    // 1. Steady +1000 px/s rightward swipe with 0.2ms -1px lift-off peel must stay positive in impulse()
    const imp = new VelocityEngine({ strategy: impulse(), minSpeedPxPerSec: 0 });
    imp.addSample(0, 0, 0);
    imp.addSample(4, 4, 0);
    imp.addSample(8, 8, 0);
    imp.addSample(12, 12, 0);
    imp.addSample(16, 16, 0);
    imp.addSample(16.2, 15, 0);
    imp.endSample(18);
    expect(imp.compute(18).vx).toBeGreaterThan(0);

    // 2. Single committed sample + 0.1ms 1px jitter must not emit an 8000 px/s spike in lsq2Restricted()
    const lsq = new VelocityEngine({ strategy: lsq2Restricted() });
    lsq.addSample(0, 0, 0);
    lsq.addSample(0.1, 1, 0);
    expect(lsq.compute(0.1).vx).toBe(0);
  });

  it('ignores non-finite timestamps and coordinates in VelocityEngine.addSample without poisoning state', () => {
    const ve = new VelocityEngine();
    ve.addSample(0, 0, 0);
    ve.addSample(Number.NaN, 100, 100);
    ve.addSample(10, Number.NaN, 0);
    ve.addSample(Infinity, 50, 50);
    ve.addSample(20, 20, 0);
    const est = ve.compute(20);
    expect(Number.isFinite(est.vx)).toBe(true);
    expect(est.vx).toBeCloseTo(1000, 0);
  });
});

