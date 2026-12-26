import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  asContactEpoch,
  asRecognizerId,
  mergePolicies,
  type TextDirection,
  type WritingMode,
} from '../src/index.js';
import { createRuntimeClock } from '../src/clock.js';
import { projectLogicalAxes } from '../src/geometry.js';
import { asSurfaceId, asTimerId, createDirectContact, createManualClock } from '../src/testing.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('Branded helpers & mergePolicies', () => {
  it('constructs branded nominal identifiers without runtime mutation', () => {
    expect(asContactEpoch(7)).toBe(7);
    expect(asTimerId(3)).toBe(3);
    expect(asSurfaceId(2)).toBe(2);
    expect(asRecognizerId('pan')).toBe('pan');
    expect(createDirectContact({ x: 12 }).x).toBe(12);
  });

  it('merges SurfacePolicyRequirements conservatively by rank and boolean OR', () => {
    const merged = mergePolicies([
      { claimPanX: true, suppressSelection: 'while-active', suppressNativeDrag: 'surface', minContacts: 1 },
      {
        claimPanY: true,
        claimPinchZoom: true,
        preservePinchZoom: true,
        suppressSelection: 'surface',
        suppressCallout: true,
        suppressNativeDrag: 'all',
        suppressTouchContextMenu: true,
        requireTick1Wheel: true,
        requireSafariGesture: true,
        requireHoverFrames: true,
        requirePointerLock: true,
        minContacts: 2,
      },
      { suppressSelection: 'none', suppressNativeDrag: 'none', minContacts: 1 },
    ]);

    expect(merged).toEqual({
      claimPanX: true,
      claimPanY: true,
      claimPinchZoom: true,
      preservePinchZoom: true,
      suppressSelection: 'surface',
      suppressCallout: true,
      suppressNativeDrag: 'all',
      suppressTouchContextMenu: true,
      requireTick1Wheel: true,
      requireSafariGesture: true,
      requireHoverFrames: true,
      requirePointerLock: true,
      minContacts: 2,
    });
  });
});

describe('projectLogicalAxes across all 10 direction x writing-mode combinations', () => {
  const cases: ReadonlyArray<
    readonly [WritingMode, TextDirection, number, number, number, number]
  > = [
    ['horizontal-tb', 'ltr', 10, 20, 10, 20],
    ['horizontal-tb', 'rtl', 10, 20, -10, 20],
    ['vertical-rl', 'ltr', 10, 20, 20, -10],
    ['vertical-rl', 'rtl', 10, 20, -20, -10],
    ['vertical-lr', 'ltr', 10, 20, 20, 10], // Traditional Mongolian: block flows L->R
    ['vertical-lr', 'rtl', 10, 20, -20, 10],
    ['sideways-rl', 'ltr', 10, 20, 20, -10],
    ['sideways-rl', 'rtl', 10, 20, -20, -10],
    ['sideways-lr', 'ltr', 10, 20, -20, 10], // bottom-to-top inline
    ['sideways-lr', 'rtl', 10, 20, 20, 10],
  ];

  for (const [wm, dir, dx, dy, expInline, expBlock] of cases) {
    it(`projects ${wm} (${dir}) with inverse contentAdvance deltas`, () => {
      const out = projectLogicalAxes(dx, dy, wm, dir);
      expect(out.inlineHandle).toBe(expInline);
      expect(out.blockHandle).toBe(expBlock);
      expect(out.inlineAdvance).toBe(-expInline);
      expect(out.blockAdvance).toBe(-expBlock);
      expect(out.writingMode).toBe(wm);
      expect(out.direction).toBe(dir);
    });
  }
});

describe('ClockScheduler edge cases', () => {
  it('handles ManualClock set(), invalid advance, pendingCount, and dispose()', () => {
    const clock = createManualClock(50);
    let hits = 0;
    clock.schedule(-10, () => hits++);
    clock.schedule(100, () => hits++);
    expect(clock.pendingCount).toBe(2);

    clock.advance(-5);
    clock.advance(Number.NaN);
    clock.set(10); // ignores backwards set
    expect(clock.now()).toBe(50);

    clock.set(60);
    expect(hits).toBe(1);
    expect(clock.pendingCount).toBe(1);

    clock.dispose();
    expect(clock.pendingCount).toBe(0);
    clock.advance(500);
    expect(hits).toBe(1);
  });

  it('schedules, cancels, and disposes timers on RuntimeClock', () => {
    vi.useFakeTimers();
    try {
      const clock = createRuntimeClock();
      expect(clock.now()).toBeGreaterThanOrEqual(0);
      let fired = 0;
      const t1 = clock.schedule(25, () => fired++);
      const t2 = clock.schedule(50, () => fired++);
      clock.schedule(100, () => fired++);

      clock.cancel(t1);
      vi.advanceTimersByTime(60);
      expect(fired).toBe(1);

      clock.cancel(t2); // already fired -> safe no-op
      clock.dispose();
      vi.advanceTimersByTime(200);
      expect(fired).toBe(1);

      // Scheduling after dispose is a no-op
      clock.schedule(5, () => fired++);
      vi.advanceTimersByTime(50);
      expect(fired).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats delayMs = Infinity as never-firing and preserves re-entrant ManualClock.set() advances', () => {
    const manual = createManualClock(0);
    let infFired = 0;
    manual.schedule(Number.POSITIVE_INFINITY, () => infFired++);
    manual.advance(1_000_000);
    expect(infFired).toBe(0);

    const manual2 = createManualClock(0);
    manual2.schedule(100, () => manual2.set(500));
    manual2.advance(200);
    expect(manual2.now()).toBe(500);

    manual2.dispose();
    manual2.schedule(10, () => infFired++);
    manual2.advance(100);
    expect(infFired).toBe(0);

    vi.useFakeTimers();
    try {
      const rt = createRuntimeClock();
      let rtInf = 0;
      rt.schedule(Number.POSITIVE_INFINITY, () => rtInf++);
      vi.advanceTimersByTime(100);
      expect(rtInf).toBe(0);
      rt.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
