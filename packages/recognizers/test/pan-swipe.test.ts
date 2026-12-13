import { describe, expect, it } from 'vitest';
import {
  asContactEpoch,
  GestureSession,
  sequence,
  type DirectContact,
  type DirectContactFrame,
  type IndirectScrollFrame,
  type SemanticActionFrame,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import { hold, pan, swipe, type PanPayload, type SwipePayload } from '../src/index.js';

function c(x: number, y: number, t: number, epoch = 1, kind: DirectContact['deviceKind'] = 'touch'): DirectContact {
  return {
    epoch: asContactEpoch(epoch),
    pointerId: epoch,
    deviceKind: kind,
    isPrimary: epoch === 1,
    x,
    y,
    width: 10,
    height: 10,
    pressure: 0.5,
    hasPressure: false,
    altitudeAngle: Math.PI / 2,
    azimuthAngle: 0,
    tiltX: 0,
    tiltY: 0,
    twist: 0,
    tangentialPressure: 0,
    button: 0,
    buttons: 1,
    isEraser: false,
    timeStamp: t,
    isTrusted: true,
  };
}

function df(phase: DirectContactFrame['phase'], t: number, contacts: DirectContact[]): DirectContactFrame {
  const isEnd = phase === 'up' || phase === 'cancel';
  return {
    kind: 'direct',
    phase,
    timeStamp: t,
    changed: contacts,
    active: isEnd ? [] : contacts,
    coalesced: contacts,
    predicted: [],
    isTrusted: true,
    modifiers: 0,
  };
}

describe('pan recognizer (Task 6)', () => {
  it('enforces strict pan-y default policy for horizontal pan and opt-in preservePinchZoom', () => {
    const strict = pan({ axis: 'x' });
    expect(strict.policy.claimPanX).toBe(true);
    expect(strict.policy.claimPanY).toBe(false);
    expect(strict.policy.preservePinchZoom).toBe(false);

    const wcag = pan({ axis: 'x', preservePinchZoom: true });
    expect(wcag.policy.preservePinchZoom).toBe(true);
  });

  it('applies smoothstep slop catch-up with zero threshold snap and 1:1 tracking after catch-up', () => {
    const moves: PanPayload[] = [];
    const session = new GestureSession({
      gestures: pan({ axis: 'x', slopPx: 10, catchUpDistancePx: 30, onStart: (p) => moves.push(p), onMove: (p) => moves.push(p) }),
    });

    session.dispatch(df('down', 0, [c(0, 0, 0)]));
    session.dispatch(df('move', 10, [c(8, 0, 10)])); // under 10px slop
    expect(moves).toHaveLength(0);

    // Exactly at slop (10px): smoothstep u=0 -> starts at 0px totalX (zero snap jump!)
    session.dispatch(df('move', 20, [c(10, 0, 20)]));
    expect(moves).toHaveLength(1);
    expect(moves[0]?.totalX).toBeCloseTo(0, 5);

    // Halfway through catch-up (25px -> u=0.5, k=0.5): totalX = 25 - 10*(1-0.5) = 20
    session.dispatch(df('move', 30, [c(25, 0, 30)]));
    expect(moves[1]?.totalX).toBeCloseTo(20, 5);

    // Past slop + catch-up (50px -> u=1, k=1): exact 1:1 finger tracking (totalX = 50)!
    session.dispatch(df('move', 40, [c(50, 0, 40)]));
    expect(moves[2]?.totalX).toBeCloseTo(50, 5);
  });

  it('supports sticky-rail axis lock with optional breakout and RTL/vertical-rl logical deltas', () => {
    const moves: PanPayload[] = [];
    const session = new GestureSession({
      metrics: { writingMode: 'horizontal-tb', direction: 'rtl' },
      gestures: pan({
        axis: 'lock',
        slopPx: 10,
        catchUpDistancePx: 0,
        breakoutDistancePx: 30,
        onStart: (p) => moves.push(p),
        onMove: (p) => moves.push(p),
      }),
    });

    session.dispatch(df('down', 0, [c(0, 0, 0)]));
    session.dispatch(df('move', 16, [c(20, 3, 16)])); // locks to X
    expect(moves[0]?.lockedAxis).toBe('x');
    expect(moves[0]?.deltaY).toBe(0);
    // RTL logical inlineHandle flips +X into negative inlineHandle
    expect(moves[0]?.logical.inlineHandle).toBeLessThan(0);

    // Stay within breakout -> Y remains 0
    session.dispatch(df('move', 32, [c(35, 12, 32)]));
    expect(moves[1]?.lockedAxis).toBe('x');
    expect(moves[1]?.deltaY).toBe(0);

    // Cross breakoutDistancePx (30px orthogonal) -> unlocks to both!
    session.dispatch(df('move', 48, [c(40, 45, 48)]));
    expect(moves[2]?.lockedAxis).toBe('both');
    expect(moves[2]?.deltaY).not.toBe(0);
  });

  it('evaluates Tick-#1 wheel interception, boundary yield, semantic nudge, and sequence(hold, pan)', () => {
    const clock = createManualClock(0);
    let yielded: [number, number] | undefined;
    const moves: PanPayload[] = [];
    const cancels: string[] = [];

    const p = pan({
      axis: 'x',
      canConsume: (dx) => (dx > 0 ? { consumedX: 0, consumedY: 0 } : { consumedX: dx, consumedY: 0 }),
      onMove: (ev) => moves.push(ev),
      onCancel: (ev) => cancels.push(ev.reason),
    });

    const session = new GestureSession({
      clock,
      gestures: p,
      onYieldBoundary: (dx, dy) => {
        yielded = [dx, dy];
        return true;
      },
    });

    const hWheel: IndirectScrollFrame = {
      kind: 'indirect',
      modality: 'scroll',
      phase: 'start',
      timeStamp: 10,
      x: 10,
      y: 10,
      deltaX: -20,
      deltaY: 2,
      isMomentum: false,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    };
    const vWheel: IndirectScrollFrame = { ...hWheel, deltaX: 2, deltaY: 30 };
    expect(session.shouldInterceptWheel(hWheel)).toBe('intercept');
    expect(session.shouldInterceptWheel(vWheel)).toBe('passthrough');

    // Semantic nudge bypasses slop
    const nudge: SemanticActionFrame = { kind: 'semantic', action: 'nudge', deltaX: -24, deltaY: 0, timeStamp: 20, isTrusted: true };
    session.dispatch(nudge);
    expect(moves.at(-1)?.modality).toBe('semantic');
    expect(moves.at(-1)?.deltaX).toBe(-24);

    // Boundary yield when dragging right (unconsumed dx > 0)
    session.dispatch(df('down', 100, [c(0, 0, 100)]));
    session.dispatch(df('move', 116, [c(-20, 0, 116)])); // begins dragging left (consumed)
    session.dispatch(df('move', 132, [c(10, 0, 132)])); // reverses right -> unconsumed -> yields!
    expect(yielded).toBeDefined();
    expect(cancels).toContain('yielded');

    // sequence(hold, pan) hands off seamlessly mid-contact
    const seqEvents: string[] = [];
    const seqSession = new GestureSession({
      clock,
      gestures: sequence(
        hold({ delayMs: 400, onStart: () => seqEvents.push('hold') }),
        pan({ axis: 'both', onStart: () => seqEvents.push('pan-start'), onMove: () => seqEvents.push('pan-move') }),
      ),
    });
    clock.set(0);
    seqSession.dispatch(df('down', 0, [c(50, 50, 0)]));
    clock.advance(400);
    seqSession.dispatch(df('move', 416, [c(54, 50, 416)]));
    expect(seqEvents).toEqual(['hold', 'pan-start']);
  });
});

describe('swipe recognizer (Task 6: T26, T31, T32)', () => {
  it('recognizes fast directional swipe passing all 4 gates', () => {
    const swipes: SwipePayload[] = [];
    const session = new GestureSession({
      gestures: swipe({ onRecognize: (p) => swipes.push(p) }),
    });

    session.dispatch(df('down', 0, [c(0, 0, 0)]));
    session.dispatch(df('move', 16, [c(30, 2, 16)]));
    session.dispatch(df('move', 32, [c(70, 4, 32)]));
    session.dispatch(df('move', 48, [c(120, 5, 48)]));
    session.dispatch(df('up', 56, [c(135, 5, 56)]));

    expect(swipes).toHaveLength(1);
    expect(swipes[0]?.direction).toBe('right');
    expect(swipes[0]?.speed).toBeGreaterThan(300);
  });

  it('T26: aborts swipe on velocity-displacement reversal (swipe right then flick back left)', () => {
    const swipes: SwipePayload[] = [];
    const session = new GestureSession({
      gestures: swipe({ onRecognize: (p) => swipes.push(p) }),
    });

    session.dispatch(df('down', 0, [c(0, 0, 0)]));
    session.dispatch(df('move', 20, [c(60, 0, 20)]));
    session.dispatch(df('move', 40, [c(130, 0, 40)]));
    session.dispatch(df('move', 56, [c(105, 0, 56)]));
    session.dispatch(df('move', 72, [c(75, 0, 72)])); // net displacement still +75 right, but velocity is left!
    session.dispatch(df('up', 80, [c(60, 0, 80)]));

    expect(swipes).toEqual([]);
  });

  it('rejects slow drags and expired durations cleanly', () => {
    const swipes: SwipePayload[] = [];
    const session = new GestureSession({
      gestures: swipe({ maxDurationMs: 300, minVelocityPxPerSec: 300, onRecognize: (p) => swipes.push(p) }),
    });

    session.dispatch(df('down', 0, [c(0, 0, 0)]));
    session.dispatch(df('move', 200, [c(40, 0, 200)]));
    session.dispatch(df('up', 400, [c(80, 0, 400)]));
    expect(swipes).toEqual([]);
  });

  it('consumes coalesced pointermove samples across >40ms vsync stalls and discards lift-off peel on up (T31)', () => {
    const swipes: SwipePayload[] = [];
    const session = new GestureSession({
      gestures: swipe({ directions: ['left', 'right'], onRecognize: (p) => swipes.push(p) }),
    });

    // Blink coalesces 4 high-rate touch moves (12ms apart) into a single pointermove at t=48ms (>40ms assumeStoppedMs)
    session.dispatch(df('down', 0, [c(160, 160, 0)]));
    const finalMove = c(60, 162, 48);
    const coalesced = [c(135, 160, 12), c(110, 161, 24), c(85, 161, 36), finalMove];
    session.dispatch({
      kind: 'direct',
      phase: 'move',
      timeStamp: 48,
      changed: [finalMove],
      active: [finalMove],
      coalesced,
      predicted: [],
      isTrusted: true,
      modifiers: 0,
    });
    // pointerup arrives at identical coords (or slight +6px capacitive peel) 4ms later
    session.dispatch(df('up', 52, [c(66, 162, 52)]));

    expect(swipes).toHaveLength(1);
    expect(swipes[0]?.direction).toBe('left');
    expect(swipes[0]?.speed).toBeGreaterThan(1000);
  });
});
