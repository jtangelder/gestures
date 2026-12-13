import { describe, expect, it } from 'vitest';
import {
  asContactEpoch,
  GestureSession,
  type DirectContact,
  type DirectContactFrame,
  type IndirectPinchFrame,
  type IndirectRotateFrame,
  type SemanticActionFrame,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import {
  pinch,
  quickScale,
  rotate,
  transform,
  type PinchPayload,
  type QuickScalePayload,
  type RotatePayload,
  type TransformPayload,
} from '../src/index.js';

function c(x: number, y: number, t: number, epoch: number, kind: DirectContact['deviceKind'] = 'touch'): DirectContact {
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

function df(
  phase: DirectContactFrame['phase'],
  t: number,
  active: DirectContact[],
  changed: DirectContact[] = active,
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
  };
}

describe('pinch, rotate, transform, and quickScale (Task 7)', () => {
  it('T25: pinch promotes staggered 1F->2F cleanly using RMS span and supports indirect + semantic zoom', () => {
    const events: PinchPayload[] = [];
    const session = new GestureSession({
      gestures: pinch({ onStart: (p) => events.push(p), onMove: (p) => events.push(p) }),
    });

    // Staggered 1F down + small drift, then 2nd finger lands at t=80
    session.dispatch(df('down', 0, [c(100, 100, 0, 1)]));
    session.dispatch(df('move', 40, [c(104, 100, 40, 1)]));
    session.dispatch(df('down', 80, [c(104, 100, 80, 1), c(204, 100, 80, 2)], [c(204, 100, 80, 2)]));
    expect(events).toHaveLength(0); // anchor rebase causes zero jump

    // Spread from span=100 to span=200 -> RMS scale = 2.0
    session.dispatch(df('move', 110, [c(54, 100, 110, 1), c(254, 100, 110, 2)]));
    expect(events).toHaveLength(1);
    expect(events[0]?.scale).toBeCloseTo(2.0, 4);
    expect(events[0]?.focalX).toBeCloseTo(154, 4);

    // Lift all
    session.dispatch(df('up', 140, [], [c(54, 100, 140, 1), c(254, 100, 140, 2)]));

    // Indirect trackpad pinch
    const wheelPinch: IndirectPinchFrame = {
      kind: 'indirect',
      modality: 'pinch',
      phase: 'move',
      timeStamp: 200,
      x: 50,
      y: 60,
      deltaScale: 1.25,
      scale: 1.25,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 2,
    };
    expect(session.shouldInterceptWheel(wheelPinch)).toBe('intercept');
    session.dispatch(wheelPinch);
    expect(events.at(-1)?.modality).toBe('indirect');
    expect(events.at(-1)?.deltaScale).toBeCloseTo(1.25, 5);
    session.dispatch({ ...wheelPinch, phase: 'end', timeStamp: 220, deltaScale: 1 });

    // Semantic WCAG zoom
    const semZoom: SemanticActionFrame = { kind: 'semantic', action: 'zoom', scaleFactor: 1.5, x: 20, y: 30, timeStamp: 300, isTrusted: true };
    session.dispatch(semZoom);
    expect(events.at(-1)?.modality).toBe('semantic');
    expect(events.at(-1)?.deltaScale).toBeCloseTo(1.5, 5);
  });

  it('rotate uses clamped [6deg, 45deg] circumference arc threshold on direct touch and direct angle on Safari/semantic', () => {
    const events: RotatePayload[] = [];
    const session = new GestureSession({
      gestures: rotate({ arcSlopPx: 20, onStart: (p) => events.push(p), onMove: (p) => events.push(p) }),
    });

    // Wide span = 400px (radius 200): 20/200 = 0.1 rad (~5.73deg), clamped up to 6deg (0.1047 rad)
    session.dispatch(df('down', 0, [c(-200, 0, 0, 1), c(200, 0, 0, 2)]));
    // Rotate by 4 deg -> under 6 deg clamp -> stays possible
    const a4 = (4 * Math.PI) / 180;
    session.dispatch(df('move', 16, [c(-200 * Math.cos(a4), -200 * Math.sin(a4), 16, 1), c(200 * Math.cos(a4), 200 * Math.sin(a4), 16, 2)]));
    expect(events).toHaveLength(0);

    // Rotate by 10 deg -> exceeds 6 deg -> begins!
    const a10 = (10 * Math.PI) / 180;
    session.dispatch(df('move', 32, [c(-200 * Math.cos(a10), -200 * Math.sin(a10), 32, 1), c(200 * Math.cos(a10), 200 * Math.sin(a10), 32, 2)]));
    expect(events).toHaveLength(1);
    expect(events[0]?.rotationDeg).toBeCloseTo(10, 1);

    session.dispatch(df('up', 48, [], [c(0, 0, 48, 1)]));

    // Indirect Safari GestureEvent rotation
    const indRot: IndirectRotateFrame = {
      kind: 'indirect',
      modality: 'rotate',
      phase: 'move',
      timeStamp: 100,
      x: 50,
      y: 50,
      deltaRotationRad: 0.25,
      rotationRad: 0.25,
      isTrusted: true,
      modifiers: 0,
    };
    session.dispatch(indRot);
    expect(events.at(-1)?.modality).toBe('indirect');
    expect(events.at(-1)?.deltaRotationRad).toBeCloseTo(0.25, 5);
  });

  it('T18: transform maintains pre-clamped focal camera state with zero zoom-limit drift', () => {
    const out: TransformPayload[] = [];
    const session = new GestureSession({
      gestures: transform({
        initial: { x: 0, y: 0, scale: 4, rotationRad: 0 },
        minScale: 0.5,
        maxScale: 4,
        onStart: (p) => out.push(p),
        onMove: (p) => out.push(p),
      }),
    });

    // At maxScale=4, indirect pinch tries to zoom 1.5x at focal (150, 150) -> ZERO camera drift!
    session.dispatch({
      kind: 'indirect',
      modality: 'pinch',
      phase: 'move',
      timeStamp: 10,
      x: 150,
      y: 150,
      deltaScale: 1.5,
      scale: 1.5,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 2,
    });
    expect(out.at(-1)?.scale).toBe(4);
    expect(out.at(-1)?.x).toBeCloseTo(0, 8);
    expect(out.at(-1)?.y).toBeCloseTo(0, 8);
  });

  it('quickScale recognizes 40..300ms tap-and-a-half vertical drag and aborts on release without drag', () => {
    const clock = createManualClock(0);
    const out: QuickScalePayload[] = [];
    const session = new GestureSession({
      clock,
      gestures: quickScale({ dragSlopPx: 8, onStart: (p) => out.push(p), onMove: (p) => out.push(p) }),
    });

    // Tap 1 + Tap 2 release WITHOUT drag -> aborts (zero scale events)
    session.dispatch(df('down', 0, [c(100, 100, 0, 1)]));
    session.dispatch(df('up', 40, [], [c(100, 100, 40, 1)]));
    session.dispatch(df('down', 120, [c(100, 100, 120, 2)]));
    session.dispatch(df('up', 160, [], [c(100, 100, 160, 2)]));
    expect(out).toHaveLength(0);

    // Tap 1 + Tap 2 + vertical drag down -> smooth exponential zoom!
    clock.set(500);
    session.dispatch(df('down', 500, [c(100, 100, 500, 3)]));
    session.dispatch(df('up', 540, [], [c(100, 100, 540, 3)]));
    session.dispatch(df('down', 620, [c(100, 100, 620, 4)]));
    session.dispatch(df('move', 650, [c(100, 150, 650, 4)]));
    expect(out).toHaveLength(1);
    expect(out[0]?.scale).toBeGreaterThan(1);
    expect(out[0]?.focalX).toBe(100);
    expect(out[0]?.focalY).toBe(100);
  });
});
