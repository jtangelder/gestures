import { describe, expect, it } from 'vitest';
import { createManualClock } from '../src/testing.js';
import { impulse, lsq2Restricted, VelocityEngine, wlsq2Central } from '../src/velocity.js';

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

describe('VelocityEngine (T28–T32, T35)', () => {
  it('T28: estimates constant 1000 px/s across 60, 120, and 240 Hz for all strategies', () => {
    for (const strategy of [lsq2Restricted(), impulse(), wlsq2Central()]) {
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

  it('T29: handles duplicate timestamps (dt === 0) without NaN or Infinity', () => {
    for (const strategy of [lsq2Restricted(), impulse(), wlsq2Central()]) {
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

  it('T30: resets velocity to 0 after pausing > 40 ms before pointerup', () => {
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

  it('supports macOS 3-finger drag lift gap when mouseLiftGapToleranceMs is configured', () => {
    const tracker = new VelocityEngine({
      strategy: lsq2Restricted(),
      mouseLiftGapToleranceMs: 350,
    });
    for (let i = 0; i < 6; i++) {
      tracker.addSample(i * 10, i * 10, 0);
    }
    tracker.endSample(300, true); // 250 ms macOS 3-finger drag release gap
    const v = tracker.compute(300, true);
    expect(v.vx).toBeCloseTo(1000, -1);
  });

  it('T31: discards capacitive lift-off peel on endSample so fling direction never flips', () => {
    const tracker = new VelocityEngine({ strategy: lsq2Restricted() });
    for (let i = 0; i < 8; i++) {
      tracker.addSample(i * 8, i * 8, 0); // +1000 px/s
    }
    // Caller calls endSample (NOT addSample with pointerup coords)
    tracker.endSample(62);
    const v = tracker.compute(62);
    expect(v.vx).toBeGreaterThan(800);
  });

  it('T31b: lsq2Restricted suppresses backward whiplash when final deceleration curves negative', () => {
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

  it('T35: ignores non-monotonic negative timestamps safely', () => {
    const tracker = new VelocityEngine({ strategy: impulse() });
    tracker.addSample(100, 0, 0);
    tracker.addSample(110, 10, 0);
    tracker.addSample(90, 500, 0); // out-of-order anomaly
    tracker.addSample(120, 20, 0);
    const v = tracker.compute();
    expect(v.vx).toBeCloseTo(1000, -1);
  });

  it('clamps diagonal velocity by Euclidean norm (preserving direction) and zeroes below minSpeed', () => {
    const tracker = new VelocityEngine({ strategy: lsq2Restricted(), minSpeed: 50, maxSpeed: 8000 });
    for (let i = 0; i < 6; i++) {
      // 10000 px/s on both X and Y -> raw speed 14142 px/s along 45 deg
      tracker.addSample(i * 10, i * 100, i * 100);
    }
    const fast = tracker.compute();
    expect(fast.speed).toBeCloseTo(8000, 2);
    expect(fast.vx).toBeCloseTo(fast.vy, 2);

    tracker.reset();
    tracker.addSample(0, 0, 0);
    tracker.addSample(50, 1, 0); // 20 px/s < 50 minSpeed
    const slow = tracker.compute();
    expect(slow.speed).toBe(0);
    expect(slow.vx).toBe(0);
  });
});
