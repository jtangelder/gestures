import {
  type DirectContact,
  type DirectContactFrame,
  exclusive,
  GestureSession,
  MOD_CTRL,
  MOD_SHIFT,
  race,
  sequence,
  simultaneous,
  type IndirectPinchFrame,
  type IndirectRotateFrame,
  type IndirectScrollFrame,
  type SurfacePolicyRequirements,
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
  type QuickScalePayload,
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

describe('Transform, pinch, rotate, and quickScale edge cases', () => {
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
    // Sub-slop 3px touch wiggle -> transform stays possible and fails on up, tap wins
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
    // Tiny further expansion + rotation -> deltas must stay positive / > 1, never undo the semantic step
    sSem.dispatch(df('move', 32, [pt(0, 0, 32, 1), pt(143, 56, 32, 2, { isPrimary: false })]));
    expect(pinchDeltas.at(-1)).toBeGreaterThan(1);
    expect(rotDeltas.at(-1)).toBeGreaterThan(0);
    sSem.dispose();

    // 3. Zero-displacement pointermove must not fail quickScale({ dragSlopPx: 0 })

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

    // 4. axis:'lock' stays locked to 'x' during catch-up blend < 1 even on orthogonal deflection
    const lockSteps: PanPayload[] = [];
    const sPan = new GestureSession({
      gestures: pan({
        axis: 'lock',
        slopPx: 10,
        onChange: (p) => lockSteps.push(p),
      }),
    });
    sPan.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    sPan.dispatch(df('move', 16, [pt(10, 5, 16, 1)])); // locks to 'x'
    sPan.dispatch(df('move', 32, [pt(10, 26, 32, 1)])); // orthogonal move stays locked
    expect(lockSteps.at(-1)?.lockedAxis).toBe('x');
    expect(lockSteps.at(-1)?.deltaY).toBe(0);
    expect(lockSteps.at(-1)?.totalY).toBe(0);
    sPan.dispose();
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
      gestures: rotate({ minSpanPx: 10, minAngleDeg: 3, onEnd: (p) => { rotEndX = p.focalX; } }),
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

  it('transform isolates indirect modalities and protects pending direct gestures from stray indirect end/cancel', () => {
    const log: string[] = [];
    const session = new GestureSession({
      gestures: transform({
        acceptWheel: false,
        acceptIndirect: true,
        onStart: () => log.push('start'),
        onEnd: () => log.push('end'),
        onCancel: () => log.push('cancel'),
      }),
    });
    // Start indirect trackpad pinch
    session.dispatch({
      kind: 'indirect',
      modality: 'pinch',
      phase: 'start',
      timeStamp: 0,
      x: 50,
      y: 50,
      scale: 1.2,
      deltaScale: 1.2,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    });
    expect(log).toEqual(['start']);

    // Stray disabled scroll 'end' and unsupported 'force' 'cancel' must not terminate active pinch
    session.dispatch({
      kind: 'indirect',
      modality: 'scroll',
      phase: 'end',
      timeStamp: 10,
      x: 50,
      y: 50,
      deltaX: 0,
      deltaY: 0,
      isMomentum: false,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    });
    expect(log).toEqual(['start']);
    expect(session.isActive).toBe(true);

    // Real pinch end ends it
    session.dispatch({
      kind: 'indirect',
      modality: 'pinch',
      phase: 'end',
      timeStamp: 20,
      x: 50,
      y: 50,
      scale: 1.2,
      deltaScale: 1,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    });
    expect(log).toEqual(['start', 'end']);

    // Now test pending direct gesture protected from stray indirect end
    session.dispatch(df('down', 100, [pt(0, 0, 100, 1)]));
    session.dispatch({
      kind: 'indirect',
      modality: 'pinch',
      phase: 'cancel',
      timeStamp: 110,
      x: 0,
      y: 0,
      scale: 1,
      deltaScale: 1,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    });
    session.dispatch(df('move', 120, [pt(30, 0, 120, 1)]));
    expect(log).toEqual(['start', 'end', 'start']);
    session.dispose();
  });

  it('transform onActivate only bypasses slop when seed meets minPtrs and does not emit zero-motion began', () => {
    // 8a: sequence(tap, transform({ allowSinglePointerPan: false })) unlocks with 0/1 contacts -> must still enforce slop when 2F land
    let startsA = 0;
    const sA = new GestureSession({
      gestures: sequence(
        tap({ maxDurationMs: 300 }),
        transform({ allowSinglePointerPan: false, slopPx: 20, scaleSlop: 0.2, onStart: () => { startsA++; } }),
      ),
    });
    sA.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    sA.dispatch(df('up', 20, [], [pt(0, 0, 20, 1, { buttons: 0 })]));
    // Now 2 fingers land and move only 2px (below slopPx: 20)
    sA.dispatch(df('down', 50, [pt(0, 0, 50, 2), pt(100, 0, 50, 3, { isPrimary: false })]));
    sA.dispatch(df('move', 66, [pt(1, 0, 66, 2), pt(101, 0, 66, 3, { isPrimary: false })]));
    expect(startsA).toBe(0);
    sA.dispose();

    // 8b: sequence(hold, transform) with active contact: zero-motion move after unlock must not emit began
    let startsB = 0;
    const clock = createManualClock(0);
    const sB = new GestureSession({
      clock,
      gestures: sequence(
        hold({ delayMs: 100 }),
        transform({ slopPx: 20, onStart: () => { startsB++; } }),
      ),
    });
    sB.dispatch(df('down', 0, [pt(50, 50, 0, 1)]));
    clock.advance(100);
    sB.dispatch(df('move', 110, [pt(50, 50, 110, 1)]));
    expect(startsB).toBe(0);
    sB.dispatch(df('move', 120, [pt(52, 50, 120, 1)]));
    expect(startsB).toBe(1);
    sB.dispose();
  });

  it('transform rebases startSpan on sub-slop contact join/lift and propagates untrusted on partial lift', () => {
    let starts = 0;
    let endTrusted = true;
    const session = new GestureSession({
      gestures: transform({
        slopPx: 20,
        scaleSlop: 0.1,
        onStart: () => { starts++; },
        onEnd: (p) => { endTrusted = p.isTrusted; },
      }),
    });
    // 2F down with span 100, 3rd finger joins at x=200 (span changes) while still possible -> must not falsely fire pinch slop on 0px move
    const c1 = pt(0, 0, 0, 1);
    const c2 = pt(100, 0, 0, 2, { isPrimary: false });
    const c3 = pt(200, 0, 10, 3, { isPrimary: false });
    session.dispatch(df('down', 0, [c1, c2]));
    session.dispatch(df('down', 10, [c1, c2, c3], [c3]));
    session.dispatch(df('move', 20, [c1, c2, c3]));
    expect(starts).toBe(0);

    // Move past slop to begin, then untrusted partial up of c3, then trusted up of c1/c2 -> endTrusted must be false
    session.dispatch(df('move', 30, [pt(40, 0, 30, 1), pt(140, 0, 30, 2, { isPrimary: false }), pt(240, 0, 30, 3, { isPrimary: false })]));
    expect(starts).toBe(1);
    session.dispatch(
      df(
        'up',
        40,
        [pt(40, 0, 40, 1), pt(140, 0, 40, 2, { isPrimary: false })],
        [pt(240, 0, 40, 3, { buttons: 0, isPrimary: false, isTrusted: false })],
        { isTrusted: false },
      ),
    );
    session.dispatch(df('up', 50, [], [pt(40, 0, 50, 1, { buttons: 0 }), pt(140, 0, 50, 2, { buttons: 0, isPrimary: false })]));
    expect(endTrusted).toBe(false);
    session.dispose();
  });

  it('rotate does not falsely begin on zero-rotation indirect frame after semantic rotate and preserves semanticRot base', () => {
    const events: Array<{ state: string; rot: number; dRot: number }> = [];
    const session = new GestureSession({
      gestures: rotate({
        onStart: (p) => events.push({ state: 'start', rot: p.rotationRad, dRot: p.deltaRotationRad }),
        onChange: (p) => events.push({ state: 'change', rot: p.rotationRad, dRot: p.deltaRotationRad }),
      }),
    });

    // Enter indirect possible with 0 rotation
    session.dispatch({
      kind: 'indirect',
      modality: 'rotate',
      phase: 'start',
      timeStamp: 0,
      x: 50,
      y: 50,
      rotationRad: 0,
      deltaRotationRad: 0,
      isTrusted: true,
      modifiers: 0,
    });
    // Semantic rotate +0.5 rad while indirect is possible
    session.dispatch({ kind: 'semantic', action: 'rotate', deltaRotationRad: 0.5, timeStamp: 10, isTrusted: true });
    expect(events).toEqual([{ state: 'change', rot: 0.5, dRot: 0.5 }]);

    // Another zero-rotation indirect frame must stay possible (not falsely begin)
    session.dispatch({
      kind: 'indirect',
      modality: 'rotate',
      phase: 'move',
      timeStamp: 20,
      x: 50,
      y: 50,
      rotationRad: 0,
      deltaRotationRad: 0,
      isTrusted: true,
      modifiers: 0,
    });
    expect(events.length).toBe(1);

    // Indirect pinch-with-rotation carrying deltaRotationRad = +0.1 must start from semanticRot (0.5 -> 0.6, dRot = +0.1)
    session.dispatch({
      kind: 'indirect',
      modality: 'pinch',
      phase: 'move',
      timeStamp: 30,
      x: 50,
      y: 50,
      scale: 1.1,
      deltaScale: 1.1,
      deltaRotationRad: 0.1,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    });
    expect(events[1]?.state).toBe('start');
    expect(events[1]?.rot).toBeCloseTo(0.6, 5);
    expect(events[1]?.dRot).toBeCloseTo(0.1, 5);
    session.dispose();
  });

  it('pinch and rotate do not leak unemitted sub-slop geometry into interleaved semantic zoom/rotate', () => {
    const scales: number[] = [];
    const rots: number[] = [];
    const session = new GestureSession({
      gestures: simultaneous(
        pinch({ slopPx: 30, scaleSlop: 0.3, onChange: (p) => scales.push(p.scale) }),
        rotate({ minAngleDeg: 30, arcSlopPx: 30, onChange: (p) => rots.push(p.rotationRad) }),
      ),
    });
    // 2F down and sub-slop move (span 100 -> 105, slight angle)
    session.dispatch(df('down', 0, [pt(0, 0, 0, 1), pt(100, 0, 0, 2, { isPrimary: false })]));
    session.dispatch(df('move', 16, [pt(0, 0, 16, 1), pt(104, 5, 16, 2, { isPrimary: false })]));
    // Interleaved semantic zoom(2) and rotate(0.5) must report exact 2.0 and 0.5, not 2.08 / 0.55
    session.dispatch({ kind: 'semantic', action: 'zoom', scaleFactor: 2, timeStamp: 20, isTrusted: true });
    session.dispatch({ kind: 'semantic', action: 'rotate', deltaRotationRad: 0.5, timeStamp: 22, isTrusted: true });
    expect(scales[0]).toBeCloseTo(2, 5);
    expect(rots[0]).toBeCloseTo(0.5, 5);
    session.dispose();
  });

  it('quickScale and hold track contact epochs so untracked mouse up/cancel does not end active gesture and tracked cancel does', () => {
    // 12a: quickScale ignores blocked mouse up while scaling and cancels if tracked touch cancels alongside another contact
    const qsLog: string[] = [];
    const sQs = new GestureSession({
      gestures: quickScale({
        dragSlopPx: 8,
        onStart: () => qsLog.push('start'),
        onEnd: () => qsLog.push('end'),
        onCancel: () => qsLog.push('cancel'),
      }),
    });
    sQs.dispatch(df('down', 0, [pt(100, 100, 0, 1)]));
    sQs.dispatch(df('up', 20, [], [pt(100, 100, 20, 1, { buttons: 0 })]));
    const q2 = pt(100, 100, 80, 2);
    const q2m = pt(100, 130, 96, 2);
    const qrm = pt(200, 200, 104, 3, { deviceKind: 'mouse', button: 2, buttons: 2, isPrimary: false });
    sQs.dispatch(df('down', 80, [q2]));
    sQs.dispatch(df('move', 96, [q2m]));
    sQs.dispatch(df('down', 104, [q2m, qrm], [qrm]));
    sQs.dispatch(df('up', 110, [q2m], [pt(200, 200, 110, 3, { deviceKind: 'mouse', button: 2, buttons: 0, isPrimary: false })]));
    expect(qsLog).toEqual(['start']);
    sQs.dispatch(df('cancel', 120, [qrm], [q2m]));
    expect(qsLog).toEqual(['start', 'cancel']);
    sQs.dispose();

    // 12c: hold ignores blocked mouse up/move while held and cancels when tracked touch cancels
    const clock = createManualClock(0);
    const hLog: string[] = [];
    const sHold = new GestureSession({
      clock,
      gestures: hold({
        delayMs: 100,
        onStart: () => hLog.push('start'),
        onChange: () => hLog.push('change'),
        onEnd: () => hLog.push('end'),
        onCancel: () => hLog.push('cancel'),
      }),
    });
    const h1 = pt(50, 50, 0, 1);
    const hrm = pt(200, 200, 120, 2, { deviceKind: 'mouse', button: 2, buttons: 2, isPrimary: false });
    sHold.dispatch(df('down', 0, [h1]));
    clock.advance(100);
    sHold.dispatch(df('down', 120, [h1, hrm], [hrm]));
    sHold.dispatch(df('move', 130, [h1, pt(240, 240, 130, 2, { deviceKind: 'mouse', button: 2, buttons: 2, isPrimary: false })], [pt(240, 240, 130, 2, { deviceKind: 'mouse', button: 2, buttons: 2, isPrimary: false })]));
    sHold.dispatch(df('up', 140, [h1], [pt(240, 240, 140, 2, { deviceKind: 'mouse', button: 2, buttons: 0, isPrimary: false })]));
    expect(hLog).toEqual(['start', 'change']);
    sHold.dispatch(df('cancel', 150, [hrm], [h1]));
    expect(hLog).toEqual(['start', 'change', 'cancel']);
    sHold.dispose();
  });

  it('hold, edge, and transform report up-frame modifiers on end and hold preserves down modifiers across highlight recovery', () => {
    const clock = createManualClock(0);
    let holdStartMods = -1;
    let holdEndMods = -1;
    const sHold = new GestureSession({
      clock,
      gestures: hold({
        delayMs: 200,
        highlightDelayMs: 50,
        onHighlight: () => {},
        onStart: (p) => { holdStartMods = p.modifiers; },
        onEnd: (p) => { holdEndMods = p.modifiers; },
      }),
    });
    sHold.dispatch(df('down', 0, [pt(20, 20, 0, 1)]));
    clock.advance(60); // highlighted = true
    // Stale-recovery fresh down with Shift held must keep Shift after abort()
    sHold.dispatch(df('down', 100, [pt(20, 20, 100, 2)], undefined, { modifiers: MOD_SHIFT }));
    clock.advance(200);
    expect(holdStartMods).toBe(MOD_SHIFT);
    // Up frame clears Shift -> end payload must reflect up-frame modifiers (0)
    sHold.dispatch(df('up', 350, [], [pt(20, 20, 350, 2, { buttons: 0 })], { modifiers: 0 }));
    expect(holdEndMods).toBe(0);
    sHold.dispose();

    let tfEndMods = -1;
    const sTf = new GestureSession({
      gestures: transform({ slopPx: 5, onEnd: (p) => { tfEndMods = p.modifiers; } }),
    });
    sTf.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    sTf.dispatch(df('move', 16, [pt(20, 0, 16, 1)]));
    sTf.dispatch(df('up', 32, [], [pt(20, 0, 32, 1, { buttons: 0 })], { modifiers: MOD_SHIFT }));
    expect(tfEndMods).toBe(MOD_SHIFT);
    sTf.dispose();
  });

  it('quickScale reset() without ctx argument still calls syncPolicy to clear armed claimPinchZoom', () => {
    const policies: SurfacePolicyRequirements[] = [];
    const qs = quickScale();
    const session = new GestureSession({
      gestures: qs,
      onPolicyChange: (p) => policies.push(p),
    });
    // Complete Tap #1 -> quickScale enters await-tap2 and sets claimPinchZoom: true
    session.dispatch(df('down', 0, [pt(100, 100, 0, 1)]));
    session.dispatch(df('up', 20, [], [pt(100, 100, 20, 1, { buttons: 0 })]));
    expect(session.policy.claimPinchZoom).toBe(true);

    // Calling reset() directly (as GestureSession.#resetAllSlots / #resetEligibleDoneSlots does) must sync policy back
    qs.reset();
    expect(session.policy.claimPinchZoom).toBeFalsy();
    expect(policies.at(-1)?.claimPinchZoom).toBeFalsy();
    session.dispose();
  });

  describe('coalesced direct frame behavior', () => {
    const pt = makeContact;
    const df = makeDirectFrame;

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

      // Symmetric 2F pinch (centroid stays fixed at 150, 100, each finger moves 40px) must FAIL 2F hold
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

    it('quickScale enforces vertical cone + incremental deltaY / cumulative totalY', () => {
      // quickScale rejects horizontal drag on tap-2 and separates incremental deltaY from cumulative totalY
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

      // 3. Natural slightly-angled vertical drag (dist >= dragSlop while |dy| < dragSlop on crossing frame) must not fail quickScale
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

      // If 300ms ITI expires without Tap #2 -> automatically relaxes claimPinchZoom back to false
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

    it('reports requireTick1Wheel true when acceptWheel is false unless acceptIndirect is also false, ignores blocked mouse epochs, and skips idle 1F mutation', () => {
      expect(transform({ acceptWheel: false }).policy.requireTick1Wheel).toBe(true);
      expect(transform({ acceptWheel: false, acceptIndirect: false }).policy.requireTick1Wheel).toBe(false);

      const rec = transform({ buttons: [0], allowSinglePointerPan: true, slopPx: 0 });
      const s = new GestureSession({ gestures: rec });
      const left = pt(0, 0, 0, 1, { deviceKind: 'mouse', button: 0, buttons: 1 });
      const right = pt(100, 0, 10, 2, { deviceKind: 'mouse', button: 2, buttons: 3 });
      const changes: TransformPayload[] = [];
      s.updateOptions({
        gestures: transform({
          buttons: [0],
          allowSinglePointerPan: true,
          slopPx: 0,
          onStart: (p) => changes.push(p),
          onChange: (p) => changes.push(p),
        }),
      });
      s.dispatch(df('down', 0, [left], [left]));
      s.dispatch(df('move', 16, [pt(10, 0, 16, 1, { deviceKind: 'mouse', button: 0, buttons: 1 })]));
      s.dispatch(df('down', 24, [pt(10, 0, 24, 1, { deviceKind: 'mouse', button: 0, buttons: 3 }), right], [right]));
      s.dispatch(
        df('move', 32, [
          pt(20, 0, 32, 1, { deviceKind: 'mouse', button: 0, buttons: 3 }),
          pt(200, 0, 32, 2, { deviceKind: 'mouse', button: 2, buttons: 3 }),
        ]),
      );
      expect(changes.at(-1)?.x).toBe(20);
      expect(changes.at(-1)?.pointers).toBe(1);
      s.dispose();

      // quickScale emits deviceKind and pointers
      const clock = createManualClock(0);
      const qs: QuickScalePayload[] = [];
      const sQs = new GestureSession({
        clock,
        gestures: quickScale({ dragSlopPx: 4, onChange: (p) => qs.push(p), onEnd: (p) => qs.push(p) }),
      });
      sQs.dispatch(df('down', 0, [pt(100, 100, 0, 1, { deviceKind: 'mouse' })]));
      sQs.dispatch(df('up', 30, [], [pt(100, 100, 30, 1, { deviceKind: 'mouse' })]));
      sQs.dispatch(df('down', 100, [pt(100, 100, 100, 2, { deviceKind: 'mouse' })]));
      sQs.dispatch(df('move', 120, [pt(100, 120, 120, 2, { deviceKind: 'mouse' })]));
      sQs.dispatch(df('up', 140, [], [pt(100, 120, 140, 2, { deviceKind: 'mouse' })]));
      expect(qs[0]?.deviceKind).toBe('mouse');
      expect(qs[0]?.pointers).toBe(1);
      expect(qs.at(-1)?.deviceKind).toBe('mouse');
      expect(qs.at(-1)?.pointers).toBe(0);
      sQs.dispose();

      // Idle 1F untrusted move while !geomSeeded must not mutate streamTrusted/geom/vel
      const twoOnlyOut: TransformPayload[] = [];
      const sTwo = new GestureSession({
        gestures: transform({
          allowSinglePointerPan: true,
          slopPx: 0,
          onStart: (p) => twoOnlyOut.push(p),
          onChange: (p) => twoOnlyOut.push(p),
        }),
      });
      sTwo.dispatch({ ...df('move', 0, [pt(0, 0, 0, 1, { isTrusted: false })]), isTrusted: false });
      const f1 = pt(0, 0, 16, 2);
      const f2 = pt(100, 0, 16, 3);
      sTwo.dispatch(df('down', 16, [f1, f2], [f1, f2]));
      sTwo.dispatch(df('move', 32, [pt(0, 0, 32, 2), pt(200, 0, 32, 3)]));
      expect(twoOnlyOut[0]?.isTrusted).toBe(true);
      sTwo.dispose();
    });

    it('lets transform win unconsumed Tick-#1 wheel, guards zero-slop pinch/rotate/transform, ignores no-op nudge, filters ended pointers, and exposes deviceKind', () => {
      // 1. race(pan({ canConsume: 0 }), transform()) on wheel: transform wins without pan 0-delta began
      const events: string[] = [];
      const sWheel = new GestureSession({
        gestures: race(
          pan({
            id: 'p-bound',
            axis: 'x',
            canConsume: () => ({ consumedX: 0, consumedY: 0 }),
            onStart: () => events.push('pan:start'),
          }),
          transform({
            id: 't-free',
            onStart: () => events.push('transform:start'),
          }),
        ),
      });
      const wheelStart: IndirectScrollFrame = {
        kind: 'indirect',
        modality: 'scroll',
        phase: 'start',
        x: 50,
        y: 50,
        deltaX: -12,
        deltaY: 0,
        isMomentum: false,
        isDiscrete: false,
        modifiers: 0,
        timeStamp: 10,
        isTrusted: true,
      };
      sWheel.dispatch(wheelStart);
      expect(events).toEqual(['transform:start']);
      sWheel.dispose();

      // 2. Zero-slop pinch / rotate / transform ignore zero scale / zero rotation / sub-minSpanPx
      let pinchBegan = 0;
      const sPinch = new GestureSession({ gestures: pinch({ slopPx: 0, scaleSlop: 0, onStart: () => pinchBegan++ }) });
      const p1 = pt(100, 100, 0, 1);
      const p2 = pt(200, 100, 0, 2);
      sPinch.dispatch(df('down', 0, [p1, p2], [p1, p2]));
      // Pure translation (same span 100 -> rmsScale === 1)
      sPinch.dispatch(df('move', 16, [pt(130, 100, 16, 1), pt(230, 100, 16, 2)]));
      expect(pinchBegan).toBe(0);
      sPinch.dispose();

      let rotBegan = 0;
      const sRot = new GestureSession({ gestures: rotate({ arcSlopPx: 0, minAngleDeg: 0, onStart: () => rotBegan++ }) });
      sRot.dispatch(df('down', 0, [p1, p2], [p1, p2]));
      // Pure pinch spread (rotationRad === 0)
      sRot.dispatch(df('move', 16, [pt(80, 100, 16, 1), pt(220, 100, 16, 2)]));
      expect(rotBegan).toBe(0);
      sRot.dispose();

      let xformSubMin = 0;
      const sSub = new GestureSession({ gestures: transform({ scaleSlop: 0, allowSinglePointerPan: false, minSpanPx: 16, onStart: () => xformSubMin++ }) });
      const c1 = pt(100, 100, 0, 1);
      const c2 = pt(104, 100, 0, 2);
      sSub.dispatch(df('down', 0, [c1, c2], [c1, c2]));
      sSub.dispatch(df('move', 16, [pt(96, 100, 16, 1), pt(108, 100, 16, 2)])); // span 4 -> 12 (< 16)
      expect(xformSubMin).toBe(0);
      sSub.dispose();

      // 3. No-op semantic nudge (0, 0) without boundary does not emit
      let nudgeCount = 0;
      const sNudge = new GestureSession({ gestures: transform({ onChange: () => nudgeCount++ }) });
      sNudge.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 0, deltaY: 0, timeStamp: 10, isTrusted: true });
      expect(nudgeCount).toBe(0);
      sNudge.dispose();

      // 4. transform ended.pointers excludes ignored mouse epochs
      let endPointers = -1;
      const sEnd = new GestureSession({
        gestures: transform({ buttons: [0], slopPx: 0, onEnd: (p) => { endPointers = p.pointers; } }),
      });
      const touch = pt(10, 10, 0, 1, { deviceKind: 'touch', button: 0, buttons: 1 });
      const rMouse = pt(90, 90, 20, 2, { deviceKind: 'mouse', button: 2, buttons: 2 });
      sEnd.dispatch(df('down', 0, [touch], [touch]));
      sEnd.dispatch(df('move', 16, [pt(30, 10, 16, 1)]));
      sEnd.dispatch(df('down', 20, [pt(30, 10, 20, 1), rMouse], [rMouse]));
      sEnd.dispatch(df('up', 32, [rMouse], [pt(30, 10, 32, 1)]));
      expect(endPointers).toBe(0);
      sEnd.dispose();

      // 5. pinch and rotate payloads expose deviceKind across direct/indirect/semantic
      const pKinds: string[] = [];
      const rKinds: string[] = [];
      const sKinds = new GestureSession({
        gestures: simultaneous(
          pinch({ slopPx: 0, scaleSlop: 0, onChange: (p) => pKinds.push(p.deviceKind) }),
          rotate({ arcSlopPx: 0, minAngleDeg: 0, onChange: (p) => rKinds.push(p.deviceKind) }),
        ),
      });
      sKinds.dispatch({ kind: 'semantic', action: 'zoom', scaleFactor: 1.5, timeStamp: 0, isTrusted: true });
      sKinds.dispatch({ kind: 'semantic', action: 'rotate', deltaRotationRad: 0.2, timeStamp: 5, isTrusted: true });
      sKinds.dispatch(df('down', 10, [p1, p2], [p1, p2]));
      sKinds.dispatch(df('move', 26, [pt(80, 130, 26, 1), pt(220, 70, 26, 2)]));
      expect(pKinds).toEqual(['semantic', 'touch']);
      expect(rKinds).toEqual(['semantic', 'touch']);
      sKinds.dispose();
    });

    it('suppresses false fling velocity after a 2-finger pinch spread with 16ms or 32ms lift gap while preserving intentional flings', () => {
      for (const gapMs of [16, 32]) {
        // transform
        let trEndSpeed = -1;
        const sTr = new GestureSession({
          gestures: transform({
            slopPx: 0,
            scaleSlop: 0,
            onEnd: (p) => { trEndSpeed = p.speed; },
          }),
        });
        sTr.dispatch(df('down', 0, [pt(100, 100, 0, 1), pt(200, 100, 0, 2, { isPrimary: false })]));
        sTr.dispatch(df('move', 16, [pt(80, 100, 16, 1), pt(220, 100, 16, 2, { isPrimary: false })]));
        sTr.dispatch(df('move', 32, [pt(60, 100, 32, 1), pt(240, 100, 32, 2, { isPrimary: false })]));
        // Finger 1 lifts at t=48 while finger 2 continues outward and lifts gapMs later
        sTr.dispatch(df('up', 48, [pt(240, 100, 48, 2, { isPrimary: false })], [pt(60, 100, 48, 1, { buttons: 0 })]));
        sTr.dispatch(df('move', 48 + gapMs / 2, [pt(255, 100, 48 + gapMs / 2, 2, { isPrimary: false })]));
        sTr.dispatch(df('up', 48 + gapMs, [], [pt(270, 100, 48 + gapMs, 2, { isPrimary: false, buttons: 0 })]));
        expect(trEndSpeed).toBe(0);
        sTr.dispose();

        // pan with pointers: 1
        let panEndSpeed = -1;
        const sPan = new GestureSession({
          gestures: pan({
            slopPx: 0,
            onEnd: (p) => { panEndSpeed = p.speed; },
          }),
        });
        sPan.dispatch(df('down', 0, [pt(100, 100, 0, 1), pt(200, 100, 0, 2, { isPrimary: false })]));
        sPan.dispatch(df('move', 16, [pt(80, 100, 16, 1), pt(220, 100, 16, 2, { isPrimary: false })]));
        sPan.dispatch(df('move', 32, [pt(60, 100, 32, 1), pt(240, 100, 32, 2, { isPrimary: false })]));
        sPan.dispatch(df('up', 48, [pt(240, 100, 48, 2, { isPrimary: false })], [pt(60, 100, 48, 1, { buttons: 0 })]));
        sPan.dispatch(df('move', 48 + gapMs / 2, [pt(255, 100, 48 + gapMs / 2, 2, { isPrimary: false })]));
        sPan.dispatch(df('up', 48 + gapMs, [], [pt(270, 100, 48 + gapMs, 2, { isPrimary: false, buttons: 0 })]));
        expect(panEndSpeed).toBe(0);
        sPan.dispose();
      }

      // Intentional 1-finger pan+fling > 80ms after the first finger lifted still reports real velocity
      let flingSpeed = 0;
      const sFling = new GestureSession({
        gestures: transform({
          slopPx: 0,
          scaleSlop: 0,
          onEnd: (p) => { flingSpeed = p.speed; },
        }),
      });
      sFling.dispatch(df('down', 0, [pt(100, 100, 0, 1), pt(200, 100, 0, 2, { isPrimary: false })]));
      sFling.dispatch(df('move', 16, [pt(80, 100, 16, 1), pt(220, 100, 16, 2, { isPrimary: false })]));
      sFling.dispatch(df('up', 32, [pt(220, 100, 32, 2, { isPrimary: false })], [pt(80, 100, 32, 1, { buttons: 0 })]));
      sFling.dispatch(df('move', 120, [pt(240, 100, 120, 2, { isPrimary: false })]));
      sFling.dispatch(df('move', 136, [pt(270, 100, 136, 2, { isPrimary: false })]));
      sFling.dispatch(df('move', 152, [pt(300, 100, 152, 2, { isPrimary: false })]));
      sFling.dispatch(df('up', 160, [], [pt(300, 100, 160, 2, { isPrimary: false, buttons: 0 })]));
      expect(flingSpeed).toBeGreaterThan(500);
      sFling.dispose();
    });
  });
});
