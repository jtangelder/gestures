import {
  type DirectContact,
  type DirectContactFrame,
  exclusive,
  GestureSession,
  MOD_CTRL,
  race,
  sequence,
  simultaneous,
  type IndirectScrollFrame,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import { describe, expect, it } from 'vitest';
import {
  hold,
  pan,
  pinch,
  quickScale,
  rotate,
  swipe,
  tap,
  transform,
  type PanPayload,
  type SwipePayload,
  type TapPayload,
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

describe('Pan, swipe, tap, and hold cases', () => {
  it('filters non-primary mouse buttons & macOS Ctrl+Left-Drag, applies per-device slop (4/6/10) & double-tap windows (500/400/300), and exposes deviceKind', () => {
    const taps: string[] = [];
    const pans: PanPayload[] = [];
    const swipes: SwipePayload[] = [];
    const transforms: TransformPayload[] = [];

    const s = new GestureSession({
      metrics: { width: 400, height: 400 },
      gestures: [
        tap({ id: 't1', taps: 1, onRecognize: (p) => taps.push(`${p.deviceKind}:${p.taps}`) }),
        pan({ id: 'p1', onStart: (p) => pans.push(p) }),
      ],
    });

    // Right-click (button: 2) and middle-click (button: 1) must not fire tap() or pan()
    s.dispatch(df('down', 0, [pt(100, 100, 0, 1, { deviceKind: 'mouse', button: 2, buttons: 2 })]));
    s.dispatch(df('up', 30, [], [pt(100, 100, 30, 1, { deviceKind: 'mouse', button: 2, buttons: 0 })]));
    s.dispatch(df('down', 60, [pt(100, 100, 60, 2, { deviceKind: 'mouse', button: 1, buttons: 4 })]));
    s.dispatch(df('move', 80, [pt(150, 100, 80, 2, { deviceKind: 'mouse', button: -1, buttons: 4 })]));
    s.dispatch(df('up', 100, [], [pt(150, 100, 100, 2, { deviceKind: 'mouse', button: 1, buttons: 0 })]));
    // macOS Ctrl + Left-Drag must not activate plain left-drag pan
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

    // Swipe and Transform expose deviceKind and policies include suppressNativeDrag
    const sRecs = swipe({ onRecognize: (p) => swipes.push(p) });
    const tRec = transform({ onStart: (p) => transforms.push(p) });
    expect(sRecs.policy.suppressNativeDrag).toBe('surface');
    expect(pinch().policy.suppressNativeDrag).toBe('surface');
    expect(rotate().policy.suppressNativeDrag).toBe('surface');

    const sSw = new GestureSession({ gestures: sRecs });
    sSw.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    sSw.dispatch(df('move', 20, [pt(40, 0, 20, 1)]));
    sSw.dispatch(df('move', 40, [pt(90, 0, 40, 1)]));
    sSw.dispatch(df('up', 50, [], [pt(90, 0, 50, 1)]));
    expect(swipes[0]?.deviceKind).toBe('touch');

    const sTr = new GestureSession({ gestures: tRec });
    sTr.dispatch(df('down', 0, [pt(50, 50, 0, 1, { deviceKind: 'mouse' })]));
    sTr.dispatch(df('move', 16, [pt(70, 50, 16, 1, { deviceKind: 'mouse' })]));
    expect(transforms[0]?.deviceKind).toBe('mouse');
  });

  it('slopPx:0 ignores dist===0, semantic zero-delta skipped, chord updates async/tap/hold, hold supports per-device delay & suppressSelection', async () => {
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

    // orthogonal semantic nudge on axis: 'x' pan emits 0 events (no bogus 0,0 onChange)
    const semMoves: PanPayload[] = [];
    const sSem = new GestureSession({ gestures: pan({ axis: 'x', onChange: (p) => semMoves.push(p) }) });
    sSem.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 0, deltaY: 24, timeStamp: 10, isTrusted: true });
    expect(semMoves).toHaveLength(0);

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

    // 3. Strict axis lock: 300px horizontal pan followed by 25px 90-degree vertical turn stays locked to 'x'
    let turnLast: PanPayload | undefined;
    const sTurn = new GestureSession({
      gestures: pan({ axis: 'lock', slopPx: 4, onChange: (p) => { turnLast = p; } }),
    });
    sTurn.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    for (let i = 1; i <= 10; i++) {
      sTurn.dispatch(df('move', i * 16, [pt(i * 30, 0, i * 16, 1)]));
    }
    sTurn.dispatch(df('move', 176, [pt(300, 12, 176, 1)]));
    sTurn.dispatch(df('move', 192, [pt(300, 25, 192, 1)]));
    expect(turnLast?.lockedAxis).toBe('x');
    expect(turnLast?.totalY).toBe(0);

    let scrubLast: PanPayload | undefined;
    const sScrub = new GestureSession({
      gestures: pan({ axis: 'lock', slopPx: 4, onChange: (p) => { scrubLast = p; } }),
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

  it('handles swipe zero-velocity fling & frozen timeout, and pan.onActivate minPointers', () => {
    // 1. swipe() mode:'fling' with minVelocityPxPerSec:0 rejects zero velocity & frozen 2F enforces maxDurationMs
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

  it('pan ignores stray indirect wheel frames while a direct touch is in possible state', () => {
    const starts: number[] = [];
    const session = new GestureSession({
      gestures: pan({ axis: 'x', slopPx: 10, onStart: (p) => starts.push(p.totalX) }),
    });
    session.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    // Vertical wheel event arrives while direct touch is sub-slop possible (axis mismatch would fail pan)
    session.dispatch({
      kind: 'indirect',
      modality: 'scroll',
      phase: 'move',
      timeStamp: 10,
      x: 0,
      y: 0,
      deltaX: 0,
      deltaY: 50,
      isMomentum: false,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    });
    // Also a stray wheel end frame
    session.dispatch({
      kind: 'indirect',
      modality: 'scroll',
      phase: 'end',
      timeStamp: 20,
      x: 0,
      y: 0,
      deltaX: 0,
      deltaY: 0,
      isMomentum: false,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    });
    // Direct touch now exceeds slop -> must still begin
    session.dispatch(df('move', 30, [pt(20, 0, 30, 1)]));
    expect(starts.length).toBe(1);
    session.dispose();
  });

  it('tap semantic action defaults coordinates to metrics originX/originY + half width/height', () => {
    let hit: { x: number; y: number } | null = null;
    const session = new GestureSession({
      metrics: { width: 200, height: 100, originX: 50, originY: 30 },
      gestures: tap({ onRecognize: (p) => { hit = { x: p.x, y: p.y }; } }),
    });
    session.dispatch({ kind: 'semantic', action: 'tap', timeStamp: 10, isTrusted: true });
    expect(hit).toEqual({ x: 150, y: 80 });
    session.dispose();
  });

  it('multi-pointer hold and swipe stay possible when 1st finger jitters before 2nd finger lands', () => {
    const clock = createManualClock(0);
    const events: string[] = [];
    const sHold = new GestureSession({
      clock,
      gestures: exclusive(
        hold({ pointers: 2, delayMs: 200, onStart: () => events.push('hold2') }),
        tap({ pointers: 1, onRecognize: () => events.push('tap1') }),
      ),
    });
    // Finger 1 lands, jitters 1px, then Finger 2 lands -> hold2 must stay possible and activate after delayMs
    const c1 = pt(50, 50, 0, 1);
    const c1m = pt(51, 50, 10, 1);
    sHold.dispatch(df('down', 0, [c1]));
    sHold.dispatch(df('move', 10, [c1m]));
    const c2 = pt(100, 50, 20, 2, { isPrimary: false });
    sHold.dispatch(df('down', 20, [c1m, c2], [c2]));
    clock.advance(200);
    expect(events).toEqual(['hold2']);
    sHold.dispose();

    // Direct check on hold({pointers:2}) and swipe({pointers:2}) recognizer return state on 1-finger move
    const h2 = hold({ pointers: 2 });
    const sw2 = swipe({ pointers: 2 });
    const stubCtx = {
      surfaceId: 1 as never,
      metrics: {
        width: 300,
        height: 300,
        visualScale: 1,
        reducedMotion: false,
        direction: 'ltr' as const,
      },
      scheduleTimer: () => 1 as never,
      cancelTimer: () => {},
      yieldBoundary: () => false,
      requestCapture: () => {},
      syncPolicy: () => {},
    };
    expect(h2.onFrame(df('down', 0, [c1]), stubCtx).state).toBe('possible');
    expect(h2.onFrame(df('move', 10, [c1m]), stubCtx).state).toBe('possible');
    expect(sw2.onFrame(df('down', 0, [c1]), stubCtx).state).toBe('possible');
    expect(sw2.onFrame(df('move', 10, [c1m]), stubCtx).state).toBe('possible');
  });

  describe('pan, tap, and hold edge cases', () => {
    const pt = makeContact;
    const df = makeDirectFrame;

    it('pan honors 30deg lock cone, negates trackpad scroll polarity, ends on rejected momentum, preserves wheel release velocity, and avoids canConsume wind-up debt', () => {
      // 1. Default 30 deg lock cone must REJECT a 40-deg drag for axis: 'x'
      const started: PanPayload[] = [];
      const sAngle = new GestureSession({
        gestures: pan({ axis: 'x', slopPx: 10, onStart: (p) => started.push(p) }),
      });
      sAngle.dispatch(df('down', 0, [pt(0, 0, 0)]));
      // 40 deg: dx=15, dy=12.6 (tan 40 = 0.84 > tan 30 = 0.577)
      sAngle.dispatch(df('move', 16, [pt(15, 12.6, 16)]));
      expect(started).toHaveLength(0);

      // 2. Trackpad wheel scroll polarity matches direct touch (deltaY=+20 -> handle deltaY=-20),
      //    release velocity is computed at last wheel tick (not +150ms idle lag), and rejected momentum ends cleanly.
      const wheelEvs: Array<{ state: string; p: PanPayload }> = [];
      const sWheel = new GestureSession({
        gestures: pan({
          axis: 'y',
          acceptMomentum: false,
          onStart: (p) => wheelEvs.push({ state: 'start', p }),
          onChange: (p) => wheelEvs.push({ state: 'change', p }),
          onEnd: (p) => wheelEvs.push({ state: 'end', p }),
        }),
      });
      const baseW: IndirectScrollFrame = {
        kind: 'indirect',
        modality: 'scroll',
        phase: 'start',
        timeStamp: 100,
        x: 50,
        y: 50,
        deltaX: 0,
        deltaY: 20,
        isMomentum: false,
        isDiscrete: false,
        isTrusted: true,
        modifiers: 0,
      };
      sWheel.dispatch(baseW);
      sWheel.dispatch({ ...baseW, phase: 'move', timeStamp: 116, deltaY: 24 });
      sWheel.dispatch({ ...baseW, phase: 'move', timeStamp: 132, deltaY: 28 });
      // First momentum frame when acceptMomentum=false must END cleanly with non-zero release velocity
      sWheel.dispatch({ ...baseW, phase: 'move', timeStamp: 148, deltaY: 20, isMomentum: true });
      expect(wheelEvs[0]?.p.deltaY).toBe(-20);
      expect(wheelEvs.at(-1)?.state).toBe('end');
      expect(wheelEvs.at(-1)?.p.vy).toBeLessThan(-500);
      expect(sWheel.isActive).toBe(false);

      // 3. canConsume boundary clamping does not accumulate phantom wind-up debt
      const moves: PanPayload[] = [];
      let clamped = true;
      const sClamp = new GestureSession({
        gestures: pan({
          axis: 'x',
          slopPx: 0,
          canConsume: (dx) => (clamped && dx > 0 ? { consumedX: 0, consumedY: 0 } : { consumedX: dx, consumedY: 0 }),
          onChange: (p) => moves.push(p),
        }),
      });
      sClamp.dispatch(df('down', 0, [pt(0, 0, 0)]));
      sClamp.dispatch(df('move', 16, [pt(-10, 0, 16)])); // totalX = -10
      sClamp.dispatch(df('move', 32, [pt(40, 0, 32)])); // +50 clamped -> 0 consumed
      clamped = false;
      sClamp.dispatch(df('move', 48, [pt(45, 0, 48)])); // only +5 incremental delta, NOT +55 wind-up!
      expect(moves.at(-1)?.deltaX).toBeCloseTo(5, 4);
    });

    it('pan survives partial cancel on multi-finger drag and avoids smoothstep reversal jump', () => {
      const events: string[] = [];
      const pMoves: PanPayload[] = [];
      const s = new GestureSession({
        gestures: pan({
          axis: 'both',
          pointers: 1,
          slopPx: 10,
          onStart: () => {
            events.push('start');
          },
          onChange: (p) => {
            events.push('change');
            pMoves.push(p);
          },
          onCancel: () => events.push('cancel'),
        }),
      });
      const f1 = pt(0, 0, 0, 1);
      const f2 = pt(100, 0, 0, 2);
      s.dispatch(df('down', 0, [f1, f2]));
      s.dispatch(df('move', 16, [pt(20, 0, 16, 1), pt(120, 0, 16, 2)]));
      // Partial cancel drops f2 while f1 survives -> pan stays active
      s.dispatch(df('cancel', 32, [pt(20, 0, 32, 1)], [pt(120, 0, 32, 2)]));
      expect(events).not.toContain('cancel');
      expect(s.isActive).toBe(true);
      // Reverse slightly during catch-up: totalX must move monotonically backwards, never un-blend slop
      const beforeRev = pMoves.at(-1)?.totalX ?? 0;
      s.dispatch(df('move', 48, [pt(15, 0, 48, 1)]));
      expect((pMoves.at(-1)?.totalX ?? 0) - beforeRev).toBeCloseTo(-5, 3);
    });

    it('tap unblocks exclusive(dbl, sgl) on semantic tap, handles 2F staggered lift, uses 12px desktop interTapSlop, and propagates policy', () => {
      // 1. exclusive(dbl, sgl) + semantic tap -> sgl fires immediately
      const hits: string[] = [];
      const dbl = tap({ taps: 2, onRecognize: () => hits.push('dbl') });
      const sgl = tap({ taps: 1, onRecognize: () => hits.push('sgl') });
      expect(dbl.policy.suppressDoubleTapZoom).toBe(true);
      expect(tap({ pointers: 2 }).policy.claimPinchZoom).toBe(true);
      const sEx = new GestureSession({ gestures: exclusive(dbl, sgl) });
      sEx.dispatch({ kind: 'semantic', action: 'tap', timeStamp: 10, isTrusted: true });
      expect(hits).toEqual(['sgl']);

      // 2. 2F tap with staggered finger lift & slight move on remaining finger succeeds at 2F centroid
      const twoFTaps: TapPayload[] = [];
      const s2 = new GestureSession({ gestures: tap({ pointers: 2, onRecognize: (p) => twoFTaps.push(p) }) });
      s2.dispatch(df('down', 0, [pt(100, 100, 0, 1), pt(200, 100, 0, 2)]));
      // Finger 2 lifts first; finger 1 jitters 2px while still down
      s2.dispatch(df('up', 40, [pt(100, 100, 40, 1)], [pt(200, 100, 40, 2)]));
      s2.dispatch(df('move', 50, [pt(102, 100, 50, 1)]));
      s2.dispatch(df('up', 60, [], [pt(102, 100, 60, 1)]));
      expect(twoFTaps).toHaveLength(1);
      expect(twoFTaps[0]?.x).toBeCloseTo(150, 1);

      // 3. Mouse double-tap rejects 40px inter-tap jump (desktop default 12px, not 100px touch)
      const clock = createManualClock(0);
      const mouseDbl: TapPayload[] = [];
      const sMouse = new GestureSession({ clock, gestures: tap({ taps: 2, onRecognize: (p) => mouseDbl.push(p) }) });
      sMouse.dispatch(df('down', 0, [pt(10, 10, 0, 1, { deviceKind: 'mouse' })]));
      sMouse.dispatch(df('up', 30, [], [pt(10, 10, 30, 1, { deviceKind: 'mouse' })]));
      sMouse.dispatch(df('down', 100, [pt(50, 10, 100, 2, { deviceKind: 'mouse' })]));
      sMouse.dispatch(df('up', 130, [], [pt(50, 10, 130, 2, { deviceKind: 'mouse' })]));
      expect(mouseDbl).toHaveLength(0);
    });

    it('swipe avoids 2F stationary false-fire on staggered lift and unblocks exclusive(swipe2, tap)', () => {
      const swipes: SwipePayload[] = [];
      const taps: TapPayload[] = [];
      const s = new GestureSession({
        gestures: exclusive(
          swipe({ pointers: 2, onRecognize: (p) => swipes.push(p) }),
          tap({ pointers: 1, onRecognize: (p) => taps.push(p) }),
        ),
      });
      // 1F tap must not be blocked forever by swipe({ pointers: 2 })
      s.dispatch(df('down', 0, [pt(100, 100, 0, 1)]));
      s.dispatch(df('up', 30, [], [pt(100, 100, 30, 1)]));
      expect(taps).toHaveLength(1);

      // Stationary 2F tap with wide span (200px) and staggered lift must not fire a swipe
      s.dispatch(df('down', 100, [pt(100, 100, 100, 2), pt(300, 100, 100, 3)]));
      s.dispatch(df('up', 120, [pt(100, 100, 120, 2)], [pt(300, 100, 120, 3)]));
      s.dispatch(df('up', 130, [], [pt(100, 100, 130, 2)]));
      expect(swipes).toHaveLength(0);
    });

    it('retrospective exclusive(doubleTap, singleTap) flush does not block a subsequent pan or tap stroke', () => {
      const clock = createManualClock(0);
      const log: string[] = [];
      const s = new GestureSession({
        clock,
        gestures: [
          exclusive(
            tap({ id: 'dbl', taps: 2, onRecognize: () => log.push('dbl') }),
            tap({ id: 'sgl', taps: 1, onRecognize: (p) => log.push(`sgl@${Math.round(p.x)}`) }),
          ),
          pan({
            id: 'pan',
            onStart: () => log.push('pan:start'),
            onEnd: () => log.push('pan:end'),
          }),
        ],
      });

      // Case 1: Mouse tap at x=50, then 100ms later touch drag at x=200 (fails dbl on down -> retrospective sgl@50)
      s.dispatch(df('down', 0, [pt(50, 50, 0, 1, { deviceKind: 'mouse' })]));
      s.dispatch(df('up', 20, [], [pt(50, 50, 20, 1, { deviceKind: 'mouse' })]));
      expect(log).toEqual([]); // single tap deferred waiting on dbl ITI

      clock.set(120);
      s.dispatch(df('down', 120, [pt(200, 100, 120, 2, { deviceKind: 'touch' })]));
      s.dispatch(df('move', 136, [pt(240, 100, 136, 2, { deviceKind: 'touch' })]));
      s.dispatch(df('up', 152, [], [pt(240, 100, 152, 2, { deviceKind: 'touch' })]));
      expect(log).toEqual(['sgl@50', 'pan:start', 'pan:end']);

      // Case 2: Touch tap at x=100, then 100ms later touch down at SAME spot (x=100) and drag past slop (fails dbl on move)
      log.length = 0;
      clock.set(500);
      s.dispatch(df('down', 500, [pt(100, 100, 500, 3)]));
      s.dispatch(df('up', 520, [], [pt(100, 100, 520, 3)]));
      expect(log).toEqual([]);

      clock.set(600);
      s.dispatch(df('down', 600, [pt(100, 100, 600, 4)]));
      s.dispatch(df('move', 620, [pt(150, 100, 620, 4)]));
      s.dispatch(df('up', 640, [], [pt(150, 100, 640, 4)]));
      expect(log).toEqual(['sgl@100', 'pan:start', 'pan:end']);

      // Case 3: Tap at x=50, then 100ms later tap at x=300 (> interTapSlop) -> both single taps recognize
      log.length = 0;
      clock.set(1200);
      s.dispatch(df('down', 1200, [pt(50, 50, 1200, 5)]));
      s.dispatch(df('up', 1220, [], [pt(50, 50, 1220, 5)]));
      clock.set(1300);
      s.dispatch(df('down', 1300, [pt(300, 50, 1300, 6)]));
      s.dispatch(df('up', 1320, [], [pt(300, 50, 1320, 6)]));
      expect(log).toEqual(['sgl@50', 'sgl@300']);
    });
  });

  it('supports callback shorthand on tap, swipe, and pan alongside options-object hold', () => {
    const clock = createManualClock(0);
    const hits: string[] = [];
    const session = new GestureSession({
      clock,
      metrics: { width: 400, height: 300 },
      gestures: simultaneous(
        tap(() => hits.push('tap')),
        swipe(() => hits.push('swipe')),
        hold({ onStart: () => hits.push('hold') }),
        pan(() => hits.push('pan')),
      ),
    });

    // Quick tap at x=100
    session.dispatch(df('down', 0, [pt(100, 100, 0, 1)]));
    session.dispatch(df('up', 40, [], [pt(100, 100, 40, 1)]));
    expect(hits).toEqual(['tap']);

    // Hold for 450ms at x=100
    hits.length = 0;
    clock.set(100);
    session.dispatch(df('down', 100, [pt(100, 100, 100, 2)]));
    clock.advance(450);
    session.dispatch(df('up', 550, [], [pt(100, 100, 550, 2)]));
    expect(hits).toContain('hold');

    // Fast swipe from left edge (x=5 -> x=160 in 40ms) fires pan and swipe
    hits.length = 0;
    clock.set(700);
    session.dispatch(df('down', 700, [pt(5, 100, 700, 3)]));
    session.dispatch(df('move', 720, [pt(80, 100, 720, 3)]));
    session.dispatch(df('move', 740, [pt(160, 100, 740, 3)]));
    session.dispatch(df('up', 745, [], [pt(160, 100, 745, 3)]));
    expect(hits).toContain('pan');
    expect(hits).toContain('swipe');
    session.dispose();
  });

  it('rejects 1-finger semantic tap for tap({ pointers: 2 })', () => {
    let taps = 0;
    const s = new GestureSession({
      gestures: tap({ pointers: 2, onRecognize: () => taps++ }),
    });
    s.dispatch({ kind: 'semantic', action: 'tap', timeStamp: 10, isTrusted: true });
    expect(taps).toBe(0);
    s.dispose();
  });

  it('handles sub-pixel jitter after hold handoff in sequence(hold, pan({ axis })) without wrong-locking or subtracting slop', () => {
    for (const axis of ['lock', 'x'] as const) {
      const clock = createManualClock(0);
      const events: PanPayload[] = [];
      const s = new GestureSession({
        clock,
        gestures: sequence(hold({ delayMs: 200 }), pan({ axis, onChange: (p) => events.push(p), onStart: (p) => events.push(p) })),
      });
      s.dispatch(df('down', 0, [pt(50, 50, 0, 1)]));
      clock.advance(200);
      // 0.3px vertical jitter immediately after handoff must NOT fail axis:'x' or wrong-lock axis:'lock'
      s.dispatch(df('move', 216, [pt(50, 50.3, 216, 1)]));
      expect(events).toHaveLength(0);
      // Clear 5px horizontal move locks cleanly to x with zero slop subtraction
      s.dispatch(df('move', 232, [pt(55, 50.3, 232, 1)]));
      expect(events[0]?.lockedAxis).toBe('x');
      expect(events[0]?.deltaX).toBe(5);
      expect(events[0]?.startX).toBe(50);
      expect(events[0]?.startY).toBe(50);
      s.dispose();
    }
  });

  it('stays possible when pan({ canConsume }) rejects initial drag with no yielding ancestor', () => {
    let began = 0;
    const s = new GestureSession({
      gestures: pan({
        axis: 'x',
        slopPx: 4,
        canConsume: () => ({ consumedX: 0, consumedY: 0 }),
        onStart: () => began++,
      }),
    });
    s.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    s.dispatch(df('move', 16, [pt(4, 0, 16, 1)]));
    expect(began).toBe(0);
    expect(s.isActive).toBe(false);
    s.dispose();
  });

  it('ignores blocked mouse button epochs so they do not leak into pan geometry, and emits semantic center + 0 pointers', () => {
    const pans: PanPayload[] = [];
    const s = new GestureSession({
      metrics: { width: 200, height: 100, originX: 10, originY: 20 },
      gestures: pan({ axis: 'x', slopPx: 0, buttons: [0], onStart: (p) => pans.push(p), onChange: (p) => pans.push(p) }),
    });
    s.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 12, deltaY: 0, timeStamp: 0, isTrusted: true });
    expect(pans[0]?.x).toBe(110);
    expect(pans[0]?.y).toBe(70);
    expect(pans[0]?.startX).toBe(110);
    expect(pans[0]?.startY).toBe(70);
    expect(pans[0]?.pointers).toBe(0);

    pans.length = 0;
    const left = pt(0, 0, 10, 1, { deviceKind: 'mouse', button: 0, buttons: 1 });
    const right = pt(100, 0, 20, 2, { deviceKind: 'mouse', button: 2, buttons: 3 });
    s.dispatch(df('down', 10, [left], [left]));
    s.dispatch(df('move', 20, [pt(5, 0, 20, 1, { deviceKind: 'mouse', button: 0, buttons: 1 })]));
    s.dispatch(df('down', 30, [pt(5, 0, 30, 1, { deviceKind: 'mouse', button: 0, buttons: 3 }), right], [right]));
    s.dispatch(
      df('move', 40, [
        pt(10, 0, 40, 1, { deviceKind: 'mouse', button: 0, buttons: 3 }),
        pt(200, 0, 40, 2, { deviceKind: 'mouse', button: 2, buttons: 3 }),
      ]),
    );
    expect(pans.at(-1)?.totalX).toBe(10);
    expect(pans.at(-1)?.pointers).toBe(1);
    s.dispose();
  });

  it('skips ignored-epoch-only moves and rebases batched up in pan, and fixes hold policy/shorthand/ended pointers', () => {
    // 1. hold policy + shorthand + ended.pointers
    expect(hold().policy.suppressNativeDrag).toBe('surface');
    const clock = createManualClock(0);
    const holdEvents: Array<{ stage: string; pointers: number }> = [];
    const sHold = new GestureSession({
      clock,
      gestures: hold((p) => holdEvents.push({ stage: p.stage, pointers: p.pointers })),
    });
    sHold.dispatch(df('down', 0, [pt(10, 10, 0, 1)]));
    clock.advance(450);
    expect(holdEvents).toEqual([{ stage: 'held', pointers: 1 }]);
    sHold.dispose();

    const holdEnds: number[] = [];
    const c2 = createManualClock(0);
    const sHoldEnd = new GestureSession({
      clock: c2,
      gestures: hold({ delayMs: 100, onEnd: (p) => holdEnds.push(p.pointers) }),
    });
    const f1 = pt(10, 10, 0, 1);
    sHoldEnd.dispatch(df('down', 0, [f1], [f1]));
    c2.advance(120);
    sHoldEnd.dispatch(df('up', 140, [], [f1]));
    expect(holdEnds).toEqual([0]);
    sHoldEnd.dispose();

    // 2. Ignored mouse-epoch move does not emit spurious pan onChange or corrupt velocity
    let changeCount = 0;
    const sPan = new GestureSession({
      gestures: pan({
        axis: 'x',
        slopPx: 0,
        buttons: [0],
        onChange: () => {
          changeCount++;
        },
      }),
    });
    const touch1 = pt(0, 0, 0, 1, { deviceKind: 'touch', button: 0, buttons: 1 });
    const mouse2 = pt(100, 0, 16, 2, { deviceKind: 'mouse', button: 2, buttons: 2 });
    sPan.dispatch(df('down', 0, [touch1], [touch1]));
    sPan.dispatch(df('move', 16, [pt(20, 0, 16, 1, { deviceKind: 'touch', button: 0, buttons: 1 })]));
    expect(changeCount).toBe(1);
    sPan.dispatch(df('down', 20, [pt(20, 0, 20, 1), mouse2], [mouse2]));
    const moveOnlyIgnored = df(
      'move',
      32,
      [pt(20, 0, 20, 1), pt(150, 0, 32, 2, { deviceKind: 'mouse', button: 2, buttons: 2 })],
      [pt(150, 0, 32, 2, { deviceKind: 'mouse', button: 2, buttons: 2 })],
    );
    sPan.dispatch(moveOnlyIgnored);
    expect(changeCount).toBe(1);

    // Batched up lifting both ignored mouse2 and one of two active touches still rebases remaining touch
    const touch3 = pt(60, 0, 40, 3, { deviceKind: 'touch', button: 0, buttons: 1 });
    sPan.dispatch(df('down', 40, [pt(20, 0, 40, 1), pt(150, 0, 40, 2, { deviceKind: 'mouse', button: 2, buttons: 2 }), touch3], [touch3]));
    sPan.dispatch(
      df(
        'up',
        50,
        [pt(20, 0, 50, 1)],
        [pt(150, 0, 50, 2, { deviceKind: 'mouse', button: 2, buttons: 0 }), touch3],
      ),
    );
    sPan.dispatch(df('move', 66, [pt(30, 0, 66, 1)]));
    expect(changeCount).toBe(2);
    sPan.dispose();
  });
});
