import {
  type DirectContact,
  type DirectContactFrame,
  exclusive,
  GestureSession,
  race,
  sequence,
  simultaneous,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import { describe, expect, it } from 'vitest';
import {
  hold,
  PalmGuard,
  pan,
  pinch,
  quickScale,
  swipe,
  tap,
  withPalmGuard,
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
    // Resting palm lands, moves, and cancels while pen is actively dragging -> zero cancels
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

  it('cancels possible inner hold when a narrow touch flattens into a palm mid-stroke', () => {
    const clock = createManualClock(0);
    const events: string[] = [];
    const session = new GestureSession({
      clock,
      gestures: withPalmGuard(
        hold({ delayMs: 300, onStart: () => events.push('hold:start') }),
        { maxTouchDiameterPx: 90 },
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

    // Unrelated oversized palm landing during a double-tap ITI must not cancel tap #1's pending ITI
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

  it('cancels 2F pinch cleanly when 1 of 2 active contacts flattens into a palm', () => {
    let pinchCancelled = false;
    const sPalm2F = new GestureSession({
      gestures: withPalmGuard(
        pinch({ minSpanPx: 10, scaleSlop: 0.05, onCancel: () => { pinchCancelled = true; } }),
        { maxTouchDiameterPx: 80 },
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

  describe('palm guard and multi-finger edge cases', () => {
    const pt = makeContact;
    const df = makeDirectFrame;

    it('PalmGuard preserves pen cooldown across reset and drops palm down alongside surviving finger', () => {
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
      // Touch 100ms after pen lift is STILL within 300ms cooldown -> rejected
      sPalm.dispatch(df('down', 120, [pt(80, 80, 120, 2, { deviceKind: 'touch' })]));
      sPalm.dispatch(df('up', 140, [], [pt(80, 80, 140, 2, { deviceKind: 'touch' })]));
      expect(hits).toEqual(['tap']);
    });

    it('recognizes a two-finger tap with staggered lift-off under penOnly and allowMultiTouchDuringCooldown', () => {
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
    });

    it('seeds filtered first-finger tap origins so dragging beyond slop fails a two-finger tap', () => {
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
    });

    it('ends pan cleanly on staggered two-finger lift-off under penOnly and allowMultiTouchDuringCooldown', () => {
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
    });

    it('preserves 1D pan fling velocity across a 1px capacitive lift-off peel frame', () => {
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
    });

    it('pairs onHighlight with onCancel when hold exceeds allowableMovementPx while deferred in exclusive()', () => {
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
    });

    it('keeps multi-pointer hold and swipe possible across interleaved hover frames during 1F stagger', () => {
      const h2 = hold({ pointers: 2 });
      const sw2 = swipe({ pointers: 2 });
      const stubCtx = {
        surfaceId: 1 as never,
        metrics: { width: 400, height: 400, visualScale: 1, reducedMotion: false, direction: 'ltr' as const },
        scheduleTimer: () => 1 as never,
        cancelTimer: () => {},
        yieldBoundary: () => false,
        requestCapture: () => {},
        syncPolicy: () => {},
      };
      const fOne = pt(10, 10, 0, 61);
      expect(h2.onFrame(df('down', 0, [fOne], [fOne]), stubCtx).state).toBe('possible');
      expect(sw2.onFrame(df('down', 0, [fOne], [fOne]), stubCtx).state).toBe('possible');
      const hoverF = { ...df('down', 5, [], [pt(20, 20, 5, 62, { deviceKind: 'pen' })]), phase: 'hover' as const };
      expect(h2.onFrame(hoverF, stubCtx).state).toBe('possible');
      expect(sw2.onFrame(hoverF, stubCtx).state).toBe('possible');
    });

    it('syncs penActive from seed.activeContacts on onActivate so a prior cancelled pen stroke does not reject a fresh touch sequence', () => {
      const clock = createManualClock(0);
      let panBegan = 0;
      const guardedPan = withPalmGuard(pan({ slopPx: 0, onStart: () => panBegan++ }), { penCooldownMs: 300 });
      const s = new GestureSession({
        clock,
        gestures: sequence(hold({ delayMs: 200 }), guardedPan),
      });

      // Stroke 1: active pen stroke interrupted by platform cancel while pen was down
      s.dispatch(df('down', 0, [pt(10, 10, 0, 1, { deviceKind: 'pen' })]));
      s.cancelAll('platform-cancel');
      expect(panBegan).toBe(0);

      // Stroke 2 (after cooldown): fresh touch-only hold -> pan sequence must accept the touch seed
      clock.set(1000);
      s.dispatch(df('down', 1000, [pt(50, 50, 1000, 2)]));
      clock.advance(200);
      s.dispatch(df('move', 1216, [pt(70, 50, 1216, 2)]));
      expect(panBegan).toBe(1);
      s.dispose();

      // Shared penActive left true after sibling arbitration cancel must not poison touch-only activation seed
      let seqPanBegan = 0;
      const sShared = new GestureSession({
        clock,
        gestures: withPalmGuard(
          simultaneous(
            hold({ delayMs: 200 }),
            sequence(hold({ id: 'h2', delayMs: 100 }), pan({ id: 'p2', slopPx: 0, onStart: () => seqPanBegan++ })),
          ),
          { penCooldownMs: 300 },
        ),
      });
      sShared.dispatch(df('down', 2000, [pt(10, 10, 2000, 3, { deviceKind: 'pen' })]));
      sShared.cancelAll('platform-cancel');
      clock.set(3000);
      sShared.dispatch(df('down', 3000, [pt(50, 50, 3000, 4)]));
      clock.advance(100);
      sShared.dispatch(df('move', 3116, [pt(70, 50, 3116, 4)]));
      expect(seqPanBegan).toBe(1);
      sShared.dispose();
    });

    it('preserves this binding when calling inner.onTimer and inner.shouldInterceptWheel on class-based Recognizers', () => {
      class ClassRecognizer {
        readonly id = 'cls' as never;
        readonly explicitId = true;
        readonly kind = 'cls';
        readonly policy = {};
        readonly handlers = {};
        marker = 'ok';
        wheelCalls = 0;
        timerCalls = 0;
        onFrame(_frame: unknown, ctx: { scheduleTimer: (ms: number) => unknown }) {
          ctx.scheduleTimer(10);
          return { state: 'possible' as const };
        }
        onTimer() {
          if (this.marker === 'ok') this.timerCalls++;
          return { state: 'idle' as const };
        }
        shouldInterceptWheel() {
          if (this.marker === 'ok') this.wheelCalls++;
          return 'intercept' as const;
        }
        onCancel() {}
        reset() {}
      }
      const inner = new ClassRecognizer();
      const clock = createManualClock(0);
      const s = new GestureSession({ clock, gestures: withPalmGuard(inner) });
      expect(
        s.shouldInterceptWheel({
          kind: 'indirect',
          modality: 'scroll',
          phase: 'start',
          x: 0,
          y: 0,
          deltaX: 10,
          deltaY: 0,
          isMomentum: false,
          isDiscrete: false,
          modifiers: 0,
          timeStamp: 0,
          isTrusted: true,
        }),
      ).toBe('intercept');
      expect(inner.wheelCalls).toBe(1);
      s.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
      clock.advance(20);
      expect(inner.timerCalls).toBe(1);
      s.dispose();
    });

    it('allows consecutive pen strokes while a palm is resting and starts pen stroke immediately when preempting an active palm pan', () => {
      // 1. Resting palm + 3 consecutive pen strokes: all 3 must start and end
      const events1: string[] = [];
      const s1 = new GestureSession({
        gestures: withPalmGuard(
          pan({
            slopPx: 4,
            onStart: (p) => events1.push(`start:${p.deviceKind}`),
            onEnd: (p) => events1.push(`end:${p.deviceKind}`),
          }),
          { maxTouchDiameterPx: 90 },
        ),
      });
      const palm = pt(200, 200, 0, 1, { width: 120, height: 120 });
      s1.dispatch(df('down', 0, [palm]));

      for (let i = 0; i < 3; i++) {
        const t = 100 + i * 100;
        const penDown = pt(10, 10, t, 10 + i, { deviceKind: 'pen', isPrimary: false });
        const penMove = pt(40, 10, t + 16, 10 + i, { deviceKind: 'pen', isPrimary: false });
        const penUp = pt(40, 10, t + 32, 10 + i, { deviceKind: 'pen', isPrimary: false, buttons: 0 });
        s1.dispatch(df('down', t, [palm, penDown], [penDown]));
        s1.dispatch(df('move', t + 16, [palm, penMove], [penMove]));
        s1.dispatch(df('up', t + 32, [palm], [penUp]));
      }
      expect(events1).toEqual([
        'start:pen', 'end:pen',
        'start:pen', 'end:pen',
        'start:pen', 'end:pen',
      ]);
      s1.dispose();

      // 2. Normal-sized finger is already panning when pen lands -> finger pan cancels AND pen stroke starts without re-down
      const events2: string[] = [];
      const s2 = new GestureSession({
        gestures: withPalmGuard(
          pan({
            slopPx: 4,
            onStart: (p) => events2.push(`start:${p.deviceKind}`),
            onCancel: (p) => events2.push(`cancel:${p.reason}`),
            onEnd: (p) => events2.push(`end:${p.deviceKind}`),
          }),
        ),
      });
      const f1 = pt(0, 0, 0, 1, { width: 20, height: 20 });
      const f1m = pt(30, 0, 16, 1, { width: 20, height: 20 });
      s2.dispatch(df('down', 0, [f1]));
      s2.dispatch(df('move', 16, [f1m]));
      expect(events2).toEqual(['start:touch']);

      const pen2Down = pt(50, 50, 32, 2, { deviceKind: 'pen', isPrimary: false });
      const pen2Move = pt(80, 50, 48, 2, { deviceKind: 'pen', isPrimary: false });
      const pen2Up = pt(80, 50, 64, 2, { deviceKind: 'pen', isPrimary: false, buttons: 0 });
      s2.dispatch(df('down', 32, [f1m, pen2Down], [pen2Down]));
      s2.dispatch(df('move', 48, [f1m, pen2Move], [pen2Move]));
      s2.dispatch(df('up', 64, [f1m], [pen2Up]));
      expect(events2).toEqual(['start:touch', 'cancel:platform-cancel', 'start:pen', 'end:pen']);
      s2.dispose();

      // 3. Multi-leaf exclusive(pan, tap) and exclusive(tap, pan): pen landing during touch pan must revive tap sibling
      for (const order of ['pan-first', 'tap-first'] as const) {
        const log: string[] = [];
        const p = pan({ slopPx: 4, onStart: () => log.push('pan:start'), onCancel: () => log.push('pan:cancel') });
        const t = tap({ onRecognize: () => log.push('tap:ok') });
        const s3 = new GestureSession({
          gestures: withPalmGuard(order === 'pan-first' ? exclusive(p, t) : exclusive(t, p)),
        });
        const tf1 = pt(0, 0, 0, 1, { width: 20, height: 20 });
        const tf1m = pt(30, 0, 16, 1, { width: 20, height: 20 });
        const penD = pt(100, 100, 32, 2, { deviceKind: 'pen', isPrimary: false });
        const penU = pt(100, 100, 48, 2, { deviceKind: 'pen', isPrimary: false, buttons: 0 });
        s3.dispatch(df('down', 0, [tf1]));
        s3.dispatch(df('move', 16, [tf1m]));
        s3.dispatch(df('down', 32, [tf1m, penD], [penD]));
        s3.dispatch(df('up', 48, [tf1m], [penU]));
        expect(log).toEqual(['pan:start', 'pan:cancel', 'tap:ok']);
        s3.dispose();
      }

      // 4. Resting palm + all slots 'possible' (race(exclusive(tap2, tap1), quickScale)): stroke 2 must still bump strokeEpoch
      const histLog: string[] = [];
      const s4 = new GestureSession({
        gestures: withPalmGuard(
          race(
            exclusive(
              tap({ id: 't2', taps: 2, slopPx: 20, onRecognize: () => histLog.push('double') }),
              tap({ id: 't1', taps: 1, slopPx: 20, onRecognize: () => histLog.push('single') }),
            ),
            quickScale({ id: 'qs', onStart: () => histLog.push('qs:start') }),
          ),
          { maxTouchDiameterPx: 90 },
        ),
      });
      const palm4 = pt(10, 10, 0, 1, { width: 120, height: 120 });
      const p1d = pt(200, 200, 10, 2, { deviceKind: 'pen', isPrimary: false });
      const p1u = pt(200, 200, 20, 2, { deviceKind: 'pen', isPrimary: false, buttons: 0 });
      const p2d = pt(200, 200, 80, 3, { deviceKind: 'pen', isPrimary: false });
      const p2m = pt(200, 215, 96, 3, { deviceKind: 'pen', isPrimary: false });
      s4.dispatch(df('down', 0, [palm4]));
      s4.dispatch(df('down', 10, [palm4, p1d], [p1d]));
      s4.dispatch(df('up', 20, [palm4], [p1u]));
      s4.dispatch(df('down', 80, [palm4, p2d], [p2d]));
      s4.dispatch(df('move', 96, [palm4, p2m], [p2m]));
      expect(histLog).toEqual(['single', 'qs:start']);
      s4.dispose();
    });
  });
});
