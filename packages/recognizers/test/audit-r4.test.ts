import { describe, expect, it } from 'vitest';
import {
  exclusive,
  GestureSession,
  MOD_SHIFT,
  sequence,
  simultaneous,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import type { DirectContact, DirectContactFrame, SurfacePolicyRequirements } from '@gestures/core';
import {
  asyncRecognizer,
  edge,
  hold,
  pan,
  pinch,
  quickScale,
  rotate,
  swipe,
  tap,
  transform,
  withPalmGuard,
} from '../src/index.js';
import { makeContact, makeDirectFrame } from './helpers.js';

const pt = (
  x: number,
  y: number,
  t: number,
  epoch = 1,
  extra: Partial<DirectContact> = {},
): DirectContact =>
  makeContact(x, y, t, epoch, {
    width: 12,
    height: 12,
    hasPressure: true,
    ...extra,
  });

const df = (
  phase: DirectContactFrame['phase'],
  t: number,
  active: readonly DirectContact[],
  changed: readonly DirectContact[] = active,
  extra: Partial<DirectContactFrame> = {},
): DirectContactFrame => makeDirectFrame(phase, t, active, changed, { coalesced: [], ...extra });

describe('Round-4 recognizer audit regressions (R1–R18)', () => {
  it('R1: withPalmGuard rejects a deferred single touch that flattens into a palm on move instead of flushing it on deferTimer', () => {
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

  it('R2: withPalmGuard flushes exclusive sibling immediately when pen hover preempts buffered touch after deferred inner timer expired', () => {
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

  it('R3: withPalmGuard preserves buffered tap #2 across interleaved indirect frame while inner double-tap is possible', () => {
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

  it('R4: withPalmGuard cancels live touch gesture when pen lands or a 2nd finger flattens in a batched multi-finger move', () => {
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

  it('R5: pan ignores stray indirect wheel frames while a direct touch is in possible state', () => {
    const starts: number[] = [];
    const session = new GestureSession({
      gestures: pan({ axis: 'x', slopPx: 10, onStart: (p) => starts.push(p.totalX) }),
    });
    session.dispatch(df('down', 0, [pt(0, 0, 0, 1)]));
    // Vertical wheel event arrives while direct touch is sub-slop possible (axis mismatch would fail pan!)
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
      isTrusted: true,
      modifiers: 0,
    });
    // Direct touch now exceeds slop -> MUST still begin!
    session.dispatch(df('move', 30, [pt(20, 0, 30, 1)]));
    expect(starts.length).toBe(1);
    session.dispose();
  });

  it('R6: transform isolates indirect modalities and protects pending direct gestures from stray indirect end/cancel', () => {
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

    // Stray disabled scroll 'end' and unsupported 'force' 'cancel' MUST NOT terminate active pinch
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
      isTrusted: true,
      modifiers: 0,
    });
    session.dispatch({
      kind: 'indirect',
      modality: 'force',
      phase: 'cancel',
      timeStamp: 12,
      x: 50,
      y: 50,
      stage: 0,
      stageProgress: 0,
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

  it('R7: withPalmGuard preserves chronological order when touchDeferralMs is reduced to 0 mid-buffer', () => {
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

  it('R8: transform onActivate only bypasses slop when seed meets minPtrs and does not emit zero-motion began', () => {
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

    // 8b: sequence(hold, transform) with active contact: zero-motion move after unlock must NOT emit began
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

  it('R9: transform rebases startSpan on sub-slop contact join/lift and propagates untrusted on partial lift', () => {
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
    // 2F down with span 100, 3rd finger joins at x=200 (span changes) while still possible -> must NOT falsely fire pinch slop on 0px move!
    const c1 = pt(0, 0, 0, 1);
    const c2 = pt(100, 0, 0, 2, { isPrimary: false });
    const c3 = pt(200, 0, 10, 3, { isPrimary: false });
    session.dispatch(df('down', 0, [c1, c2]));
    session.dispatch(df('down', 10, [c1, c2, c3], [c3]));
    session.dispatch(df('move', 20, [c1, c2, c3]));
    expect(starts).toBe(0);

    // Move past slop to begin, then untrusted partial up of c3, then trusted up of c1/c2 -> endTrusted MUST be false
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

  it('R10: rotate does not falsely begin on zero-rotation indirect frame after semantic rotate and preserves semanticRot base', () => {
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

    // Another zero-rotation indirect frame MUST stay possible (not falsely begin!)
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

    // Indirect pinch-with-rotation carrying deltaRotationRad = +0.1 MUST start from semanticRot (0.5 -> 0.6, dRot = +0.1)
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

  it('R11: pinch and rotate do not leak unemitted sub-slop geometry into interleaved semantic zoom/rotate', () => {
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
    // Interleaved semantic zoom(2) and rotate(0.5) must report exact 2.0 and 0.5, NOT 2.08 / 0.55!
    session.dispatch({ kind: 'semantic', action: 'zoom', scaleFactor: 2, timeStamp: 20, isTrusted: true });
    session.dispatch({ kind: 'semantic', action: 'rotate', deltaRotationRad: 0.5, timeStamp: 22, isTrusted: true });
    expect(scales[0]).toBeCloseTo(2, 5);
    expect(rots[0]).toBeCloseTo(0.5, 5);
    session.dispose();
  });

  it('R12: edge, quickScale, and hold track contact epochs so untracked mouse up/cancel does not end active gesture and tracked cancel does', () => {
    // 12a: edge ignores blocked right-mouse up while active, and cancels when tracked touch cancels even if another contact stays
    const edgeLog: string[] = [];
    const sEdge = new GestureSession({
      metrics: { width: 300, height: 300 },
      gestures: edge({
        edge: 'left',
        slopPx: 10,
        onStart: () => edgeLog.push('start'),
        onEnd: () => edgeLog.push('end'),
        onCancel: () => edgeLog.push('cancel'),
      }),
    });
    const e1 = pt(5, 100, 0, 1);
    const e1m = pt(30, 100, 16, 1);
    const rm = pt(150, 150, 24, 2, { deviceKind: 'mouse', button: 2, buttons: 2, isPrimary: false });
    sEdge.dispatch(df('down', 0, [e1]));
    sEdge.dispatch(df('move', 16, [e1m]));
    sEdge.dispatch(df('down', 24, [e1m, rm], [rm]));
    sEdge.dispatch(df('up', 30, [e1m], [pt(150, 150, 30, 2, { deviceKind: 'mouse', button: 2, buttons: 0, isPrimary: false })]));
    expect(edgeLog).toEqual(['start']); // right-mouse up must NOT end active edge!
    // Now tracked touch cancels while another contact remains active -> MUST cancel!
    sEdge.dispatch(df('cancel', 40, [rm], [e1m]));
    expect(edgeLog).toEqual(['start', 'cancel']);
    sEdge.dispose();

    // 12b: quickScale ignores blocked mouse up while scaling and cancels if tracked touch cancels alongside another contact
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

  it('R13: asyncRecognizer handles enabled:false in-flight suppression, stale-pointer recovery, and blocked mouse during stroke', async () => {
    const errors: unknown[] = [];
    let resolveClassify!: (v: string | null) => void;
    let rejectClassify!: (e: unknown) => void;
    let calls = 0;

    const makeAsync = (enabled: boolean) =>
      asyncRecognizer<string>({
        id: 'stroke',
        enabled,
        minPoints: 2,
        classify: () => {
          calls++;
          return new Promise<string | null>((res, rej) => {
            resolveClassify = res;
            rejectClassify = rej;
          });
        },
        onError: (e) => errors.push(e),
      });

    const session = new GestureSession({ gestures: makeAsync(true) });
    // Start touch stroke epoch 1
    session.dispatch(df('down', 0, [pt(10, 10, 0, 1)]));
    // Blocked right-click during active stroke must NOT fail/abort epoch 1
    session.dispatch(
      df('down', 10, [pt(10, 10, 10, 1), pt(80, 80, 10, 2, { deviceKind: 'mouse', button: 2, buttons: 2, isPrimary: false })], [
        pt(80, 80, 10, 2, { deviceKind: 'mouse', button: 2, buttons: 2, isPrimary: false }),
      ]),
    );
    session.dispatch(df('up', 20, [], [pt(20, 20, 20, 1, { buttons: 0 })]));
    expect(calls).toBe(1);

    // Disable while classify promise is in flight -> rejection must NOT fire onError
    session.updateOptions({ gestures: makeAsync(false) });
    rejectClassify(new Error('late'));
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toEqual([]);

    // Re-enable and test stale-pointer recovery (down epoch 10, missed up, fresh down epoch 11)
    session.updateOptions({ gestures: makeAsync(true) });
    session.dispatch(df('down', 100, [pt(0, 0, 100, 10)]));
    session.dispatch(df('down', 200, [pt(5, 5, 200, 11)]));
    session.dispatch(df('up', 220, [], [pt(15, 15, 220, 11, { buttons: 0 })]));
    expect(calls).toBe(2);
    resolveClassify('ok');
    await Promise.resolve();
    session.dispose();
  });

  it('R14: tap semantic action defaults coordinates to metrics originX/originY + half width/height', () => {
    let hit: { x: number; y: number } | null = null;
    const session = new GestureSession({
      metrics: { width: 200, height: 100, originX: 50, originY: 30 },
      gestures: tap({ onRecognize: (p) => { hit = { x: p.x, y: p.y }; } }),
    });
    session.dispatch({ kind: 'semantic', action: 'tap', timeStamp: 10, isTrusted: true });
    expect(hit).toEqual({ x: 150, y: 80 });
    session.dispose();
  });

  it('R15: hold, edge, and transform report up-frame modifiers on end and hold preserves down modifiers across highlight recovery', () => {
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
    // Stale-recovery fresh down with Shift held must keep Shift after abort()!
    sHold.dispatch(df('down', 100, [pt(20, 20, 100, 2)], undefined, { modifiers: MOD_SHIFT }));
    clock.advance(200);
    expect(holdStartMods).toBe(MOD_SHIFT);
    // Up frame clears Shift -> end payload must reflect up-frame modifiers (0)
    sHold.dispatch(df('up', 350, [], [pt(20, 20, 350, 2, { buttons: 0 })], { modifiers: 0 }));
    expect(holdEndMods).toBe(0);
    sHold.dispose();

    let edgeEndMods = -1;
    const sEdge = new GestureSession({
      metrics: { width: 300, height: 300 },
      gestures: edge({ edge: 'left', slopPx: 10, onEnd: (p) => { edgeEndMods = p.modifiers; } }),
    });
    sEdge.dispatch(df('down', 0, [pt(5, 100, 0, 1)]));
    sEdge.dispatch(df('move', 16, [pt(30, 100, 16, 1)]));
    sEdge.dispatch(df('up', 32, [], [pt(30, 100, 32, 1, { buttons: 0 })], { modifiers: MOD_SHIFT }));
    expect(edgeEndMods).toBe(MOD_SHIFT);
    sEdge.dispose();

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

  it('R16: multi-pointer hold and swipe stay possible when 1st finger jitters before 2nd finger lands', () => {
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
        safeInsets: { top: 0, right: 0, bottom: 0, left: 0 },
        reducedMotion: false,
        writingMode: 'horizontal-tb' as const,
        direction: 'ltr' as const,
      },
      scheduleTimer: () => 1 as never,
      cancelTimer: () => {},
      yieldBoundary: () => false,
      requestCapture: () => {},
      projectLogical: (dx: number, dy: number) => ({ inlineHandle: dx, blockHandle: dy, inlineAdvance: dx, blockAdvance: dy }),
      emit: () => {},
      syncPolicy: () => {},
    };
    expect(h2.onFrame(df('down', 0, [c1]), stubCtx).state).toBe('possible');
    expect(h2.onFrame(df('move', 10, [c1m]), stubCtx).state).toBe('possible');
    expect(sw2.onFrame(df('down', 0, [c1]), stubCtx).state).toBe('possible');
    expect(sw2.onFrame(df('move', 10, [c1m]), stubCtx).state).toBe('possible');
  });

  it('R17: quickScale reset() without ctx argument still calls syncPolicy to clear armed claimPinchZoom', () => {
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

    // Calling reset() directly (as GestureSession.#resetAllSlots / #resetEligibleDoneSlots does) MUST sync policy back!
    qs.reset();
    expect(session.policy.claimPinchZoom).toBeFalsy();
    expect(policies.at(-1)?.claimPinchZoom).toBeFalsy();
    session.dispose();
  });

  it('R18: logical edge recognizer computes initial and updated touch-action policy from session writingMode before first touch', () => {
    const policyUpdates: SurfacePolicyRequirements[] = [];
    const session = new GestureSession({
      metrics: { width: 300, height: 300, writingMode: 'vertical-rl' },
      gestures: edge({ edge: 'inline-start' }),
      onPolicyChange: (p) => policyUpdates.push(p),
    });
    // In vertical-rl, inline-start is the TOP edge -> must claimPanY, NOT claimPanX, BEFORE any touch arrives!
    expect(session.policy.claimPanY).toBe(true);
    expect(session.policy.claimPanX).toBeFalsy();

    // Switching writingMode via updateMetrics must immediately re-sync policy
    session.updateMetrics({ writingMode: 'horizontal-tb' });
    expect(session.policy.claimPanX).toBe(true);
    expect(session.policy.claimPanY).toBeFalsy();
    expect(policyUpdates.at(-1)?.claimPanX).toBe(true);
    session.dispose();
  });
});
