import { describe, expect, it } from 'vitest';
import {
  asContactEpoch,
  exclusive,
  GestureSession,
  race,
  type DirectContact,
  type DirectContactFrame,
  type SemanticActionFrame,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import { hold, pan, quickScale, tap, type HoldPayload, type TapPayload } from '../src/index.js';
import { makeContact, makeDirectFrame } from './helpers.js';

const contact = (x: number, y: number, t: number, overrides: Partial<DirectContact> = {}): DirectContact =>
  makeContact(x, y, t, overrides.epoch ?? 1, { pointerId: overrides.pointerId ?? 1, isPrimary: overrides.isPrimary ?? true, ...overrides });

function frame(
  phase: DirectContactFrame['phase'],
  t: number,
  x: number,
  y: number,
  overrides: Partial<DirectContact> = {},
): DirectContactFrame {
  const c = contact(x, y, t, { ...overrides, buttons: phase === 'up' || phase === 'cancel' ? 0 : 1 });
  return makeDirectFrame(phase, t, phase === 'up' || phase === 'cancel' ? [] : [c], [c], { isTrusted: c.isTrusted });
}

describe('tap recognizer', () => {
  it('recognizes single tap, double tap, and exclusive(doubleTap, singleTap) cleanly', () => {
    const clock = createManualClock(0);
    const recognized: string[] = [];

    const session = new GestureSession({
      clock,
      gestures: exclusive(
        tap({ id: 'dbl', taps: 2, onRecognize: (p: TapPayload) => recognized.push(`dbl:${p.taps}`) }),
        tap({ id: 'sgl', taps: 1, onRecognize: (p: TapPayload) => recognized.push(`sgl:${p.taps}`) }),
      ),
    });

    // Single tap: waits 300ms ITI for doubleTap to fail, then flushes singleTap
    session.dispatch(frame('down', 0, 50, 50));
    session.dispatch(frame('up', 60, 52, 51));
    expect(recognized).toEqual([]);
    clock.advance(300);
    expect(recognized).toEqual(['sgl:1']);

    // Double tap (touch ITI = 100ms >= 40ms): doubleTap wins, singleTap is discarded
    recognized.length = 0;
    clock.set(1000);
    session.dispatch(frame('down', 1000, 50, 50));
    session.dispatch(frame('up', 1050, 50, 50));
    session.dispatch(frame('down', 1150, 55, 55));
    session.dispatch(frame('up', 1200, 55, 55));
    expect(recognized).toEqual(['dbl:2']);
    clock.advance(400);
    expect(recognized).toEqual(['dbl:2']);
  });

  it('enforces 40ms minIntervalMs on touch bounce but 0ms on rapid mouse/pen double-click', () => {
    const clock = createManualClock(0);
    const touchHits: number[] = [];
    const sTouch = new GestureSession({
      clock,
      gestures: tap({ taps: 2, onRecognize: (p) => touchHits.push(p.taps) }),
    });
    // Touch bounce only 15ms after lift -> rejected
    sTouch.dispatch(frame('down', 0, 10, 10, { deviceKind: 'touch' }));
    sTouch.dispatch(frame('up', 40, 10, 10, { deviceKind: 'touch' }));
    sTouch.dispatch(frame('down', 55, 10, 10, { deviceKind: 'touch' }));
    sTouch.dispatch(frame('up', 80, 10, 10, { deviceKind: 'touch' }));
    expect(touchHits).toEqual([]);

    // Rapid mouse double-click only 15ms apart -> succeeds (minIntervalMs = 0 for mouse)
    const mouseHits: number[] = [];
    const sMouse = new GestureSession({
      clock,
      gestures: tap({ taps: 2, onRecognize: (p) => mouseHits.push(p.taps) }),
    });
    sMouse.dispatch(frame('down', 0, 10, 10, { deviceKind: 'mouse' }));
    sMouse.dispatch(frame('up', 20, 10, 10, { deviceKind: 'mouse' }));
    sMouse.dispatch(frame('down', 35, 10, 10, { deviceKind: 'mouse' }));
    sMouse.dispatch(frame('up', 55, 10, 10, { deviceKind: 'mouse' }));
    expect(mouseHits).toEqual([2]);
  });

  it('aborts tap on WCAG 2.2 SC 2.5.2 pointer-up outside bounds or excessive slop/duration', () => {
    const clock = createManualClock(0);
    const hits: TapPayload[] = [];
    const session = new GestureSession({
      clock,
      gestures: tap({
        bounds: { minX: 0, minY: 0, maxX: 100, maxY: 40 },
        slopPx: 200,
        onRecognize: (p) => hits.push(p),
      }),
    });

    // Pointer down inside, up outside bounds -> SC 2.5.2 abort
    session.dispatch(frame('down', 0, 50, 20));
    session.dispatch(frame('up', 50, 150, 20));
    expect(hits).toEqual([]);

    // Pointer down & up inside bounds -> fires
    session.dispatch(frame('down', 100, 50, 20));
    session.dispatch(frame('up', 140, 60, 20));
    expect(hits).toHaveLength(1);
  });

  it('recognizes SemanticActionFrame tap from WCAG assistive tech / keyboard', () => {
    const hits: TapPayload[] = [];
    const session = new GestureSession({
      gestures: tap({ onRecognize: (p) => hits.push(p) }),
    });
    const sem: SemanticActionFrame = { kind: 'semantic', action: 'tap', timeStamp: 123, isTrusted: true };
    session.dispatch(sem);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.deviceKind).toBe('semantic');
  });
});

