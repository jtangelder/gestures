import { describe, expect, it } from 'vitest';
import {
  asContactEpoch,
  exclusive,
  GestureSession,
  race,
  type DirectContact,
  type DirectContactFrame,
  type IndirectPinchFrame,
  type IndirectRotateFrame,
  type IndirectScrollFrame,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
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
  type QuickScalePayload,
  type StrokePoint,
  type SwipePayload,
  type TapPayload,
  type TransformPayload,
} from '../src/index.js';

function pt(
  x: number,
  y: number,
  t: number,
  epoch = 1,
  overrides: Partial<DirectContact> = {},
): DirectContact {
  return {
    epoch: asContactEpoch(epoch),
    pointerId: epoch,
    deviceKind: 'touch',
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
    ...overrides,
  };
}

function df(
  phase: DirectContactFrame['phase'],
  t: number,
  active: DirectContact[],
  changed: DirectContact[] = active,
  overrides: Partial<DirectContactFrame> = {},
): DirectContactFrame {
  return {
    kind: 'direct',
    phase,
    timeStamp: t,
    changed,
    active,
    coalesced: changed,
    predicted: [],
    isTrusted: true,
    modifiers: 0,
    ...overrides,
  };
}

describe('@gestures/recognizers audit regressions', () => {
  it('pan honors 30deg lockAngleDeg, negates trackpad scroll polarity, ends on rejected momentum, preserves wheel release velocity, and avoids canConsume wind-up debt', () => {
    // 1. Default lockAngleDeg = 30 deg must REJECT a 40-deg drag for axis: 'x'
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
        catchUpDistancePx: 0,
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
        catchUpDistancePx: 30,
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
    // Partial cancel drops f2 while f1 survives -> pan stays active (W19)
    s.dispatch(df('cancel', 32, [pt(20, 0, 32, 1)], [pt(120, 0, 32, 2)]));
    expect(events).not.toContain('cancel');
    expect(s.isActive).toBe(true);
    // Reverse slightly during catch-up: totalX must move monotonically backwards, never un-blend slop
    const beforeRev = pMoves.at(-1)?.totalX ?? 0;
    s.dispatch(df('move', 48, [pt(15, 0, 48, 1)]));
    expect((pMoves.at(-1)?.totalX ?? 0) - beforeRev).toBeCloseTo(-5, 3);
  });

  it('tap unblocks exclusive(dbl, sgl) on semantic tap, handles 2F staggered lift, uses 12px desktop interTapSlop, and propagates policy', () => {
    // 1. exclusive(dbl, sgl) + semantic tap -> sgl fires immediately!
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

    // Stationary 2F tap with wide span (200px) and staggered lift must NOT fire a swipe!
    s.dispatch(df('down', 100, [pt(100, 100, 100, 2), pt(300, 100, 100, 3)]));
    s.dispatch(df('up', 120, [pt(100, 100, 120, 2)], [pt(300, 100, 120, 3)]));
    s.dispatch(df('up', 130, [], [pt(100, 100, 130, 2)]));
    expect(swipes).toHaveLength(0);
  });

  it('hold fails 2F hold on symmetric pinch, cancels on finger drop below targetPtrs, and unblocks exclusive(hold2, tap)', () => {
    const clock = createManualClock(0);
    const holds: string[] = [];
    const taps: string[] = [];
    const h2 = hold({ pointers: 2, delayMs: 200, onStart: () => holds.push('held') });
    expect(h2.policy.suppressSelection).toBe('surface');
    const s = new GestureSession({
      clock,
      gestures: exclusive(h2, tap({ pointers: 1, onRecognize: () => taps.push('tap') })),
    });
    // 1F tap unblocked when 2F hold fails on up
    s.dispatch(df('down', 0, [pt(100, 100, 0, 1)]));
    s.dispatch(df('up', 30, [], [pt(100, 100, 30, 1)]));
    expect(taps).toEqual(['tap']);

    // Symmetric 2F pinch (centroid stays fixed at 150, 100, each finger moves 40px) must FAIL 2F hold!
    clock.set(100);
    s.dispatch(df('down', 100, [pt(100, 100, 100, 2), pt(200, 100, 100, 3)]));
    s.dispatch(df('move', 130, [pt(60, 100, 130, 2), pt(240, 100, 130, 3)]));
    clock.advance(250);
    expect(holds).toEqual([]);

    // Dropping 1 of 2 fingers before delayMs must cancel hold timer
    clock.set(500);
    s.dispatch(df('down', 500, [pt(100, 100, 500, 4), pt(200, 100, 500, 5)]));
    s.dispatch(df('up', 550, [pt(100, 100, 550, 4)], [pt(200, 100, 550, 5)]));
    clock.advance(250);
    expect(holds).toEqual([]);
  });

  it('pinch and rotate do not falsely claim Safari no-op gesturestart in race([pinch, rotate]) and transform negates wheel + guards momentum', () => {
    // 1. Safari trackpad pure rotation emits gesturestart(scale=1, rot=0) -> gesturechange(scale=1, rot=0.3)
    const winners: string[] = [];
    const sRace = new GestureSession({
      gestures: race(
        pinch({ onStart: () => winners.push('pinch') }),
        rotate({ onStart: () => winners.push('rotate') }),
      ),
    });
    const pStart: IndirectPinchFrame = {
      kind: 'indirect',
      modality: 'pinch',
      phase: 'start',
      timeStamp: 10,
      x: 100,
      y: 100,
      deltaScale: 1,
      scale: 1,
      deltaRotationRad: 0,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    };
    const rStart: IndirectRotateFrame = {
      kind: 'indirect',
      modality: 'rotate',
      phase: 'start',
      timeStamp: 10,
      x: 100,
      y: 100,
      deltaRotationRad: 0,
      rotationRad: 0,
      isTrusted: true,
      modifiers: 0,
    };
    sRace.dispatch(pStart);
    sRace.dispatch(rStart);
    sRace.dispatch({ ...pStart, phase: 'move', timeStamp: 26, deltaScale: 1, scale: 1, deltaRotationRad: 0.3 });
    sRace.dispatch({ ...rStart, phase: 'move', timeStamp: 26, deltaRotationRad: 0.3, rotationRad: 0.3 });
    expect(winners).toEqual(['rotate']);

    // 2. transform negates wheel scroll deltas and ignores momentum scroll when acceptMomentum is false
    const tOut: TransformPayload[] = [];
    const sTrans = new GestureSession({
      gestures: transform({ onChange: (p) => tOut.push(p), onEnd: (p) => tOut.push(p) }),
    });
    const wScroll: IndirectScrollFrame = {
      kind: 'indirect',
      modality: 'scroll',
      phase: 'start',
      timeStamp: 10,
      x: 50,
      y: 50,
      deltaX: 15,
      deltaY: 25,
      isMomentum: false,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    };
    sTrans.dispatch(wScroll);
    expect(tOut[0]?.deltaX).toBe(-15);
    expect(tOut[0]?.deltaY).toBe(-25);
    sTrans.dispatch({ ...wScroll, phase: 'move', timeStamp: 26, isMomentum: true });
    expect(sTrans.isActive).toBe(false);
  });

  it('edge supports logical inline-start, excludeSafeArea=false, slop-free start, and quickScale enforces vertical cone + incremental deltaY / cumulative totalY', () => {
    // 1. RTL inline-start resolves to physical right edge, and excludeSafeArea=false ignores safeInsets
    const edgeEvs: EdgePayload[] = [];
    const sEdge = new GestureSession({
      metrics: { width: 400, height: 800, direction: 'rtl', safeInsets: { top: 0, right: 40, bottom: 0, left: 40 } },
      gestures: edge({ edge: 'inline-start', edgeWidthPx: 24, slopPx: 10, excludeSafeArea: false, onStart: (p) => edgeEvs.push(p) }),
    });
    // With excludeSafeArea=false, right edge zone is [376..400], NOT [336..400]!
    sEdge.dispatch(df('down', 0, [pt(390, 200, 0)]));
    sEdge.dispatch(df('move', 16, [pt(375, 200, 16)])); // 15px inward, slop 10px -> began deltaX = -5 (not -15 jump!)
    expect(edgeEvs).toHaveLength(1);
    expect(edgeEvs[0]?.resolvedEdge).toBe('right');
    expect(edgeEvs[0]?.deltaX).toBeCloseTo(-5, 3);

    // 2. quickScale rejects horizontal drag on tap-2 and separates incremental deltaY from cumulative totalY
    const clock = createManualClock(0);
    const qs: QuickScalePayload[] = [];
    const sQs = new GestureSession({
      clock,
      gestures: quickScale({ dragSlopPx: 8, onChange: (p) => qs.push(p), onEnd: (p) => qs.push(p) }),
    });
    // Horizontal drag fails vertical cone
    sQs.dispatch(df('down', 0, [pt(100, 100, 0, 1)]));
    sQs.dispatch(df('up', 40, [], [pt(100, 100, 40, 1)]));
    sQs.dispatch(df('down', 120, [pt(100, 100, 120, 2)]));
    sQs.dispatch(df('move', 140, [pt(140, 110, 140, 2)])); // dx=40 > dy=10 -> fails!
    expect(qs).toHaveLength(0);

    // Vertical drag starts smoothly without slop jump; deltaY is per-frame step, totalY is cumulative
    clock.set(500);
    sQs.dispatch(df('down', 500, [pt(100, 100, 500, 3)]));
    sQs.dispatch(df('up', 540, [], [pt(100, 100, 540, 3)]));
    sQs.dispatch(df('down', 620, [pt(100, 100, 620, 4)]));
    sQs.dispatch(df('move', 650, [pt(100, 118, 650, 4)])); // dy=18, slop=8 -> effective totalY=10, deltaY=10
    sQs.dispatch(df('move', 666, [pt(100, 128, 666, 4)])); // +10 -> totalY=20, deltaY=10
    sQs.dispatch(df('up', 680, [], [pt(100, 128, 680, 4)])); // end -> deltaY=0, totalY=20
    expect(qs[0]?.deltaY).toBeCloseTo(10, 4);
    expect(qs[0]?.totalY).toBeCloseTo(10, 4);
    expect(qs[1]?.deltaY).toBeCloseTo(10, 4);
    expect(qs[1]?.totalY).toBeCloseTo(20, 4);
    expect(qs.at(-1)?.deltaY).toBeCloseTo(0, 4);
    expect(qs.at(-1)?.totalY).toBeCloseTo(20, 4);

    // 3. Natural slightly-angled vertical drag (dist >= dragSlop while |dy| < dragSlop on crossing frame) MUST NOT fail quickScale
    const angled: QuickScalePayload[] = [];
    const sAngled = new GestureSession({
      clock,
      gestures: quickScale({ dragSlopPx: 8, onChange: (p) => angled.push(p) }),
    });
    clock.set(1000);
    sAngled.dispatch(df('down', 1000, [pt(100, 100, 1000, 5)]));
    sAngled.dispatch(df('up', 1040, [], [pt(100, 100, 1040, 5)]));
    sAngled.dispatch(df('down', 1120, [pt(100, 100, 1120, 6)]));
    // dx=2.5, dy=7.8 -> hypot=8.19 >= 8, angle ~18deg (inside 45deg cone), |dy|=7.8 < 8
    sAngled.dispatch(df('move', 1136, [pt(102.5, 107.8, 1136, 6)]));
    sAngled.dispatch(df('move', 1152, [pt(106, 138, 1152, 6)]));
    sAngled.dispatch(df('up', 1168, [], [pt(106, 138, 1168, 6)]));
    expect(angled.length).toBeGreaterThanOrEqual(2);
    expect(angled[0]?.scale).toBeCloseTo(1, 5);
    expect(angled.at(-1)?.scale).toBeGreaterThan(1.2);

    // 4. quickScale only claims claimPinchZoom during await-tap2 -> scaling, keeping idle scroll unlocked (manipulation)
    const policyHistory: boolean[] = [];
    const sPol = new GestureSession({
      clock,
      gestures: quickScale({ dragSlopPx: 8 }),
      onPolicyChange: (pol) => policyHistory.push(Boolean(pol.claimPinchZoom)),
    });
    expect(sPol.policy.claimPinchZoom).toBeFalsy();
    expect(sPol.policy.suppressDoubleTapZoom).toBe(true);

    // Tap #1 down -> still not claiming pinch-zoom (1F vertical swipe can scroll natively)
    clock.set(2000);
    sPol.dispatch(df('down', 2000, [pt(100, 100, 2000, 7)]));
    expect(sPol.policy.claimPinchZoom).toBeFalsy();

    // Tap #1 up -> enters await-tap2 and immediately claims pinch-zoom for the 300ms ITI window
    sPol.dispatch(df('up', 2040, [], [pt(100, 100, 2040, 7)]));
    expect(sPol.policy.claimPinchZoom).toBe(true);
    expect(policyHistory.at(-1)).toBe(true);

    // If 300ms ITI expires without Tap #2 -> automatically relaxes claimPinchZoom back to false!
    clock.advance(310);
    expect(sPol.policy.claimPinchZoom).toBeFalsy();
    expect(policyHistory.at(-1)).toBe(false);

    // Tap #1 + Tap #2 + vertical drag -> stays claimed during scaling and relaxes immediately on up
    clock.set(3000);
    sPol.dispatch(df('down', 3000, [pt(100, 100, 3000, 8)]));
    sPol.dispatch(df('up', 3040, [], [pt(100, 100, 3040, 8)]));
    expect(sPol.policy.claimPinchZoom).toBe(true);
    sPol.dispatch(df('down', 3120, [pt(100, 100, 3120, 9)]));
    expect(sPol.policy.claimPinchZoom).toBe(true);
    sPol.dispatch(df('move', 3140, [pt(100, 130, 3140, 9)]));
    expect(sPol.policy.claimPinchZoom).toBe(true);
    sPol.dispatch(df('up', 3160, [], [pt(100, 130, 3160, 9)]));
    expect(sPol.policy.claimPinchZoom).toBeFalsy();
    expect(policyHistory.at(-1)).toBe(false);
  });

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

    // Case 3: Tap at x=50, then 100ms later tap at x=300 (> interTapSlop) -> both single taps recognize!
    log.length = 0;
    clock.set(1200);
    s.dispatch(df('down', 1200, [pt(50, 50, 1200, 5)]));
    s.dispatch(df('up', 1220, [], [pt(50, 50, 1220, 5)]));
    clock.set(1300);
    s.dispatch(df('down', 1300, [pt(300, 50, 1300, 6)]));
    s.dispatch(df('up', 1320, [], [pt(300, 50, 1320, 6)]));
    expect(log).toEqual(['sgl@50', 'sgl@300']);
  });

  it('exclusive(pinch, pan) keeps live 1F pan live while 2F pinch is possible and cancels pan cleanly when pinch begins', () => {
    const log: string[] = [];
    const s = new GestureSession({
      gestures: exclusive(
        pinch({ id: 'z', scaleSlop: 0.05, onStart: () => log.push('pinch:start'), onEnd: () => log.push('pinch:end') }),
        pan({ id: 'p', axis: 'both', slopPx: 8, onStart: () => log.push('pan:start'), onCancel: ({ reason }) => log.push(`pan:cancel:${reason}`) }),
      ),
    });

    // 1F drag begins pan while 2F pinch is idle
    s.dispatch(df('down', 0, [pt(15, 15, 0, 1)]));
    s.dispatch(df('move', 16, [pt(15, 25, 16, 1)]));
    expect(log).toEqual(['pan:start']);

    // 2nd finger joins (pinch enters possible while pan is live), then fingers spread past scaleSlop
    s.dispatch(df('down', 32, [pt(15, 25, 32, 1), pt(15, 15, 32, 2)], [pt(15, 15, 32, 2)]));
    s.dispatch(df('move', 48, [pt(15, 25, 48, 1), pt(15, 45, 48, 2)], [pt(15, 45, 48, 2)]));
    s.dispatch(df('move', 64, [pt(15, 25, 64, 1), pt(15, 85, 64, 2)], [pt(15, 85, 64, 2)]));
    s.dispatch(df('up', 80, [], [pt(15, 25, 80, 1), pt(15, 85, 80, 2)]));
    expect(log).toEqual(['pan:start', 'pan:cancel:escalated', 'pinch:start', 'pinch:end']);
    expect(s.isActive).toBe(false);
  });
});
