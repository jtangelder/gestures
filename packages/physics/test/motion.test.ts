import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  asContactEpoch,
  exclusive,
  GestureSession,
  sequence,
  simultaneous,
  type DirectContact,
  type DirectContactFrame,
} from '@gestures/core';
import { asSurfaceId, asTimerId, createDirectContact, createManualClock } from '@gestures/core/testing';
import { hold, pan, pinch, quickScale, rotate, tap, transform, withPalmGuard } from '@gestures/recognizers';
import { SPRING_BOUNCY, SPRING_SNAPPY } from '../src/index.js';
import {
  createMotion,
  withPhysics,
  type MotionState,
  type MotionTicker,
} from '../src/index.js';

afterEach(() => {
  vi.useRealTimers();
});

interface TestTicker extends MotionTicker {
  readonly pendingCount: number;
  advance(dtMs: number, steps?: number): void;
  drain(maxFrames?: number, stepMs?: number): number;
}

function createTestTicker(startMs = 0): TestTicker {
  let now = startMs;
  let nextId = 1;
  const queue = new Map<number, (t: number) => void>();

  const stepOne = (dtMs: number) => {
    now += dtMs;
    const batch = Array.from(queue.entries());
    queue.clear();
    for (const [, cb] of batch) cb(now);
  };

  return {
    now: () => now,
    get pendingCount() {
      return queue.size;
    },
    requestFrame(cb) {
      const id = nextId++;
      queue.set(id, cb);
      return id;
    },
    cancelFrame(id) {
      queue.delete(id);
    },
    advance(dtMs, steps = 1) {
      const step = dtMs / steps;
      for (let i = 0; i < steps; i++) stepOne(step);
    },
    drain(maxFrames = 240, stepMs = 16) {
      let frames = 0;
      while (queue.size > 0 && frames < maxFrames) {
        stepOne(stepMs);
        frames++;
      }
      return frames;
    },
  };
}

function makeContact(
  id: number,
  x: number,
  y: number,
  timeStamp: number,
  deviceKind: 'touch' | 'mouse' = 'touch',
): DirectContact {
  return createDirectContact({
    epoch: asContactEpoch(id),
    pointerId: id,
    x,
    y,
    timeStamp,
    deviceKind,
  });
}

function directFrame(
  phase: DirectContactFrame['phase'],
  timeStamp: number,
  active: readonly DirectContact[],
  changed: readonly DirectContact[] = active,
): DirectContactFrame {
  return {
    kind: 'direct',
    phase,
    timeStamp,
    active,
    changed,
    coalesced: [],
    predicted: [],
    isTrusted: true,
    modifiers: 0,
  };
}