describe('hold recognizer (two-stage highlight + hold)', () => {
  it('fires stage-1 highlight at 100ms without claiming, then begins hold at 400ms and ends on up', () => {
    const clock = createManualClock(0);
    const log: string[] = [];
    const captures: number[] = [];

    const rec = hold({
      highlightDelayMs: 100,
      delayMs: 400,
      onHighlight: (p: HoldPayload) => log.push(`highlight:${p.stage}`),
      onStart: (p: HoldPayload) => log.push(`start:${p.stage}`),
      onEnd: (p: HoldPayload) => log.push(`end:${p.durationMs}`),
    });
    expect(rec.policy.suppressTouchContextMenu).toBe(true);
    expect(rec.policy.suppressCallout).toBe(true);

    const session = new GestureSession({
      clock,
      gestures: rec,
      onRequestCapture: (ep) => captures.push(ep as number),
    });

    session.dispatch(frame('down', 0, 30, 40));
    clock.advance(100);
    expect(log).toEqual(['highlight:highlight']);
    expect(session.isActive).toBe(false); // highlight does NOT claim arbitration yet!

    clock.advance(300);
    expect(log).toEqual(['highlight:highlight', 'start:held']);
    expect(session.isActive).toBe(true);
    expect(captures).toEqual([1]);

    clock.set(650);
    session.dispatch(frame('up', 650, 30, 40));
    expect(log).toEqual(['highlight:highlight', 'start:held', 'end:650']);
  });

  it('fails hold cleanly when finger moves past slop before delayMs', () => {
    const clock = createManualClock(0);
    const log: string[] = [];
    const session = new GestureSession({
      clock,
      gestures: hold({
        delayMs: 400,
        slopPx: 10,
        onStart: () => log.push('start'),
      }),
    });
    session.dispatch(frame('down', 0, 0, 0));
    session.dispatch(frame('move', 50, 25, 0));
    clock.advance(500);
    expect(log).toEqual([]);
  });

  it('invokes onCancel when a highlighted hold aborts via cancel (scroll), slop move, early lift, extra pointer, or arbitration — without double-firing or firing when unhighlighted', () => {
    const run = (action: (session: GestureSession, clock: ReturnType<typeof createManualClock>) => void, withHighlight = true) => {
      const clock = createManualClock(0);
      const log: string[] = [];
      const h = hold({
        highlightDelayMs: 100,
        delayMs: 400,
        slopPx: 10,
        ...(withHighlight ? { onHighlight: () => log.push('highlight') } : {}),
        onStart: () => log.push('start'),
        onEnd: () => log.push('end'),
        onCancel: (c) => log.push(`cancel:${c.reason}`),
      });
      const session = new GestureSession({ clock, gestures: h });
      action(session, clock);
      session.dispose();
      return log;
    };

    // 1. Scroll / platform cancel during highlight
    expect(
      run((s, clock) => {
        s.dispatch(frame('down', 0, 50, 50));
        clock.advance(150);
        s.dispatch(frame('cancel', 150, 50, 75));
        clock.advance(400);
      }),
    ).toEqual(['highlight', 'cancel:platform-cancel']);

    // 2. Movement beyond slopPx during highlight
    expect(
      run((s, clock) => {
        s.dispatch(frame('down', 0, 50, 50));
        clock.advance(150);
        s.dispatch(frame('move', 150, 50, 80));
        clock.advance(400);
      }),
    ).toEqual(['highlight', 'cancel:platform-cancel']);

    // 3. Early lift (up) during highlight
    expect(
      run((s, clock) => {
        s.dispatch(frame('down', 0, 50, 50));
        clock.advance(150);
        s.dispatch(frame('up', 150, 50, 50));
      }),
    ).toEqual(['highlight', 'cancel:platform-cancel']);

    // 4. Extra finger lands during highlight
    expect(
      run((s, clock) => {
        const c1 = contact(50, 50, 0, { epoch: asContactEpoch(1), pointerId: 1 });
        s.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, changed: [c1], active: [c1], coalesced: [c1], predicted: [], isTrusted: true, modifiers: 0 });
        clock.advance(150);
        const c2 = contact(90, 90, 150, { epoch: asContactEpoch(2), pointerId: 2, isPrimary: false });
        s.dispatch({ kind: 'direct', phase: 'down', timeStamp: 150, changed: [c2], active: [c1, c2], coalesced: [c2], predicted: [], isTrusted: true, modifiers: 0 });
      }),
    ).toEqual(['highlight', 'cancel:platform-cancel']);

    // 5. External session.cancelAll() during highlight
    expect(
      run((s, clock) => {
        s.dispatch(frame('down', 0, 50, 50));
        clock.advance(150);
        s.cancelAll('window-blur');
      }),
    ).toEqual(['highlight', 'cancel:window-blur']);

    // 6. Race sibling wins during highlight -> receives arbitration-denied once
    {
      const clock = createManualClock(0);
      const log: string[] = [];
      const session = new GestureSession({
        clock,
        gestures: race(
          pan({ axis: 'both', slopPx: 8, onStart: () => log.push('pan:start') }),
          hold({
            highlightDelayMs: 100,
            delayMs: 400,
            slopPx: 10,
            onHighlight: () => log.push('hold:highlight'),
            onStart: () => log.push('hold:start'),
            onCancel: (c) => log.push(`hold:cancel:${c.reason}`),
          }),
        ),
      });
      session.dispatch(frame('down', 0, 50, 50));
      clock.advance(150);
      session.dispatch(frame('move', 150, 50, 62));
      expect(log).toEqual(['hold:highlight', 'hold:cancel:arbitration-denied', 'pan:start']);
      session.dispose();
    }

    // 7. Quick tap/scroll before highlightDelayMs does not spuriously fire onCancel
    expect(
      run((s, clock) => {
        s.dispatch(frame('down', 0, 50, 50));
        clock.advance(40);
        s.dispatch(frame('cancel', 40, 50, 75));
      }),
    ).toEqual([]);

    // 8. Without onHighlight configured, aborting between 100ms and 400ms does not spuriously fire onCancel
    expect(
      run((s, clock) => {
        s.dispatch(frame('down', 0, 50, 50));
        clock.advance(150);
        s.dispatch(frame('up', 150, 50, 50));
      }, false),
    ).toEqual([]);

    // 9. Once promoted to held (began), cancelling fires onCancel EXACTLY ONCE (never double-fired)
    expect(
      run((s, clock) => {
        s.dispatch(frame('down', 0, 50, 50));
        clock.advance(400);
        s.dispatch(frame('cancel', 400, 50, 75));
      }),
    ).toEqual(['highlight', 'start', 'cancel:platform-cancel']);
  });

  it('ignores 4ms touch bounce during double-tap ITI without emitting extra single taps', () => {
    const clock = createManualClock(0);
    const recognized: string[] = [];
    const s = new GestureSession({
      clock,
      gestures: exclusive(
        tap({ taps: 2, onRecognize: () => recognized.push('double') }),
        tap({ taps: 1, onRecognize: () => recognized.push('single') }),
      ),
    });

    // Tap 1: t=0..20
    s.dispatch(frame('down', 0, 50, 50, { epoch: asContactEpoch(1) }));
    clock.set(20);
    s.dispatch(frame('up', 20, 50, 50, { epoch: asContactEpoch(1), buttons: 0 }));

    // 4ms capacitive bounce: t=24..28 -> ignored, first tap stays armed
    clock.set(24);
    s.dispatch(frame('down', 24, 50, 50, { epoch: asContactEpoch(2) }));
    clock.set(28);
    s.dispatch(frame('up', 28, 50, 50, { epoch: asContactEpoch(2), buttons: 0 }));

    // Real Tap 2: t=120..140 -> recognizes double-tap only
    clock.set(120);
    s.dispatch(frame('down', 120, 50, 50, { epoch: asContactEpoch(3) }));
    clock.set(140);
    s.dispatch(frame('up', 140, 50, 50, { epoch: asContactEpoch(3), buttons: 0 }));

    clock.advance(500);
    expect(recognized).toEqual(['double']);
    s.dispose();

    // Far-away fast tap (<40ms, 500px away) must NOT be ignored as bounce and must NOT let a 3rd tap complete double-tap
    const farHits: string[] = [];
    const sFar = new GestureSession({
      gestures: tap({ taps: 2, onRecognize: () => farHits.push('double') }),
    });
    sFar.dispatch(frame('down', 0, 50, 50, { epoch: asContactEpoch(1) }));
    sFar.dispatch(frame('up', 20, 50, 50, { epoch: asContactEpoch(1), buttons: 0 }));
    sFar.dispatch(frame('down', 30, 550, 550, { epoch: asContactEpoch(2) }));
    sFar.dispatch(frame('up', 50, 550, 550, { epoch: asContactEpoch(2), buttons: 0 }));
    sFar.dispatch(frame('down', 120, 50, 50, { epoch: asContactEpoch(3) }));
    sFar.dispatch(frame('up', 140, 50, 50, { epoch: asContactEpoch(3), buttons: 0 }));
    expect(farHits).toEqual([]);
    sFar.dispose();

    // Fast tap-then-drag (<40ms, dragging 150px) must fail pending double-tap instead of staying armed
    const dragHits: string[] = [];
    const sDrag = new GestureSession({
      gestures: tap({ taps: 2, onRecognize: () => dragHits.push('double') }),
    });
    sDrag.dispatch(frame('down', 0, 50, 50, { epoch: asContactEpoch(1) }));
    sDrag.dispatch(frame('up', 20, 50, 50, { epoch: asContactEpoch(1), buttons: 0 }));
    sDrag.dispatch(frame('down', 30, 50, 50, { epoch: asContactEpoch(2) }));
    sDrag.dispatch(frame('move', 50, 200, 50, { epoch: asContactEpoch(2) }));
    sDrag.dispatch(frame('up', 70, 200, 50, { epoch: asContactEpoch(2), buttons: 0 }));
    sDrag.dispatch(frame('down', 140, 50, 50, { epoch: asContactEpoch(3) }));
    sDrag.dispatch(frame('up', 160, 50, 50, { epoch: asContactEpoch(3), buttons: 0 }));
    expect(dragHits).toEqual([]);
    sDrag.dispose();

    // Untrusted bounce must not taint isTrusted of the genuine double-tap
    let doubleTrusted: boolean | undefined;
    const sTrust = new GestureSession({
      gestures: tap({ taps: 2, onRecognize: (p) => { doubleTrusted = p.isTrusted; } }),
    });
    sTrust.dispatch(frame('down', 0, 50, 50, { epoch: asContactEpoch(1) }));
    sTrust.dispatch(frame('up', 20, 50, 50, { epoch: asContactEpoch(1), buttons: 0 }));
    const untrustedBounceDown = { ...frame('down', 24, 50, 50, { epoch: asContactEpoch(2), isTrusted: false }), isTrusted: false };
    const untrustedBounceUp = { ...frame('up', 28, 50, 50, { epoch: asContactEpoch(2), buttons: 0, isTrusted: false }), isTrusted: false };
    sTrust.dispatch(untrustedBounceDown);
    sTrust.dispatch(untrustedBounceUp);
    sTrust.dispatch(frame('down', 120, 50, 50, { epoch: asContactEpoch(3) }));
    sTrust.dispatch(frame('up', 140, 50, 50, { epoch: asContactEpoch(3), buttons: 0 }));
    expect(doubleTrusted).toBe(true);
    sTrust.dispose();
  });

  it('honors Infinity timeouts in tap, quickScale, and hold', () => {
    // 1. double tap with maxIntervalMs: Infinity
    const tapClock = createManualClock(0);
    const tapHits: number[] = [];
    const sTap = new GestureSession({
      clock: tapClock,
      gestures: tap({ taps: 2, maxIntervalMs: Infinity, onRecognize: (p) => tapHits.push(p.taps) }),
    });
    sTap.dispatch(frame('down', 0, 10, 10, { epoch: asContactEpoch(1) }));
    tapClock.set(20);
    sTap.dispatch(frame('up', 20, 10, 10, { epoch: asContactEpoch(1), buttons: 0 }));
    tapClock.advance(10_000);
    sTap.dispatch(frame('down', 10_020, 10, 10, { epoch: asContactEpoch(2) }));
    tapClock.set(10_040);
    sTap.dispatch(frame('up', 10_040, 10, 10, { epoch: asContactEpoch(2), buttons: 0 }));
    expect(tapHits).toEqual([2]);
    sTap.dispose();

    // 2. quickScale with maxIntervalMs: Infinity
    const qsClock = createManualClock(0);
    let qsStarted = false;
    const sQs = new GestureSession({
      clock: qsClock,
      gestures: quickScale({ maxIntervalMs: Infinity, onStart: () => { qsStarted = true; } }),
    });
    sQs.dispatch(frame('down', 0, 50, 50, { epoch: asContactEpoch(1) }));
    qsClock.set(20);
    sQs.dispatch(frame('up', 20, 50, 50, { epoch: asContactEpoch(1), buttons: 0 }));
    qsClock.advance(10_000);
    sQs.dispatch(frame('down', 10_020, 50, 50, { epoch: asContactEpoch(2) }));
    qsClock.set(10_040);
    sQs.dispatch(frame('move', 10_040, 50, 90, { epoch: asContactEpoch(2) }));
    expect(qsStarted).toBe(true);
    sQs.dispose();

    // 3. hold with delayMs: Infinity never fires highlight or hold
    const hClock = createManualClock(0);
    const holdEvents: string[] = [];
    const sHold = new GestureSession({
      clock: hClock,
      gestures: hold({
        delayMs: Infinity,
        highlightDelayMs: 100,
        onHighlight: () => holdEvents.push('highlight'),
        onStart: () => holdEvents.push('start'),
      }),
    });
    sHold.dispatch(frame('down', 0, 50, 50, { epoch: asContactEpoch(1) }));
    hClock.advance(10_000);
    expect(holdEvents).toEqual([]);
    sHold.dispose();
  });
});
