import { describe, expect, it } from 'vitest';
import {
  GestureSession,
  sequence,
  simultaneous,
  type DirectContact,
  type DirectContactFrame,
  type IndirectScrollFrame,
  type SemanticActionFrame,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import { hold, pan, swipe, type PanPayload, type SwipePayload } from '../src/index.js';
import { makeContact, makeDirectFrame } from './helpers.js';

const c = (x: number, y: number, t: number, epoch = 1, deviceKind: DirectContact['deviceKind'] = 'touch'): DirectContact =>
  makeContact(x, y, t, epoch, { deviceKind });

const df = (phase: DirectContactFrame['phase'], t: number, contacts: DirectContact[]): DirectContactFrame =>
  makeDirectFrame(phase, t, phase === 'up' || phase === 'cancel' ? [] : contacts, contacts);

describe('pan recognizer', () => {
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
      gestures: pan({ axis: 'x', slopPx: 10, onChange: (p) => moves.push(p) }),
    });

    session.dispatch(df('down', 0, [c(0, 0, 0)]));
    session.dispatch(df('move', 10, [c(8, 0, 10)])); // under 10px slop
    expect(moves).toHaveLength(0);

    // Exactly at slop (10px): smoothstep u=0 -> starts at 0px totalX (zero snap jump)
    session.dispatch(df('move', 20, [c(10, 0, 20)]));
    expect(moves).toHaveLength(1);
    expect(moves[0]?.totalX).toBeCloseTo(0, 5);

    // Halfway through 32px catch-up (26px -> u=0.5, k=0.5): totalX = 26 - 10*(1-0.5) = 21
    session.dispatch(df('move', 30, [c(26, 0, 30)]));
    expect(moves[1]?.totalX).toBeCloseTo(21, 5);

    // Past slop + catch-up (50px -> u=1, k=1): exact 1:1 finger tracking (totalX = 50)
    session.dispatch(df('move', 40, [c(50, 0, 40)]));
    expect(moves[2]?.totalX).toBeCloseTo(50, 5);
  });

  it('supports dominant axis lock and reports RTL direction', () => {
    const moves: PanPayload[] = [];
    const session = new GestureSession({
      metrics: { direction: 'rtl' },
      gestures: pan({
        axis: 'lock',
        slopPx: 10,
        onChange: (p) => moves.push(p),
      }),
    });

    session.dispatch(df('down', 0, [c(0, 0, 0)]));
    session.dispatch(df('move', 16, [c(20, 3, 16)])); // locks to X
    expect(moves[0]?.lockedAxis).toBe('x');
    expect(moves[0]?.deltaY).toBe(0);
    expect(moves[0]?.direction).toBe('rtl');
    expect(moves[0]?.deltaX).toBeGreaterThan(0);

    // Axis remains locked to X even on later orthogonal excursion
    session.dispatch(df('move', 32, [c(35, 45, 32)]));
    expect(moves[1]?.lockedAxis).toBe('x');
    expect(moves[1]?.deltaY).toBe(0);
  });

  it('evaluates Tick-#1 wheel interception, boundary yield, semantic nudge, and sequence(hold, pan)', () => {
    const clock = createManualClock(0);
    let yielded: [number, number] | undefined;
    const moves: PanPayload[] = [];
    const cancels: string[] = [];

    const p = pan({
      axis: 'x',
      canConsume: (dx) => (dx > 0 ? { consumedX: 0, consumedY: 0 } : { consumedX: dx, consumedY: 0 }),
      onChange: (ev) => moves.push(ev),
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
      deltaX: 20,
      deltaY: 2,
      isMomentum: false,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    };
    const vWheel: IndirectScrollFrame = { ...hWheel, deltaX: 2, deltaY: 30 };
    expect(session.shouldInterceptWheel(hWheel)).toBe('intercept');
    expect(session.shouldInterceptWheel({ ...hWheel, deltaX: -20 })).toBe('passthrough');
    expect(session.shouldInterceptWheel(vWheel)).toBe('passthrough');

    // Semantic nudge bypasses slop and carries boundary metadata when present
    const nudge: SemanticActionFrame = { kind: 'semantic', action: 'nudge', deltaX: -24, deltaY: 0, timeStamp: 20, isTrusted: true };
    session.dispatch(nudge);
    expect(moves.at(-1)?.modality).toBe('semantic');
    expect(moves.at(-1)?.deltaX).toBe(-24);

    session.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 0, deltaY: 0, boundary: 'min', timeStamp: 25, isTrusted: true });
    expect(moves.at(-1)?.boundary).toBe('min');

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
        pan({ axis: 'both', onStart: () => seqEvents.push('pan-start'), onChange: () => seqEvents.push('pan-change') }),
      ),
    });
    clock.set(0);
    seqSession.dispatch(df('down', 0, [c(50, 50, 0)]));
    clock.advance(400);
    seqSession.dispatch(df('move', 416, [c(54, 50, 416)]));
    expect(seqEvents).toEqual(['hold', 'pan-start', 'pan-change']);
  });
});

