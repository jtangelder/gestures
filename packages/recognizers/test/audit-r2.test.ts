import {
  exclusive,
  GestureSession,
  MOD_CTRL,
  race,
  sequence,
  simultaneous,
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

describe('39 recognizer regressions', () => {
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

  it('filters non-primary mouse buttons & macOS Ctrl+Left-Drag, applies per-device slop (4/6/10) & double-tap windows (500/400/300), and exposes deviceKind', () => {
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

    // Desktop mouse double-click window = 500ms, interTapSlopPx = 5px; tap maxDurationMs = 500ms
    const clock = createManualClock(0);
    const dbls: number[] = [];
    const sDbl = new GestureSession({ clock, gestures: tap({ taps: 2, onRecognize: (p) => dbls.push(p.taps) }) });
    sDbl.dispatch(df('down', 0, [pt(100, 100, 0, 1, { deviceKind: 'mouse' })]));
    sDbl.dispatch(df('up', 20, [], [pt(100, 100, 20, 1, { deviceKind: 'mouse' })]));
    clock.set(450); // 430ms ITI: valid on desktop mouse (<=500ms)
    sDbl.dispatch(df('down', 450, [pt(103, 100, 450, 2, { deviceKind: 'mouse' })]));
    sDbl.dispatch(df('up', 470, [], [pt(103, 100, 470, 2, { deviceKind: 'mouse' })]));
    expect(dbls).toEqual([2]);

    // Android Magnification >= 500ms tap duration tolerance + race(tap, hold)
    const magEvents: string[] = [];
    const sMag = new GestureSession({
      clock,
      gestures: race(
        tap({ onRecognize: () => magEvents.push('tap') }),
        hold({ delayMs: 400, onStart: () => magEvents.push('hold') }),
      ),
    });
    clock.set(1000);
    sMag.dispatch(df('down', 1000, [pt(50, 50, 1000, 3)]));
    clock.advance(350);
    sMag.dispatch(df('up', 1350, [], [pt(50, 50, 1350, 3)]));
    expect(magEvents).toEqual(['tap']);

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

  it('suppressVelocity resets velocity, slopPx:0 ignores dist===0, semantic zero-delta skipped, chord updates async/tap/hold, hold supports per-device delay & suppressSelection', async () => {
    // 1. suppressVelocity: true flushes VelocityEngine so mid-drag viewport shift produces speed === 0
    const panMoves: PanPayload[] = [];
    const sPan = new GestureSession({
      gestures: pan({ axis: 'lock', slopPx: 0, onChange: (p) => panMoves.push(p) }),
    });
    // stationary dist === 0 must not lock axis to 'x'
    sPan.dispatch(df('down', 0, [pt(100, 100, 0, 1)]));
    sPan.dispatch(df('move', 8, [pt(100, 100, 8, 1)]));
    expect(panMoves).toHaveLength(0);
    sPan.dispatch(df('move', 16, [pt(100, 105, 16, 1)]));
    expect(panMoves[0]?.lockedAxis).toBe('y');
    sPan.dispatch(df('move', 32, [pt(100, 150, 32, 1)]));
    sPan.dispatch(df('move', 48, [pt(100, 260, 48, 1)], undefined, { suppressVelocity: true }));
    expect(panMoves.at(-1)?.speed).toBe(0);

    // orthogonal semantic nudge on axis: 'x' pan emits 0 events (no bogus 0,0 onChange)
    const semMoves: PanPayload[] = [];
    const sSem = new GestureSession({ gestures: pan({ axis: 'x', onChange: (p) => semMoves.push(p) }) });
    sSem.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 0, deltaY: 24, timeStamp: 10, isTrusted: true });
    expect(semMoves).toHaveLength(0);

    // chord frames recorded in asyncRecognizer and checked for slop in tap/hold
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

    // quickScale 500ms tap1 tolerance + chord move support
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

  it('ignores VSYNC-delayed outer pointermove after coalesced samples, blocks 1D axis-locked braking whiplash, and uses rolling sticky-rail breakout', () => {
    // 1. VSYNC-delayed duplicate outer event (t=24, x=60) after coalesced [4..12ms -> 20..60px] (5000 px/s) must not bend velocity down
    let endPan: PanPayload | undefined;
    const sCoal = new GestureSession({
      gestures: pan({ slopPx: 0, onEnd: (p) => { endPan = p; } }),
    });
    sCoal.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    const c1 = pt(20, 0, 4, 1);
    const c2 = pt(40, 0, 8, 1);
    const c3 = pt(60, 0, 12, 1);
    const outer = pt(60, 0, 24, 1);
    sCoal.dispatch(df('move', 24, [outer], [outer], { coalesced: [c1, c2, c3] }));
    sCoal.dispatch(df('up', 26, [], [pt(60, 0, 26, 1)]));
    expect(endPan?.vx).toBeCloseTo(5000, -1);

    // 2. 1D axis-locked pan must not emit backwards vx < 0 when braking rightward while drifting downward
    let whipEnd: PanPayload | undefined;
    const sWhip = new GestureSession({
      gestures: pan({ axis: 'x', slopPx: 0, onEnd: (p) => { whipEnd = p; } }),
    });
    const xs = [0, 45, 80, 96, 99, 100];
    const ys = [0, 10, 20, 30, 36, 38];
    sWhip.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    for (let i = 1; i < xs.length; i++) {
      sWhip.dispatch(df('move', i * 10, [pt(xs[i] ?? 0, ys[i] ?? 0, i * 10, 1)]));
    }
    sWhip.dispatch(df('up', 55, [], [pt(100, 38, 55, 1)]));
    expect(whipEnd?.vx).toBeGreaterThanOrEqual(0);

    // 3. Rolling sticky-rail breakout: 300px horizontal pan followed by 25px 90-degree vertical turn MUST break out,
    // while +150/-150px horizontal scrub with 22px gradual vertical drift stays locked to 'x'
    let turnLast: PanPayload | undefined;
    const sTurn = new GestureSession({
      gestures: pan({ axis: 'lock', slopPx: 4, breakoutDistancePx: 20, onChange: (p) => { turnLast = p; } }),
    });
    sTurn.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    for (let i = 1; i <= 10; i++) {
      sTurn.dispatch(df('move', i * 16, [pt(i * 30, 0, i * 16, 1)]));
    }
    sTurn.dispatch(df('move', 176, [pt(300, 12, 176, 1)]));
    sTurn.dispatch(df('move', 192, [pt(300, 25, 192, 1)]));
    expect(turnLast?.lockedAxis).toBe('both');
    expect(turnLast?.totalY).toBeGreaterThan(0);

    let scrubLast: PanPayload | undefined;
    const sScrub = new GestureSession({
      gestures: pan({ axis: 'lock', slopPx: 4, breakoutDistancePx: 20, onChange: (p) => { scrubLast = p; } }),
    });
    sScrub.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    for (let i = 1; i <= 10; i++) {
      sScrub.dispatch(df('move', i * 10, [pt(i * 15, i * 1.1, i * 10, 1)]));
    }
    for (let i = 1; i <= 10; i++) {
      sScrub.dispatch(df('move', 100 + i * 10, [pt(150 - i * 15, 11 + i * 1.1, 100 + i * 10, 1)]));
    }
    expect(scrubLast?.lockedAxis).toBe('x');
    expect(scrubLast?.totalY).toBe(0);
  });

  it('pinch AND-gates slop, 2F swipe survives >40ms lift stagger & checks velocity cone, semantic originX/Y aligns, and transform gates slop + tracks velocity', () => {
    // 1. 3px spread at 40px initial span (7.5% > 5%, but 3px < 8px slopPx) must stay possible
    let pinchStarted = 0;
    const sPinch = new GestureSession({
      gestures: pinch({ slopPx: 8, scaleSlop: 0.05, onStart: () => { pinchStarted++; } }),
    });
    sPinch.dispatch(df('down', 0, [pt(100, 100, 0, 1), pt(140, 100, 0, 2)]));
    sPinch.dispatch(df('move', 16, [pt(98.5, 100, 16, 1), pt(141.5, 100, 16, 2)]));
    expect(pinchStarted).toBe(0);
    sPinch.dispatch(df('move', 32, [pt(95, 100, 32, 1), pt(145, 100, 32, 2)]));
    expect(pinchStarted).toBe(1);

    // 2. 2-finger swipe survives 55ms finger-lift stagger, and strict swipe rejects orthogonal end-hook velocity
    const twoFSwipes: string[] = [];
    const sSw2 = new GestureSession({
      gestures: swipe({ pointers: 2, onRecognize: (p) => twoFSwipes.push(p.direction) }),
    });
    const f1a = pt(10, 50, 0, 1);
    const f2a = pt(10, 90, 0, 2);
    sSw2.dispatch(df('down', 0, [f1a], [f1a]));
    sSw2.dispatch(df('down', 4, [f1a, f2a], [f2a]));
    sSw2.dispatch(df('move', 20, [pt(60, 50, 20, 1), pt(60, 90, 20, 2)]));
    const f1End = pt(120, 50, 40, 1);
    const f2End = pt(120, 90, 40, 2);
    sSw2.dispatch(df('move', 40, [f1End, f2End]));
    sSw2.dispatch(df('up', 48, [f2End], [pt(120, 50, 48, 1)]));
    sSw2.dispatch(df('up', 103, [], [pt(120, 90, 103, 2)])); // 55ms stagger > 40ms
    expect(twoFSwipes).toEqual(['right']);

    const hookSwipes: string[] = [];
    const sHook = new GestureSession({
      gestures: swipe({ mode: 'strict', directions: ['right'], onRecognize: (p) => hookSwipes.push(p.direction) }),
    });
    sHook.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    sHook.dispatch(df('move', 40, [pt(35, 0, 40, 1)]));
    sHook.dispatch(df('move', 80, [pt(70, 0, 80, 1)]));
    sHook.dispatch(df('move', 120, [pt(95, 5, 120, 1)]));
    sHook.dispatch(df('move', 140, [pt(100, 30, 140, 1)]));
    sHook.dispatch(df('up', 145, [], [pt(100, 30, 145, 1)]));
    expect(hookSwipes).toEqual([]);

    // 3. Semantic zoom/rotate uses originX/originY offset center across transform, pinch, and rotate
    let semTr: TransformPayload | undefined;
    let semPiFocal = [0, 0];
    let semRoFocal = [0, 0];
    const sSem = new GestureSession({
      metrics: { width: 400, height: 300, originX: 120, originY: 80 },
      gestures: simultaneous(
        transform({ onChange: (p) => { semTr = p; } }),
        pinch({ onChange: (p) => { semPiFocal = [p.focalX, p.focalY]; } }),
        rotate({ onChange: (p) => { semRoFocal = [p.focalX, p.focalY]; } }),
      ),
    });
    sSem.dispatch({ kind: 'semantic', action: 'zoom', scaleFactor: 2, timeStamp: 10, isTrusted: true });
    expect(semTr?.x).toBeCloseTo(0, 5);
    expect(semTr?.y).toBeCloseTo(0, 5);
    expect(semTr?.focalX).toBe(320);
    expect(semTr?.focalY).toBe(230);
    expect(semPiFocal).toEqual([320, 230]);
    sSem.dispatch({ kind: 'semantic', action: 'rotate', deltaRotationRad: 0.5, timeStamp: 20, isTrusted: true });
    expect(semTr?.x).toBeCloseTo(0, 5);
    expect(semTr?.y).toBeCloseTo(0, 5);
    expect(semRoFocal).toEqual([320, 230]);

    // 4. Default direct-pointer slop gate on transform(): sub-slop wiggle yields to tap(), and brisk drag emits vx/vy/speed
    const tapHits: number[] = [];
    let trEnd: TransformPayload | undefined;
    const sTr = new GestureSession({
      metrics: { width: 400, height: 300 },
      gestures: [
        transform({ onEnd: (p) => { trEnd = p; } }),
        tap({ onRecognize: (p) => tapHits.push(p.x) }),
      ],
    });
    // Sub-slop 3px touch wiggle -> transform stays possible and fails on up, tap wins!
    sTr.dispatch(df('down', 0, [pt(100, 100, 0, 1)]));
    sTr.dispatch(df('move', 16, [pt(103, 100, 16, 1)]));
    sTr.dispatch(df('up', 32, [], [pt(103, 100, 32, 1)]));
    expect(tapHits).toEqual([103]);
    expect(trEnd).toBeUndefined();

    // Brisk 1F pan -> transform activates and emits velocity on end
    sTr.dispatch(df('down', 100, [pt(100, 100, 100, 2)]));
    sTr.dispatch(df('move', 116, [pt(130, 100, 116, 2)]));
    sTr.dispatch(df('move', 132, [pt(162, 100, 132, 2)]));
    sTr.dispatch(df('up', 140, [], [pt(162, 100, 140, 2)]));
    expect(trEnd?.x).toBeCloseTo(62, 5);
    expect(trEnd?.vx).toBeGreaterThan(1500);
    expect(trEnd?.speed).toBeCloseTo(Math.hypot(trEnd?.vx ?? 0, trEnd?.vy ?? 0), 5);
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

  it('preserves transform() wheel onEnd velocity at lastWheelTime, avoids blocking exclusive() 1F pan when allowSinglePointerPan is false, and fails zero-delta indirect end', () => {
    // 1. Wheel idle-end computes velocity at lastWheelTime (matching pan()) rather than zeroing after +150ms idle lag
    let endVy = 0;
    const sWheel = new GestureSession({
      gestures: transform({ onEnd: (p) => { endVy = p.vy; } }),
    });
    const mkWheel = (phase: 'start' | 'move' | 'end', t: number, deltaY: number) => ({
      kind: 'indirect' as const,
      modality: 'scroll' as const,
      phase,
      timeStamp: t,
      x: 100,
      y: 100,
      deltaX: 0,
      deltaY,
      isMomentum: false,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    });
    sWheel.dispatch(mkWheel('start', 0, -20));
    sWheel.dispatch(mkWheel('move', 16, -20));
    sWheel.dispatch(mkWheel('move', 32, -20));
    sWheel.dispatch(mkWheel('move', 48, -20));
    sWheel.dispatch(mkWheel('end', 198, 0));
    expect(endVy).toBeGreaterThan(500);
    sWheel.dispose();

    // 2. allowSinglePointerPan: false must stay 'idle' on 1F input so exclusive() 1F pan runs live during drag
    const panEvents: string[] = [];
    const sExcl = new GestureSession({
      gestures: exclusive(
        transform({ allowSinglePointerPan: false }),
        pan({ slopPx: 5, onStart: () => panEvents.push('start'), onChange: () => panEvents.push('change') }),
      ),
    });
    sExcl.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    sExcl.dispatch(df('move', 16, [pt(30, 0, 16, 1)]));
    expect(panEvents).toEqual(['start', 'change']);
    sExcl.dispose();

    // 3. Indirect zero-delta pinch start -> end must fail (not 'idle') so exclusive() sibling flushes
    const sibEvents: string[] = [];
    const sInd = new GestureSession({
      gestures: exclusive(
        transform(),
        {
          id: 'sib' as unknown as ReturnType<typeof pan>['id'],
          kind: 'sib',
          policy: {},
          onFrame(f) {
            if (f.kind === 'indirect' && f.phase === 'start') return { state: 'ended', payload: 'flushed' };
            return { state: 'idle' };
          },
          onCancel() {},
          reset() {},
        },
      ),
      onEmit: (ev) => sibEvents.push(`${ev.recognizerId}:${ev.state}`),
    });
    sInd.dispatch({
      kind: 'indirect',
      modality: 'pinch',
      phase: 'start',
      timeStamp: 10,
      x: 50,
      y: 50,
      deltaScale: 1,
      scale: 1,
      deltaRotationRad: 0,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    });
    expect(sibEvents).toEqual([]);
    sInd.dispatch({
      kind: 'indirect',
      modality: 'pinch',
      phase: 'end',
      timeStamp: 30,
      x: 50,
      y: 50,
      deltaScale: 1,
      scale: 1,
      deltaRotationRad: 0,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    });
    expect(sibEvents).toEqual(['sib:ended']);
    sInd.dispose();
  });

  it('fails multi-finger tap when one finger cancels, preserves mid-gesture semantic pinch/rotate, guards slopPx:0 zero-move on edge/quickScale, and avoids backward pan breakout jump', () => {
    // 1. 2-finger tap must fail when finger 2 receives pointercancel
    let taps2 = 0;
    const sTap2 = new GestureSession({ gestures: tap({ pointers: 2, onRecognize: () => taps2++ }) });
    const f1 = pt(50, 50, 0, 1);
    const f2 = pt(100, 50, 5, 2, { isPrimary: false });
    sTap2.dispatch(df('down', 0, [f1], [f1]));
    sTap2.dispatch(df('down', 5, [f1, f2], [f2]));
    sTap2.dispatch(df('cancel', 20, [f1], [f2]));
    sTap2.dispatch(df('up', 30, [], [pt(50, 50, 30, 1, { buttons: 0 })]));
    expect(taps2).toBe(0);
    sTap2.dispose();

    // 2. Semantic zoom/rotate mid-gesture must not be reversed on the next direct move
    const pinchDeltas: number[] = [];
    const rotDeltas: number[] = [];
    const sSem = new GestureSession({
      gestures: simultaneous(
        pinch({ slopPx: 2, scaleSlop: 0.01, onChange: (p) => pinchDeltas.push(p.deltaScale) }),
        rotate({ minAngleDeg: 2, arcSlopPx: 2, onChange: (p) => rotDeltas.push(p.deltaRotationRad) }),
      ),
    });
    sSem.dispatch(df('down', 0, [pt(0, 0, 0, 1), pt(100, 0, 0, 2, { isPrimary: false })]));
    // Expand 1.5x and rotate ~20deg
    sSem.dispatch(df('move', 16, [pt(0, 0, 16, 1), pt(141, 51, 16, 2, { isPrimary: false })]));
    sSem.dispatch({ kind: 'semantic', action: 'zoom', scaleFactor: 2, timeStamp: 24, isTrusted: true });
    sSem.dispatch({ kind: 'semantic', action: 'rotate', deltaRotationRad: 0.5, timeStamp: 26, isTrusted: true });
    // Tiny further expansion + rotation -> deltas MUST stay positive / > 1, never undo the semantic step!
    sSem.dispatch(df('move', 32, [pt(0, 0, 32, 1), pt(143, 56, 32, 2, { isPrimary: false })]));
    expect(pinchDeltas.at(-1)).toBeGreaterThan(1);
    expect(rotDeltas.at(-1)).toBeGreaterThan(0);
    sSem.dispose();

    // 3. Zero-displacement pointermove must not fail edge({ slopPx: 0 }) or quickScale({ dragSlopPx: 0 })
    let edgeStarts = 0;
    const sEdge = new GestureSession({
      metrics: { width: 300, height: 300 },
      gestures: edge({ edge: 'left', slopPx: 0, onStart: () => edgeStarts++ }),
    });
    sEdge.dispatch(df('down', 0, [pt(5, 100, 0, 1)]));
    sEdge.dispatch(df('move', 8, [pt(5, 100, 8, 1)]));
    sEdge.dispatch(df('move', 16, [pt(40, 100, 16, 1)]));
    expect(edgeStarts).toBe(1);
    sEdge.dispose();

    let qsStarts = 0;
    const sQs = new GestureSession({
      gestures: quickScale({ dragSlopPx: 0, onStart: () => qsStarts++ }),
    });
    sQs.dispatch(df('down', 0, [pt(100, 100, 0, 1)]));
    sQs.dispatch(df('up', 20, [], [pt(100, 100, 20, 1, { buttons: 0 })]));
    sQs.dispatch(df('down', 80, [pt(100, 100, 80, 2)]));
    sQs.dispatch(df('move', 88, [pt(100, 100, 88, 2)]));
    sQs.dispatch(df('move', 96, [pt(100, 140, 96, 2)]));
    expect(qsStarts).toBe(1);
    sQs.dispose();

    // 4. Sticky-rail axis:'lock' breakout during catch-up blend < 1 must not jump backwards on the orthogonal axis
    const breakoutSteps: PanPayload[] = [];
    const sPan = new GestureSession({
      gestures: pan({
        axis: 'lock',
        slopPx: 10,
        catchUpDistancePx: 32,
        breakoutDistancePx: 20,
        onChange: (p) => breakoutSteps.push(p),
      }),
    });
    sPan.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    sPan.dispatch(df('move', 16, [pt(10, 5, 16, 1)])); // locks to 'x'
    sPan.dispatch(df('move', 32, [pt(10, 26, 32, 1)])); // breaks out downward (+21px)
    expect(breakoutSteps.at(-1)?.lockedAxis).toBe('both');
    expect(breakoutSteps.at(-1)?.deltaY).toBeGreaterThanOrEqual(0);
    expect(breakoutSteps.at(-1)?.totalY).toBeGreaterThanOrEqual(0);
    sPan.dispose();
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
        { touchDeferralMs: 0, maxTouchAreaPx: 80 },
      ),
    });
    sPalm2F.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    sPalm2F.dispatch(df('down', 10, [pt(0, 0, 10, 1), pt(100, 0, 10, 2)], [pt(100, 0, 10, 2)]));
    sPalm2F.dispatch(df('move', 20, [pt(0, 0, 20, 1), pt(150, 0, 20, 2)], [pt(150, 0, 20, 2)]));
    expect(sPalm2F.isActive).toBe(true);
    sPalm2F.dispatch(
      df('move', 30, [pt(0, 0, 30, 1), pt(150, 0, 30, 2, { width: 100, height: 100 })], [pt(150, 0, 30, 2, { width: 100, height: 100 })]),
    );
    expect(sPalm2F.isActive).toBe(false);
    expect(pinchCancelled).toBe(true);
    sPalm2F.dispose();
  });

  it('fixes pinch/rotate 3F->2F focal & possible semantic offsets, hold highlight cancel, quickScale stray up/trust/mouse defaults, modifiers isolation, and transform slopPx:0', () => {
    // 1. pinch & rotate update lastFocalX/Y on 3F -> 2F liftoff
    let pinchEndX = 0;
    let rotEndX = 0;
    const sPinch = new GestureSession({
      gestures: pinch({ minSpanPx: 10, scaleSlop: 0.05, onEnd: (p) => { pinchEndX = p.focalX; } }),
    });
    sPinch.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    sPinch.dispatch(df('down', 10, [pt(0, 0, 10, 1), pt(100, 0, 10, 2)], [pt(100, 0, 10, 2)]));
    sPinch.dispatch(df('move', 20, [pt(0, 0, 20, 1), pt(150, 0, 20, 2)], [pt(150, 0, 20, 2)]));
    sPinch.dispatch(df('down', 30, [pt(0, 0, 30, 1), pt(150, 0, 30, 2), pt(1000, 0, 30, 3)], [pt(1000, 0, 30, 3)]));
    sPinch.dispatch(df('up', 40, [pt(0, 0, 40, 1), pt(150, 0, 40, 2)], [pt(1000, 0, 40, 3, { buttons: 0 })]));
    sPinch.dispatch(df('up', 50, [pt(0, 0, 50, 1)], [pt(150, 0, 50, 2, { buttons: 0 })]));
    expect(pinchEndX).toBeCloseTo(75, 4);
    sPinch.dispose();

    const sRot = new GestureSession({
      gestures: rotate({ minSpanPx: 10, angleSlopRad: 0.05, onEnd: (p) => { rotEndX = p.focalX; } }),
    });
    sRot.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    sRot.dispatch(df('down', 10, [pt(0, 0, 10, 1), pt(100, 0, 10, 2)], [pt(100, 0, 10, 2)]));
    sRot.dispatch(df('move', 20, [pt(0, 0, 20, 1), pt(100, 50, 20, 2)], [pt(100, 50, 20, 2)]));
    sRot.dispatch(df('down', 30, [pt(0, 0, 30, 1), pt(100, 50, 30, 2), pt(1000, 0, 30, 3)], [pt(1000, 0, 30, 3)]));
    sRot.dispatch(df('up', 40, [pt(0, 0, 40, 1), pt(100, 50, 40, 2)], [pt(1000, 0, 40, 3, { buttons: 0 })]));
    sRot.dispatch(df('up', 50, [pt(0, 0, 50, 1)], [pt(100, 50, 50, 2, { buttons: 0 })]));
    expect(rotEndX).toBeCloseTo(50, 4);
    sRot.dispose();

    // 2. Semantic zoom/rotate received while phase === 'possible' remains cumulative
    const scales: number[] = [];
    const sSemP = new GestureSession({
      gestures: pinch({ minSpanPx: 10, scaleSlop: 0.05, onChange: (p) => scales.push(p.scale) }),
    });
    sSemP.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    sSemP.dispatch(df('down', 10, [pt(0, 0, 10, 1), pt(100, 0, 10, 2)], [pt(100, 0, 10, 2)]));
    sSemP.dispatch({ kind: 'semantic', action: 'zoom', scaleFactor: 2, timeStamp: 15, isTrusted: true });
    sSemP.dispatch(df('move', 20, [pt(0, 0, 20, 1), pt(120, 0, 20, 2)], [pt(120, 0, 20, 2)]));
    expect(scales[0]).toBeCloseTo(2, 4);
    expect(scales[1]).toBeCloseTo(2.4, 3);
    sSemP.dispose();

    // 3. hold() pairs stage-1 onHighlight with onCancel on blocked mouse down & ignores hover modifiers
    const hClock = createManualClock(0);
    const hLog: string[] = [];
    let holdMods = -1;
    const sHold = new GestureSession({
      clock: hClock,
      gestures: hold({
        delayMs: 400,
        highlightDelayMs: 100,
        onHighlight: () => hLog.push('highlight'),
        onStart: (p) => { holdMods = p.modifiers; },
        onCancel: (p) => hLog.push(`cancel:${p.reason}`),
      }),
    });
    const c1 = pt(50, 50, 0, 1);
    sHold.dispatch(df('down', 0, [c1]));
    hClock.advance(100);
    sHold.dispatch(df('down', 150, [c1, pt(60, 60, 150, 2, { deviceKind: 'mouse', button: 2, buttons: 2 })]));
    expect(hLog).toEqual(['highlight', 'cancel:platform-cancel']);
    sHold.dispose();

    const hClock2 = createManualClock(0);
    const sHoldMod = new GestureSession({
      clock: hClock2,
      gestures: hold({ delayMs: 100, onStart: (p) => { holdMods = p.modifiers; } }),
    });
    sHoldMod.dispatch(df('down', 0, [pt(50, 50, 0, 1)]));
    sHoldMod.dispatch(makeDirectFrame('hover', 50, [pt(50, 50, 50, 1)], [pt(10, 10, 50, 2, { deviceKind: 'mouse', buttons: 0 })], { modifiers: MOD_CTRL }));
    hClock2.advance(100);
    expect(holdMods).toBe(0);
    sHoldMod.dispose();

    // 4. quickScale() ignores stray up/move during await-tap2 without leaking policy or tainting trust, and supports mouse 380ms double-tap-drag
    const qsClock = createManualClock(0);
    let qsTrusted = false;
    const sQs = new GestureSession({
      clock: qsClock,
      gestures: quickScale({ onStart: (p) => { qsTrusted = p.isTrusted; } }),
    });
    sQs.dispatch(df('down', 0, [pt(50, 50, 0, 1)]));
    sQs.dispatch(df('up', 30, [], [pt(50, 50, 30, 1, { buttons: 0 })]));
    sQs.dispatch(df('up', 40, [], [pt(10, 10, 40, 9, { buttons: 0 })]));
    sQs.dispatch(makeDirectFrame('move', 50, [pt(10, 10, 50, 9, { isTrusted: false })], [pt(10, 10, 50, 9, { isTrusted: false })], { isTrusted: false }));
    sQs.dispatch(df('down', 80, [pt(50, 50, 80, 2)]));
    sQs.dispatch(df('move', 100, [pt(50, 100, 100, 2)]));
    expect(qsTrusted).toBe(true);
    sQs.dispose();

    let mouseQs = false;
    const sQsMouse = new GestureSession({ gestures: quickScale({ onStart: () => { mouseQs = true; } }) });
    sQsMouse.dispatch(df('down', 0, [pt(50, 50, 0, 1, { deviceKind: 'mouse' })]));
    sQsMouse.dispatch(df('up', 20, [], [pt(50, 50, 20, 1, { deviceKind: 'mouse', buttons: 0 })]));
    sQsMouse.dispatch(df('down', 400, [pt(50, 50, 400, 1, { deviceKind: 'mouse' })]));
    sQsMouse.dispatch(df('move', 420, [pt(50, 90, 420, 1, { deviceKind: 'mouse' })]));
    expect(mouseQs).toBe(true);
    sQsMouse.dispose();

    // 5. transform({ slopPx: 0 }) ignores zero-displacement move so tap() can win race()
    let trStarted = false;
    let tapped = false;
    const sTr0 = new GestureSession({
      gestures: race(
        tap({ onRecognize: () => { tapped = true; } }),
        transform({ slopPx: 0, onStart: () => { trStarted = true; } }),
      ),
    });
    sTr0.dispatch(df('down', 0, [pt(100, 100, 0, 1)]));
    sTr0.dispatch(df('move', 10, [pt(100, 100, 10, 1)]));
    sTr0.dispatch(df('up', 20, [], [pt(100, 100, 20, 1, { buttons: 0 })]));
    expect(trStarted).toBe(false);
    expect(tapped).toBe(true);
    sTr0.dispose();
  });

  it('fixes edge cross-axis bounds/mid-drag latch/vertical policy, swipe zero-velocity fling & frozen timeout, and pan.onActivate minPointers', () => {
    // 1. edge() rejects out-of-bounds cross-axis Y=-500 and latches resolvedEdge across mid-drag direction flip
    const edgeOut: EdgePayload[] = [];
    const sEdge = new GestureSession({
      metrics: { width: 300, height: 300, direction: 'ltr', writingMode: 'horizontal-tb' },
      gestures: edge({ edge: 'inline-start', edgeWidthPx: 30, slopPx: 4, onChange: (p) => edgeOut.push(p) }),
    });
    sEdge.dispatch(df('down', 0, [pt(10, -500, 0, 1)]));
    sEdge.dispatch(df('move', 10, [pt(30, -500, 10, 1)]));
    sEdge.dispatch(df('up', 20, [], [pt(30, -500, 20, 1, { buttons: 0 })]));
    expect(edgeOut).toHaveLength(0);

    sEdge.dispatch(df('down', 100, [pt(10, 100, 100, 2)]));
    sEdge.dispatch(df('move', 110, [pt(30, 100, 110, 2)]));
    sEdge.updateMetrics({ direction: 'rtl' });
    sEdge.dispatch(df('move', 120, [pt(50, 100, 120, 2)]));
    expect(edgeOut.map((e) => e.resolvedEdge)).toEqual(['left', 'left']);
    expect(edgeOut[1]?.progress).toBeGreaterThan(edgeOut[0]?.progress ?? 0);
    sEdge.dispose();

    // 2. swipe() mode:'fling' with minVelocityPxPerSec:0 rejects zero velocity & frozen 2F enforces maxDurationMs
    const flings: SwipePayload[] = [];
    const sFling = new GestureSession({
      gestures: swipe({ mode: 'fling', minVelocityPxPerSec: 0, maxAngleDeg: 45, minDistancePx: 30, onRecognize: (p) => flings.push(p) }),
    });
    sFling.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    sFling.dispatch(df('move', 10, [pt(40, 0, 10, 1)]));
    sFling.dispatch(df('up', 110, [], [pt(40, 0, 110, 1, { buttons: 0 })]));
    expect(flings).toHaveLength(0);
    sFling.dispose();

    let panStarted = false;
    const sFrozen = new GestureSession({
      gestures: exclusive(
        swipe({ pointers: 2, maxDurationMs: 200, minDistancePx: 20 }),
        pan({ slopPx: 4, onStart: () => { panStarted = true; } }),
      ),
    });
    sFrozen.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    sFrozen.dispatch(df('down', 10, [pt(0, 0, 10, 1), pt(0, 50, 10, 2)], [pt(0, 50, 10, 2)]));
    sFrozen.dispatch(df('move', 30, [pt(60, 0, 30, 1), pt(60, 50, 30, 2)]));
    sFrozen.dispatch(df('up', 50, [pt(60, 0, 50, 1)], [pt(60, 50, 50, 2, { buttons: 0 })]));
    sFrozen.dispatch(df('move', 300, [pt(100, 0, 300, 1)]));
    expect(panStarted).toBe(true);
    sFrozen.dispose();

    // 3. pan.onActivate() respects minPointers: 2 in sequence(hold(), pan({ minPointers: 2 }))
    const seqClock = createManualClock(0);
    let pan2FBeganOn1F = false;
    const sSeq = new GestureSession({
      clock: seqClock,
      gestures: sequence(hold({ delayMs: 100 }), pan({ pointers: 2, slopPx: 2, onStart: () => { pan2FBeganOn1F = true; } })),
    });
    sSeq.dispatch(df('down', 0, [pt(50, 50, 0, 1)]));
    seqClock.advance(100);
    sSeq.dispatch(df('move', 120, [pt(80, 50, 120, 1)]));
    expect(pan2FBeganOn1F).toBe(false);
    sSeq.dispose();
  });
});



