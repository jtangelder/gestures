import { describe, expect, it } from 'vitest';
import {
  GestureSession,
  exclusive,
  sequence,
  simultaneous,
  type DirectContact,
  type DirectContactFrame,
} from '@gestures/core';
import { createDirectContact, createManualClock } from '@gestures/core/testing';
import { edge, hold, pan, pinch, quickScale, rotate, swipe, tap } from '../src/index.js';

function c(
  x: number,
  y: number,
  t: number,
  id = 1,
  overrides: Partial<DirectContact> = {},
): DirectContact {
  return createDirectContact({
    pointerId: id,
    epoch: id,
    x,
    y,
    timeStamp: t,
    isPrimary: id === 1,
    ...overrides,
  });
}

function df(
  phase: DirectContactFrame['phase'],
  t: number,
  active: readonly DirectContact[],
  changed: readonly DirectContact[] = active,
  modifiers = 0,
): DirectContactFrame {
  return {
    kind: 'direct',
    phase,
    timeStamp: t,
    active,
    changed,
    coalesced: changed,
    predicted: [],
    isTrusted: true,
    modifiers,
  };
}

describe('Real-Life Multi-Gesture & Mobile/Desktop Input Scenarios', () => {
  it('aborts 2-finger tap when a finger flicks past slop directly on pointerup without an intermediate move', () => {
    const clock = createManualClock(0);
    const recognized: number[] = [];
    const session = new GestureSession({
      clock,
      gestures: [tap({ pointers: 2, onRecognize: (p) => recognized.push(p.pointers) })],
    });

    const a0 = c(100, 100, 0, 1);
    const b0 = c(180, 100, 10, 2);
    session.dispatch(df('down', 0, [a0], [a0]));
    session.dispatch(df('down', 10, [a0, b0], [b0]));
    // Fast flick lift on finger 2 (60 px jump directly on up without an intermediate move frame)
    const bUp = c(240, 100, 40, 2);
    const aUp = c(100, 100, 50, 1);
    session.dispatch(df('up', 40, [a0], [bUp]));
    session.dispatch(df('up', 50, [], [aUp]));
    expect(recognized).toEqual([]);
  });

  it('handles 3-way exclusive(tripleTap, doubleTap, singleTap) + pan across all 4 user intents without double-firing', () => {
    const clock = createManualClock(0);
    const log: string[] = [];
    const session = new GestureSession({
      clock,
      gestures: [
        exclusive(
          tap({ id: 'triple', taps: 3, onRecognize: () => log.push('triple') }),
          tap({ id: 'double', taps: 2, onRecognize: () => log.push('double') }),
          tap({ id: 'single', taps: 1, onRecognize: () => log.push('single') }),
        ),
        pan({
          id: 'pan',
          axis: 'both',
          onStart: () => log.push('pan:start'),
          onEnd: () => log.push('pan:end'),
        }),
      ],
    });

    let seq = 1;
    const doTap = (tStart: number, x = 100, y = 100) => {
      const id = seq++;
      const d = c(x, y, tStart, id, { isPrimary: true });
      const u = c(x, y, tStart + 30, id, { isPrimary: true });
      clock.set(tStart);
      session.dispatch(df('down', tStart, [d], [d]));
      clock.set(tStart + 30);
      session.dispatch(df('up', tStart + 30, [], [u]));
    };

    // Intent 1: Single tap + wait -> ONLY single
    doTap(0);
    clock.advance(400);
    expect(log).toEqual(['single']);

    // Intent 2: Double tap + wait -> ONLY double
    log.length = 0;
    doTap(500);
    doTap(620);
    clock.advance(400);
    expect(log).toEqual(['double']);

    // Intent 3: Triple tap -> ONLY triple (fires immediately on Tap #3 up, no timer wait needed)
    log.length = 0;
    doTap(1200);
    doTap(1320);
    doTap(1440);
    expect(log).toEqual(['triple']);

    // Intent 4: Double tap followed immediately (<300ms) by a drag -> ONLY double + pan (ZERO stray single!)
    log.length = 0;
    doTap(2000);
    doTap(2120);
    const id = seq++;
    const p0 = c(100, 100, 2220, id, { isPrimary: true });
    const p1 = c(145, 100, 2250, id, { isPrimary: true });
    const p2 = c(170, 100, 2280, id, { isPrimary: true });
    clock.set(2220);
    session.dispatch(df('down', 2220, [p0], [p0]));
    clock.set(2250);
    session.dispatch(df('move', 2250, [p1], [p1]));
    clock.set(2280);
    session.dispatch(df('up', 2280, [], [p2]));
    clock.advance(400);
    expect(log).toEqual(['double', 'pan:start', 'pan:end']);
  });

  it('supports Procreate/Maps 2-finger tap alongside 1F tap, pinch, rotate, and pan without cross-talk', () => {
    const clock = createManualClock(0);
    const log: string[] = [];
    const session = new GestureSession({
      clock,
      gestures: [
        exclusive(
          tap({ id: 'tap2f', pointers: 2, onRecognize: () => log.push('tap2f') }),
          tap({ id: 'tap1f', pointers: 1, onRecognize: () => log.push('tap1f') }),
        ),
        simultaneous(
          pinch({ onStart: () => log.push('pinch:start'), onEnd: () => log.push('pinch:end') }),
          rotate({ onStart: () => log.push('rotate:start'), onEnd: () => log.push('rotate:end') }),
          pan({ onStart: () => log.push('pan:start'), onEnd: () => log.push('pan:end') }),
        ),
      ],
    });

    // Staggered 2-finger tap (undo) -> ONLY tap2f fires (no tap1f, no pinch, no pan)
    const f1 = c(100, 100, 0, 1, { isPrimary: true });
    const f2 = c(180, 100, 20, 2, { isPrimary: false });
    session.dispatch(df('down', 0, [f1], [f1]));
    session.dispatch(df('down', 20, [f1, f2], [f2]));
    session.dispatch(df('move', 50, [c(103, 102, 50, 1), c(182, 99, 50, 2)]));
    session.dispatch(df('up', 80, [c(103, 102, 80, 1)], [c(182, 99, 80, 2)]));
    session.dispatch(df('up', 95, [], [c(103, 102, 95, 1)]));
    expect(log).toEqual(['tap2f']);

    // Next stroke: 2-finger pinch spread -> pinch wins, tap2f stays silent
    log.length = 0;
    const g1 = c(100, 100, 200, 3, { isPrimary: true });
    const g2 = c(180, 100, 210, 4, { isPrimary: false });
    session.dispatch(df('down', 200, [g1], [g1]));
    session.dispatch(df('down', 210, [g1, g2], [g2]));
    session.dispatch(df('move', 230, [c(70, 100, 230, 3, { isPrimary: true }), c(210, 100, 230, 4, { isPrimary: false })]));
    session.dispatch(df('up', 260, [c(70, 100, 260, 3, { isPrimary: true })], [c(210, 100, 260, 4, { isPrimary: false })]));
    session.dispatch(df('up', 270, [], [c(70, 100, 270, 3, { isPrimary: true })]));
    expect(log).toContain('pinch:start');
    expect(log).toContain('pinch:end');
    expect(log).not.toContain('tap2f');
    expect(log).not.toContain('tap1f');
  });

  it('handles rapid carousel flicking (swipe -> swipe -> reverse swipe -> tap -> doubleTap) without leaking tap state across swipes', () => {
    const clock = createManualClock(0);
    const log: string[] = [];
    const session = new GestureSession({
      clock,
      gestures: [
        exclusive(
          tap({ id: 'dbl', taps: 2, onRecognize: () => log.push('dbl') }),
          tap({ id: 'sgl', taps: 1, onRecognize: () => log.push('sgl') }),
        ),
        simultaneous(
          pan({ axis: 'x', onEnd: () => log.push('pan:end') }),
          swipe({ direction: 'horizontal', mode: 'fling', onRecognize: (p) => log.push(`swipe:${p.direction}`) }),
        ),
      ],
    });

    let id = 1;
    const flick = (t0: number, dx: number) => {
      const pid = id++;
      const p0 = c(200, 150, t0, pid, { isPrimary: true });
      const p1 = c(200 + dx * 0.4, 150, t0 + 16, pid, { isPrimary: true });
      const p2 = c(200 + dx, 150, t0 + 36, pid, { isPrimary: true });
      clock.set(t0);
      session.dispatch(df('down', t0, [p0], [p0]));
      clock.set(t0 + 16);
      session.dispatch(df('move', t0 + 16, [p1], [p1]));
      clock.set(t0 + 36);
      session.dispatch(df('move', t0 + 36, [p2], [p2]));
      clock.set(t0 + 44);
      session.dispatch(df('up', t0 + 44, [], [c(200 + dx, 150, t0 + 44, pid, { isPrimary: true })]));
    };
    const doTap = (t0: number) => {
      const pid = id++;
      const p0 = c(200, 150, t0, pid, { isPrimary: true });
      clock.set(t0);
      session.dispatch(df('down', t0, [p0], [p0]));
      clock.set(t0 + 25);
      session.dispatch(df('up', t0 + 25, [], [c(200, 150, t0 + 25, pid, { isPrimary: true })]));
    };

    // Rapid carousel flicks: left -> 80ms later left -> 80ms later right
    flick(0, -120);
    flick(120, -120);
    flick(240, 120);
    expect(log).toEqual(['pan:end', 'swipe:left', 'pan:end', 'swipe:left', 'pan:end', 'swipe:right']);

    // Tap #1 -> 80ms later intervening swipe -> 80ms later Tap #2: MUST NOT combine Tap #1 + Tap #2 into doubleTap!
    log.length = 0;
    doTap(500);
    flick(600, -120);
    doTap(720);
    clock.advance(400);
    expect(log).toEqual(['sgl', 'pan:end', 'swipe:left', 'sgl']);
    expect(log).not.toContain('dbl');

    // Genuine double-tap right afterward works cleanly
    log.length = 0;
    doTap(1300);
    doTap(1420);
    expect(log).toEqual(['dbl']);
  });

  it('supports Kanban/list-item composition: tap to open, horizontal pan to archive, and sequence(hold, pan) to reorder', () => {
    const clock = createManualClock(0);
    const log: string[] = [];
    const session = new GestureSession({
      clock,
      gestures: [
        tap({ onRecognize: () => log.push('open') }),
        pan({ id: 'archive', axis: 'x', slopPx: 10, onStart: () => log.push('archive:start'), onEnd: () => log.push('archive:end') }),
        sequence(
          hold({ delayMs: 300, onStart: () => log.push('pickup') }),
          pan({ id: 'reorder', axis: 'both', slopPx: 4, onStart: () => log.push('reorder:start'), onEnd: () => log.push('reorder:end') }),
        ),
      ],
    });

    // 1. Quick tap -> opens card
    let p = c(100, 100, 0, 1, { isPrimary: true });
    session.dispatch(df('down', 0, [p], [p]));
    clock.set(40);
    session.dispatch(df('up', 40, [], [c(102, 101, 40, 1, { isPrimary: true })]));
    expect(log).toEqual(['open']);

    // 2. Immediate horizontal drag -> archives card (hold fails on move past slop)
    log.length = 0;
    clock.set(100);
    p = c(100, 100, 100, 2, { isPrimary: true });
    session.dispatch(df('down', 100, [p], [p]));
    clock.set(130);
    session.dispatch(df('move', 130, [c(145, 100, 130, 2, { isPrimary: true })]));
    clock.set(160);
    session.dispatch(df('up', 160, [], [c(180, 100, 160, 2, { isPrimary: true })]));
    expect(log).toEqual(['archive:start', 'archive:end']);

    // 3. Hold 300ms -> pickup -> drag vertically to reorder -> drop
    log.length = 0;
    clock.set(300);
    p = c(100, 100, 300, 3, { isPrimary: true });
    session.dispatch(df('down', 300, [p], [p]));
    clock.advance(310);
    expect(log).toEqual(['pickup']);
    clock.set(650);
    session.dispatch(df('move', 650, [c(100, 160, 650, 3, { isPrimary: true })]));
    clock.set(700);
    session.dispatch(df('up', 700, [], [c(100, 210, 700, 3, { isPrimary: true })]));
    expect(log).toEqual(['pickup', 'reorder:start', 'reorder:end']);

    // 4. Subsequent tap works immediately without stale state
    log.length = 0;
    clock.set(800);
    p = c(100, 100, 800, 4, { isPrimary: true });
    session.dispatch(df('down', 800, [p], [p]));
    clock.set(830);
    session.dispatch(df('up', 830, [], [c(100, 100, 830, 4, { isPrimary: true })]));
    expect(log).toEqual(['open']);
  });

  it('keeps scale, rotation, and pan jump-free across 2F -> 3F accidental finger touch -> 2F -> 1F -> 2F re-entry', () => {
    const clock = createManualClock(0);
    const scaleSteps: number[] = [];
    const panSteps: number[] = [];
    const pinchStarts: number[] = [];
    const session = new GestureSession({
      clock,
      gestures: [
        simultaneous(
          pan({ axis: 'both', slopPx: 4, onChange: (p) => panSteps.push(Math.hypot(p.deltaX, p.deltaY)) }),
          pinch({
            scaleSlop: 0.02,
            onStart: () => pinchStarts.push(1),
            onChange: (p) => scaleSteps.push(p.deltaScale),
          }),
          rotate({ minArcPx: 4 }),
        ),
      ],
    });

    // 2F down & pinch spread
    const a0 = c(100, 200, 0, 1, { isPrimary: true });
    const b0 = c(200, 200, 10, 2, { isPrimary: false });
    session.dispatch(df('down', 0, [a0], [a0]));
    session.dispatch(df('down', 10, [a0, b0], [b0]));
    const a1 = c(80, 200, 30, 1, { isPrimary: true });
    const b1 = c(220, 200, 30, 2, { isPrimary: false });
    session.dispatch(df('move', 30, [a1, b1]));
    expect(pinchStarts.length).toBe(1);

    // Accidental 3rd finger touches down far away and lifts -> deltaScale & pan delta must stay jump-free!
    scaleSteps.length = 0;
    panSteps.length = 0;
    const c3 = c(260, 340, 45, 3, { isPrimary: false });
    session.dispatch(df('down', 45, [a1, b1, c3], [c3]));
    session.dispatch(df('up', 60, [a1, b1], [c3]));
    for (const ds of scaleSteps) expect(Math.abs(ds - 1)).toBeLessThan(0.05);
    for (const dp of panSteps) expect(dp).toBeLessThan(5);

    // Drop to 1F pan -> continue panning -> put 2nd finger back down -> pinch re-enters cleanly!
    session.dispatch(df('up', 80, [a1], [b1]));
    session.dispatch(df('move', 100, [c(110, 200, 100, 1, { isPrimary: true })]));
    const a2 = c(110, 200, 120, 1, { isPrimary: true });
    const b2 = c(210, 200, 120, 4, { isPrimary: false });
    session.dispatch(df('down', 120, [a2, b2], [b2]));
    session.dispatch(df('move', 140, [c(80, 200, 140, 1, { isPrimary: true }), c(240, 200, 140, 4, { isPrimary: false })]));
    expect(pinchStarts.length).toBe(2);
  });

  it('interrupts armed quickScale cleanly when the user changes mind to a 2F pinch, and chains quickScale -> 1F pan -> 2F pinch', () => {
    const clock = createManualClock(0);
    const log: string[] = [];
    const session = new GestureSession({
      clock,
      gestures: [
        quickScale({ onStart: () => log.push('qs:start'), onEnd: () => log.push('qs:end') }),
        simultaneous(
          pan({ axis: 'both', onStart: () => log.push('pan:start'), onEnd: () => log.push('pan:end') }),
          pinch({ scaleSlop: 0.02, onStart: () => log.push('pinch:start'), onEnd: () => log.push('pinch:end') }),
        ),
      ],
    });

    // Tap #1 lifts -> quickScale arms (claimPinchZoom flips true)
    const t1 = c(150, 150, 0, 1, { isPrimary: true });
    session.dispatch(df('down', 0, [t1], [t1]));
    clock.set(40);
    session.dispatch(df('up', 40, [], [c(150, 150, 40, 1, { isPrimary: true })]));
    expect(session.policy.claimPinchZoom).toBe(true);

    // 120ms later, user puts TWO fingers down instead of tap-and-a-half -> quickScale disarms & pinch wins!
    clock.set(160);
    const f1 = c(120, 150, 160, 2, { isPrimary: true });
    const f2 = c(200, 150, 170, 3, { isPrimary: false });
    session.dispatch(df('down', 160, [f1], [f1]));
    clock.set(170);
    session.dispatch(df('down', 170, [f1, f2], [f2]));
    clock.set(190);
    session.dispatch(df('move', 190, [c(80, 150, 190, 2, { isPrimary: true }), c(240, 150, 190, 3, { isPrimary: false })]));
    clock.set(220);
    session.dispatch(df('up', 220, [c(80, 150, 220, 2, { isPrimary: true })], [c(240, 150, 220, 3, { isPrimary: false })]));
    clock.set(230);
    session.dispatch(df('up', 230, [], [c(80, 150, 230, 2, { isPrimary: true })]));
    expect(log).toContain('pinch:start');
    expect(log).not.toContain('qs:start');

    // Now complete quickScale -> immediate 1F pan -> immediate 2F pinch
    log.length = 0;
    clock.set(500);
    session.dispatch(df('down', 500, [c(150, 150, 500, 4, { isPrimary: true })]));
    clock.set(530);
    session.dispatch(df('up', 530, [], [c(150, 150, 530, 4, { isPrimary: true })]));
    clock.set(620);
    session.dispatch(df('down', 620, [c(150, 150, 620, 5, { isPrimary: true })]));
    clock.set(660);
    session.dispatch(df('move', 660, [c(150, 220, 660, 5, { isPrimary: true })]));
    clock.set(690);
    session.dispatch(df('up', 690, [], [c(150, 220, 690, 5, { isPrimary: true })]));

    clock.set(750);
    session.dispatch(df('down', 750, [c(150, 150, 750, 6, { isPrimary: true })]));
    clock.set(780);
    session.dispatch(df('move', 780, [c(210, 150, 780, 6, { isPrimary: true })]));
    clock.set(810);
    session.dispatch(df('up', 810, [], [c(210, 150, 810, 6, { isPrimary: true })]));
    expect(log).toEqual(['qs:start', 'qs:end', 'pan:start', 'pan:end']);
  });

  it('arbitrates left-edge drawer vs main-canvas horizontal pan and handles thumb-roll jitter + slide-away-and-back tap hesitation', () => {
    const clock = createManualClock(0);
    const log: string[] = [];
    const session = new GestureSession({
      clock,
      metrics: { width: 390, height: 844 },
      gestures: [
        exclusive(
          edge({ edge: 'left', edgeWidthPx: 24, slopPx: 8, onStart: () => log.push('drawer:open'), onEnd: () => log.push('drawer:end') }),
          pan({ axis: 'x', slopPx: 10, onStart: () => log.push('canvas:pan'), onEnd: () => log.push('canvas:end') }),
        ),
        tap({ onRecognize: () => log.push('tap') }),
      ],
    });

    // 1. Inward drag from left edge (x=10 -> x=60) opens drawer; canvas pan stays silent
    session.dispatch(df('down', 0, [c(10, 200, 0, 1, { isPrimary: true })]));
    session.dispatch(df('move', 20, [c(60, 200, 20, 1, { isPrimary: true })]));
    session.dispatch(df('up', 40, [], [c(80, 200, 40, 1, { isPrimary: true })]));
    expect(log).toEqual(['drawer:open', 'drawer:end']);

    // 2. Horizontal drag from center (x=150 -> x=210) pans canvas; drawer stays silent
    log.length = 0;
    session.dispatch(df('down', 100, [c(150, 200, 100, 2, { isPrimary: true })]));
    session.dispatch(df('move', 120, [c(210, 200, 120, 2, { isPrimary: true })]));
    session.dispatch(df('up', 140, [], [c(220, 200, 140, 2, { isPrimary: true })]));
    expect(log).toEqual(['canvas:pan', 'canvas:end']);

    // 3. Thumb-roll micro-jitter (7 px within touch slop 10 px) -> tap succeeds, pan stays silent
    log.length = 0;
    session.dispatch(df('down', 200, [c(150, 200, 200, 3, { isPrimary: true })]));
    session.dispatch(df('move', 220, [c(156, 203, 220, 3, { isPrimary: true })]));
    session.dispatch(df('up', 250, [], [c(155, 202, 250, 3, { isPrimary: true })]));
    expect(log).toEqual(['tap']);

    // 4. Press-and-hesitate: drag 28 px away vertically, then slide back onto original point and lift -> tap MUST fail
    log.length = 0;
    session.dispatch(df('down', 300, [c(150, 200, 300, 4, { isPrimary: true })]));
    session.dispatch(df('move', 330, [c(150, 228, 330, 4, { isPrimary: true })]));
    session.dispatch(df('move', 360, [c(150, 200, 360, 4, { isPrimary: true })]));
    session.dispatch(df('up', 380, [], [c(150, 200, 380, 4, { isPrimary: true })]));
    expect(log).toEqual([]);
  });

  it('maintains exact INV-8 delta-vs-cumulative continuity for pinch, rotate, edge liftoff drift, and semantic->wheel/direct pan', () => {
    // 1. Pinch & Rotate: prod(deltaScale) === scale and sum(deltaRotationRad) === rotationRad even across multi-frame slop ramp
    const clock = createManualClock(0);
    let prodScale = 1;
    let lastPinchScale = 1;
    let sumRot = 0;
    let lastRot = 0;
    const prSession = new GestureSession({
      clock,
      gestures: simultaneous(
        pinch({
          scaleSlop: 0.08,
          slopPx: 10,
          onChange: (p) => {
            prodScale *= p.deltaScale;
            lastPinchScale = p.scale;
          },
          onEnd: (p) => {
            prodScale *= p.deltaScale;
            lastPinchScale = p.scale;
          },
        }),
        rotate({
          minAngleDeg: 8,
          arcSlopPx: 12,
          onChange: (p) => {
            sumRot += p.deltaRotationRad;
            lastRot = p.rotationRad;
          },
          onEnd: (p) => {
            sumRot += p.deltaRotationRad;
            lastRot = p.rotationRad;
          },
        }),
      ),
    });

    prSession.dispatch(df('down', 0, [c(100, 150, 0, 1), c(200, 150, 0, 2)]));
    // Gradual sub-slop steps before crossing threshold -> began MUST emit full accumulated delta from 1.0 / 0 rad!
    for (let i = 1; i <= 8; i++) {
      const ang = (i * 4 * Math.PI) / 180;
      const r = 50 + i * 4;
      prSession.dispatch(
        df('move', i * 16, [
          c(150 - Math.cos(ang) * r, 150 - Math.sin(ang) * r, i * 16, 1),
          c(150 + Math.cos(ang) * r, 150 + Math.sin(ang) * r, i * 16, 2),
        ]),
      );
    }
    prSession.dispatch(df('up', 144, [], [c(100, 150, 144, 1), c(200, 150, 144, 2)]));
    expect(prodScale).toBeCloseTo(lastPinchScale, 5);
    expect(sumRot).toBeCloseTo(lastRot, 5);
    expect(lastPinchScale).toBeGreaterThan(1.4);
    expect(Math.abs(lastRot)).toBeGreaterThan(0.4);
    prSession.dispose();

    // 2. Edge: liftoff coordinate drift must NOT break sum(deltaX) === ended.totalX
    let edgeSumX = 0;
    let edgeEndTotalX = 0;
    const edgeSession = new GestureSession({
      clock: createManualClock(0),
      metrics: { width: 320, height: 320 },
      gestures: edge({
        edge: 'left',
        edgeWidthPx: 28,
        slopPx: 8,
        onChange: (p) => {
          edgeSumX += p.deltaX;
        },
        onEnd: (p) => {
          edgeSumX += p.deltaX;
          edgeEndTotalX = p.totalX;
        },
      }),
    });
    edgeSession.dispatch(df('down', 0, [c(8, 160, 0, 1)]));
    edgeSession.dispatch(df('move', 16, [c(48, 160, 16, 1)]));
    edgeSession.dispatch(df('up', 32, [], [c(54, 160, 32, 1)]));
    expect(edgeSumX).toBeCloseTo(edgeEndTotalX, 5);
    edgeSession.dispose();

    // 3. Pan: idle semantic nudge must NOT pollute totalX/totalY of a subsequent wheel or direct pan
    let wheelSumX = 0;
    let wheelTotalX = 0;
    const panSession = new GestureSession({
      clock: createManualClock(0),
      gestures: pan({
        axis: 'both',
        onChange: (p) => {
          if (p.modality !== 'semantic') {
            wheelSumX += p.deltaX;
            wheelTotalX = p.totalX;
          }
        },
      }),
    });
    panSession.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 25, deltaY: -10, timeStamp: 10, isTrusted: true });
    panSession.dispatch({
      kind: 'indirect',
      modality: 'scroll',
      phase: 'change',
      x: 100,
      y: 100,
      deltaX: -12,
      deltaY: 0,
      isMomentum: false,
      timeStamp: 30,
      isTrusted: true,
    });
    expect(wheelSumX).toBeCloseTo(12, 5);
    expect(wheelTotalX).toBeCloseTo(12, 5);
    panSession.dispose();
  });
});
