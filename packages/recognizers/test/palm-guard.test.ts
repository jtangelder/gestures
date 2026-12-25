import {
  type DirectContact,
  type DirectContactFrame,
  exclusive,
  GestureSession,
  race,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import { describe, expect, it } from 'vitest';
import {
  asyncRecognizer,
  hold,
  PalmGuard,
  pan,
  pinch,
  swipe,
  tap,
  withPalmGuard,
  type StrokePoint,
} from '../src/index.js';
import { makeContact, makeDirectFrame } from './helpers.js';

const pt = (x: number, y: number, t: number, id = 1, overrides: Partial<DirectContact> = {}): DirectContact =>
  makeContact(x, y, t, id, { width: 12, height: 12, hasPressure: true, ...overrides });

const df = (
  phase: DirectContactFrame['phase'],
  t: number,
  active: readonly DirectContact[],
  changed: readonly DirectContact[] = active,
  extra: Partial<DirectContactFrame> = {},
): DirectContactFrame => makeDirectFrame(phase, t, active, changed, { coalesced: [], ...extra });

describe('PalmGuard & withPalmGuard', () => {
  it('withPalmGuard preserves live and possible pen strokes when resting palm lands/cancels and latches rejected epochs', () => {
    const events: string[] = [];
    const s = new GestureSession({
      gestures: withPalmGuard(
        pan({
          slopPx: 4,
          onStart: () => events.push('start'),
          onChange: (p) => events.push(`change:${Math.round(p.totalX)}`),
          onEnd: () => events.push('end'),
          onCancel: () => events.push('cancel'),
        }),
      ),
    });

    const pen0 = pt(10, 10, 0, 1, { deviceKind: 'pen' });
    const pen1 = pt(20, 10, 16, 1, { deviceKind: 'pen' });
    const palmDown = pt(200, 200, 24, 2, { deviceKind: 'touch', width: 55, height: 55 });
    const palmMove = pt(202, 202, 32, 2, { deviceKind: 'touch', width: 55, height: 55 });
    const pen2 = pt(40, 10, 48, 1, { deviceKind: 'pen' });

    s.dispatch(df('down', 0, [pen0]));
    s.dispatch(df('move', 16, [pen1]));
    // Resting palm lands, moves, and cancels while pen is actively dragging -> zero cancels!
    s.dispatch(df('down', 24, [pen1, palmDown], [palmDown]));
    s.dispatch(df('move', 32, [pen1, palmMove], [palmMove]));
    s.dispatch(df('cancel', 40, [pen1], [palmMove]));
    s.dispatch(df('move', 48, [pen2]));
    s.dispatch(df('up', 64, [], [pen2]));

    expect(events).not.toContain('cancel');
    expect(events[0]).toBe('start');
    expect(events.at(-1)).toBe('end');

    // Epoch latch: oversized palm shrinking to 1x1 on pointerup stays rejected
    const guard = new PalmGuard({ maxTouchDiameterPx: 45 });
    const bigPalm = pt(100, 100, 0, 7, { width: 60, height: 60 });
    const shrunkUp = pt(100, 100, 30, 7, { width: 1, height: 1 });
    expect(guard.filterFrame(df('down', 0, [bigPalm]))).toBeNull();
    expect(guard.filterFrame(df('up', 30, [], [shrunkUp]))).toBeNull();
  });

  it('withPalmGuard touchDeferralMs rolls back 30ms resting-palm cancels atomically, replays crisp taps, and preempts on pen', () => {
    const clock = createManualClock(0);
    const events: string[] = [];
    const s = new GestureSession({
      clock,
      gestures: withPalmGuard(
        pan({
          slopPx: 0,
          onStart: () => events.push('pan:start'),
          onChange: () => events.push('pan:change'),
          onEnd: () => events.push('pan:end'),
          onCancel: () => events.push('pan:cancel'),
        }),
        { touchDeferralMs: 40 },
      ),
    });

    // 1. Resting palm down -> move -> cancel within 32ms emits ZERO events
    s.dispatch(df('down', 0, [pt(100, 100, 0, 1)]));
    s.dispatch(df('move', 15, [pt(120, 100, 15, 1)]));
    s.dispatch(df('cancel', 32, [], [pt(120, 100, 32, 1)]));
    clock.advance(60);
    expect(events).toEqual([]);

    // 2. Real touch lasting >= 40ms flushes buffered moves on timer expiry
    clock.set(200);
    s.dispatch(df('down', 200, [pt(100, 100, 200, 2)]));
    s.dispatch(df('move', 216, [pt(130, 100, 216, 2)]));
    expect(events).toEqual([]);
    clock.advance(45);
    expect(events).toEqual(['pan:start', 'pan:change']);
    s.dispatch(df('up', 260, [], [pt(130, 100, 260, 2)]));
    expect(events).toEqual(['pan:start', 'pan:change', 'pan:end']);

    // 3. Crisp <40ms intentional tap commits cleanly on up
    const taps: number[] = [];
    const sTap = new GestureSession({
      clock,
      gestures: withPalmGuard(tap({ onRecognize: (p) => taps.push(p.x) }), { touchDeferralMs: 40 }),
    });
    clock.set(400);
    sTap.dispatch(df('down', 400, [pt(50, 50, 400, 3)]));
    sTap.dispatch(df('up', 425, [], [pt(50, 50, 425, 3)]));
    expect(taps).toEqual([50]);

    // 4. Pen arriving at t=20ms discards uncommitted touch buffer and starts pen immediately
    events.length = 0;
    clock.set(600);
    s.dispatch(df('down', 600, [pt(200, 200, 600, 4)]));
    s.dispatch(df('move', 610, [pt(220, 200, 610, 4)]));
    const penDown = pt(50, 50, 620, 5, { deviceKind: 'pen' });
    const penMove = pt(80, 50, 636, 5, { deviceKind: 'pen' });
    s.dispatch(df('down', 620, [pt(220, 200, 620, 4), penDown], [penDown]));
    s.dispatch(df('move', 636, [pt(220, 200, 636, 4), penMove], [penMove]));
    s.dispatch(df('up', 650, [pt(220, 200, 650, 4)], [penMove]));
    expect(events).toEqual(['pan:start', 'pan:change', 'pan:end']);
  });

  it('Nightly Deep Fuzz seed 703354345: withPalmGuard(hold, { touchDeferralMs }) stays possible across interleaved indirect frames so race() preemption cancels deferTimer cleanly', () => {
    const clock = createManualClock(0);
    const events: string[] = [];
    const session = new GestureSession({
      clock,
      gestures: race(
        tap({ taps: 1, onRecognize: () => events.push('tap') }),
        withPalmGuard(
          hold({ delayMs: 120, onStart: () => events.push('hold:start') }),
          { touchDeferralMs: 25 },
        ),
      ),
    });

    // 1. Touch down enters 25ms palm deferral buffer (inner hold has not seen down yet)
    clock.set(10);
    session.dispatch(df('down', 10, [pt(15, 15, 10, 1)]));

    // 2. Interleaved indirect wheel frame arrives before 25ms deferral timer expires
    clock.set(12);
    session.dispatch({
      kind: 'indirect',
      modality: 'scroll',
      phase: 'start',
      timeStamp: 12,
      x: 15,
      y: 15,
      deltaX: 0,
      deltaY: 0,
      isMomentum: false,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    });

    // 3. Touch lifts at 20ms (< 25ms deferral): tap wins race() and MUST preempt withPalmGuard's pending deferTimer
    clock.set(20);
    session.dispatch(df('up', 20, [], [pt(15, 15, 20, 1)]));
    expect(events).toEqual(['tap']);

    // 4. Settling timers 300ms MUST NOT replay the stale buffered down into hold
    clock.advance(300);
    expect(events).toEqual(['tap']);
    expect(session.isActive).toBe(false);
  });

  it('cancels deferral buffer and possible inner hold when a narrow touch flattens into a palm mid-stroke (both deferred and non-deferred)', () => {
    for (const touchDeferralMs of [40, 0]) {
      const clock = createManualClock(0);
      const events: string[] = [];
      const session = new GestureSession({
        clock,
        gestures: withPalmGuard(
          hold({ delayMs: 300, onStart: () => events.push('hold:start') }),
          { touchDeferralMs, maxTouchDiameterPx: 90 },
        ),
      });

      // Narrow initial landing (20px), then flattens into a palm (100px) at t=15ms, lifts at t=100ms
      session.dispatch(df('down', 0, [pt(100, 100, 0, 1, { width: 20, height: 20 })]));
      clock.advance(15);
      session.dispatch(df('move', 15, [pt(100, 100, 15, 1, { width: 100, height: 100 })]));
      clock.advance(85);
      session.dispatch(df('up', 100, [], [pt(100, 100, 100, 1, { width: 100, height: 100, buttons: 0 })]));
      clock.advance(350);

      expect(events).toEqual([]);
      expect(session.isActive).toBe(false);
      session.dispose();
    }

    // Unrelated oversized palm landing during a double-tap ITI must NOT cancel tap #1's pending ITI
    const clock2 = createManualClock(0);
    let doubleTaps = 0;
    const sTap = new GestureSession({
      clock: clock2,
      gestures: withPalmGuard(tap({ taps: 2, onRecognize: () => doubleTaps++ }), { maxTouchDiameterPx: 90 }),
    });
    sTap.dispatch(df('down', 0, [pt(50, 50, 0, 1, { width: 14, height: 14 })]));
    sTap.dispatch(df('up', 20, [], [pt(50, 50, 20, 1, { width: 14, height: 14, buttons: 0 })]));
    // Oversized palm brushes screen during ITI at t=60ms
    clock2.set(60);
    sTap.dispatch(df('down', 60, [pt(200, 200, 60, 2, { width: 120, height: 120 })]));
    sTap.dispatch(df('up', 80, [], [pt(200, 200, 80, 2, { width: 120, height: 120, buttons: 0 })]));
    // Valid tap #2 at t=120ms still completes the double tap
    clock2.set(120);
    sTap.dispatch(df('down', 120, [pt(52, 52, 120, 3, { width: 14, height: 14 })]));
    sTap.dispatch(df('up', 140, [], [pt(52, 52, 140, 3, { width: 14, height: 14, buttons: 0 })]));
    expect(doubleTaps).toBe(1);
    sTap.dispose();
  });

  it('guards asyncRecognizer onDispose/swap and fixes withPalmGuard ITI deferral, passedEpochs leak, and 2F palm flatten', async () => {
    // 1. asyncRecognizer dropped by topology swap or dispose must not emit or invoke onError
    let resolveClassify!: (v: { label: string } | null) => void;
    let rejectClassify!: (err: unknown) => void;
    const events: string[] = [];
    const sAsync = new GestureSession({
      gestures: asyncRecognizer({
        id: 'a1',
        minPoints: 2,
        classify: () => new Promise((res) => { resolveClassify = res; }),
        onRecognize: () => events.push('a1'),
      }),
      onEmit: (snap) => events.push(`emit:${snap.recognizerId}`),
    });
    sAsync.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    sAsync.dispatch(df('move', 10, [pt(30, 0, 10, 1)]));
    sAsync.dispatch(df('up', 20, [], [pt(30, 0, 20, 1, { buttons: 0 })]));
    sAsync.updateOptions({ gestures: tap({ id: 't1', onRecognize: () => events.push('t1') }) });
    resolveClassify({ label: 'circle' });
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual([]);
    sAsync.dispose();

    let errFired = false;
    const sAsyncErr = new GestureSession({
      gestures: asyncRecognizer({
        id: 'a2',
        minPoints: 2,
        classify: () => new Promise((_, rej) => { rejectClassify = rej; }),
        onError: () => { errFired = true; },
      }),
    });
    sAsyncErr.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    sAsyncErr.dispatch(df('move', 5, [pt(30, 0, 5, 1)]));
    sAsyncErr.dispatch(df('up', 10, [], [pt(30, 0, 10, 1, { buttons: 0 })]));
    sAsyncErr.dispose();
    rejectClassify(new Error('late'));
    await Promise.resolve();
    await Promise.resolve();
    expect(errFired).toBe(false);

    // 2. withPalmGuard preserves valid double-taps landing in final touchDeferralMs of maxIntervalMs
    const clock = createManualClock(0);
    let dtCount = 0;
    const sDt = new GestureSession({
      clock,
      gestures: withPalmGuard(tap({ taps: 2, maxIntervalMs: 300, onRecognize: () => { dtCount++; } }), {
        touchDeferralMs: 40,
      }),
    });
    sDt.dispatch(df('down', 0, [pt(50, 50, 0, 1)]));
    clock.advance(20);
    sDt.dispatch(df('up', 20, [], [pt(50, 50, 20, 1, { buttons: 0 })]));
    // itiTimer scheduled at clock=20 for t=320; Tap #2 arrives at t=310 (iti=290ms <= 300ms)
    clock.advance(290); // clock=310
    sDt.dispatch(df('down', 310, [pt(50, 50, 310, 2)]));
    clock.advance(45); // clock=355: inner itiTimer fires at 320 while buffered, then deferTimer flushes at 350
    sDt.dispatch(df('up', 355, [], [pt(50, 50, 355, 2, { buttons: 0 })]));
    expect(dtCount).toBe(1);
    sDt.dispose();

    // 3. Pen hover rejecting a buffered touch must not leak its epoch into passedEpochs & kill Tap #1 ITI
    const clock2 = createManualClock(0);
    let dtCount2 = 0;
    const sPen = new GestureSession({
      clock: clock2,
      gestures: withPalmGuard(tap({ taps: 2, maxIntervalMs: 300, onRecognize: () => { dtCount2++; } }), {
        touchDeferralMs: 40,
        penCooldownMs: 20,
      }),
    });
    sPen.dispatch(df('down', 0, [pt(50, 50, 0, 1)]));
    sPen.dispatch(df('up', 20, [], [pt(50, 50, 20, 1, { buttons: 0 })]));
    clock2.advance(40);
    clock2.advance(20);
    sPen.dispatch(df('down', 60, [pt(200, 200, 60, 2)]));
    clock2.advance(15);
    sPen.dispatch(df('hover', 75, [], [pt(220, 220, 75, 99, { deviceKind: 'pen', buttons: 0 })]));
    clock2.advance(15);
    sPen.dispatch(df('up', 90, [], [pt(200, 200, 90, 2, { buttons: 0 })]));
    clock2.advance(20);
    sPen.dispatch(df('down', 110, [pt(50, 50, 110, 3)]));
    sPen.dispatch(df('up', 130, [], [pt(50, 50, 130, 3, { buttons: 0 })]));
    clock2.advance(50);
    expect(dtCount2).toBe(1);
    sPen.dispose();

    // 4. 2F pinch cancels cleanly when 1 of 2 active contacts flattens into a palm
    let pinchCancelled = false;
    const sPalm2F = new GestureSession({
      gestures: withPalmGuard(
        pinch({ minSpanPx: 10, scaleSlop: 0.05, onCancel: () => { pinchCancelled = true; } }),
        { touchDeferralMs: 0, maxTouchDiameterPx: 80 },
      ),
    });
    sPalm2F.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    sPalm2F.dispatch(df('down', 10, [pt(0, 0, 10, 1), pt(100, 0, 10, 2)], [pt(100, 0, 10, 2)]));
    sPalm2F.dispatch(df('move', 20, [pt(0, 0, 20, 1), pt(150, 0, 20, 2)], [pt(150, 0, 20, 2)]));
    expect(sPalm2F.isActive).toBe(true);
    sPalm2F.dispatch(
      df('move', 30, [pt(0, 0, 30, 1), pt(150, 0, 30, 2, { width: 85, height: 85 })], [pt(150, 0, 30, 2, { width: 85, height: 85 })]),
    );
    expect(sPalm2F.isActive).toBe(false);
    expect(pinchCancelled).toBe(true);
    sPalm2F.dispose();
  });

  it('withPalmGuard rejects a deferred single touch that flattens into a palm on move instead of flushing it on deferTimer', () => {
    const clock = createManualClock(0);
    const starts: number[] = [];
    const session = new GestureSession({
      clock,
      gestures: withPalmGuard(
        pan({ axis: 'x', slopPx: 0, onStart: (p) => starts.push(p.totalX) }),
        { touchDeferralMs: 40, maxTouchDiameterPx: 45 },
      ),
    });

    const cDown = pt(10, 10, 0, 1, { width: 12, height: 12 });
    session.dispatch(df('down', 0, [cDown]));
    // Small normal move while buffered, then touch flattens into a palm before deferTimer fires
    const cMove = pt(25, 10, 8, 1, { width: 12, height: 12 });
    session.dispatch(df('move', 8, [cMove]));
    const cPalm = pt(30, 10, 16, 1, { width: 60, height: 60 });
    session.dispatch(df('move', 16, [cPalm]));
    clock.advance(60);

    expect(starts).toEqual([]);
    expect(session.isActive).toBe(false);
    session.dispose();
  });

  it('withPalmGuard flushes exclusive sibling immediately when pen hover preempts buffered touch after deferred inner timer expired', () => {
    const clock = createManualClock(0);
    const events: string[] = [];
    const session = new GestureSession({
      clock,
      gestures: exclusive(
        withPalmGuard(tap({ taps: 2, maxIntervalMs: 100, onRecognize: () => events.push('double') }), {
          touchDeferralMs: 50,
        }),
        tap({ taps: 1, onRecognize: () => events.push('single') }),
      ),
    });

    // Tap #1 completes -> single tap is deferred waiting on double-tap's 100ms ITI timer
    const c1 = pt(20, 20, 0, 1);
    session.dispatch(df('down', 0, [c1]));
    session.dispatch(df('up', 10, [], [pt(20, 20, 10, 1, { buttons: 0 })]));
    // Touch #2 lands at 90ms (buffered for 50ms)
    clock.advance(80); // t=90
    const c2 = pt(20, 20, 90, 2);
    session.dispatch(df('down', 90, [c2]));
    // ITI expires at 110ms while touch #2 is buffered -> timer queued in deferredInnerTimers
    clock.advance(25); // t=115
    expect(events).toEqual([]);
    // Pen hover arrives at 120ms -> rejects buffered touch #2 and drains expired ITI timer -> MUST flush deferred single tap!
    clock.advance(5); // t=120
    const penHover = pt(50, 50, 120, 3, { deviceKind: 'pen', buttons: 0 });
    session.dispatch(df('hover', 120, [c2], [penHover]));

    expect(events).toEqual(['single']);
    session.dispose();
  });

  it('withPalmGuard preserves buffered tap #2 across interleaved indirect frame while inner double-tap is possible', () => {
    const clock = createManualClock(0);
    let doubleTaps = 0;
    const session = new GestureSession({
      clock,
      gestures: withPalmGuard(tap({ taps: 2, maxIntervalMs: 300, onRecognize: () => { doubleTaps++; } }), {
        touchDeferralMs: 40,
      }),
    });

    // Tap #1
    session.dispatch(df('down', 0, [pt(40, 40, 0, 1)]));
    session.dispatch(df('up', 10, [], [pt(40, 40, 10, 1, { buttons: 0 })]));
    // Tap #2 down buffered at 80ms
    clock.advance(80);
    const t2 = pt(40, 40, 80, 2);
    session.dispatch(df('down', 80, [t2]));
    // Stray indirect scroll arrives while Tap #2 is buffered (inner is 'possible')
    session.dispatch({
      kind: 'indirect',
      modality: 'scroll',
      phase: 'move',
      timeStamp: 90,
      x: 40,
      y: 40,
      deltaX: 0,
      deltaY: 5,
      isMomentum: false,
      isTrusted: true,
      modifiers: 0,
    });
    // Tap #2 lifts at 95ms -> flushes buffered Tap #2 and commits double-tap!
    session.dispatch(df('up', 95, [], [pt(40, 40, 95, 2, { buttons: 0 })]));

    expect(doubleTaps).toBe(1);
    session.dispose();
  });

  it('withPalmGuard cancels live touch gesture when pen lands or a 2nd finger flattens in a batched multi-finger move', () => {
    // 4a: pen lands during active 2-finger pinch
    const logA: string[] = [];
    const sA = new GestureSession({
      gestures: withPalmGuard(
        pinch({
          slopPx: 2,
          scaleSlop: 0.01,
          onStart: () => logA.push('start'),
          onCancel: (p) => logA.push(`cancel:${p.reason}`),
        }),
      ),
    });
    const a1 = pt(0, 0, 0, 1);
    const a2 = pt(100, 0, 0, 2, { isPrimary: false });
    sA.dispatch(df('down', 0, [a1, a2]));
    const a2m = pt(140, 0, 16, 2, { isPrimary: false });
    sA.dispatch(df('move', 16, [a1, a2m]));
    expect(logA).toEqual(['start']);

    // Pen lands while both touch contacts are still down -> filterFrame strips touches and returns pen frame
    const penDown = pt(50, 50, 32, 3, { deviceKind: 'pen', isPrimary: false });
    sA.dispatch(df('down', 32, [a1, a2m, penDown], [penDown]));
    expect(logA).toEqual(['start', 'cancel:platform-cancel']);
    expect(sA.isActive).toBe(false);
    sA.dispose();

    // 4b: batched multi-finger move where touch 2 flattens into a palm alongside touch 1 moving
    const logB: string[] = [];
    const sB = new GestureSession({
      gestures: withPalmGuard(
        pinch({
          slopPx: 2,
          scaleSlop: 0.01,
          onStart: () => logB.push('start'),
          onCancel: () => logB.push('cancel'),
        }),
        { maxTouchDiameterPx: 45 },
      ),
    });
    const b1 = pt(0, 0, 0, 1, { width: 10, height: 10 });
    const b2 = pt(100, 0, 0, 2, { width: 10, height: 10, isPrimary: false });
    sB.dispatch(df('down', 0, [b1, b2]));
    sB.dispatch(df('move', 16, [b1, pt(140, 0, 16, 2, { width: 10, height: 10, isPrimary: false })]));
    expect(logB).toEqual(['start']);

    const b1m = pt(5, 0, 32, 1, { width: 10, height: 10 });
    const b2Palm = pt(145, 0, 32, 2, { width: 60, height: 60, isPrimary: false });
    sB.dispatch(df('move', 32, [b1m, b2Palm], [b1m, b2Palm]));
    expect(logB).toEqual(['start', 'cancel']);
    sB.dispose();
  });

  it('withPalmGuard preserves chronological order when touchDeferralMs is reduced to 0 mid-buffer', () => {
    const clock = createManualClock(0);
    const changes: string[] = [];
    const makeTree = (touchDeferralMs: number) =>
      withPalmGuard(
        pan({
          axis: 'x',
          slopPx: 0,
          onStart: (p) => changes.push(`start:${p.totalX}`),
          onChange: (p) => changes.push(`change:${p.totalX}`),
        }),
        { touchDeferralMs },
      );

    const session = new GestureSession({ clock, gestures: makeTree(80) });
    session.dispatch(df('down', 0, [pt(100, 0, 0, 1)]));
    session.updateOptions({ gestures: makeTree(0) });
    // Move after disabling deferral must flush buffered down(100) then move(125) => totalX = 25, not replay down(100) later!
    session.dispatch(df('move', 16, [pt(125, 0, 16, 1)]));
    expect(changes).toEqual(['start:25', 'change:25']);
    clock.advance(100);
    expect(changes).toEqual(['start:25', 'change:25']);
    session.dispose();
  });

  describe('coalesced direct frame behavior', () => {
    const pt = makeContact;
    const df = makeDirectFrame;

    it('PalmGuard preserves pen cooldown across reset, cancels mid-stroke palm expansion, and asyncRecognizer ignores 2nd finger & catches sync throws', async () => {
      // 1. PalmGuard drops palm down alongside surviving finger & withPalmGuard preserves penCooldownMs across reset
      const guard = new PalmGuard({ penCooldownMs: 300, maxTouchDiameterPx: 45 });
      const fGood = pt(50, 50, 100, 1);
      const fPalm = pt(200, 200, 100, 2, { width: 60, height: 60 });
      expect(guard.filterFrame(df('down', 100, [fGood, fPalm], [fPalm]))).toBeNull();

      const hits: string[] = [];
      const wrapped = withPalmGuard(tap({ onRecognize: () => hits.push('tap') }), { penCooldownMs: 300 });
      const sPalm = new GestureSession({ gestures: wrapped });
      // Pen tap finishes and triggers session idle reset()
      sPalm.dispatch(df('down', 0, [pt(50, 50, 0, 1, { deviceKind: 'pen' })]));
      sPalm.dispatch(df('up', 20, [], [pt(50, 50, 20, 1, { deviceKind: 'pen' })]));
      expect(hits).toEqual(['tap']);
      // Touch 100ms after pen lift is STILL within 300ms cooldown -> rejected!
      sPalm.dispatch(df('down', 120, [pt(80, 80, 120, 2, { deviceKind: 'touch' })]));
      sPalm.dispatch(df('up', 140, [], [pt(80, 80, 140, 2, { deviceKind: 'touch' })]));
      expect(hits).toEqual(['tap']);

      // 2. asyncRecognizer ignores stray 2nd finger and routes synchronous classify() throws to onError
      let captured: readonly StrokePoint[] = [];
      let caughtErr: unknown;
      const sAsync = new GestureSession({
        gestures: asyncRecognizer({
          minPoints: 2,
          classify: (pts) => {
            captured = pts;
            throw new Error('sync boom');
          },
          onRecognize: () => {},
          onError: (e) => {
            caughtErr = e;
          },
        }),
      });
      sAsync.dispatch(df('down', 0, [pt(10, 10, 0, 1, { tiltX: 15, isEraser: true })]));
      // Stray 2nd finger must not corrupt stroke points or reset tracking
      sAsync.dispatch(df('down', 10, [pt(10, 10, 10, 1), pt(999, 999, 10, 2)], [pt(999, 999, 10, 2)]));
      sAsync.dispatch(df('move', 20, [pt(30, 30, 20, 1), pt(999, 999, 20, 2)], [pt(30, 30, 20, 1)]));
      sAsync.dispatch(df('up', 30, [pt(999, 999, 30, 2)], [pt(30, 30, 30, 1)]));
      await Promise.resolve();
      await Promise.resolve();
      expect(captured.every((p) => p.x < 100)).toBe(true);
      expect(captured[0]?.tiltX).toBe(15);
      expect(captured[0]?.isEraser).toBe(true);
      expect((caughtErr as Error)?.message).toBe('sync boom');
    });

    it('completes staggered 2F lift-off under penOnly + allowMultiTouchDuringCooldown, seeds filtered tap origins, and preserves 1D fling across capacitive peel', () => {
      // 1. Staggered 2F lift-off under penOnly + allowMultiTouchDuringCooldown: tap(2F) recognizes and pan ends cleanly
      let tap2Count = 0;
      const sTap2 = new GestureSession({
        gestures: withPalmGuard(tap({ pointers: 2, onRecognize: () => { tap2Count++; } }), {
          penOnly: true,
          allowMultiTouchDuringCooldown: true,
        }),
      });
      const f1 = pt(40, 40, 0, 1);
      const f2 = pt(90, 40, 10, 2, { isPrimary: false });
      sTap2.dispatch(df('down', 0, [f1], [f1]));
      sTap2.dispatch(df('down', 10, [f1, f2], [f2]));
      // Staggered lift: f2 lifts first, then f1 lifts 15ms later
      sTap2.dispatch(df('up', 30, [f1], [f2]));
      sTap2.dispatch(df('up', 45, [], [f1]));
      expect(tap2Count).toBe(1);
      // Subsequent single-finger touch must still be rejected under penOnly
      const f3 = pt(50, 50, 100, 3);
      sTap2.dispatch(df('down', 100, [f3], [f3]));
      sTap2.dispatch(df('up', 120, [], [f3]));
      expect(tap2Count).toBe(1);
      sTap2.dispose();

      // 2. Filtered finger-1 origin is still seeded into tap's downByEpoch so dragging finger 1 beyond slop fails the tap
      let falseTap2 = 0;
      const sTapSlop = new GestureSession({
        gestures: withPalmGuard(tap({ pointers: 2, slopPx: 10, onRecognize: () => { falseTap2++; } }), {
          penOnly: true,
          allowMultiTouchDuringCooldown: true,
        }),
      });
      const g1 = pt(40, 40, 0, 11);
      const g2 = pt(90, 40, 10, 12, { isPrimary: false });
      sTapSlop.dispatch(df('down', 0, [g1], [g1]));
      sTapSlop.dispatch(df('down', 10, [g1, g2], [g2]));
      const g1Moved = pt(240, 40, 25, 11);
      sTapSlop.dispatch(df('move', 25, [g1Moved, g2], [g1Moved]));
      sTapSlop.dispatch(df('up', 35, [g1Moved], [g2]));
      sTapSlop.dispatch(df('up', 45, [], [g1Moved]));
      expect(falseTap2).toBe(0);
      sTapSlop.dispose();

      // 3. Staggered 2F lift-off on pan() under penOnly + allowMultiTouchDuringCooldown emits onEnd instead of onCancel
      const panEvents: string[] = [];
      const sPan2 = new GestureSession({
        gestures: withPalmGuard(
          pan({
            slopPx: 4,
            onStart: () => panEvents.push('start'),
            onEnd: () => panEvents.push('end'),
            onCancel: (e) => panEvents.push(`cancel:${e.reason}`),
          }),
          { penOnly: true, allowMultiTouchDuringCooldown: true },
        ),
      });
      const p1 = pt(0, 0, 0, 21);
      const p2 = pt(50, 0, 8, 22, { isPrimary: false });
      sPan2.dispatch(df('down', 0, [p1], [p1]));
      sPan2.dispatch(df('down', 8, [p1, p2], [p2]));
      const p1m = pt(30, 0, 24, 21);
      const p2m = pt(80, 0, 24, 22, { isPrimary: false });
      sPan2.dispatch(df('move', 24, [p1m, p2m], [p1m, p2m]));
      sPan2.dispatch(df('up', 40, [p1m], [p2m]));
      sPan2.dispatch(df('up', 52, [], [p1m]));
      expect(panEvents).toEqual(['start', 'end']);
      sPan2.dispose();

      // 4. 1D pan({ axis: 'x' }) preserves fling velocity across a 1px capacitive lift-off peel frame
      let endVx = 0;
      const sPeel = new GestureSession({
        gestures: [
          pan({
            axis: 'x',
            slopPx: 4,
            onEnd: (p) => {
              endVx = p.vx;
            },
          }),
        ],
      });
      sPeel.dispatch(df('down', 0, [pt(0, 0, 0, 31)]));
      sPeel.dispatch(df('move', 8, [pt(25, 0, 8, 31)]));
      sPeel.dispatch(df('move', 16, [pt(55, 0, 16, 31)]));
      sPeel.dispatch(df('move', 24, [pt(90, 0, 24, 31)]));
      sPeel.dispatch(df('move', 32, [pt(125, 0, 32, 31)]));
      // 1px backward capacitive lift-off peel
      sPeel.dispatch(df('move', 40, [pt(124, 0, 40, 31)]));
      sPeel.dispatch(df('up', 42, [], [pt(124, 0, 42, 31)]));
      expect(endVx).toBeGreaterThan(500);
      sPeel.dispose();

      // 5. hold allowableMovementPx breach while deferred in exclusive() still pairs onHighlight with onCancel
      const holdLog: string[] = [];
      const hClock = createManualClock(0);
      const sHold = new GestureSession({
        clock: hClock,
        gestures: exclusive(
          pan({ slopPx: 30 }),
          hold({
            highlightDelayMs: 100,
            delayMs: 400,
            allowableMovementPx: 15,
            onHighlight: () => holdLog.push('highlight'),
            onStart: () => holdLog.push('start'),
            onCancel: (e) => holdLog.push(`cancel:${e.reason}`),
          }),
        ),
      });
      sHold.dispatch(df('down', 0, [pt(0, 0, 0, 41)]));
      hClock.advance(100);
      expect(holdLog).toEqual(['highlight']);
      hClock.advance(300); // hold fires began -> deferred behind pan
      sHold.dispatch(df('move', 420, [pt(20, 0, 420, 41)]));
      expect(holdLog).toEqual(['highlight', 'cancel:platform-cancel']);
      sHold.dispose();

      // 6. withPalmGuard cancel while touchDeferralMs buffered & innerState === 'idle' returns 'failed' and flushes deferred exclusive sibling
      let semTapHits = 0;
      const pClock = createManualClock(0);
      const sDef = new GestureSession({
        clock: pClock,
        gestures: exclusive(
          withPalmGuard(hold({ delayMs: 400 }), { touchDeferralMs: 40 }),
          tap({ acceptSemantic: true, onRecognize: () => { semTapHits++; } }),
        ),
      });
      const palm = pt(10, 10, 0, 51);
      sDef.dispatch(df('down', 0, [palm], [palm]));
      sDef.dispatch({ kind: 'semantic', action: 'tap', timeStamp: 10, isTrusted: true });
      sDef.dispatch(df('cancel', 20, [], [palm]));
      expect(semTapHits).toBe(1);
      sDef.dispose();

      // 7. Multi-pointer hold(2) and swipe(2) stay 'possible' across interleaved hover frames during 1F stagger
      const h2 = hold({ pointers: 2 });
      const sw2 = swipe({ pointers: 2 });
      const stubCtx = {
        surfaceId: 1 as never,
        metrics: { width: 400, height: 400, visualScale: 1, safeInsets: { top: 0, right: 0, bottom: 0, left: 0 }, reducedMotion: false, writingMode: 'horizontal-tb' as const, direction: 'ltr' as const },
        scheduleTimer: () => 1 as never,
        cancelTimer: () => {},
        yieldBoundary: () => false,
        requestCapture: () => {},
        projectLogical: (dx: number, dy: number) => ({ inlineHandle: dx, blockHandle: dy, inlineAdvance: -dx, blockAdvance: -dy, writingMode: 'horizontal-tb' as const, direction: 'ltr' as const }),
        emit: () => {},
        syncPolicy: () => {},
      };
      const fOne = pt(10, 10, 0, 61);
      expect(h2.onFrame(df('down', 0, [fOne], [fOne]), stubCtx).state).toBe('possible');
      expect(sw2.onFrame(df('down', 0, [fOne], [fOne]), stubCtx).state).toBe('possible');
      const hoverF = { ...df('down', 5, [], [pt(20, 20, 5, 62, { deviceKind: 'pen' })]), phase: 'hover' as const };
      expect(h2.onFrame(hoverF, stubCtx).state).toBe('possible');
      expect(sw2.onFrame(hoverF, stubCtx).state).toBe('possible');
    });
  });
});
