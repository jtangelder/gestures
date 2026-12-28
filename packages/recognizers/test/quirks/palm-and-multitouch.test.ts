import { describe, expect, it } from 'vitest';
import { asContactEpoch, GestureSession } from '@gestures/core';
import { createDirectContact, createManualClock } from '@gestures/core/testing';
import { hold, pan, pinch, swipe, tap, withPalmGuard } from '../../src/index.js';

const contact = (epoch: number, pointerId: number, x: number, y: number, deviceKind: 'touch' | 'pen' = 'touch', isPrimary = pointerId === 1) =>
  createDirectContact({ epoch: asContactEpoch(epoch), pointerId, deviceKind, isPrimary, x, y });

describe('Recognizer palm-rejection, multi-touch, and disambiguation quirks', () => {
  it('rejects oversized resting palms and keeps a concurrent active pen stroke uninterrupted', () => {
    const clock = createManualClock();
    const panChanges: number[] = [];
    const panCancels: number[] = [];

    const session = new GestureSession({
      clock,
      gestures: withPalmGuard(
        pan({
          axis: 'both',
          onChange: (e) => panChanges.push(e.totalX),
          onCancel: () => panCancels.push(1),
        }),
      ),
    });

    const palm = (x: number, epoch = 1) =>
      createDirectContact({ epoch: asContactEpoch(epoch), pointerId: 10, deviceKind: 'touch', isPrimary: true, x, y: 50, width: 120, height: 120 });
    const pen = (x: number, epoch = 2) => contact(epoch, 20, x, 100, 'pen', true);

    // 1. Standalone oversized palm arrives, moves, and cancels -> zero stray pan events
    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, changed: [palm(0)], active: [palm(0)], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'move', timeStamp: 20, changed: [palm(15)], active: [palm(15)], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    expect(panChanges).toHaveLength(0);
    session.dispatch({ kind: 'direct', phase: 'cancel', timeStamp: 30, changed: [palm(15)], active: [], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    expect(panChanges).toHaveLength(0);

    // 2. Active pen stroke is underway while a concurrent resting palm lands and cancels -> pen continues uninterrupted
    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 40, changed: [pen(0)], active: [pen(0)], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'move', timeStamp: 55, changed: [pen(25)], active: [pen(25)], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    const countBeforePalm = panChanges.length;
    expect(countBeforePalm).toBeGreaterThanOrEqual(1);

    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 60, changed: [palm(300, 3)], active: [pen(25), palm(300, 3)], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'cancel', timeStamp: 70, changed: [palm(300, 3)], active: [pen(25)], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'move', timeStamp: 85, changed: [pen(60)], active: [pen(60)], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });

    expect(panCancels).toHaveLength(0);
    expect(panChanges.length).toBeGreaterThan(countBeforePalm);
    expect(panChanges.at(-1)).toBeGreaterThan(25);

    session.dispose();
  });

  it('rebases anchor with zero jump when adding or removing fingers mid-pan', () => {
    const clock = createManualClock();
    const deltas: number[] = [];

    const session = new GestureSession({
      clock,
      gestures: pan({
        axis: 'both',
        onChange: (e) => deltas.push(e.deltaX),
      }),
    });

    const f1 = (x: number) => contact(1, 1, x, 0, 'touch', true);
    const f2 = (x: number) => contact(2, 2, x, 0, 'touch', false);

    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, changed: [f1(0)], active: [f1(0)], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'move', timeStamp: 16, changed: [f1(60)], active: [f1(60)], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });

    const beforeAdd = deltas.length;
    expect(beforeAdd).toBeGreaterThan(0);
    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 32, changed: [f2(260)], active: [f1(60), f2(260)], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    expect(deltas.length).toBe(beforeAdd);
    // Moving both fingers +10px must emit 10px delta (not jump by +100px from the 2nd finger's x=260)
    session.dispatch({ kind: 'direct', phase: 'move', timeStamp: 40, changed: [f1(70), f2(270)], active: [f1(70), f2(270)], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    expect(deltas.length).toBe(beforeAdd + 1);
    expect(deltas[deltas.length - 1]).toBeCloseTo(10, 5);

    const beforeLift = deltas.length;
    session.dispatch({ kind: 'direct', phase: 'up', timeStamp: 48, changed: [f1(70)], active: [f2(270)], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    expect(deltas.length).toBe(beforeLift);
    // Moving remaining finger +10px must emit 10px delta (not jump by +100px on finger 1 lift)
    session.dispatch({ kind: 'direct', phase: 'move', timeStamp: 56, changed: [f2(280)], active: [f2(280)], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    expect(deltas.length).toBe(beforeLift + 1);
    expect(deltas[deltas.length - 1]).toBeCloseTo(10, 5);

    session.dispose();
  });

  it('promotes staggered two-finger pinch cleanly when the second finger lands 60 ms after the first', () => {
    const clock = createManualClock();
    const scales: number[] = [];

    const session = new GestureSession({
      clock,
      gestures: pinch({ onChange: (e) => scales.push(e.scale) }),
    });

    const f1 = (x: number) => contact(1, 1, x, 0, 'touch', true);
    const f2 = (x: number) => contact(2, 2, x, 0, 'touch', false);

    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, changed: [f1(0)], active: [f1(0)], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 60, changed: [f2(100)], active: [f1(0), f2(100)], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'move', timeStamp: 80, changed: [f2(200)], active: [f1(0), f2(200)], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });

    expect(scales.length).toBeGreaterThanOrEqual(1);
    expect(scales.at(-1)).toBeCloseTo(2, 1);

    session.dispose();
  });

  it('aborts swipe-right when direction reverses immediately before release (while recognizing a clean swipe-right)', () => {
    const runSwipe = (pts: readonly [number, number][]) => {
      const clock = createManualClock();
      const swiped: string[] = [];
      const session = new GestureSession({
        clock,
        gestures: swipe({ directions: ['right'], onRecognize: (e) => swiped.push(e.direction) }),
      });
      pts.forEach(([t, x], idx) => {
        const c = contact(1, 1, x, 0);
        session.dispatch({
          kind: 'direct',
          phase: idx === 0 ? 'down' : 'move',
          timeStamp: t,
          changed: [c],
          active: [c],
          coalesced: [],
          predicted: [],
          isTrusted: true,
          modifiers: 0,
        });
      });
      const last = pts.at(-1) ?? [0, 0];
      const end = contact(1, 1, last[1], 0);
      session.dispatch({ kind: 'direct', phase: 'up', timeStamp: last[0] + 2, changed: [end], active: [], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
      session.dispose();
      return swiped;
    };

    // Positive control: clean rightward flick recognizes 'right'
    expect(runSwipe([[0, 0], [16, 40], [32, 80], [48, 120]])).toEqual(['right']);
    // Reversal right before release aborts swipe-right
    expect(runSwipe([[0, 0], [16, 40], [32, 80], [48, 120], [60, 108], [72, 92], [84, 72]])).toEqual([]);
  });

  it('enforces double-tap minIntervalMs anti-bounce and interTapSlopPx spatial distance', () => {
    const clock = createManualClock();
    let count = 0;
    const session = new GestureSession({
      clock,
      gestures: tap({ taps: 2, minIntervalMs: 40, maxIntervalMs: 300, interTapSlopPx: 40, onRecognize: () => count++ }),
    });

    const doTap = (epoch: number, x: number, downT: number, upT: number) => {
      const c = contact(epoch, 1, x, 0);
      session.dispatch({ kind: 'direct', phase: 'down', timeStamp: downT, changed: [c], active: [c], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
      session.dispatch({ kind: 'direct', phase: 'up', timeStamp: upT, changed: [c], active: [], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    };

    // Too fast (< 40 ms gap) -> rejected by anti-bounce
    doTap(1, 10, 0, 20);
    doTap(2, 10, 35, 55);
    expect(count).toBe(0);

    // Too far apart (> 40 px) -> rejected (unlike Jetpack Compose missing spatial check)
    clock.set(500);
    doTap(3, 10, 500, 520);
    doTap(4, 150, 620, 640);
    expect(count).toBe(0);

    // Valid spacing and timing -> recognized
    clock.set(1000);
    doTap(5, 10, 1000, 1020);
    doTap(6, 15, 1120, 1140);
    expect(count).toBe(1);
    session.dispose();
  });

  it('keeps tap failed once the finger exits slop even if it returns inside before lifting (hysteresis)', () => {
    const clock = createManualClock();
    let count = 0;
    const session = new GestureSession({
      clock,
      gestures: tap({ slopPx: 10, onRecognize: () => count++ }),
    });

    const c0 = contact(1, 1, 0, 0);
    const cOut = contact(1, 1, 25, 0);
    const cBack = contact(1, 1, 2, 0);
    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, changed: [c0], active: [c0], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'move', timeStamp: 16, changed: [cOut], active: [cOut], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'move', timeStamp: 32, changed: [cBack], active: [cBack], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'up', timeStamp: 48, changed: [cBack], active: [], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    expect(count).toBe(0);

    // Positive control: staying inside slop recognizes normally
    const c2 = contact(2, 1, 0, 0);
    const cIn = contact(2, 1, 4, 0);
    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 100, changed: [c2], active: [c2], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'move', timeStamp: 116, changed: [cIn], active: [cIn], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'up', timeStamp: 132, changed: [cIn], active: [], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    expect(count).toBe(1);
    session.dispose();
  });

  it('breaks exact 45-degree diagonal drags deterministically to the x axis under axis: "lock"', () => {
    const clock = createManualClock();
    const axes: (string | null)[] = [];
    const session = new GestureSession({
      clock,
      gestures: pan({ axis: 'lock', onStart: (e) => axes.push(e.lockedAxis) }),
    });

    const c0 = contact(1, 1, 0, 0);
    const cDiag = contact(1, 1, 30, 30);
    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, changed: [c0], active: [c0], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'move', timeStamp: 16, changed: [cDiag], active: [cDiag], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    expect(axes).toEqual(['x']);
    session.dispose();
  });

  it('activates hold({ delayMs: 0 }) synchronously on pointerdown with zero dangling timers', () => {
    const holdClock = createManualClock();
    let started = 0;
    const holdSession = new GestureSession({
      clock: holdClock,
      gestures: hold({ delayMs: 0, onStart: () => started++ }),
    });
    const c0 = contact(1, 1, 0, 0);
    holdSession.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, changed: [c0], active: [c0], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    expect(started).toBe(1);
    expect(holdClock.pendingCount).toBe(0);
    holdSession.dispose();
  });
});