describe('createMotion()', () => {
  it('initializes with default pose and applies rubber-band or hard clamp against bounds', () => {
    const updates: MotionState[] = [];
    const motion = createMotion({
      bounds: { x: [-100, 100], y: [-50, 50] },
      rubberBand: 80,
      onUpdate: (s) => updates.push(s),
    });

    expect(motion.state).toMatchObject({ x: 0, y: 0, scale: 1, rotationRad: 0, phase: 'idle' });

    motion.grab();
    motion.move({ deltaX: 160, deltaY: -90 });
    expect(motion.state.phase).toBe('dragging');
    // Past +100 by 60 px with dim=80 -> damped below raw 160 but above 100
    expect(motion.state.x).toBeGreaterThan(100);
    expect(motion.state.x).toBeLessThan(160);
    expect(motion.state.overscrollX).toBeGreaterThan(0);
    expect(motion.state.y).toBeLessThan(-50);
    expect(motion.state.y).toBeGreaterThan(-90);
    expect(motion.state.overscrollY).toBeLessThan(0);
    expect(updates.at(-1)?.x).toBeCloseTo(motion.state.x, 6);

    // Hard clamp when rubberBand: false
    const clamped = createMotion({ bounds: { x: [-100, 100] }, rubberBand: false });
    clamped.grab();
    clamped.move({ deltaX: 250 });
    expect(clamped.state.x).toBe(100);
    expect(clamped.state.overscrollX).toBe(0);
  });

  it('rebounds smoothly from overscroll on release without jumping to raw position', () => {
    const ticker = createTestTicker();
    const settled = vi.fn();
    const seen: MotionState[] = [];

    const motion = createMotion({
      bounds: { x: [-100, 100] },
      rubberBand: 80,
      spring: SPRING_SNAPPY,
      ticker,
      onUpdate: (s) => seen.push(s),
      onSettle: settled,
    });

    motion.grab();
    motion.move({ deltaX: 200 });
    const releasedX = motion.state.x;
    expect(releasedX).toBeGreaterThan(100);
    expect(releasedX).toBeLessThan(160);

    motion.release({ vx: 0 });
    expect(motion.state.phase).toBe('settling');

    // First animation tick must start near displayed releasedX, never jump to raw 200
    ticker.advance(16);
    expect(motion.state.x).toBeLessThanOrEqual(releasedX + 1);

    const frames = ticker.drain();
    expect(frames).toBeGreaterThan(2);
    expect(motion.state.x).toBeCloseTo(100, 2);
    expect(motion.state.phase).toBe('idle');
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it('coasts with iOS decay, bounces off a boundary with impact velocity, and respects bounceOnBoundary: false', () => {
    const ticker = createTestTicker();
    const phases: string[] = [];
    let peakX = 0;

    const bouncy = createMotion({
      bounds: { x: [-140, 140] },
      decay: 'ios',
      bounceOnBoundary: true,
      spring: SPRING_BOUNCY,
      ticker,
      onUpdate: (s) => {
        phases.push(s.phase);
        if (s.x > peakX) peakX = s.x;
      },
    });

    bouncy.fling({ vx: 2600 });
    ticker.drain();
    expect(phases).toContain('decaying');
    expect(phases).toContain('settling');
    // Wall bounce carries impact velocity slightly past 140 before settling back to 140
    expect(peakX).toBeGreaterThan(140.5);
    expect(bouncy.state.x).toBeCloseTo(140, 1);
    expect(bouncy.state.phase).toBe('idle');

    // With bounceOnBoundary: false, decay clamps cleanly at the wall without overshooting
    const ticker2 = createTestTicker();
    let maxNoBounce = 0;
    const clamped = createMotion({
      bounds: { x: [-140, 140] },
      decay: 'fast',
      bounceOnBoundary: false,
      ticker: ticker2,
      onUpdate: (s) => {
        if (s.x > maxNoBounce) maxNoBounce = s.x;
      },
    });
    clamped.fling({ vx: 2600 });
    ticker2.drain();
    expect(maxNoBounce).toBeLessThanOrEqual(140.001);
    expect(clamped.state.x).toBeCloseTo(140, 1);
  });

  it('supports gentle in-bounds decay, custom decay rate, and decay: false', () => {
    // Stops inside bounds without hitting wall
    const t1 = createTestTicker();
    const gentle = createMotion({ bounds: { x: [-500, 500] }, decay: { rate: 0.995 }, ticker: t1 });
    gentle.fling({ vx: 400 });
    t1.drain();
    expect(gentle.state.x).toBeGreaterThan(20);
    expect(gentle.state.x).toBeLessThan(500);
    expect(gentle.state.phase).toBe('idle');

    // decay: false stops immediately when inside bounds with no snap
    const t3 = createTestTicker();
    const noDecay = createMotion({ bounds: { x: [-400, 400] }, decay: false, ticker: t3 });
    noDecay.grab();
    noDecay.move({ deltaX: 40 });
    noDecay.release({ vx: 1500 });
    expect(t3.pendingCount).toBe(0);
    expect(noDecay.state.x).toBe(40);
    expect(noDecay.state.phase).toBe('idle');
  });

  it('snaps to nearest array detent or custom snap resolver using projected landing', () => {
    const t1 = createTestTicker();
    const carousel = createMotion({
      snap: { x: [0, 200, 400] },
      decay: 'ios',
      spring: SPRING_SNAPPY,
      ticker: t1,
    });
    carousel.grab();
    carousel.move({ deltaX: 40 });
    // Strong rightward flick projects past 300 -> snaps to 400
    carousel.release({ vx: 1400 });
    t1.drain();
    expect(carousel.state.x).toBeCloseTo(400, 1);

    // Custom snap function (e.g. swipe-to-dismiss threshold)
    const t2 = createTestTicker();
    const drawer = createMotion({
      snap: {
        y: (projected, current, v) => (projected > 120 || v > 800 ? 300 : current > 200 ? 300 : 0),
      },
      ticker: t2,
    });
    drawer.grab();
    drawer.move({ deltaY: 30 });
    drawer.release({ vy: 900 });
    t2.drain();
    expect(drawer.state.y).toBeCloseTo(300, 1);
  });

  it('handles scale and rotationRad bounds, rubber-banding, and spring snap', () => {
    const ticker = createTestTicker();
    const motion = createMotion({
      initial: { scale: 1, rotationRad: 0 },
      bounds: { scale: [0.5, 2], rotationRad: [-Math.PI / 4, Math.PI / 4] },
      snap: { rotationRad: [0] },
      rubberBand: { scale: 0.5, rotationRad: 0.5 },
      ticker,
    });

    motion.grab();
    motion.move({ deltaScale: 3, deltaRotationRad: 1.2 });
    expect(motion.state.scale).toBeGreaterThan(2);
    expect(motion.state.scale).toBeLessThan(3);
    expect(motion.state.overscrollScale).toBeGreaterThan(0);

    motion.release();
    ticker.drain();
    expect(motion.state.scale).toBeCloseTo(2, 2);
    expect(motion.state.rotationRad).toBeCloseTo(0, 2);
  });

  it('supports mid-flight grab, animateTo, jumpTo, stop, updateOptions, reducedMotion, and dispose', () => {
    const ticker = createTestTicker();
    const motion = createMotion({ ticker, spring: SPRING_SNAPPY });

    motion.animateTo({ x: 200, y: -100 });
    expect(motion.state.phase).toBe('settling');
    ticker.advance(64, 4);
    const midX = motion.state.x;
    expect(midX).toBeGreaterThan(10);
    expect(midX).toBeLessThan(200);

    // Grab mid-flight cancels animation and anchors smoothly
    motion.grab();
    expect(ticker.pendingCount).toBe(0);
    expect(motion.state.phase).toBe('dragging');
    motion.move({ deltaX: 5 });
    expect(motion.state.x).toBeCloseTo(midX + 5, 4);

    // jumpTo sets immediately with zero pending frames
    motion.jumpTo({ x: 0, y: 0, scale: 1.5 });
    expect(motion.state).toMatchObject({ x: 0, y: 0, scale: 1.5, phase: 'idle' });
    expect(ticker.pendingCount).toBe(0);

    // stop freezes in place
    motion.animateTo({ x: 100 });
    ticker.advance(32, 2);
    const frozenX = motion.state.x;
    motion.stop();
    expect(ticker.pendingCount).toBe(0);
    expect(motion.state.x).toBeCloseTo(frozenX, 4);
    expect(motion.state.phase).toBe('idle');

    // reducedMotion jumps immediately to target
    motion.updateOptions({ reducedMotion: true });
    motion.animateTo({ x: 50, y: 25 });
    expect(ticker.pendingCount).toBe(0);
    expect(motion.state).toMatchObject({ x: 50, y: 25, phase: 'idle' });

    // dispose cancels pending frames
    motion.updateOptions({ reducedMotion: false });
    motion.animateTo({ x: 0 });
    expect(ticker.pendingCount).toBe(1);
    motion.dispose();
    expect(ticker.pendingCount).toBe(0);
  });
});

describe('withPhysics() composition integration', () => {
  it('wraps pan({ axis: "x" }), preserves touch-action policy, and runs rubber-band + fling + settle', () => {
    const clock = createManualClock(0);
    const ticker = createTestTicker(0);
    const updates: MotionState[] = [];
    const innerEnd = vi.fn();

    const session = new GestureSession({
      clock,
      gestures: withPhysics(
        pan({ axis: 'x', slopPx: 4, onEnd: innerEnd }),
        {
          bounds: { x: [-100, 100] },
          rubberBand: 60,
          decay: 'ios',
          ticker,
          onUpdate: (s) => updates.push(s),
        },
      ),
    });

    // Preserves pan({ axis: 'x' }) horizontal-only touch-action policy
    expect(session.policy.claimPanX).toBe(true);
    expect(session.policy.claimPanY).toBeFalsy();

    // Drag quickly rightward and lift
    const c0 = makeContact(1, 50, 50, 0);
    session.dispatch(directFrame('down', 0, [c0]));
    for (let i = 1; i <= 5; i++) {
      clock.advance(16);
      const ci = makeContact(1, 50 + i * 24, 50, i * 16);
      session.dispatch(directFrame('move', i * 16, [ci]));
    }
    clock.advance(8);
    session.dispatch(directFrame('up', 88, [], [makeContact(1, 170, 50, 88)]));

    expect(innerEnd).toHaveBeenCalledTimes(1);
    // maybeResetIdle() ran right after up — spring/decay must still be running
    expect(ticker.pendingCount).toBe(1);

    ticker.drain();
    expect(updates.at(-1)?.x).toBeCloseTo(100, 1);
    expect(updates.at(-1)?.phase).toBe('idle');
    session.dispose();
  });

  it('composes cleanly inside sequence(hold(), withPhysics(pan())) and withPhysics(sequence(hold(), pan()))', () => {
    for (const wrapOuter of [false, true]) {
      const clock = createManualClock(0);
      const ticker = createTestTicker(0);
      const updates: MotionState[] = [];

      const innerSeq = wrapOuter
        ? withPhysics(
            sequence(hold({ delayMs: 200 }), pan({ axis: 'both', slopPx: 4 })),
            { snap: { x: [0], y: [0] }, ticker, onUpdate: (s) => updates.push(s) },
          )
        : sequence(
            hold({ delayMs: 200 }),
            withPhysics(pan({ axis: 'both', slopPx: 4 }), {
              snap: { x: [0], y: [0] },
              ticker,
              onUpdate: (s) => updates.push(s),
            }),
          );

      const session = new GestureSession({ clock, gestures: innerSeq });

      const c0 = makeContact(1, 100, 100, 0);
      session.dispatch(directFrame('down', 0, [c0]));
      clock.advance(210);
      session.dispatch(directFrame('move', 220, [makeContact(1, 160, 130, 220)]));
      expect(updates.at(-1)?.x).toBeGreaterThan(20);
      expect(updates.at(-1)?.y).toBeGreaterThan(10);

      session.dispatch(directFrame('up', 240, [], [makeContact(1, 160, 130, 240)]));
      expect(ticker.pendingCount).toBe(1);
      ticker.drain();
      expect(updates.at(-1)?.x).toBeCloseTo(0, 1);
      expect(updates.at(-1)?.y).toBeCloseTo(0, 1);
      session.dispose();
    }
  });

  it('unifies simultaneous(pan(), pinch(), rotate()) into one pose and settles only when all active leaves end', () => {
    const clock = createManualClock(0);
    const ticker = createTestTicker(0);
    const states: MotionState[] = [];

    const session = new GestureSession({
      clock,
      gestures: withPhysics(
        simultaneous(pan({ axis: 'both', slopPx: 4 }), pinch({ scaleSlop: 0.02 }), rotate({ minAngleDeg: 2 })),
        {
          bounds: { scale: [0.5, 2] },
          snap: { x: [0], y: [0], rotationRad: [0] },
          ticker,
          onUpdate: (s) => states.push(s),
        },
      ),
    });

    // Two fingers down, expand + rotate + translate
    const f1a = makeContact(1, 100, 100, 0);
    const f2a = makeContact(2, 200, 100, 0);
    session.dispatch(directFrame('down', 0, [f1a, f2a]));

    const f1b = makeContact(1, 80, 130, 20);
    const f2b = makeContact(2, 320, 70, 20);
    session.dispatch(directFrame('move', 20, [f1b, f2b]));

    const dragging = states.at(-1);
    expect(dragging?.scale).toBeGreaterThan(1.2);
    expect(Math.abs(dragging?.rotationRad ?? 0)).toBeGreaterThan(0.05);

    // Lift finger 2 ONLY -> pinch & rotate end, pan still active -> must not launch settle ticker yet
    session.dispatch(directFrame('up', 40, [f1b], [f2b]));
    expect(ticker.pendingCount).toBe(0);

    // Lift finger 1 -> now all leaves ended -> ONE settle animation brings pose smoothly to target
    session.dispatch(directFrame('up', 60, [], [f1b]));
    expect(ticker.pendingCount).toBe(1);
    ticker.drain();

    const finalState = states.at(-1);
    expect(finalState?.x).toBeCloseTo(0, 1);
    expect(finalState?.y).toBeCloseTo(0, 1);
    expect(finalState?.scale).toBeLessThanOrEqual(2.01);
    expect(finalState?.rotationRad).toBeCloseTo(0, 1);
    session.dispose();
  });

  it('ignores quickScale vertical deltaY so quickScale only adjusts scale', () => {
    const clock = createManualClock(0);
    const ticker = createTestTicker(0);
    const states: MotionState[] = [];

    const session = new GestureSession({
      clock,
      gestures: withPhysics(quickScale(), {
        bounds: { scale: [0.5, 3] },
        ticker,
        onUpdate: (s) => states.push(s),
      }),
    });

    // Tap 1
    session.dispatch(directFrame('down', 0, [makeContact(1, 150, 150, 0)]));
    session.dispatch(directFrame('up', 40, [], [makeContact(1, 150, 150, 40)]));
    // Tap 2 + vertical slide down
    session.dispatch(directFrame('down', 120, [makeContact(2, 150, 150, 120)]));
    for (let i = 1; i <= 5; i++) {
      const t = 120 + i * 16;
      session.dispatch(directFrame('move', t, [makeContact(2, 150, 150 + i * 12, t)]));
    }
    const last = states.at(-1);
    expect(last?.scale).toBeGreaterThan(1.1);
    expect(last?.y).toBe(0);
    expect(last?.x).toBe(0);
    session.dispose();
  });

  it('supports shared MotionController, double-tap reset, transform(), withPalmGuard(), and handle.update() preservation', () => {
    const clock = createManualClock(0);
    const ticker = createTestTicker(0);
    const motion = createMotion({
      bounds: { x: [-200, 200] },
      decay: false,
      ticker,
    });

    const session = new GestureSession({
      clock,
      gestures: [
        withPalmGuard(withPhysics(pan({ axis: 'x', slopPx: 4 }), motion)),
        exclusive(
          tap({ taps: 2, onRecognize: () => motion.animateTo({ x: 0 }) }),
          tap({ taps: 1 }),
        ),
      ],
    });

    // Drag to x ~= 60
    session.dispatch(directFrame('down', 0, [makeContact(1, 50, 50, 0)]));
    session.dispatch(directFrame('move', 16, [makeContact(1, 114, 50, 16)]));
    session.dispatch(directFrame('up', 32, [], [makeContact(1, 114, 50, 32)]));
    const afterDragX = motion.state.x;
    expect(afterDragX).toBeGreaterThan(40);

    // Double tap triggers motion.animateTo({ x: 0 }) on the SAME controller
    session.dispatch(directFrame('down', 200, [makeContact(2, 80, 80, 200)]));
    session.dispatch(directFrame('up', 220, [], [makeContact(2, 80, 80, 220)]));
    session.dispatch(directFrame('down', 280, [makeContact(3, 80, 80, 280)]));
    session.dispatch(directFrame('up', 300, [], [makeContact(3, 80, 80, 300)]));
    expect(ticker.pendingCount).toBe(1);
    ticker.drain();
    expect(motion.state.x).toBeCloseTo(0, 1);

    // Also verifies transform() type-checks and runs cleanly with withPhysics
    const t2 = createTestTicker(0);
    const ownedUpdates: MotionState[] = [];
    const s2 = new GestureSession({
      clock: createManualClock(0),
      metrics: { width: 400, height: 600 },
      gestures: [
        withPhysics(transform(), { ticker: t2, onUpdate: (s) => ownedUpdates.push(s) }),
      ],
    });

    // Reconcile options in place via updateOptions without resetting live pose
    s2.dispatch(directFrame('down', 0, [makeContact(10, 100, 100, 0)]));
    s2.dispatch(directFrame('move', 16, [makeContact(10, 150, 120, 16)]));
    const liveX = ownedUpdates.at(-1)?.x ?? 0;
    expect(liveX).toBeGreaterThan(30);

    const nextCb = vi.fn();
    s2.updateOptions({
      gestures: [
        withPhysics(transform(), { ticker: t2, onUpdate: nextCb }),
      ],
    });
    s2.dispatch(directFrame('move', 32, [makeContact(10, 170, 120, 32)]));
    expect(nextCb).toHaveBeenCalled();
    expect((nextCb.mock.calls.at(-1)?.[0] as MotionState).x).toBeCloseTo(liveX + 20, 1);

    session.dispose();
    s2.dispose();
  });

  it('auto-syncs reducedMotion from GestureSession and cancels active springs on session.dispose()', () => {
    const clock = createManualClock(0);
    const ticker = createTestTicker(0);
    const updates: MotionState[] = [];

    const session = new GestureSession({
      clock,
      gestures: withPhysics(pan({ axis: 'x', slopPx: 4 }), {
        bounds: { x: [-100, 100] },
        decay: 'ios',
        ticker,
        onUpdate: (s) => updates.push(s),
      }),
    });

    // Fling then immediately dispose synchronously -> must cancel pending frame
    session.dispatch(directFrame('down', 0, [makeContact(1, 50, 50, 0)]));
    session.dispatch(directFrame('move', 16, [makeContact(1, 130, 50, 16)]));
    session.dispatch(directFrame('up', 24, [], [makeContact(1, 130, 50, 24)]));
    expect(ticker.pendingCount).toBe(1);

    // Quick non-pan tap while spring is still active must not cancel the spring
    session.dispatch(directFrame('down', 40, [makeContact(2, 50, 50, 40)]));
    session.dispatch(directFrame('up', 50, [], [makeContact(2, 50, 50, 50)]));
    expect(ticker.pendingCount).toBe(1);

    // session.dispose() must stop the active spring immediately
    session.dispose();
    expect(ticker.pendingCount).toBe(0);

    // Separate session verifying reducedMotion syncs from session.updateMetrics
    const t2 = createTestTicker(0);
    const s2Updates: MotionState[] = [];
    const s2 = new GestureSession({
      clock: createManualClock(0),
      gestures: withPhysics(pan({ axis: 'x', slopPx: 4 }), {
        bounds: { x: [-100, 100] },
        snap: { x: [0] },
        ticker: t2,
        onUpdate: (s) => s2Updates.push(s),
      }),
    });
    s2.updateMetrics({ reducedMotion: true });
    s2.dispatch(directFrame('down', 0, [makeContact(1, 50, 50, 0)]));
    s2.dispatch(directFrame('move', 16, [makeContact(1, 110, 50, 16)]));
    s2.dispatch(directFrame('up', 32, [], [makeContact(1, 110, 50, 32)]));
    expect(t2.pendingCount).toBe(0);
    expect(s2Updates.at(-1)?.x).toBe(0);
    s2.dispose();
  });

  it('rebounds smoothly on mid-drag platform-cancel and stops cleanly on mid-drag dispose', () => {
    const clock = createManualClock(0);
    const ticker = createTestTicker(0);
    const updates: MotionState[] = [];

    const session = new GestureSession({
      clock,
      gestures: withPhysics(pan({ axis: 'x', slopPx: 4 }), {
        bounds: { x: [-80, 80] },
        rubberBand: true,
        spring: 'smooth',
        ticker,
        onUpdate: (s) => updates.push(s),
      }),
    });

    // Overscroll past +80 then receive platform cancel frame (e.g. incoming phone call)
    session.dispatch(directFrame('down', 0, [makeContact(1, 50, 50, 0)]));
    session.dispatch(directFrame('move', 16, [makeContact(1, 220, 50, 16)]));
    expect(updates.at(-1)?.x).toBeGreaterThan(80);

    session.dispatch(directFrame('cancel', 24, [], [makeContact(1, 220, 50, 24)]));
    expect(ticker.pendingCount).toBe(1);
    ticker.drain();
    expect(updates.at(-1)?.x).toBeCloseTo(80, 1);

    // Session-level cancelAll('window-blur') during active overscroll also rebounds cleanly
    session.dispatch(directFrame('down', 100, [makeContact(2, 50, 50, 100)]));
    session.dispatch(directFrame('move', 116, [makeContact(2, 220, 50, 116)]));
    session.cancelAll('window-blur');
    expect(ticker.pendingCount).toBe(1);
    ticker.drain();
    expect(updates.at(-1)?.x).toBeCloseTo(80, 1);

    // Mid-drag dispose stops immediately without launching a rebound
    session.dispatch(directFrame('down', 200, [makeContact(3, 50, 50, 200)]));
    session.dispatch(directFrame('move', 216, [makeContact(3, 220, 50, 216)]));
    session.dispose();
    expect(ticker.pendingCount).toBe(0);
  });

  it('covers spring preset strings, reducedMotion across decay/overscroll, default tickers, and post-dispose guards', () => {
    // 1. Preset strings ('smooth', 'bouncy'), default rubberBand on scale/rotation, empty snap array, min scale floor
    const t1 = createTestTicker(0);
    const m1 = createMotion({
      bounds: { x: [-100, 100], scale: [0.5, 2], rotationRad: [-1, 1] },
      snap: { x: [] },
      rubberBand: true,
      spring: 'bouncy',
      ticker: t1,
    });
    m1.grab();
    m1.move({ deltaX: -160, deltaScale: 0.01, deltaRotationRad: -2 });
    expect(m1.state.scale).toBeGreaterThanOrEqual(0.05);
    expect(m1.state.x).toBeLessThan(-100);
    m1.release({ vx: -500 });
    t1.drain();
    expect(m1.state.x).toBeCloseTo(-100, 1);
    expect(m1.state.scale).toBeCloseTo(0.5, 2);

    // Move while animating cancels running spring and switches back to dragging
    m1.animateTo({ x: 80, scale: 1.5, rotationRad: 0.5 }, { vx: 100 });
    expect(t1.pendingCount).toBe(1);
    m1.move({ deltaX: 5 });
    expect(t1.pendingCount).toBe(0);
    expect(m1.state.phase).toBe('dragging');

    // reducedMotion instant settle across overscroll and decay
    const t2 = createTestTicker(0);
    const rmIos = createMotion({
      bounds: { x: [-100, 100] },
      decay: 'ios',
      reducedMotion: true,
      ticker: t2,
    });
    rmIos.grab();
    rmIos.move({ deltaX: 180 });
    rmIos.release({ vx: 400 });
    expect(t2.pendingCount).toBe(0);
    expect(rmIos.state.x).toBe(100);

    rmIos.jumpTo({ x: 0 });
    rmIos.fling({ vx: 500 });
    expect(t2.pendingCount).toBe(0);
    expect(rmIos.state.x).toBeGreaterThan(20);

    rmIos.updateOptions({ decay: 'fast', spring: 'smooth' });
    rmIos.jumpTo({ x: 0 });
    rmIos.fling({ vx: 900 });
    expect(t2.pendingCount).toBe(0);
    expect(rmIos.state.x).toBeGreaterThan(20);

    // Post-dispose no-op guards
    rmIos.dispose();
    const frozen = rmIos.state;
    rmIos.grab();
    rmIos.move({ deltaX: 50 });
    rmIos.release({ vx: 500 });
    rmIos.fling({ vx: 500 });
    rmIos.animateTo({ x: 0 });
    rmIos.jumpTo({ x: 0 });
    expect(rmIos.state).toEqual(frozen);

    // Default ticker: Node setTimeout fallback + mocked browser rAF path
    vi.useFakeTimers();
    try {
      const nodeMotion = createMotion({ spring: 'snappy' });
      nodeMotion.animateTo({ x: 100 });
      vi.advanceTimersByTime(64);
      expect(nodeMotion.state.x).toBeGreaterThan(0);
      nodeMotion.dispose();

      // Mock browser requestAnimationFrame / cancelAnimationFrame path
      const host = globalThis as unknown as {
        requestAnimationFrame?: (cb: (now: number) => void) => number;
        cancelAnimationFrame?: (id: number) => void;
      };
      const prevRaf = host.requestAnimationFrame;
      const prevCaf = host.cancelAnimationFrame;
      let rafCb: ((t: number) => void) | null = null;
      const cafSpy = vi.fn(() => {
        rafCb = null;
      });
      host.requestAnimationFrame = (cb) => {
        rafCb = cb;
        return 7;
      };
      host.cancelAnimationFrame = cafSpy;
      try {
        const browserMotion = createMotion({ spring: 'snappy' });
        browserMotion.animateTo({ x: 100 });
        expect(rafCb).not.toBeNull();
        browserMotion.stop();
        expect(cafSpy).toHaveBeenCalledWith(7);
      } finally {
        if (prevRaf) host.requestAnimationFrame = prevRaf;
        else delete host.requestAnimationFrame;
        if (prevCaf) host.cancelAnimationFrame = prevCaf;
        else delete host.cancelAnimationFrame;
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('catches rebounding overscroll continuously without backward jump on both positive and negative bounds', () => {
    const ticker = createTestTicker(0);
    const motion = createMotion({
      bounds: { x: [-80, 80], y: [-80, 80], scale: [0.5, 2] },
      rubberBand: 60,
      spring: SPRING_SNAPPY,
      ticker,
    });

    // Positive bound overscroll -> release -> catch mid-rebound with grab() -> push +2px moves forward
    motion.grab();
    motion.move({ deltaX: 180 });
    expect(motion.state.x).toBeGreaterThan(80);
    motion.release({ vx: 0 });
    ticker.advance(32, 2);
    const posMid = motion.state.x;
    expect(posMid).toBeGreaterThan(80);
    motion.grab();
    motion.move({ deltaX: 2 });
    expect(motion.state.x).toBeGreaterThan(posMid);
    expect(motion.state.x - posMid).toBeLessThan(2);

    // Negative bound overscroll -> release -> catch mid-rebound via direct move() -> push -2px moves further negative
    motion.jumpTo({ x: 0, y: 0, scale: 1 });
    motion.grab();
    motion.move({ deltaY: -180, deltaScale: 0.01 });
    expect(motion.state.y).toBeLessThan(-80);
    expect(motion.state.scale).toBeLessThan(0.5);
    motion.release({ vy: 0 });
    ticker.advance(32, 2);
    const negMidY = motion.state.y;
    const negMidScale = motion.state.scale;
    expect(negMidY).toBeLessThan(-80);
    motion.move({ deltaY: -2, deltaScale: 0.98 });
    expect(motion.state.y).toBeLessThan(negMidY);
    expect(motion.state.scale).toBeLessThanOrEqual(negMidScale + 1e-6);
    motion.dispose();
  });

  it('auto-syncs transform() state with withPhysics() across jumpTo() resets and session.updateOptions()', () => {
    const clock = createManualClock(0);
    const ticker = createTestTicker(0);
    const motion = createMotion({ bounds: { x: [-200, 200], scale: [0.5, 4] }, decay: false, ticker });
    const session = new GestureSession({
      clock,
      metrics: { width: 600, height: 400 },
      gestures: withPhysics(transform({ minScale: 0.5, maxScale: 4 }), motion),
    });

    // 1. Pan +90px, then imperative jumpTo(origin), then centered 2x pinch -> x must remain 0
    session.dispatch(directFrame('down', 0, [makeContact(1, 300, 200, 0)]));
    session.dispatch(directFrame('move', 16, [makeContact(1, 390, 200, 16)]));
    session.dispatch(directFrame('up', 32, [], [makeContact(1, 390, 200, 32)]));
    expect(motion.state.x).toBeCloseTo(90, 3);

    motion.jumpTo({ x: 0, y: 0, scale: 1, rotationRad: 0 });

    // Reconcile options in-place to confirm auto-sync still points to the surviving motion controller
    session.updateOptions({
      gestures: withPhysics(transform({ minScale: 0.25, maxScale: 4 }), motion),
    });

    const a0 = makeContact(2, 250, 200, 100);
    const b0 = makeContact(3, 350, 200, 100);
    session.dispatch(directFrame('down', 100, [a0, b0]));
    session.dispatch(directFrame('move', 116, [makeContact(2, 200, 200, 116), makeContact(3, 400, 200, 116)]));
    session.dispatch(directFrame('up', 132, [], [makeContact(2, 200, 200, 132), makeContact(3, 400, 200, 132)]));

    expect(motion.state.x).toBeCloseTo(0, 3);
    expect(motion.state.y).toBeCloseTo(0, 3);
    expect(motion.state.scale).toBeCloseTo(2, 2);
    session.dispose();
    motion.dispose();
  });

  it('produces zero phantom motion or double-counting when withPhysics() composes with exclusive() arbitration', () => {
    const clock = createManualClock(0);
    const ticker = createTestTicker(0);

    // 1. exclusive(fastPan, withPhysics(slowPan, motion)): when fastPan wins, slowPan is deferred & cancelled -> motion stays at x=0
    const loserMotion = createMotion({ decay: false, ticker });
    const s1 = new GestureSession({
      clock,
      metrics: { width: 320, height: 320 },
      gestures: exclusive(
        pan({ id: 'e', axis: 'x', slopPx: 6 }),
        withPhysics(pan({ id: 'p', axis: 'x', slopPx: 14 }), loserMotion),
      ),
    });
    s1.dispatch(directFrame('down', 0, [makeContact(1, 8, 160, 0)]));
    for (let i = 1; i <= 5; i++) {
      s1.dispatch(directFrame('move', i * 16, [makeContact(1, 8 + i * 12, 160, i * 16)]));
    }
    s1.dispatch(directFrame('up', 96, [], [makeContact(1, 68, 160, 96)]));
    expect(loserMotion.state.x).toBe(0);
    expect(loserMotion.state.phase).toBe('idle');
    s1.dispose();
    loserMotion.dispose();

    // 2. withPhysics(exclusive(fastPan, slowPan), sharedMotion): when fastPan wins, motion reflects fastPan ONLY (no double-move)
    const sharedMotion = createMotion({ decay: false, ticker });
    let winTotalX = 0;
    const s2 = new GestureSession({
      clock: createManualClock(0),
      metrics: { width: 320, height: 320 },
      gestures: withPhysics(
        exclusive(
          pan({ id: 'e2', axis: 'x', slopPx: 6, onEnd: (p) => { winTotalX = p.totalX; } }),
          pan({ id: 'p2', axis: 'x', slopPx: 14 }),
        ),
        sharedMotion,
      ),
    });
    s2.dispatch(directFrame('down', 0, [makeContact(2, 8, 160, 0)]));
    for (let i = 1; i <= 5; i++) {
      s2.dispatch(directFrame('move', i * 16, [makeContact(2, 8 + i * 12, 160, i * 16)]));
    }
    s2.dispatch(directFrame('up', 96, [], [makeContact(2, 68, 160, 96)]));
    expect(winTotalX).toBeGreaterThan(30);
    expect(sharedMotion.state.x).toBeCloseTo(winTotalX, 3);
    s2.dispose();
    sharedMotion.dispose();
  });

  it('preserves explicit reducedMotion on external MotionController and skips per-frame updateOptions churn', () => {
    const ticker = createTestTicker(0);
    const motion = createMotion({
      reducedMotion: true,
      decay: 'ios',
      bounds: { x: [-200, 200] },
      ticker,
    });
    const updateSpy = vi.spyOn(motion, 'updateOptions');

    // Bare GestureSession defaults metrics.reducedMotion to false
    const session = new GestureSession({
      gestures: withPhysics(pan({ axis: 'x', slopPx: 4 }), motion),
    });

    session.dispatch(directFrame('down', 0, [makeContact(1, 100, 100, 0)]));
    session.dispatch(directFrame('move', 16, [makeContact(1, 140, 100, 16)]));
    session.dispatch(directFrame('move', 32, [makeContact(1, 190, 100, 32)]));
    session.dispatch(directFrame('up', 48, [], [makeContact(1, 210, 100, 48)]));

    // Explicit reducedMotion: true must jump immediately on release (zero pending decay frames) and never be overwritten
    expect(ticker.pendingCount).toBe(0);
    expect(motion.state.phase).toBe('idle');
    expect(updateSpy).not.toHaveBeenCalled();

    // Non-explicit external controller should edge-sync metrics.reducedMotion only when it changes
    const autoMotion = createMotion({ decay: 'ios', ticker });
    const autoSpy = vi.spyOn(autoMotion, 'updateOptions');
    const s2 = new GestureSession({
      metrics: { reducedMotion: false },
      gestures: withPhysics(pan({ axis: 'x', slopPx: 4 }), autoMotion),
    });
    s2.dispatch(directFrame('down', 0, [makeContact(2, 100, 100, 0)]));
    s2.dispatch(directFrame('move', 16, [makeContact(2, 120, 100, 16)]));
    s2.dispatch(directFrame('move', 32, [makeContact(2, 150, 100, 32)]));
    expect(autoSpy.mock.calls.length).toBeLessThanOrEqual(1);
    s2.updateMetrics({ reducedMotion: true });
    s2.dispatch(directFrame('move', 48, [makeContact(2, 180, 100, 48)]));
    s2.dispatch(directFrame('up', 64, [], [makeContact(2, 200, 100, 64)]));
    expect(ticker.pendingCount).toBe(0);
    expect(autoMotion.state.phase).toBe('idle');

    session.dispose();
    s2.dispose();
    motion.dispose();
    autoMotion.dispose();
  });

  it('keeps fling running when a sibling recognizer timer defers idle reset past microtask boundary', async () => {
    const clock2 = createManualClock(0);
    const ticker2 = createTestTicker(0);
    const motion2 = createMotion({ decay: 'ios', ticker: ticker2 });
    const delayedIdleSibling = {
      id: 'sibling-timer' as unknown as ReturnType<typeof pan>['id'],
      kind: 'sibling-timer',
      policy: {},
      onFrame(frame: DirectContactFrame | { kind: string }, ctx: { scheduleTimer: (ms: number) => unknown }) {
        if (frame.kind === 'direct' && (frame as DirectContactFrame).phase === 'down') {
          ctx.scheduleTimer(200);
          return { state: 'possible' as const };
        }
        return { state: 'unchanged' as const };
      },
      onTimer() {
        return { state: 'failed' as const };
      },
      onCancel() {},
      reset() {},
    };

    const s2 = new GestureSession({
      clock: clock2,
      gestures: simultaneous(
        withPhysics(pan({ axis: 'x', slopPx: 4 }), motion2),
        delayedIdleSibling as unknown as ReturnType<typeof pan>,
      ),
    });

    s2.dispatch(directFrame('down', 0, [makeContact(1, 0, 100, 0)]));
    s2.dispatch(directFrame('move', 16, [makeContact(1, 40, 100, 16)]));
    s2.dispatch(directFrame('move', 32, [makeContact(1, 90, 100, 32)]));
    s2.dispatch(directFrame('up', 48, [], [makeContact(1, 120, 100, 48)]));
    expect(motion2.state.phase).toBe('decaying');
    expect(ticker2.pendingCount).toBe(1);

    // Flush microtasks before the sibling timer fires and triggers maybeResetIdle() -> reset()
    await Promise.resolve();
    clock2.advance(200);

    // Live fling must not be stopped by the deferred idle reset
    expect(motion2.state.phase).toBe('decaying');
    expect(ticker2.pendingCount).toBe(1);

    s2.dispose();
    // Caller-owned external motion stays alive across surface dispose; caller controls stop/dispose
    expect(motion2.state.phase).toBe('decaying');
    expect(ticker2.pendingCount).toBe(1);
    motion2.dispose();
    expect(motion2.state.phase).toBe('idle');
    expect(ticker2.pendingCount).toBe(0);
  });

  it('rebounds idle out-of-bounds axes on updateOptions({ bounds }), cancels old ticker on swap, and caches withPhysics handlers', () => {
    const ticker1 = createTestTicker(0);
    const updates: MotionState[] = [];
    const motion = createMotion({
      initial: { x: 180 },
      bounds: { x: [-200, 200] },
      ticker: ticker1,
      onUpdate: (s) => updates.push(s),
    });

    // Shrinking bounds while idle must sync overscroll and settle back inside the new bounds
    motion.updateOptions({ bounds: { x: [-100, 100] } });
    expect(motion.state.overscrollX).toBe(80);
    expect(motion.state.phase).toBe('settling');
    ticker1.drain(200, 16);
    expect(motion.state.x).toBeCloseTo(100, 2);
    expect(motion.state.overscrollX).toBe(0);
    expect(motion.state.phase).toBe('idle');

    // Swapping ticker while an animation is pending must cancel the pending frame on the old ticker
    const ticker2 = createTestTicker(1000);
    motion.animateTo({ x: 0 });
    expect(ticker1.pendingCount).toBe(1);
    motion.updateOptions({ ticker: ticker2 });
    expect(ticker1.pendingCount).toBe(0);
    expect(ticker2.pendingCount).toBe(1);
    ticker2.drain(200, 16);
    expect(motion.state.x).toBeCloseTo(0, 2);

    // withPhysics().handlers returns a stable object when inner.handlers identity has not changed
    const wrapped = withPhysics(pan({ axis: 'x' }), motion);
    const h1 = wrapped.handlers;
    const h2 = wrapped.handlers;
    expect(h1).toBe(h2);

    motion.dispose();
  });

  it('supports dynamic bounds callbacks, focal-pinned zoomTo(), and configurable spring precision', () => {
    const ticker = createTestTicker(0);
    let settles = 0;
    const motion = createMotion({
      bounds: (s) => ({
        x: [-320 * Math.max(0, s.scale - 1), 320 * Math.max(0, s.scale - 1)],
        y: [-190 * Math.max(0, s.scale - 1), 190 * Math.max(0, s.scale - 1)],
        scale: [1, 4],
      }),
      spring: { durationMs: 280, bounce: 0, precision: 1, velocityPrecision: 5 },
      ticker,
      onSettle: () => {
        settles++;
      },
    });

    // Zoom to 2.5x pinned at focal (420, 240) relative to origin (320, 190) -> dx=-150, dy=-75
    motion.zoomTo(2.5, { x: 420, y: 240 }, { x: 320, y: 190 });
    ticker.drain(200, 16);
    expect(motion.state.scale).toBeCloseTo(2.5, 2);
    expect(motion.state.x).toBeCloseTo(-150, 1);
    expect(motion.state.y).toBeCloseTo(-75, 1);
    expect(settles).toBe(1);

    // Zoom back to 1x -> dynamic bounds at scale=1 clamp back to (0, 0)
    motion.zoomTo(1, { x: 420, y: 240 }, { x: 320, y: 190 });
    ticker.drain(200, 16);
    expect(motion.state.scale).toBeCloseTo(1, 2);
    expect(motion.state.x).toBeCloseTo(0, 1);
    expect(motion.state.y).toBeCloseTo(0, 1);

    motion.dispose();
  });

  it('settles omitted spatial axes into dynamic bounds on zoomTo(scale) without focal and evaluates scale before x/y in applyDelta', () => {
    const ticker = createTestTicker(0);
    const motion = createMotion({
      bounds: (s) => ({
        x: [-200 * Math.max(0, s.scale - 1), 200 * Math.max(0, s.scale - 1)],
        y: [-100 * Math.max(0, s.scale - 1), 100 * Math.max(0, s.scale - 1)],
        scale: [1, 4],
      }),
      rubberBand: false,
      ticker,
    });

    // move() with both deltaScale and deltaX must clamp x against the updated scale on the same frame
    motion.grab();
    motion.move({ deltaScale: 2, deltaX: 150, deltaY: 0 });
    expect(motion.state.scale).toBeCloseTo(2, 3);
    expect(motion.state.x).toBeCloseTo(150, 1);
    motion.release();
    ticker.drain(100, 16);

    // zoomTo(1) without focal must also pull x/y back into scale=1 bounds (0, 0)
    motion.zoomTo(1);
    ticker.drain(200, 16);
    expect(motion.state.scale).toBeCloseTo(1, 2);
    expect(motion.state.x).toBeCloseTo(0, 1);
    expect(motion.state.y).toBeCloseTo(0, 1);

    motion.dispose();
  });

  it('runs non-oscillating wall rebound and Euclidean diagonal clamping', () => {
    // Wall impact advances immediately past hitAt on impact tick and never oscillates back inside the bound
    const tWall = createTestTicker(0);
    const wallStates: MotionState[] = [];
    const wallMotion = createMotion({
      bounds: { x: [0, 100] },
      decay: 'ios',
      bounceOnBoundary: true,
      spring: SPRING_BOUNCY,
      ticker: tWall,
      onUpdate: (s) => wallStates.push(s),
    });
    wallMotion.fling({ vx: 2600 });
    tWall.drain(200, 16);
    const settlingStates = wallStates.filter((s) => s.phase === 'settling');
    expect(settlingStates.length).toBeGreaterThan(2);
    // First settling frame (impact tick where now > hitTimeMs) must already advance past 100, and NO settling frame may dip below 100
    expect((settlingStates[0] as MotionState).x).toBeGreaterThan(100);
    for (const s of settlingStates) {
      expect(s.x).toBeGreaterThanOrEqual(100 - 1e-6);
    }
    wallMotion.dispose();

    // 3. Diagonal fling clamps Euclidean speed so 2:1 heading angle is preserved instead of skewing to 1.2:1
    const tDiag = createTestTicker(0);
    const diag = createMotion({ decay: 'ios', ticker: tDiag });
    diag.fling({ vx: 6000, vy: 3000 });
    tDiag.advance(16);
    expect(diag.state.vx / diag.state.vy).toBeCloseTo(2, 5);
    expect(diag.state.x / diag.state.y).toBeCloseTo(2, 5);
    tDiag.drain(300, 16);
    expect(diag.state.x / diag.state.y).toBeCloseTo(2, 1);
    diag.dispose();
  });

  it('settles semantic nudges/snaps/Home-End boundaries out of dragging and flings withPhysics(transform())', () => {
    const ticker = createTestTicker(0);
    const updates: MotionState[] = [];
    let settles = 0;
    const motion = createMotion({
      bounds: { x: [0, 100] },
      snap: { x: [0, 50, 100] },
      ticker,
      onUpdate: (s) => updates.push(s),
      onSettle: () => {
        settles++;
      },
    });
    const session = new GestureSession({
      gestures: withPhysics(pan({ axis: 'x' }), motion),
    });

    // Semantic nudge +24 -> snaps smoothly to 0 or 50 and settles back to phase: 'idle' (never stuck in 'dragging')
    session.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 30, deltaY: 0, timeStamp: 10, isTrusted: true });
    ticker.drain(120, 16);
    expect(motion.state.phase).toBe('idle');
    expect(updates.at(-1)?.phase).toBe('idle');
    expect(motion.state.x).toBeCloseTo(50, 1);
    expect(settles).toBeGreaterThanOrEqual(1);

    // Semantic nudge past max bound (+90 from 50 -> overscroll) rebounds cleanly to 100 (overscrollX === 0)
    session.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 90, deltaY: 0, timeStamp: 200, isTrusted: true });
    ticker.drain(120, 16);
    expect(motion.state.phase).toBe('idle');
    expect(motion.state.x).toBeCloseTo(100, 1);
    expect(motion.state.overscrollX).toBe(0);

    // Home / End semantic boundary jumps/animates slider directly to min / max bound
    session.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 0, deltaY: 0, boundary: 'min', timeStamp: 400, isTrusted: true });
    ticker.drain(120, 16);
    expect(motion.state.x).toBeCloseTo(0, 1);
    session.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 0, deltaY: 0, boundary: 'max', timeStamp: 600, isTrusted: true });
    ticker.drain(120, 16);
    expect(motion.state.x).toBeCloseTo(100, 1);
    session.dispose();
    motion.dispose();

    // withPhysics(transform()) launches decay fling after a brisk 1F pan
    const tCam = createTestTicker(0);
    const camMotion = createMotion({ decay: 'ios', ticker: tCam });
    const camSession = new GestureSession({
      metrics: { width: 400, height: 300 },
      gestures: withPhysics(transform(), camMotion),
    });
    camSession.dispatch(directFrame('down', 0, [makeContact(1, 100, 100, 0)]));
    camSession.dispatch(directFrame('move', 16, [makeContact(1, 130, 100, 16)]));
    camSession.dispatch(directFrame('move', 32, [makeContact(1, 170, 100, 32)]));
    camSession.dispatch(directFrame('up', 40, [], [makeContact(1, 170, 100, 40)]));
    expect(camMotion.state.phase).toBe('decaying');
    tCam.drain(300, 16);
    expect(camMotion.state.x).toBeGreaterThan(150);
    camSession.dispose();
    camMotion.dispose();
  });

  it('guards tick() and ensureRunning() against re-entrant animateTo(), grab(), stop(), move(), and dispose() inside onUpdate', () => {
    // 1. Re-entrant animateTo() inside onUpdate must not leak a duplicate rAF loop
    const t1 = createTestTicker(0);
    let retargeted = false;
    const m1 = createMotion({
      ticker: t1,
      onUpdate: (s) => {
        if (!retargeted && s.x > 10) {
          retargeted = true;
          m1.animateTo({ x: 200 });
        }
      },
    });
    m1.animateTo({ x: 100 });
    t1.advance(48, 3);
    expect(retargeted).toBe(true);
    expect(t1.pendingCount).toBe(1);
    m1.stop();
    expect(t1.pendingCount).toBe(0);
    m1.dispose();

    // 2. Re-entrant grab() inside onUpdate must keep phase === 'dragging' and never fire stale onSettle
    const t2 = createTestTicker(0);
    let grabbed = false;
    let settles2 = 0;
    const m2 = createMotion({
      ticker: t2,
      onUpdate: (s) => {
        if (!grabbed && s.x > 10) {
          grabbed = true;
          m2.grab();
        }
      },
      onSettle: () => settles2++,
    });
    m2.animateTo({ x: 100 });
    t2.advance(48, 3);
    expect(grabbed).toBe(true);
    expect(t2.pendingCount).toBe(0);
    expect(m2.state.phase).toBe('dragging');
    t2.advance(16);
    expect(m2.state.phase).toBe('dragging');
    expect(settles2).toBe(0);
    m2.dispose();

    // 3. Re-entrant dispose() inside onUpdate must not schedule a leaked frame
    const t3 = createTestTicker(0);
    const m3 = createMotion({
      ticker: t3,
      onUpdate: (s) => {
        if (s.x > 10) m3.dispose();
      },
    });
    m3.animateTo({ x: 100 });
    t3.advance(48, 3);
    expect(t3.pendingCount).toBe(0);

    // 4. Re-entrant animateTo() on settling frame must suppress stale onSettle
    const t4 = createTestTicker(0);
    let restarted = false;
    const settlePhases: string[] = [];
    const m4 = createMotion({
      ticker: t4,
      onUpdate: (s) => {
        if (!restarted && s.phase === 'idle') {
          restarted = true;
          m4.animateTo({ x: 200 });
        }
      },
      onSettle: (s) => settlePhases.push(s.phase),
    });
    m4.animateTo({ x: 50 });
    t4.drain(200, 16);
    expect(restarted).toBe(true);
    expect(settlePhases).toEqual(['idle']);
    expect(m4.state.x).toBeCloseTo(200, 1);
    m4.dispose();
  });

  it('zeroes stale velocity on stopped axes after partial animateTo(), partial jumpTo(), and move()', () => {
    // 1. Partial animateTo({ x }) during 2D fling must zero vy on idle settle
    const t1 = createTestTicker(0);
    let settled: MotionState | null = null;
    const m1 = createMotion({ ticker: t1, onSettle: (s) => { settled = s; } });
    m1.fling({ vx: 500, vy: 500 });
    t1.advance(16);
    m1.animateTo({ x: 100 });
    t1.drain(200, 16);
    expect(m1.state.phase).toBe('idle');
    expect(m1.state.vy).toBe(0);
    expect((settled as MotionState | null)?.vy).toBe(0);
    m1.dispose();

    // 2. Partial jumpTo({ x }) during 2D fling must zero vy
    const t2 = createTestTicker(0);
    const m2 = createMotion({ ticker: t2 });
    m2.fling({ vx: 500, vy: 500 });
    t2.advance(16);
    m2.jumpTo({ x: 0 });
    expect(m2.state.phase).toBe('idle');
    expect(m2.state.vy).toBe(0);
    m2.dispose();

    // 3. Direct move() interrupting an active fling must zero stale vx/vy
    const t3 = createTestTicker(0);
    const m3 = createMotion({ ticker: t3 });
    m3.fling({ vx: 500, vy: 500 });
    t3.advance(16);
    m3.move({ deltaX: 5 });
    expect(m3.state.phase).toBe('dragging');
    expect(m3.state.vx).toBe(0);
    expect(m3.state.vy).toBe(0);
    m3.dispose();
  });

  it('allows immediate pull-back after grabbing deep wall-bounce overscroll and reverses cleanly under rubberBand: false', () => {
    // 1. Deep overscroll beyond bound + rubberDim must not pin raw at 1e8 on grab()
    const t1 = createTestTicker(0);
    const m1 = createMotion({
      ticker: t1,
      initial: { x: 490 },
      bounds: { x: [0, 500] },
      rubberBand: 30,
    });
    m1.fling({ vx: 3600 });
    for (let i = 0; i < 4; i++) t1.advance(16);
    expect(m1.state.x).toBeGreaterThan(530);
    m1.grab();
    m1.move({ deltaX: -200 });
    expect(m1.state.x).toBeLessThan(529);
    m1.move({ deltaX: -400 });
    expect(m1.state.x).toBeLessThan(500);
    m1.dispose();

    // 2. Hard clamp (rubberBand: false) reverses immediately with zero accumulated dead zone
    const m2 = createMotion({
      initial: { x: 100, scale: 4 },
      bounds: { x: [0, 100], scale: [1, 4] },
      rubberBand: false,
    });
    m2.grab();
    m2.move({ deltaX: 50, deltaScale: 2 });
    expect(m2.state.x).toBe(100);
    expect(m2.state.scale).toBe(4);
    m2.move({ deltaX: -20, deltaScale: 0.5 });
    expect(m2.state.x).toBeCloseTo(80, 4);
    expect(m2.state.scale).toBeCloseTo(2, 4);
    m2.dispose();
  });

  it('keeps withPhysics() animations running across idle sibling taps/ignored buttons and restores auto-synced reducedMotion on updateOptions()', () => {
    const ticker = createTestTicker(0);
    const motion = createMotion({ ticker, bounds: { scale: [0.5, 3] } });
    let taps = 0;
    const session = new GestureSession({
      gestures: [withPhysics(pinch(), motion), tap({ onRecognize: () => taps++ })],
    });

    // 1. Sibling 1F tap during motion.zoomTo(2) must not freeze the spring on pointerup
    motion.zoomTo(2);
    ticker.advance(16);
    expect(motion.state.phase).toBe('settling');
    session.dispatch(directFrame('down', 100, [makeContact(1, 50, 50, 100)]));
    session.dispatch(directFrame('up', 120, [], [makeContact(1, 50, 50, 120)]));
    expect(taps).toBe(1);
    expect(motion.state.phase).toBe('settling');
    expect(ticker.pendingCount).toBe(1);

    // 2. Semantic tap (which skips idle pinch in dispatch) also must not freeze the spring
    session.dispatch({ kind: 'semantic', action: 'tap', timeStamp: 140, isTrusted: true });
    expect(taps).toBe(2);
    expect(motion.state.phase).toBe('settling');
    expect(ticker.pendingCount).toBe(1);

    // 3. Caller-owned external motion stays alive across session.dispose(); motion.dispose() stops it
    session.dispose();
    expect(motion.state.phase).toBe('settling');
    expect(ticker.pendingCount).toBe(1);
    motion.dispose();
    expect(motion.state.phase).toBe('idle');
    expect(ticker.pendingCount).toBe(0);

    // 4. Removing explicit reducedMotion: true via updateOptions() restores auto-synced metrics.reducedMotion: false
    const t2 = createTestTicker(0);
    const s2 = new GestureSession({
      metrics: { reducedMotion: false },
      gestures: withPhysics(pan({ axis: 'x', slopPx: 4 }), {
        bounds: { x: [-100, 100] },
        snap: { x: [0] },
        reducedMotion: true,
        ticker: t2,
      }),
    });
    s2.updateOptions({
      gestures: withPhysics(pan({ axis: 'x', slopPx: 4 }), {
        bounds: { x: [-100, 100] },
        snap: { x: [0] },
        ticker: t2,
      }),
    });
    s2.dispatch(directFrame('down', 0, [makeContact(1, 50, 50, 0)]));
    s2.dispatch(directFrame('move', 16, [makeContact(1, 110, 50, 16)]));
    s2.dispatch(directFrame('up', 32, [], [makeContact(1, 110, 50, 32)]));
    expect(t2.pendingCount).toBe(1);
    s2.dispose();
  });

  it('rejects NaN targets in animateTo/jumpTo/zoomTo, ignores updateOptions after dispose, and avoids stale shared velocity across simultaneous leaves', () => {
    const ticker = createTestTicker(0);
    const motion = createMotion({ bounds: { x: [0, 100], y: [0, 100], scale: [0.5, 3] }, ticker });
    motion.jumpTo({ x: NaN, y: 20 });
    expect(motion.state.x).toBe(0);
    expect(motion.state.y).toBe(20);

    motion.animateTo({ x: NaN });
    expect(motion.state.phase).toBe('idle');
    expect(ticker.pendingCount).toBe(0);
    expect(Number.isFinite(motion.state.x)).toBe(true);

    motion.zoomTo(NaN, { x: 50, y: 50 });
    expect(motion.state.phase).toBe('idle');
    expect(Number.isFinite(motion.state.scale)).toBe(true);

    // updateOptions() after dispose must be a no-op (not re-bind ticker/callbacks)
    let calledPostDispose = false;
    motion.dispose();
    motion.updateOptions({
      ticker: { now: () => 0, requestFrame: () => { calledPostDispose = true; return 1; }, cancelFrame: () => {} },
      onUpdate: () => { calledPostDispose = true; },
      bounds: { x: [10, 20] },
    });
    expect(calledPostDispose).toBe(false);

    // withPhysics(simultaneous(pan({ maxPointers: 2 }), pinch())): 3rd finger ends pan with high vx,
    // then pinch holds stationary for 500ms before lift -> must not fling with 500ms-stale pan velocity
    const t3 = createTestTicker(0);
    const m3 = createMotion({ ticker: t3 });
    const s3 = new GestureSession({
      gestures: withPhysics(
        simultaneous(pan({ slopPx: 2, maxPointers: 2 }), pinch({ minSpanPx: 10, scaleSlop: 0.05 })),
        m3,
      ),
    });
    const p1 = makeContact(1, 0, 0, 0);
    const p2 = makeContact(2, 100, 0, 0);
    s3.dispatch(directFrame('down', 0, [p1]));
    s3.dispatch(directFrame('down', 0, [p1, p2], [p2]));
    s3.dispatch(directFrame('move', 16, [makeContact(1, 50, 0, 16), makeContact(2, 200, 0, 16)]));
    s3.dispatch(directFrame('move', 32, [makeContact(1, 100, 0, 32), makeContact(2, 280, 0, 32)]));
    const p3 = makeContact(3, 190, 100, 40);
    s3.dispatch(directFrame('down', 40, [makeContact(1, 100, 0, 40), makeContact(2, 280, 0, 40), p3], [p3]));
    t3.advance(500);
    s3.dispatch(
      directFrame(
        'up',
        540,
        [makeContact(1, 100, 0, 540)],
        [makeContact(3, 190, 100, 540), makeContact(2, 280, 0, 540)],
      ),
    );
    expect(m3.state.phase).toBe('idle');
    expect(m3.state.vx).toBe(0);
    s3.dispose();
    m3.dispose();
  });

  it('switches external MotionController in withPhysics, guards non-finite release/move velocities, preserves reducedMotion auto-sync across mounts, unwraps palmGuard configs, avoids overscroll double-rubber-band after stop, and uses post-snap scale for dynamic bounds', () => {
    // withPhysics.updateOptions switches external MotionController cleanly
    const t7 = createTestTicker(0);
    const mA = createMotion({ ticker: t7 });
    const mB = createMotion({ ticker: t7 });
    const s7 = new GestureSession({ gestures: withPhysics(pan({ id: 'sw', slopPx: 0 }), mA) });
    s7.updateOptions({ gestures: withPhysics(pan({ id: 'sw', slopPx: 0 }), mB) });
    s7.dispatch(directFrame('down', 0, [makeContact(1, 0, 0, 0)]));
    s7.dispatch(directFrame('move', 16, [makeContact(1, 50, 0, 16)]));
    s7.dispatch(directFrame('up', 32, [], [makeContact(1, 50, 0, 32)]));
    expect(mA.state.x).toBe(0);
    expect(mB.state.x).toBe(50);
    s7.dispose();
    mA.dispose();
    mB.dispose();

    // non-finite velocities/deltas in release(), animateTo(), and move() never produce NaN or infinite rAF loop
    const t8 = createTestTicker(0);
    const m8 = createMotion({ ticker: t8 });
    m8.move({ deltaX: Number.POSITIVE_INFINITY, deltaY: Number.NaN, deltaScale: Number.POSITIVE_INFINITY });
    expect(Number.isFinite(m8.state.x) && Number.isFinite(m8.state.y) && Number.isFinite(m8.state.scale)).toBe(true);
    m8.release({ vx: Number.POSITIVE_INFINITY, vy: Number.NaN });
    t8.advance(16 * 30);
    expect(Number.isFinite(m8.state.x)).toBe(true);
    expect(m8.state.phase).toBe('idle');
    m8.animateTo({ x: 100 }, { vx: Number.NaN });
    t8.drain();
    expect(m8.state.x).toBeCloseTo(100, 1);
    m8.dispose();

    // auto-synced reducedMotion must not poison EXPLICIT_REDUCED_MOTION_TAG on shared/remounted controllers
    const t9 = createTestTicker(0);
    const m9 = createMotion({ ticker: t9 });
    const s9a = new GestureSession({ gestures: withPhysics(pan(), m9), metrics: { reducedMotion: true } });
    s9a.dispatch(directFrame('down', 0, [makeContact(1, 0, 0, 0)]));
    s9a.dispose();
    const s9b = new GestureSession({ gestures: withPhysics(pan(), m9), metrics: { reducedMotion: false } });
    s9b.dispatch(directFrame('down', 10, [makeContact(2, 0, 0, 10)]));
    m9.animateTo({ x: 100 });
    expect(m9.state.phase).toBe('settling');
    s9b.dispose();
    m9.dispose();

    // withPhysics(withPalmGuard(pan({ axis: 'x' }))) clamps only X on Home/End, and withPalmGuard(transform()) syncs getState
    const t10 = createTestTicker(0);
    const m10 = createMotion({ bounds: { x: [0, 100], y: [0, 100] }, reducedMotion: true, ticker: t10 });
    const s10 = new GestureSession({ gestures: withPhysics(withPalmGuard(pan({ axis: 'x' })), m10) });
    m10.jumpTo({ x: 50, y: 50 });
    s10.dispatch({ kind: 'semantic', action: 'nudge', deltaX: -1, deltaY: 0, boundary: 'min', timeStamp: 10, isTrusted: true });
    expect(m10.state.x).toBe(0);
    expect(m10.state.y).toBe(50);
    s10.dispose();
    m10.dispose();

    // move() from overscrolled initial/stop must not jump backward by double-rubber-banding
    const m11 = createMotion({ initial: { x: 130 }, bounds: { x: [0, 100] }, rubberBand: 80 });
    m11.move({ deltaX: 5 });
    expect(m11.state.x).toBeGreaterThan(130);
    m11.dispose();

    // release() with dynamic bounds(pose) + snap.scale evaluates spatial bounds at planned settled scale
    const t12 = createTestTicker(0);
    const m12 = createMotion({
      bounds: ({ scale }) => ({ scale: [1, 4], x: [-(scale - 1) * 100, (scale - 1) * 100] }),
      snap: { scale: [1, 2, 4] },
      ticker: t12,
    });
    m12.grab();
    m12.move({ deltaScale: 1.4, deltaX: 35 });
    m12.release();
    t12.drain();
    expect(m12.state.scale).toBeCloseTo(1, 3);
    expect(m12.state.x).toBeCloseTo(0, 1);
    expect(m12.state.overscrollX).toBeCloseTo(0, 1);
    m12.dispose();
  });

  it('withPhysics detects cyclic combinator graphs and syncs reducedMotion immediately on bind and updateMetrics', () => {
    // 1. Cycle detection throws an explicit cycle error instead of RangeError stack overflow
    const cyclic: { combinator: string; children: unknown[] } = { combinator: 'simultaneous', children: [] };
    cyclic.children.push(cyclic);
    expect(() => withPhysics(cyclic as never, {})).toThrow(/cycle/i);

    // 2. Immediate reducedMotion sync via onMetricsChange before any pointer frame arrives
    const t = createTestTicker(0);
    const motion = createMotion({ ticker: t });
    const session = new GestureSession({
      gestures: withPhysics(pan(), motion),
      metrics: { reducedMotion: true },
    });
    motion.animateTo({ x: 100 });
    expect(motion.state.phase).toBe('idle');
    expect(motion.state.x).toBe(100);

    // Dynamic updateMetrics({ reducedMotion: false }) restores animated settling before any pointer frame
    session.updateMetrics({ reducedMotion: false });
    motion.animateTo({ x: 200 });
    expect(motion.state.phase).toBe('settling');

    session.dispose();
    motion.dispose();
  });

  it('hardens createMotion against open-ended bounds, non-finite initial pose, negative decay rate, active bounds shrink, and ticker swaps', () => {
    // 1. Open-ended bounds [-Infinity, 0] + Home (-Infinity) must not launch an infinite spring or poison jumpTo
    const t1 = createTestTicker(0);
    const mOpen = createMotion({ bounds: { x: [-Infinity, 0], scale: [1, Infinity] }, ticker: t1 });
    mOpen.animateTo({ x: -Infinity });
    expect(t1.pendingCount).toBe(0);
    expect(Number.isFinite(mOpen.state.x)).toBe(true);
    mOpen.zoomTo(Infinity);
    expect(t1.pendingCount).toBe(0);
    expect(Number.isFinite(mOpen.state.scale)).toBe(true);
    mOpen.jumpTo({ x: -Infinity });
    expect(Number.isFinite(mOpen.state.x)).toBe(true);
    mOpen.dispose();

    // 2. Non-finite initial pose sanitized & initial overscroll computed immediately
    const mInit = createMotion({ initial: { x: Number.NaN, y: 150, scale: -2 }, bounds: { y: [0, 100] } });
    expect(mInit.state.x).toBe(0);
    expect(mInit.state.scale).toBeGreaterThan(0);
    expect(mInit.state.overscrollY).toBe(50);
    mInit.dispose();

    // 3. Negative custom decay rate is clamped to a tiny positive decel (stops almost immediately)
    const t3 = createTestTicker(0);
    const mNeg = createMotion({ decay: { rate: -0.5 }, ticker: t3 });
    const tIos = createTestTicker(0);
    const mIos = createMotion({ decay: 'ios', ticker: tIos });
    mNeg.fling({ vx: 1200 });
    mIos.fling({ vx: 1200 });
    t3.drain();
    tIos.drain();
    expect(mNeg.state.x).toBeLessThan(mIos.state.x * 0.5);
    mNeg.dispose();
    mIos.dispose();

    // 4. Shrinking bounds during active fling rebounds cleanly inside new bounds
    const t4 = createTestTicker(0);
    const mShrink = createMotion({ decay: 'ios', bounds: { x: [0, 500] }, ticker: t4 });
    mShrink.fling({ vx: 1500 });
    t4.advance(32);
    expect(mShrink.state.phase).toBe('decaying');
    mShrink.updateOptions({ bounds: { x: [0, 50] } });
    t4.drain();
    expect(mShrink.state.x).toBeLessThanOrEqual(50.5);
    mShrink.dispose();

    // 5. Swapping ticker with an earlier clock epoch during active animation still settles cleanly
    const tEarly = createTestTicker(1000);
    const tLate = createTestTicker(10);
    const mSwap = createMotion({ ticker: tEarly });
    mSwap.animateTo({ x: 100 });
    tEarly.advance(16);
    mSwap.updateOptions({ ticker: tLate });
    tLate.drain(500);
    expect(mSwap.state.phase).toBe('idle');
    expect(mSwap.state.x).toBeCloseTo(100, 1);
    mSwap.dispose();
  });

  it('deduplicates multi-leaf withPhysics updateOptions, disposes owned controller cleanly, and updates lastFrameTime in onTimer', () => {
    // 1. Multi-leaf withPhysics updateOptions invokes bounds/options update once, not once per leaf
    const t = createTestTicker(0);
    let boundsCalls = 0;
    const makeOpts = (maxX: number) => ({
      ticker: t,
      decay: 'ios' as const,
      bounds: () => {
        boundsCalls++;
        return { x: [0, maxX] as const };
      },
    });
    const tree1 = withPhysics(simultaneous(pan({ id: 'p' }), pinch({ id: 'z' })), makeOpts(200));
    const session = new GestureSession({ gestures: tree1 });
    const tree2 = withPhysics(simultaneous(pan({ id: 'p' }), pinch({ id: 'z' })), makeOpts(100));
    boundsCalls = 0;
    session.updateOptions({ gestures: tree2 });
    // One updateOptions pass (would be 2x as many if duplicated per leaf)
    expect(boundsCalls).toBeLessThanOrEqual(2);
    // Owned MotionController disposes its active rAF loop when the session disposes
    session.dispatch(directFrame('down', 0, [makeContact(1, 0, 0, 0)]));
    session.dispatch(directFrame('move', 16, [makeContact(1, 40, 0, 16)]));
    session.dispatch(directFrame('move', 32, [makeContact(1, 80, 0, 32)]));
    session.dispatch(directFrame('up', 32, [], [makeContact(1, 80, 0, 32)]));
    expect(t.pendingCount).toBeGreaterThan(0);
    session.dispose();
    expect(t.pendingCount).toBe(0);

    // 2. withPhysics onTimer updates lastFrameTime so a timer-ended recognizer does not fling stale velocity
    const clock = createManualClock(0);
    const t2 = createTestTicker(0);
    const m2 = createMotion({ decay: 'ios', ticker: t2 });
    const timerRec = {
      id: 'timer-drag' as unknown as ReturnType<typeof pan>['id'],
      kind: 'timer-drag',
      policy: {},
      onFrame(frame: DirectContactFrame | { kind: string }, ctx: { scheduleTimer: (ms: number) => unknown }) {
        if (frame.kind === 'direct' && (frame as DirectContactFrame).phase === 'down') {
          ctx.scheduleTimer(400);
          return { state: 'began' as const, payload: { deltaX: 10, deltaY: 0, vx: 2000, vy: 0 } };
        }
        return { state: 'unchanged' as const };
      },
      onTimer() {
        return { state: 'ended' as const, payload: { deltaX: 0, deltaY: 0 } };
      },
      onCancel() {},
      reset() {},
    };
    const s2 = new GestureSession({ clock, gestures: withPhysics(timerRec, m2) });
    s2.dispatch(directFrame('down', 0, [makeContact(1, 10, 10, 0)]));
    // 400ms later timer ends the gesture -> 2000 px/s velocity from t=0 is stale (>40ms) and must not fling
    clock.advance(400);
    expect(m2.state.phase).toBe('idle');
    expect(m2.state.x).toBe(10);
    s2.dispose();
    m2.dispose();
  });

  it('caches dynamic bounds() during MotionController.move() (1x per pan move, 2x when scale changes)', () => {
    let calls = 0;
    const m = createMotion({
      bounds: (s) => {
        calls++;
        return { x: [-100 * s.scale, 100 * s.scale], y: [-100 * s.scale, 100 * s.scale], scale: [1, 4] };
      },
    });
    m.grab();
    calls = 0;
    m.move({ deltaX: 15, deltaY: -10 });
    expect(calls).toBe(1);
    calls = 0;
    m.move({ deltaScale: 1.5, deltaX: 10, deltaY: 5 });
    expect(calls).toBe(2);
    m.dispose();
  });

  it('preserves active flings across unchanged options re-renders and replans only violated axes on shrinking bounds', () => {
    // 1. Re-rendering with inline options during iOS fling must not cut off below MIN_DECAY_LAUNCH_VEL (60 px/s)
    const tBase = createTestTicker(0);
    const mBase = createMotion({ decay: 'ios', bounds: { x: [0, 500] }, ticker: tBase });
    mBase.release({ vx: 200 });
    tBase.drain(500);
    const baselineX = mBase.state.x;
    mBase.dispose();

    const tRerender = createTestTicker(0);
    const mRerender = createMotion({
      decay: 'ios',
      bounds: { x: [0, 500] },
      ticker: tRerender,
      onUpdate: () => {
        // Simulate React/withPhysics passing a fresh inline options object on every animation frame
        mRerender.updateOptions({ decay: 'ios', bounds: { x: [0, 500] }, ticker: tRerender });
      },
    });
    mRerender.release({ vx: 200 });
    tRerender.drain(500);
    expect(mRerender.state.x).toBeCloseTo(baselineX, 1);
    mRerender.dispose();

    // 2. Shrinking bounds during an in-flight spring retargets x without cancelling sibling y animation
    const tSpring = createTestTicker(0);
    const mSpring = createMotion({ bounds: { x: [0, 600], y: [0, 600] }, ticker: tSpring });
    mSpring.animateTo({ x: 500, y: 100 });
    tSpring.advance(32); // pos.x is still < 200, y is mid-flight toward 100
    mSpring.updateOptions({ bounds: { x: [0, 200], y: [0, 600] } });
    tSpring.drain(500);
    expect(mSpring.state.x).toBeCloseTo(200, 1);
    expect(mSpring.state.y).toBeCloseTo(100, 1);
    expect(mSpring.state.overscrollX).toBeCloseTo(0, 2);
    mSpring.dispose();

    // 3. Bounds shrinking past pos.x while y is animating rebounds x without cancelling y
    const tShrink2 = createTestTicker(0);
    const mShrink2 = createMotion({ initial: { x: 250, y: 0 }, bounds: { x: [0, 600], y: [0, 600] }, ticker: tShrink2 });
    mShrink2.animateTo({ y: 100 });
    tShrink2.advance(32);
    mShrink2.updateOptions({ bounds: { x: [0, 200], y: [0, 600] } });
    tShrink2.drain(500);
    expect(mShrink2.state.x).toBeCloseTo(200, 1);
    expect(mShrink2.state.y).toBeCloseTo(100, 1);
    mShrink2.dispose();
  });

  it('keeps scale finite for open-ended scale bounds [min, Infinity] and rubberBand: Infinity', () => {
    const m = createMotion({ initial: { scale: 1 }, bounds: { scale: [1, Infinity] } });
    m.grab();
    m.move({ deltaScale: 0.5 });
    expect(Number.isFinite(m.state.scale)).toBe(true);
    expect(m.state.scale).toBeGreaterThan(0);
    expect(m.state.scale).toBeLessThan(1);
    expect(Number.isFinite(m.state.overscrollScale)).toBe(true);
    m.grab();
    m.move({ deltaScale: 2 });
    expect(Number.isFinite(m.state.scale)).toBe(true);
    m.dispose();

    const mInf = createMotion({ bounds: { x: [0, 100] }, rubberBand: Infinity });
    mInf.grab();
    mInf.move({ deltaX: -50 });
    expect(Number.isFinite(mInf.state.x)).toBe(true);
    mInf.dispose();
  });

  it('invalidates dynamic bounds() on rotationRad changes in move() and passes settled rotationRad in release()', () => {
    const m = createMotion({
      rubberBand: false,
      bounds: (s) => {
        const limit = Math.abs(s.rotationRad) > 0.5 ? 50 : 200;
        return { x: [-limit, limit], y: [-limit, limit] };
      },
    });
    m.grab();
    m.move({ deltaX: 150 });
    expect(m.state.x).toBe(150);
    // Rotating without changing scale must re-evaluate dynamic bounds and clamp x to 50
    m.move({ deltaRotationRad: Math.PI / 2 });
    expect(m.state.x).toBe(50);
    m.dispose();

    const t = createTestTicker(0);
    const mRel = createMotion({
      ticker: t,
      snap: { rotationRad: [0, Math.PI / 2] },
      bounds: (s) => {
        const limit = Math.abs(s.rotationRad) > 0.5 ? 50 : 200;
        return { x: [-limit, limit] };
      },
    });
    mRel.jumpTo({ x: 120, rotationRad: 1.2 }); // snaps rotationRad to PI/2 -> spatial limit shrinks to 50
    mRel.release({ vx: 0 });
    t.drain(500);
    expect(mRel.state.rotationRad).toBeCloseTo(Math.PI / 2, 2);
    expect(mRel.state.x).toBeCloseTo(50, 1);
    mRel.dispose();
  });

  it('rebases clockShift when ticker is swapped synchronously inside onUpdate()', () => {
    const tA = createTestTicker(1000);
    const tB = createTestTicker(10);
    let swapped = false;
    const m = createMotion({
      ticker: tA,
      onUpdate: (s) => {
        if (!swapped && s.phase === 'settling') {
          swapped = true;
          m.updateOptions({ ticker: tB });
        }
      },
    });
    m.animateTo({ x: 100 });
    tA.advance(16); // triggers onUpdate which swaps ticker to tB (epoch 10)
    expect(swapped).toBe(true);
    // Must not snap immediately or freeze on first tick of tB; should smoothly advance and settle at 100
    tB.advance(16);
    expect(m.state.x).toBeGreaterThan(0);
    expect(m.state.x).toBeLessThan(100);
    tB.drain(500);
    expect(m.state.phase).toBe('idle');
    expect(m.state.x).toBeCloseTo(100, 1);
    m.dispose();
  });

  it('reconciles dynamic spatial bounds against planned resting scale/rotation during zoomTo() re-renders', () => {
    const t = createTestTicker();
    const dynBounds = (s: { scale: number }) => ({
      x: [-100 * s.scale, 100 * s.scale] as const,
      y: [-100 * s.scale, 100 * s.scale] as const,
      scale: [1, 3] as const,
    });
    const m = createMotion({ ticker: t, bounds: dynBounds });
    // Focal zoom to scale=2 at focal x=180 targets x=-180 (valid at scale=2 -> [-200, 200], out of bounds at scale=1)
    m.zoomTo(2, { x: 180, y: 0 });
    t.advance(16);
    expect(m.state.scale).toBeLessThan(1.5);
    // Unchanged options update mid-flight (e.g., React re-render) must not clamp x to transient scale's bounds
    m.updateOptions({ bounds: dynBounds });
    t.drain(500);
    expect(m.state.scale).toBeCloseTo(2, 2);
    expect(m.state.x).toBeCloseTo(-180, 1);
    m.dispose();
  });

  it('preserves pre-first-tick fling velocity across synchronous updateOptions({ bounds })', () => {
    const t1 = createTestTicker();
    const m1 = createMotion({ decay: 'ios', bounds: { x: [0, 500] }, ticker: t1 });
    try {
      m1.fling({ vx: 1500 });
      expect(m1.state.vx).toBe(1500);
      m1.updateOptions({ bounds: { x: [0, 400] } });
      expect(m1.state.phase).toBe('decaying');
      t1.drain(500);
      expect(m1.state.x).toBeCloseTo(400, 1);
    } finally {
      m1.dispose();
    }
  });

  it('cancels pending frame on synchronous reducedMotion bounds settle so onSettle fires once', () => {
    const t2 = createTestTicker();
    let settleCalls = 0;
    const m2 = createMotion({
      bounds: { x: [0, 500] },
      ticker: t2,
      onSettle: () => {
        settleCalls++;
      },
    });
    try {
      m2.animateTo({ x: 500 });
      m2.updateOptions({ reducedMotion: true, bounds: { x: [0, 200] } });
      expect(settleCalls).toBe(1);
      t2.advance(16);
      expect(settleCalls).toBe(1);
    } finally {
      m2.dispose();
    }
  });

  it('evaluates dynamic bounds() once on idle updateOptions without redundant calls', () => {
    const t3 = createTestTicker();
    let calls = 0;
    const dynIdle = () => {
      calls++;
      return { x: [-100, 100] as const, scale: [1, 3] as const };
    };
    const m3 = createMotion({ ticker: t3, bounds: dynIdle });
    try {
      calls = 0;
      m3.updateOptions({ bounds: dynIdle });
      expect(calls).toBe(1);
    } finally {
      m3.dispose();
    }
  });

  it('clamps rotationRad and Infinity scale before querying dynamic bounds in targetBoundsFor', () => {
    const t4 = createTestTicker();
    const m4 = createMotion({
      ticker: t4,
      bounds: (s) => ({
        rotationRad: [-0.5, 0.5] as const,
        scale: [1, 4] as const,
        x: Math.abs(s.rotationRad) > 0.6 ? ([-50, 50] as const) : ([-100 * s.scale, 100 * s.scale] as const),
      }),
    });
    try {
      m4.animateTo({ rotationRad: Math.PI, scale: Infinity, x: 350 });
      t4.drain(500);
      expect(m4.state.rotationRad).toBeCloseTo(0.5, 2);
      expect(m4.state.scale).toBeCloseTo(4, 2);
      expect(m4.state.x).toBeCloseTo(350, 1);
    } finally {
      m4.dispose();
    }
  });

  it('invokes setTimeout and clearTimeout as methods on globalThis in default ticker when rAF is unavailable', () => {
    // Default ticker invokes setTimeout/clearTimeout as methods on globalThis (no Illegal invocation in Web Workers without rAF)
    const host = globalThis as unknown as Record<string, unknown>;
    const origRaf = host['requestAnimationFrame'];
    const origCaf = host['cancelAnimationFrame'];
    const origSetTimeout = host['setTimeout'];
    const origClearTimeout = host['clearTimeout'];
    let setCalled = false;
    let clearCalled = false;
    let mWorker: ReturnType<typeof createMotion> | undefined;
    try {
      host['requestAnimationFrame'] = undefined;
      host['cancelAnimationFrame'] = undefined;
      host['setTimeout'] = function (this: unknown, _cb: () => void) {
        if (this !== globalThis) throw new TypeError('Illegal invocation');
        setCalled = true;
        return 42;
      };
      host['clearTimeout'] = function (this: unknown, _id: unknown) {
        if (this !== globalThis) throw new TypeError('Illegal invocation');
        clearCalled = true;
      };
      const motion = createMotion();
      mWorker = motion;
      expect(() => motion.animateTo({ x: 100 })).not.toThrow();
      expect(setCalled).toBe(true);
      expect(() => motion.stop()).not.toThrow();
      expect(clearCalled).toBe(true);
    } finally {
      mWorker?.dispose();
      host['requestAnimationFrame'] = origRaf;
      host['cancelAnimationFrame'] = origCaf;
      host['setTimeout'] = origSetTimeout;
      host['clearTimeout'] = origClearTimeout;
    }
  });

  it('ignores no-op clamped one-shot semantic zoom without aborting active x animation or emitting spurious onSettle', () => {
    const tSem = createTestTicker(0);
    let settles = 0;
    const mSem = createMotion({
      initial: { scale: 4 },
      bounds: { x: [-300, 300], scale: [1, 4] },
      ticker: tSem,
      onSettle: () => {
        settles++;
      },
    });
    const sSem = new GestureSession({ gestures: withPhysics(transform({ minScale: 1, maxScale: 4 }), mSem) });
    try {
      mSem.animateTo({ x: 200 });
      expect(mSem.state.phase).toBe('settling');
      sSem.dispatch({ kind: 'semantic', action: 'zoom', scaleFactor: 1.25, timeStamp: 16, isTrusted: true });
      // Active x animation must still be running, not frozen by a no-op clamped zoom
      expect(mSem.state.phase).toBe('settling');
      tSem.drain(500);
      expect(mSem.state.x).toBeCloseTo(200, 1);
      const settlesAfterAnim = settles;
      // Repeating clamped zoom while idle must not trigger spurious onSettle
      sSem.dispatch({ kind: 'semantic', action: 'zoom', scaleFactor: 1.25, timeStamp: 600, isTrusted: true });
      expect(settles).toBe(settlesAfterAnim);
    } finally {
      sSem.dispose();
      mSem.dispose();
    }
  });

  it('preserves cached reducedMotion immediately when swapping external MotionController via updateOptions', () => {
    const tSwap = createTestTicker(0);
    const mA = createMotion({ ticker: tSwap });
    const mB = createMotion({ ticker: tSwap });
    const sSwap = new GestureSession({
      gestures: withPhysics(pan({ id: 'sw' }), mA),
      metrics: { reducedMotion: true },
    });
    try {
      sSwap.updateOptions({ gestures: withPhysics(pan({ id: 'sw' }), mB) });
      mB.animateTo({ x: 100 });
      expect(mB.state.phase).toBe('idle');
      expect(mB.state.x).toBe(100);
    } finally {
      sSwap.dispose();
      mA.dispose();
      mB.dispose();
    }
  });

  it('releases outgoing MotionController and grabs incoming controller when swapping mid-drag', () => {
    const tMid = createTestTicker(0);
    const mOld = createMotion({ ticker: tMid, bounds: { x: [0, 100] } });
    const mNew = createMotion({ ticker: tMid, bounds: { x: [0, 100] } });
    const sMid = new GestureSession({ gestures: withPhysics(pan({ id: 'mid', slopPx: 4 }), mOld) });
    try {
      sMid.dispatch(directFrame('down', 0, [makeContact(1, 0, 0, 0)]));
      sMid.dispatch(directFrame('move', 16, [makeContact(1, 150, 0, 16)]));
      expect(mOld.state.phase).toBe('dragging');
      sMid.updateOptions({ gestures: withPhysics(pan({ id: 'mid', slopPx: 4 }), mNew) });
      // Outgoing mOld must have been released (not stuck in 'dragging') and incoming mNew grabbed
      expect(mOld.state.phase).not.toBe('dragging');
      expect(mNew.state.phase).toBe('dragging');
      sMid.dispatch(directFrame('up', 32, [], [makeContact(1, 150, 0, 32)]));
      expect(mNew.state.phase).not.toBe('dragging');
    } finally {
      sMid.dispose();
      mOld.dispose();
      mNew.dispose();
    }
  });

  it('pins focal point with zero zoom-limit drift for withPhysics(transform()) under hard clamp and rubber-band bounds, and leaks no symbol keys on MotionController', () => {
    const ticker = createTestTicker();
    const motion = createMotion({
      ticker,
      initial: { x: 0, y: 0, scale: 1, rotationRad: 0 },
      bounds: { scale: [1, 2], x: [-1000, 1000], y: [-1000, 1000] },
      rubberBand: { scale: false, x: true, y: true },
    });
    const symDispose = (Symbol as { readonly dispose?: symbol }).dispose;
    expect(Object.getOwnPropertySymbols(motion).filter((s) => s !== symDispose)).toEqual([]);

    const s = new GestureSession({
      metrics: { width: 400, height: 300, originX: 0, originY: 0 },
      gestures: withPhysics(transform({ origin: 'top-left' }), motion),
    });
    try {
      // Pinch outward past maxScale=2 around off-origin focal (200, 150) — scale clamps at 2 and focal stays pinned
      const d = (phase: 'down' | 'move' | 'up', ts: number, x1: number, y1: number, x2: number, y2: number) =>
        directFrame(phase, ts, phase === 'up' ? [] : [makeContact(1, x1, y1, ts), makeContact(2, x2, y2, ts)]);
      s.dispatch(d('down', 0, 150, 150, 250, 150));
      s.dispatch(d('move', 16, 100, 150, 300, 150)); // 2x
      expect(motion.state.scale).toBeCloseTo(2, 5);
      // Local point under (200, 150) at initial pose (0,0,1) is (200, 150); at scale=2, x must be 200 - 2*200 = -200
      expect(motion.state.x).toBeCloseTo(-200, 3);
      expect(motion.state.y).toBeCloseTo(-150, 3);
      // Further zoom to 3x clamps at 2 -> x/y must NOT drift from (-200, -150)
      s.dispatch(d('move', 32, 50, 150, 350, 150));
      expect(motion.state.scale).toBeCloseTo(2, 5);
      expect(motion.state.x).toBeCloseTo(-200, 3);
      expect(motion.state.y).toBeCloseTo(-150, 3);
      // Reversing slightly inward from 3x (raw clamped to 2) must move smoothly from pinned pose
      s.dispatch(d('move', 48, 75, 150, 325, 150));
      expect(motion.state.scale).toBeCloseTo(2 * (250 / 300), 3);
      expect(motion.state.x).toBeCloseTo(200 - 200 * motion.state.scale, 2);
      s.dispatch(d('up', 64, 75, 150, 325, 150));
    } finally {
      s.dispose();
      motion.dispose();
    }

    // Bare numeric rubberBand applies to x/y only (scale/rotation retain their own defaults)
    const mNum = createMotion({
      ticker,
      initial: { x: 0, y: 0, scale: 1 },
      bounds: { x: [0, 10], scale: [0.5, 2] },
      rubberBand: 80,
    });
    mNum.grab();
    mNum.move({ deltaX: 90, deltaScale: 5 });
    expect(mNum.state.scale).toBeGreaterThan(2);
    expect(mNum.state.scale).toBeLessThan(2.6);
    expect(mNum.state.x).toBeGreaterThan(10);
    mNum.dispose();

    // Bare numeric non-positive / non-finite rubberBand must hard-clamp scale & rotationRad just like x/y
    for (const bad of [0, -5, Infinity]) {
      const mZero = createMotion({
        ticker,
        initial: { x: 0, y: 0, scale: 1, rotationRad: 0 },
        bounds: { x: [0, 10], scale: [0.5, 2], rotationRad: [-1, 1] },
        rubberBand: bad,
      });
      mZero.grab();
      mZero.move({ deltaX: 90, deltaScale: 5, deltaRotationRad: 3 });
      expect(mZero.state.x).toBe(10);
      expect(mZero.state.scale).toBe(2);
      expect(mZero.state.rotationRad).toBe(1);
      mZero.dispose();
    }
  });

  it('supports AbortSignal teardown and dispose()', () => {
    // Pre-aborted signal returns immediately disposed controller
    const preAc = new AbortController();
    preAc.abort();
    const preTicker = createTestTicker(0);
    const preMotion = createMotion({ signal: preAc.signal, ticker: preTicker });
    preMotion.animateTo({ x: 100 });
    expect(preMotion.state.x).toBe(0);
    expect(preTicker.pendingCount).toBe(0);

    // Live signal abort stops running spring and ignores subsequent moves; updateOptions swaps signal cleanly
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const ticker = createTestTicker(0);
    const motion = createMotion({ signal: ac1.signal, ticker });
    motion.updateOptions({ signal: ac2.signal });
    motion.animateTo({ x: 100 });
    expect(ticker.pendingCount).toBe(1);
    ac1.abort();
    expect(motion.state.phase).toBe('settling');
    ac2.abort();
    expect(motion.state.phase).toBe('idle');
    expect(ticker.pendingCount).toBe(0);
    motion.move({ deltaX: 50 });
    expect(motion.state.x).toBe(0);

    // withPhysics owned motion respects signal abort
    const acOwned = new AbortController();
    const ownedTicker = createTestTicker(0);
    const ownedUpdates: MotionState[] = [];
    const sOwned = new GestureSession({
      gestures: withPhysics(pan({ slopPx: 0 }), {
        signal: acOwned.signal,
        ticker: ownedTicker,
        onUpdate: (st) => ownedUpdates.push(st),
      }),
    });
    sOwned.dispatch(directFrame('down', 0, [makeContact(1, 0, 0, 0)]));
    sOwned.dispatch(directFrame('move', 16, [makeContact(1, 40, 0, 16)]));
    expect(ownedUpdates.length).toBeGreaterThan(0);
    const countBeforeAbort = ownedUpdates.length;
    acOwned.abort();
    sOwned.dispatch(directFrame('move', 32, [makeContact(1, 80, 0, 32)]));
    expect(ownedUpdates.length).toBe(countBeforeAbort);
    sOwned.dispose();

    // dispose() stops running animations and ignores subsequent moves
    const dispTicker = createTestTicker(0);
    const dispMotion = createMotion({ ticker: dispTicker });
    dispMotion.animateTo({ x: 80 });
    expect(dispTicker.pendingCount).toBe(1);
    dispMotion.dispose();
    expect(dispMotion.state.phase).toBe('idle');
    expect(dispTicker.pendingCount).toBe(0);
    dispMotion.move({ deltaX: 20 });
    expect(dispMotion.state.x).toBe(0);
  });

  it('never stops or disposes a caller-owned MotionController on withPhysics dispose or topology swap', () => {
    const ticker = createTestTicker(0);
    const external = createMotion({ bounds: { x: [0, 100] }, rubberBand: 60, spring: 'snappy', ticker });

    // 1. Disposing mid-overscroll releases the external controller so it springs back instead of freezing
    const s1 = new GestureSession({
      gestures: withPhysics(pan({ slopPx: 0 }), external),
    });
    s1.dispatch(directFrame('down', 0, [makeContact(1, 0, 0, 0)]));
    s1.dispatch(directFrame('move', 16, [makeContact(1, 180, 0, 16)]));
    expect(external.state.x).toBeGreaterThan(100);
    s1.dispose();
    expect(external.state.phase).toBe('settling');
    ticker.advance(1500, 16);
    expect(external.state.phase).toBe('idle');
    expect(external.state.x).toBe(100);

    // 2. Disposing an idle surface sharing external must NOT stop an in-flight animation
    external.animateTo({ x: 50 });
    expect(external.state.phase).toBe('settling');
    const s2 = new GestureSession({
      gestures: withPhysics(pan({ slopPx: 0 }), external),
    });
    s2.dispose();
    expect(external.state.phase).toBe('settling');
    expect(ticker.pendingCount).toBe(1);
    external.dispose();

    // 3. Owned inline controller IS stopped and disposed on session.dispose()
    const ownedTicker = createTestTicker(0);
    let ownedUpdates = 0;
    const s3 = new GestureSession({
      gestures: withPhysics(pan({ slopPx: 0 }), {
        bounds: { x: [0, 100] },
        rubberBand: 60,
        ticker: ownedTicker,
        onUpdate: () => ownedUpdates++,
      }),
    });
    s3.dispatch(directFrame('down', 0, [makeContact(1, 0, 0, 0)]));
    s3.dispatch(directFrame('move', 16, [makeContact(1, 180, 0, 16)]));
    const beforeDispose = ownedUpdates;
    s3.dispose();
    expect(ownedTicker.pendingCount).toBe(0);
    ownedTicker.advance(1000, 16);
    expect(ownedUpdates).toBe(beforeDispose);
  });

  it('enters springing immediately on outward fling at bound and hard-clamps when rubberBand is false by default', () => {
    // bounceOnBoundary: true starting ON max bound must not transiently enter 'decaying'
    const tBounce = createTestTicker(0);
    const phases: string[] = [];
    const bouncing = createMotion({
      initial: { x: 100 },
      bounds: { x: [0, 100] },
      bounceOnBoundary: true,
      ticker: tBounce,
      onUpdate: (st) => phases.push(st.phase),
    });
    bouncing.fling({ vx: 1500 });
    expect(bouncing.state.phase).toBe('settling');
    expect(phases).not.toContain('decaying');
    tBounce.advance(16);
    expect(bouncing.state.x).toBeGreaterThan(100);
    bouncing.dispose();

    // rubberBand: false with bounceOnBoundary omitted hard-clamps at bound
    const tClamp = createTestTicker(0);
    const clamped = createMotion({
      initial: { x: 100 },
      bounds: { x: [0, 100] },
      rubberBand: false,
      ticker: tClamp,
    });
    clamped.fling({ vx: 1500 });
    expect(clamped.state.phase).toBe('idle');
    expect(clamped.state.x).toBe(100);
    clamped.dispose();

    // Explicit bounceOnBoundary: true still bounces even when rubberBand: false
    const tExplicit = createTestTicker(0);
    const explicit = createMotion({
      initial: { x: 100 },
      bounds: { x: [0, 100] },
      rubberBand: false,
      bounceOnBoundary: true,
      ticker: tExplicit,
    });
    explicit.fling({ vx: 1500 });
    expect(explicit.state.phase).toBe('settling');
    tExplicit.advance(16);
    expect(explicit.state.x).toBeGreaterThan(100);
    explicit.dispose();
  });

  it('accepts partial MotionSpringConfig overrides and resets metric origins when undefined', () => {
    const t1 = createTestTicker(0);
    const m1 = createMotion({ spring: { durationMs: 300 }, ticker: t1 });
    m1.animateTo({ x: 100 });
    t1.advance(1500, 16);
    expect(m1.state.phase).toBe('idle');
    expect(m1.state.x).toBe(100);
    m1.dispose();

    const t2 = createTestTicker(0);
    const m2 = createMotion({ spring: { precision: 0.01 }, ticker: t2 });
    m2.animateTo({ x: 50 });
    t2.advance(1500, 16);
    expect(m2.state.phase).toBe('idle');
    expect(m2.state.x).toBe(50);
    m2.dispose();

    // Resetting originX/originY to undefined restores focal anchor origin to 0 (not stale 100/50)
    const t3 = createTestTicker(0);
    const m3 = createMotion({ initial: { x: 0, y: 0, scale: 1 }, bounds: { x: [-500, 500], y: [-500, 500], scale: [0.5, 4] }, ticker: t3 });
    const wrapped = withPhysics(transform({ origin: 'top-left' }), m3);
    const makeCtx = (origin?: { originX: number; originY: number }) => ({
      surfaceId: asSurfaceId(1),
      metrics: { width: 0, height: 0, visualScale: 1, direction: 'ltr' as const, reducedMotion: false, ...origin },
      scheduleTimer: () => asTimerId(0),
      cancelTimer: () => {},
      requestCapture: () => {},
      yieldBoundary: () => false,
    });
    wrapped.onMetricsChange?.(makeCtx({ originX: 100, originY: 50 }).metrics);
    const res = wrapped.onFrame(
      { kind: 'semantic', action: 'zoom', scaleFactor: 2, x: 40, y: 20, timeStamp: 0, isTrusted: true },
      makeCtx(),
    );
    if ('payload' in res && res.payload) wrapped.handlers?.onSync?.(res.payload, 'changed');
    // With origin (0, 0) and focal (40, 20), scaling 1 -> 2 shifts x = (0 - 40)*2 + 40 = -40, y = -20
    expect(m3.state.scale).toBeCloseTo(2, 4);
    expect(m3.state.x).toBeCloseTo(-40, 4);
    expect(m3.state.y).toBeCloseTo(-20, 4);
    wrapped.onDispose?.();
    m3.dispose();
  });

  it('preserves concurrent axis animations in animateTo(), ignores unbounded -Infinity without aborting scale, respects explicit scale bounds < 0.05, and guards Home/End during active drag', () => {
    // 1. animateTo({ rotationRad }) mid-zoomTo(2) lets scale finish to 2
    const t1 = createTestTicker(0);
    const m1 = createMotion({ initial: { x: 0, y: 0, scale: 1, rotationRad: 0 }, ticker: t1 });
    m1.zoomTo(2);
    t1.advance(48, 16);
    expect(m1.state.scale).toBeGreaterThan(1.05);
    expect(m1.state.scale).toBeLessThan(1.95);
    m1.animateTo({ rotationRad: Math.PI / 2 });
    t1.drain(200, 16);
    expect(m1.state.scale).toBeCloseTo(2, 3);
    expect(m1.state.rotationRad).toBeCloseTo(Math.PI / 2, 3);
    m1.dispose();

    // 2. animateTo({ x: -Infinity }) on unbounded x mid-zoom does not abort scale or emit spurious onSettle
    const t2 = createTestTicker(0);
    let settles = 0;
    const m2 = createMotion({
      bounds: { scale: [1, 4] },
      ticker: t2,
      onSettle: () => {
        settles++;
      },
    });
    m2.zoomTo(3);
    t2.advance(48, 16);
    m2.animateTo({ x: -Infinity });
    expect(settles).toBe(0);
    expect(m2.state.phase).toBe('settling');
    t2.drain(200, 16);
    expect(m2.state.scale).toBeCloseTo(3, 3);
    expect(settles).toBe(1);
    m2.dispose();

    // 3. Explicit bounds.scale[0] < 0.05 works down to 0.01 across initial, move, zoomTo, and animateTo
    const t3 = createTestTicker(0);
    const m3 = createMotion({
      initial: { scale: 0.01 },
      bounds: { scale: [0.01, 20] },
      rubberBand: false,
      ticker: t3,
    });
    expect(m3.state.scale).toBeCloseTo(0.01, 5);
    m3.move({ deltaScale: 0.5 });
    expect(m3.state.scale).toBeCloseTo(0.01, 5);
    m3.jumpTo({ scale: 1 });
    m3.zoomTo(0.01);
    t3.drain(200, 16);
    expect(m3.state.scale).toBeCloseTo(0.01, 4);
    m3.jumpTo({ scale: 1 });
    m3.animateTo({ scale: 0.02 });
    t3.drain(200, 16);
    expect(m3.state.scale).toBeCloseTo(0.02, 4);
    m3.dispose();

    // 4. Semantic Home/End during an active touch drag must not yank phase out of 'dragging'
    const t4 = createTestTicker(0);
    const m4 = createMotion({ bounds: { x: [0, 200] }, ticker: t4 });
    const wrapped = withPhysics(pan({ axis: 'x', slopPx: 0 }), m4);
    const ctx = {
      surfaceId: asSurfaceId(1),
      metrics: { width: 200, height: 100, visualScale: 1, direction: 'ltr' as const, reducedMotion: false },
      scheduleTimer: () => asTimerId(0),
      cancelTimer: () => {},
      requestCapture: () => {},
      yieldBoundary: () => false,
    };
    const cDown = createDirectContact({ epoch: 1, pointerId: 1, x: 10, y: 10, timeStamp: 0 });
    const rDown = wrapped.onFrame(
      { kind: 'direct', phase: 'down', timeStamp: 0, active: [cDown], changed: [cDown], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 },
      ctx,
    );
    if ('payload' in rDown && rDown.payload) wrapped.handlers?.onSync?.(rDown.payload, 'began');
    const cMove = createDirectContact({ epoch: 1, pointerId: 1, x: 30, y: 10, timeStamp: 16 });
    const rMove = wrapped.onFrame(
      { kind: 'direct', phase: 'move', timeStamp: 16, active: [cMove], changed: [cMove], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 },
      ctx,
    );
    if ('payload' in rMove && rMove.payload) wrapped.handlers?.onSync?.(rMove.payload, 'began');
    expect(m4.state.phase).toBe('dragging');
    const rHome = wrapped.onFrame(
      { kind: 'semantic', action: 'nudge', deltaX: -10, deltaY: 0, boundary: 'min', timeStamp: 20, isTrusted: true },
      ctx,
    );
    if ('payload' in rHome && rHome.payload) wrapped.handlers?.onSync?.(rHome.payload, 'changed');
    expect(m4.state.phase).toBe('dragging');
    wrapped.onDispose?.();
    m4.dispose();
  });

  it('normalizes inverted AxisBounds, empty snap arrays, dynamic initial.scale, and snap.scale floor', () => {
    // 1. Inverted bounds [300, 0] clamp idempotently and do not teleport/oscillate
    const t1 = createTestTicker(0);
    const mInv = createMotion({ bounds: { x: [300, 0] }, rubberBand: false, ticker: t1 });
    mInv.jumpTo({ x: 150 });
    expect(mInv.state.x).toBe(150);
    expect(mInv.state.overscrollX).toBe(0);
    mInv.jumpTo({ x: -20 });
    expect(mInv.state.x).toBe(0);
    mInv.jumpTo({ x: 400 });
    expect(mInv.state.x).toBe(300);
    mInv.dispose();

    // 2. Empty snap: { x: [] } falls through to decay/rest on in-bounds fling
    const t2 = createTestTicker(0);
    const mSnap = createMotion({
      bounds: { x: [-500, 500] },
      snap: { x: [] },
      decay: 'ios',
      bounceOnBoundary: false,
      ticker: t2,
    });
    mSnap.fling({ vx: 1500 });
    expect(mSnap.state.phase).toBe('decaying');
    mSnap.dispose();

    // 3. initial.scale < 0.05 preserved under dynamic bounds() resolver
    const mScale = createMotion({
      initial: { scale: 0.01 },
      bounds: (s) => ({ scale: [0.01, 20], x: [-100 * s.scale, 100 * s.scale] }),
      rubberBand: false,
    });
    expect(mScale.state.scale).toBeCloseTo(0.01, 6);
    mScale.dispose();

    // 4. snap.scale respects scaleFloorFor (never jumps to 0 on settle)
    const t4 = createTestTicker(0);
    const mSnapScale = createMotion({
      initial: { scale: 0.2 },
      snap: { scale: (s) => Math.round(s * 2) / 2 },
      ticker: t4,
    });
    mSnapScale.release();
    t4.drain();
    expect(mSnapScale.state.scale).toBeGreaterThanOrEqual(0.05);
    mSnapScale.dispose();
  });

  it('guards withPhysics external/owned swap re-entrancy, multi-leaf onDispose release, and reset() cleanup', () => {
    const ctx = {
      surfaceId: asSurfaceId(1),
      metrics: { width: 200, height: 100, visualScale: 1, direction: 'ltr' as const, reducedMotion: false },
      scheduleTimer: () => asTimerId(0),
      cancelTimer: () => {},
      requestCapture: () => {},
      yieldBoundary: () => false,
    };

    // 1. Re-entrant updateOptions inside prevMotion.release() -> onSettle must not dispose caller-owned mOld
    const t1 = createTestTicker(0);
    const mThird = createMotion({ bounds: { x: [0, 200] }, ticker: t1 });
    const sessRef: { current?: GestureSession } = {};
    const mOld = createMotion({
      bounds: { x: [0, 200] },
      ticker: t1,
      onSettle() {
        sessRef.current?.updateOptions({ gestures: withPhysics(pan({ id: 'p', slopPx: 0 }), mThird) });
      },
    });
    sessRef.current = new GestureSession({ gestures: withPhysics(pan({ id: 'p', slopPx: 0 }), mOld) });
    const cd = createDirectContact({ epoch: 1, pointerId: 1, x: 10, y: 10, timeStamp: 0 });
    const cm = createDirectContact({ epoch: 1, pointerId: 1, x: 60, y: 10, timeStamp: 16 });
    sessRef.current.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, active: [cd], changed: [cd], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    sessRef.current.dispatch({ kind: 'direct', phase: 'move', timeStamp: 16, active: [cm], changed: [cm], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    expect(mOld.state.phase).toBe('dragging');
    sessRef.current.updateOptions({ gestures: withPhysics(pan({ id: 'p', slopPx: 0 }), { bounds: { x: [0, 200] } }) });
    // mOld must still be live (not disposed)
    mOld.jumpTo({ x: 123 });
    expect(mOld.state.x).toBe(123);
    sessRef.current.dispose();
    mOld.dispose();
    mThird.dispose();

    // 2. Multi-leaf onDispose releases externalMotion even when active leaf disposes before inactive leaf
    const t2 = createTestTicker(0);
    const mMulti = createMotion({ bounds: { x: [0, 100] }, rubberBand: 60, ticker: t2 });
    const s2: { current?: GestureSession } = {};
    s2.current = new GestureSession({
      gestures: withPhysics(simultaneous(pan({ id: 'pm', slopPx: 0 }), pinch({ id: 'zm' })), mMulti),
      onEmit(snap) {
        if (snap.state === 'ended') s2.current?.dispose();
      },
    });
    const m1 = createDirectContact({ epoch: 1, pointerId: 1, x: 180, y: 10, timeStamp: 16 });
    const mu = createDirectContact({ epoch: 1, pointerId: 1, x: 180, y: 10, timeStamp: 32, buttons: 0 });
    s2.current.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, active: [cd], changed: [cd], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    s2.current.dispatch({ kind: 'direct', phase: 'move', timeStamp: 16, active: [m1], changed: [m1], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    expect(mMulti.state.phase).toBe('dragging');
    s2.current.dispatch({ kind: 'direct', phase: 'up', timeStamp: 32, active: [], changed: [mu], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    expect(mMulti.state.phase).not.toBe('dragging');
    mMulti.dispose();

    // 3. reset() releases motion when onEmit cancels/reconfigures on 'ended'
    const t3 = createTestTicker(0);
    const mReset = createMotion({ bounds: { x: [0, 100] }, rubberBand: 60, ticker: t3 });
    const s3: { current?: GestureSession } = {};
    s3.current = new GestureSession({
      gestures: withPhysics(pan({ id: 'pr', slopPx: 0 }), mReset),
      onEmit(snap) {
        if (snap.state === 'ended') s3.current?.cancelAll('reconfigured');
      },
    });
    s3.current.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, active: [cd], changed: [cd], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    s3.current.dispatch({ kind: 'direct', phase: 'move', timeStamp: 16, active: [m1], changed: [m1], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    s3.current.dispatch({ kind: 'direct', phase: 'up', timeStamp: 32, active: [], changed: [mu], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    expect(mReset.state.phase).not.toBe('dragging');
    s3.current.dispose();
    mReset.dispose();
    void ctx;
  });

  it('survives dispose and re-attach on withPhysics(node, options) and preserves last pose', () => {
    const cd = createDirectContact({ epoch: 1, pointerId: 1, x: 0, y: 0, timeStamp: 0 });
    const cm = createDirectContact({ epoch: 1, pointerId: 1, x: 100, y: 0, timeStamp: 16 });
    const cu = createDirectContact({ epoch: 1, pointerId: 1, x: 100, y: 0, timeStamp: 32, buttons: 0 });
    let resumedPoseX = -1;
    const states: number[] = [];

    const wrapped = withPhysics(pan({ id: 'reattach-pan-inner', slopPx: 0 }), {
      bounds: { x: [0, 300] },
      decay: false,
      rubberBand: false,
      onUpdate: (st) => {
        resumedPoseX = st.x;
        states.push(st.x);
      },
    });
    const sa = new GestureSession({ gestures: wrapped });
    sa.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, active: [cd], changed: [cd], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    sa.dispatch({ kind: 'direct', phase: 'move', timeStamp: 16, active: [cm], changed: [cm], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    sa.dispatch({ kind: 'direct', phase: 'up', timeStamp: 32, active: [], changed: [cu], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    expect(resumedPoseX).toBe(100);
    sa.dispose();

    // Re-attach the exact same wrapped node into a fresh session (React hide/show path)
    states.length = 0;
    const sb = new GestureSession({ gestures: wrapped });
    const cd2 = createDirectContact({ epoch: 2, pointerId: 1, x: 0, y: 0, timeStamp: 100 });
    const cm2 = createDirectContact({ epoch: 2, pointerId: 1, x: 40, y: 0, timeStamp: 116 });
    const cu2 = createDirectContact({ epoch: 2, pointerId: 1, x: 40, y: 0, timeStamp: 132, buttons: 0 });
    sb.dispatch({ kind: 'direct', phase: 'down', timeStamp: 100, active: [cd2], changed: [cd2], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    sb.dispatch({ kind: 'direct', phase: 'move', timeStamp: 116, active: [cm2], changed: [cm2], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    sb.dispatch({ kind: 'direct', phase: 'up', timeStamp: 132, active: [], changed: [cu2], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    expect(states.length).toBeGreaterThan(0);
    expect(resumedPoseX).toBe(140);
    sb.dispose();
  });

  it('hard-clamps spring samples under rubberBand: false so position never overshoots bounds', () => {
    const ticker = createTestTicker(0);
    let maxX = -Infinity;
    let maxOver = 0;
    const m = createMotion({
      initial: { x: 250 },
      bounds: { x: [0, 300] },
      rubberBand: false,
      spring: 'bouncy',
      ticker,
      onUpdate: (st) => {
        if (st.x > maxX) maxX = st.x;
        if (Math.abs(st.overscrollX) > maxOver) maxOver = Math.abs(st.overscrollX);
      },
    });
    m.animateTo({ x: 300 }, { vx: 2000 });
    ticker.drain();
    expect(maxX).toBeLessThanOrEqual(300);
    expect(maxOver).toBe(0);
    expect(m.state.x).toBe(300);
    m.dispose();

    // Shrinking bounds from outside under rubberBand: false must animate smoothly inward (no tick-1 teleport or stall)
    const shrinkTicker = createTestTicker(0);
    const shrinkSamples: { x: number; phase: string }[] = [];
    const m2 = createMotion({
      initial: { x: 280 },
      bounds: { x: [0, 300] },
      rubberBand: false,
      spring: 'snappy',
      ticker: shrinkTicker,
      onUpdate: (st) => shrinkSamples.push({ x: st.x, phase: st.phase }),
    });
    m2.updateOptions({ bounds: { x: [0, 200] } });
    shrinkTicker.advance(16);
    expect(m2.state.x).toBeGreaterThan(200);
    expect(m2.state.x).toBeLessThan(280);
    shrinkTicker.drain();
    expect(m2.state.x).toBe(200);
    const dupSettlingAt200 = shrinkSamples.filter((s) => s.x === 200 && s.phase === 'settling').length;
    expect(dupSettlingAt200).toBe(0);
    m2.dispose();
  });

  it('caps spring.precision separately for scale and rotation so precision: 1 still animates smoothly without focal drift', () => {
    const ticker = createTestTicker(0);
    const scales: number[] = [];
    const rotations: number[] = [];
    const m = createMotion({
      initial: { x: 0, y: 0, scale: 1, rotationRad: 0 },
      spring: { durationMs: 300, precision: 1, velocityPrecision: 10 },
      ticker,
      onUpdate: (st) => {
        scales.push(st.scale);
        rotations.push(st.rotationRad);
      },
    });
    m.zoomTo(2, { x: 300, y: 200 });
    ticker.advance(16);
    const firstScale = m.state.scale;
    expect(firstScale).toBeGreaterThan(1);
    expect(firstScale).toBeLessThan(2);
    ticker.drain();
    expect(scales.length).toBeGreaterThan(3);
    expect(m.state.scale).toBeCloseTo(2, 6);
    // Focal pinning: (0 - 300) * 2 + 300 = -300, (0 - 200) * 2 + 200 = -200
    expect(m.state.x).toBeCloseTo(-300, 1);
    expect(m.state.y).toBeCloseTo(-200, 1);

    rotations.length = 0;
    m.animateTo({ rotationRad: Math.PI / 2 });
    ticker.advance(16);
    expect(m.state.rotationRad).toBeGreaterThan(0);
    expect(m.state.rotationRad).toBeLessThan(Math.PI / 2);
    ticker.drain();
    expect(rotations.length).toBeGreaterThan(3);
    expect(m.state.rotationRad).toBeCloseTo(Math.PI / 2, 6);
    m.dispose();

    // precision: 0 must still forward to compileSpring's 1e-6 max-precision mode on fine axes (not snap at 1e-3)
    const fineZeroTicker = createTestTicker(0);
    const fineZero = createMotion({
      initial: { scale: 1 },
      spring: { durationMs: 300, precision: 0, velocityPrecision: 0 },
      ticker: fineZeroTicker,
    });
    fineZero.animateTo({ scale: 1.0005 });
    expect(fineZeroTicker.pendingCount).toBe(1);
    fineZeroTicker.advance(16);
    expect(fineZero.state.scale).toBeGreaterThan(1);
    expect(fineZero.state.scale).toBeLessThan(1.0005);
    fineZeroTicker.drain();
    expect(fineZero.state.scale).toBe(1.0005);
    fineZero.dispose();
  });
});