describe('swipe recognizer', () => {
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

  it('aborts swipe on velocity-displacement reversal (swipe right then flick back left)', () => {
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

  it('consumes coalesced pointermove samples across >40ms vsync stalls and discards lift-off peel on up', () => {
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

  it('recognizes swipe at the end of a long or direction-changing pan when requireDisplacementAlignment is false', () => {
    const events: string[] = [];
    const swipes: SwipePayload[] = [];
    const session = new GestureSession({
      gestures: simultaneous(
        pan({
          axis: 'both',
          onStart: () => events.push('pan:start'),
          onEnd: () => events.push('pan:end'),
        }),
        swipe({
          maxDurationMs: Infinity,
          maxAngleDeg: 45,
          requireDisplacementAlignment: false,
          onRecognize: (p) => {
            events.push(`swipe:${p.direction}`);
            swipes.push(p);
          },
        }),
      ),
    });

    // 1. Long pan (> 600ms) moving left first, then whipping right at release (> 300 px/s)
    session.dispatch(df('down', 0, [c(200, 200, 0)]));
    session.dispatch(df('move', 200, [c(140, 200, 200)]));
    session.dispatch(df('move', 450, [c(60, 200, 450)]));
    session.dispatch(df('move', 620, [c(80, 200, 620)]));
    session.dispatch(df('move', 640, [c(115, 200, 640)]));
    session.dispatch(df('move', 660, [c(155, 200, 660)])); // still left of startX=200, but vx >> 300 px/s right
    session.dispatch(df('up', 668, [c(165, 200, 668)]));

    expect(events).toEqual(['pan:start', 'pan:end', 'swipe:right']);
    expect(swipes).toHaveLength(1);
    expect(swipes[0]?.speed).toBeGreaterThan(300);

    // 2. Exact 45-degree diagonal flick passes maxAngleDeg: 45 without float precision failure
    events.length = 0;
    swipes.length = 0;
    session.dispatch(df('down', 1000, [c(100, 100, 1000)]));
    session.dispatch(df('move', 1016, [c(130, 130, 1016)]));
    session.dispatch(df('move', 1032, [c(160, 160, 1032)]));
    session.dispatch(df('up', 1040, [c(170, 170, 1040)]));
    expect(events).toEqual(['pan:start', 'pan:end', 'swipe:right']);

    // 3. Vertical release-velocity flicks (down & up) and steep-cone rejection
    events.length = 0;
    swipes.length = 0;
    session.dispatch(df('down', 1500, [c(100, 100, 1500)]));
    session.dispatch(df('move', 1516, [c(100, 140, 1516)]));
    session.dispatch(df('move', 1532, [c(100, 190, 1532)]));
    session.dispatch(df('up', 1540, [c(100, 200, 1540)]));
    expect(events).toEqual(['pan:start', 'pan:end', 'swipe:down']);

    events.length = 0;
    swipes.length = 0;
    session.dispatch(df('down', 1700, [c(100, 200, 1700)]));
    session.dispatch(df('move', 1716, [c(100, 160, 1716)]));
    session.dispatch(df('move', 1732, [c(100, 110, 1732)]));
    session.dispatch(df('up', 1740, [c(100, 100, 1740)]));
    expect(events).toEqual(['pan:start', 'pan:end', 'swipe:up']);

    // 4. Slow pan below velocity bar ends pan only without swipe
    events.length = 0;
    swipes.length = 0;
    session.dispatch(df('down', 2000, [c(100, 100, 2000)]));
    session.dispatch(df('move', 2300, [c(140, 100, 2300)]));
    session.dispatch(df('move', 2600, [c(180, 100, 2600)]));
    session.dispatch(df('up', 2620, [c(185, 100, 2620)]));
    expect(events).toEqual(['pan:start', 'pan:end']);
    expect(swipes).toHaveLength(0);
  });

  it('activates swipe mid-contact inside sequence(hold, simultaneous(pan, swipe))', () => {
    const clock = createManualClock(0);
    const events: string[] = [];
    const session = new GestureSession({
      clock,
      gestures: sequence(
        hold({ delayMs: 300, onStart: () => events.push('hold:start') }),
        simultaneous(
          pan({ axis: 'both', onStart: () => events.push('pan:start'), onEnd: () => events.push('pan:end') }),
          swipe({
            maxDurationMs: Infinity,
            requireDisplacementAlignment: false,
            onRecognize: (p) => events.push(`swipe:${p.direction}`),
          }),
        ),
      ),
    });

    session.dispatch(df('down', 0, [c(100, 100, 0)]));
    clock.advance(300);
    session.dispatch(df('move', 316, [c(130, 100, 316)]));
    session.dispatch(df('move', 332, [c(175, 100, 332)]));
    session.dispatch(df('move', 348, [c(225, 100, 348)]));
    session.dispatch(df('up', 356, [c(235, 100, 356)]));

    expect(events).toEqual(['hold:start', 'pan:start', 'pan:end', 'swipe:right']);
  });

  it('tolerates brief mouse button release gaps (<=80ms) while rejecting 120ms pauses', () => {
    const swipes: SwipePayload[] = [];
    const session = new GestureSession({
      gestures: swipe({ onRecognize: (p) => swipes.push(p) }),
    });

    // 55ms mouse lift gap after fast drag still recognizes swipe (matching pan assumeStoppedMs: 80)
    session.dispatch(df('down', 0, [c(0, 0, 0, 1, 'mouse')]));
    session.dispatch(df('move', 16, [c(35, 0, 16, 1, 'mouse')]));
    session.dispatch(df('move', 32, [c(80, 0, 32, 1, 'mouse')]));
    session.dispatch(df('up', 87, [c(80, 0, 87, 1, 'mouse')]));
    expect(swipes).toHaveLength(1);
    expect(swipes[0]?.direction).toBe('right');

    // 120ms pause before mouse release still aborts swipe
    swipes.length = 0;
    session.dispatch(df('down', 500, [c(0, 0, 500, 2, 'mouse')]));
    session.dispatch(df('move', 516, [c(35, 0, 516, 2, 'mouse')]));
    session.dispatch(df('move', 532, [c(80, 0, 532, 2, 'mouse')]));
    session.dispatch(df('up', 652, [c(80, 0, 652, 2, 'mouse')]));
    expect(swipes).toHaveLength(0);
  });

  it('supports mode: "fling" preset and full option replacement clearing removed callbacks/options', () => {
    const swipes: SwipePayload[] = [];
    const session = new GestureSession({
      gestures: swipe({ mode: 'fling', onRecognize: (p) => swipes.push(p) }),
    });
    // Long drag left then fast flick right triggers fling without manual maxDurationMs/requireDisplacementAlignment flags
    session.dispatch(df('down', 0, [c(200, 200, 0)]));
    session.dispatch(df('move', 450, [c(60, 200, 450)]));
    session.dispatch(df('move', 466, [c(110, 200, 466)]));
    session.dispatch(df('move', 482, [c(160, 200, 482)]));
    session.dispatch(df('up', 490, [c(175, 200, 490)]));
    expect(swipes).toHaveLength(1);
    expect(swipes[0]?.direction).toBe('right');
    expect(swipes[0]?.pointers).toBe(1);

    // Full option replacement via updateOptions clears removed callbacks & options cleanly
    const oldCb: number[] = [];
    const newCb: number[] = [];
    const panSession = new GestureSession({
      gestures: pan({ slopPx: 50, onStart: () => oldCb.push(1), onChange: () => oldCb.push(2) }),
    });
    // Replace with default slopPx (10 for touch) and only onChange (old onStart must not fire)
    panSession.updateOptions({
      gestures: pan({ onChange: (p) => newCb.push(p.totalX) }),
    });
    panSession.dispatch(df('down', 0, [c(0, 0, 0)]));
    panSession.dispatch(df('move', 16, [c(20, 0, 16)]));
    expect(oldCb).toEqual([]);
    expect(newCb).toHaveLength(1);
  });

  it('shouldInterceptWheel matches onIndirect dominant-axis lock for axis: "lock" with canConsume', () => {
    const p = pan({
      axis: 'lock',
      // Only Y is consumable; X is at boundary (0 consumed)
      canConsume: (_dx, dy) => ({ consumedX: 0, consumedY: dy }),
    });
    const session = new GestureSession({ gestures: [p] });

    // Diagonal wheel whose dominant axis is X (|deltaX|=20 > |deltaY|=8):
    // onIndirect locks to X and gets 0 consumed, so Tick-#1 should passthrough rather than preventDefault+yield
    const res = session.shouldInterceptWheel({
      kind: 'indirect',
      modality: 'scroll',
      phase: 'start',
      timeStamp: 10,
      x: 100,
      y: 100,
      deltaX: 20,
      deltaY: 8,
      isMomentum: false,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    });
    expect(res).toBe('passthrough');

    // Diagonal wheel whose dominant axis is Y (|deltaY|=20 > |deltaX|=8): Y IS consumable -> intercept
    const resY = session.shouldInterceptWheel({
      kind: 'indirect',
      modality: 'scroll',
      phase: 'start',
      timeStamp: 20,
      x: 100,
      y: 100,
      deltaX: 8,
      deltaY: 20,
      isMomentum: false,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    });
    expect(resY).toBe('intercept');
    session.dispose();
  });

  it('includes release x/y on SwipePayload and omits inert suppressSelection from swipe.policy', () => {
    const sw = swipe();
    expect(sw.policy.suppressSelection).toBeUndefined();
    const out: SwipePayload[] = [];
    const s = new GestureSession({ gestures: swipe((p) => out.push(p)) });
    s.dispatch(df('down', 0, [c(10, 20, 0, 1)]));
    s.dispatch(df('move', 20, [c(110, 22, 20, 1)]));
    s.dispatch(df('up', 40, [c(180, 25, 40, 1)]));
    expect(out[0]?.x).toBe(180);
    expect(out[0]?.y).toBe(25);
    s.dispose();
  });
});
