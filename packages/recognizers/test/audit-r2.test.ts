import {
  asContactEpoch,
  GestureSession,
  MOD_CTRL,
  race,
  type DirectContact,
  type DirectContactFrame,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import { describe, expect, it } from 'vitest';
import {
  asyncRecognizer,
  edge,
  hold,
  PalmGuard,
  pan,
  pinch,
  quickScale,
  rotate,
  swipe,
  tap,
  transform,
  withPalmGuard,
  type EdgePayload,
  type PanPayload,
  type StrokePoint,
  type SwipePayload,
  type TransformPayload,
} from '../src/index.js';

const pt = (
  x: number,
  y: number,
  t: number,
  id = 1,
  overrides: Partial<DirectContact> = {},
): DirectContact => ({
  epoch: asContactEpoch(id),
  pointerId: id,
  deviceKind: 'touch',
  isPrimary: id === 1,
  x,
  y,
  width: 12,
  height: 12,
  pressure: 0.5,
  hasPressure: true,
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
  ...overrides,
});

const df = (
  phase: DirectContactFrame['phase'],
  t: number,
  active: readonly DirectContact[],
  changed: readonly DirectContact[] = active,
  extra: Partial<DirectContactFrame> = {},
): DirectContactFrame => ({
  kind: 'direct',
  phase,
  timeStamp: t,
  active,
  changed,
  coalesced: [],
  predicted: [],
  isTrusted: true,
  modifiers: 0,
  ...extra,
});

describe('Round 2 Ch. 32-39 recognizer regressions', () => {
  it('W116 / T76: withPalmGuard preserves live and possible pen strokes when resting palm lands/cancels and latches rejected epochs', () => {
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

  it('W116 / T76: withPalmGuard touchDeferralMs rolls back 30ms resting-palm cancels atomically, replays crisp taps, and preempts on pen', () => {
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

  it('W99 / T65 / T61: filters non-primary mouse buttons & macOS Ctrl+Left-Drag, applies per-device slop (4/6/10) & double-tap windows (500/400/300), and exposes deviceKind', () => {
    const taps: string[] = [];
    const pans: PanPayload[] = [];
    const swipes: SwipePayload[] = [];
    const edges: EdgePayload[] = [];
    const transforms: TransformPayload[] = [];

    const s = new GestureSession({
      metrics: { width: 400, height: 400 },
      gestures: [
        tap({ id: 't1', taps: 1, onRecognize: (p) => taps.push(`${p.deviceKind}:${p.taps}`) }),
        pan({ id: 'p1', onStart: (p) => pans.push(p) }),
      ],
    });

    // Right-click (button: 2) and middle-click (button: 1) must NOT fire tap() or pan()
    s.dispatch(df('down', 0, [pt(100, 100, 0, 1, { deviceKind: 'mouse', button: 2, buttons: 2 })]));
    s.dispatch(df('up', 30, [], [pt(100, 100, 30, 1, { deviceKind: 'mouse', button: 2, buttons: 0 })]));
    s.dispatch(df('down', 60, [pt(100, 100, 60, 2, { deviceKind: 'mouse', button: 1, buttons: 4 })]));
    s.dispatch(df('move', 80, [pt(150, 100, 80, 2, { deviceKind: 'mouse', button: -1, buttons: 4 })]));
    s.dispatch(df('up', 100, [], [pt(150, 100, 100, 2, { deviceKind: 'mouse', button: 1, buttons: 0 })]));
    // macOS Ctrl + Left-Drag must NOT activate plain left-drag pan
    s.dispatch(df('down', 120, [pt(100, 100, 120, 3, { deviceKind: 'mouse', button: 0, buttons: 1 })], undefined, { modifiers: MOD_CTRL }));
    s.dispatch(df('move', 140, [pt(160, 100, 140, 3, { deviceKind: 'mouse', button: -1, buttons: 1 })], undefined, { modifiers: MOD_CTRL }));
    s.dispatch(df('up', 160, [], [pt(160, 100, 160, 3, { deviceKind: 'mouse', button: 0, buttons: 0 })], { modifiers: MOD_CTRL }));
    expect(taps).toEqual([]);
    expect(pans).toEqual([]);

    // Opt-in buttons: [1] middle-drag pan works AND exposes deviceKind
    const midPans: PanPayload[] = [];
    const sMid = new GestureSession({ gestures: pan({ buttons: [1], onStart: (p) => midPans.push(p) }) });
    sMid.dispatch(df('down', 0, [pt(100, 100, 0, 1, { deviceKind: 'mouse', button: 1, buttons: 4 })]));
    sMid.dispatch(df('move', 16, [pt(120, 100, 16, 1, { deviceKind: 'mouse', button: -1, buttons: 4 })]));
    expect(midPans).toHaveLength(1);
    expect(midPans[0]?.deviceKind).toBe('mouse');

    // Pen default slop = 6px (5px stays possible, 7px activates)
    const penPans: PanPayload[] = [];
    const sPen = new GestureSession({ gestures: pan({ onStart: (p) => penPans.push(p) }) });
    sPen.dispatch(df('down', 0, [pt(100, 100, 0, 1, { deviceKind: 'pen' })]));
    sPen.dispatch(df('move', 16, [pt(105, 100, 16, 1, { deviceKind: 'pen' })]));
    expect(penPans).toHaveLength(0);
    sPen.dispatch(df('move', 32, [pt(107, 100, 32, 1, { deviceKind: 'pen' })]));
    expect(penPans).toHaveLength(1);
    expect(penPans[0]?.deviceKind).toBe('pen');

    // Desktop mouse double-click window = 500ms, interTapSlopPx = 5px; W106 tap maxDurationMs = 500ms
    const clock = createManualClock(0);
    const dbls: number[] = [];
    const sDbl = new GestureSession({ clock, gestures: tap({ taps: 2, onRecognize: (p) => dbls.push(p.taps) }) });
    sDbl.dispatch(df('down', 0, [pt(100, 100, 0, 1, { deviceKind: 'mouse' })]));
    sDbl.dispatch(df('up', 20, [], [pt(100, 100, 20, 1, { deviceKind: 'mouse' })]));
    clock.set(450); // 430ms ITI: valid on desktop mouse (<=500ms)
    sDbl.dispatch(df('down', 450, [pt(103, 100, 450, 2, { deviceKind: 'mouse' })]));
    sDbl.dispatch(df('up', 470, [], [pt(103, 100, 470, 2, { deviceKind: 'mouse' })]));
    expect(dbls).toEqual([2]);

    // W106 Android Magnification >= 500ms tap duration tolerance + race(tap, hold)
    const w106: string[] = [];
    const s106 = new GestureSession({
      clock,
      gestures: race(
        tap({ onRecognize: () => w106.push('tap') }),
        hold({ delayMs: 400, onStart: () => w106.push('hold') }),
      ),
    });
    clock.set(1000);
    s106.dispatch(df('down', 1000, [pt(50, 50, 1000, 3)]));
    clock.advance(350);
    s106.dispatch(df('up', 1350, [], [pt(50, 50, 1350, 3)]));
    expect(w106).toEqual(['tap']);

    // Swipe, Edge, Transform expose deviceKind and policies include suppressNativeDrag
    const sRecs = swipe({ onRecognize: (p) => swipes.push(p) });
    const eRec = edge({ edge: 'left', onStart: (p) => edges.push(p) });
    const tRec = transform({ onStart: (p) => transforms.push(p) });
    expect(sRecs.policy.suppressNativeDrag).toBe('surface');
    expect(eRec.policy.suppressNativeDrag).toBe('surface');
    expect(pinch().policy.suppressNativeDrag).toBe('surface');
    expect(rotate().policy.suppressNativeDrag).toBe('surface');

    const sSw = new GestureSession({ gestures: sRecs });
    sSw.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    sSw.dispatch(df('move', 20, [pt(40, 0, 20, 1)]));
    sSw.dispatch(df('move', 40, [pt(90, 0, 40, 1)]));
    sSw.dispatch(df('up', 50, [], [pt(90, 0, 50, 1)]));
    expect(swipes[0]?.deviceKind).toBe('touch');

    const sEd = new GestureSession({ metrics: { width: 400, height: 400 }, gestures: eRec });
    sEd.dispatch(df('down', 0, [pt(5, 100, 0, 1, { deviceKind: 'pen' })]));
    sEd.dispatch(df('move', 16, [pt(30, 100, 16, 1, { deviceKind: 'pen' })]));
    expect(edges[0]?.deviceKind).toBe('pen');

    const sTr = new GestureSession({ gestures: tRec });
    sTr.dispatch(df('down', 0, [pt(50, 50, 0, 1, { deviceKind: 'mouse' })]));
    sTr.dispatch(df('move', 16, [pt(70, 50, 16, 1, { deviceKind: 'mouse' })]));
    expect(transforms[0]?.deviceKind).toBe('mouse');
  });

  it('W113 / W124 / W107 / W115: suppressVelocity resets velocity, slopPx:0 ignores dist===0, semantic zero-delta skipped, chord updates async/tap/hold, hold supports per-device delay & suppressSelection', async () => {
    // 1. suppressVelocity: true flushes VelocityEngine so mid-drag viewport shift produces speed === 0
    const panMoves: PanPayload[] = [];
    const sPan = new GestureSession({
      gestures: pan({ axis: 'lock', slopPx: 0, onChange: (p) => panMoves.push(p) }),
    });
    // W124: stationary dist === 0 must not lock axis to 'x'
    sPan.dispatch(df('down', 0, [pt(100, 100, 0, 1)]));
    sPan.dispatch(df('move', 8, [pt(100, 100, 8, 1)]));
    expect(panMoves).toHaveLength(0);
    sPan.dispatch(df('move', 16, [pt(100, 105, 16, 1)]));
    expect(panMoves[0]?.lockedAxis).toBe('y');
    sPan.dispatch(df('move', 32, [pt(100, 150, 32, 1)]));
    sPan.dispatch(df('move', 48, [pt(100, 260, 48, 1)], undefined, { suppressVelocity: true }));
    expect(panMoves.at(-1)?.speed).toBe(0);

    // W107: orthogonal semantic nudge on axis: 'x' pan emits 0 events (no bogus 0,0 onChange)
    const semMoves: PanPayload[] = [];
    const sSem = new GestureSession({ gestures: pan({ axis: 'x', onChange: (p) => semMoves.push(p) }) });
    sSem.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 0, deltaY: 24, timeStamp: 10, isTrusted: true });
    expect(semMoves).toHaveLength(0);

    // W115: chord frames recorded in asyncRecognizer and checked for slop in tap/hold
    let stroke: readonly StrokePoint[] = [];
    const sAsync = new GestureSession({
      gestures: asyncRecognizer({
        minPoints: 3,
        classify: async (pts) => {
          stroke = pts;
          return 'ok';
        },
        onRecognize: () => {},
      }),
    });
    sAsync.dispatch(df('down', 0, [pt(0, 0, 0, 1, { deviceKind: 'pen' })]));
    sAsync.dispatch(df('chord', 16, [pt(15, 0, 16, 1, { deviceKind: 'pen', isEraser: true, buttons: 33 })]));
    sAsync.dispatch(df('up', 32, [], [pt(30, 0, 32, 1, { deviceKind: 'pen', isEraser: true })]));
    await Promise.resolve();
    expect(stroke).toHaveLength(3);
    expect(stroke[1]?.isEraser).toBe(true);

    // hold supports per-device delayMs (sync 0ms for mouse) and configurable suppressSelection
    const held: string[] = [];
    const hRec = hold({ delayMs: { mouse: 0, touch: 400 }, suppressSelection: 'while-active', onStart: (p) => held.push(p.deviceKind) });
    expect(hRec.policy.suppressSelection).toBe('while-active');
    const sHold = new GestureSession({ gestures: hRec });
    sHold.dispatch(df('down', 0, [pt(50, 50, 0, 1, { deviceKind: 'mouse' })]));
    expect(held).toEqual(['mouse']);

    // quickScale W106 500ms tap1 tolerance + chord move support
    const clock = createManualClock(0);
    const qsScales: number[] = [];
    const sQs = new GestureSession({ clock, gestures: quickScale({ onStart: (p) => qsScales.push(p.scale) }) });
    sQs.dispatch(df('down', 0, [pt(100, 100, 0, 1)]));
    clock.advance(350);
    sQs.dispatch(df('up', 350, [], [pt(100, 100, 350, 1)]));
    clock.advance(80);
    sQs.dispatch(df('down', 430, [pt(100, 100, 430, 2)]));
    sQs.dispatch(df('chord', 450, [pt(100, 140, 450, 2)]));
    expect(qsScales).toHaveLength(1);
    expect(qsScales[0]).toBeGreaterThan(1);
  });
});
