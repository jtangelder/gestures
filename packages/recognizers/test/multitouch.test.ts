import { describe, expect, it } from 'vitest';
import {
  GestureSession,
  simultaneous,
  type DirectContact,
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
import { makeContact, makeDirectFrame as df } from './helpers.js';

const c = (x: number, y: number, t: number, epoch: number, deviceKind: DirectContact['deviceKind'] = 'touch'): DirectContact =>
  makeContact(x, y, t, epoch, { deviceKind });

describe('pinch, rotate, transform, and quickScale', () => {
  it('pinch promotes staggered 1F->2F cleanly using RMS span and supports indirect + semantic zoom', () => {
    const events: PinchPayload[] = [];
    const session = new GestureSession({
      gestures: pinch({ onChange: (p) => events.push(p) }),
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
      gestures: rotate({ arcSlopPx: 20, onChange: (p) => events.push(p) }),
    });

    // Wide span = 400px (radius 200): 20/200 = 0.1 rad (~5.73deg), clamped up to 6deg (0.1047 rad)
    session.dispatch(df('down', 0, [c(-200, 0, 0, 1), c(200, 0, 0, 2)]));
    // Rotate by 4 deg -> under 6 deg clamp -> stays possible
    const a4 = (4 * Math.PI) / 180;
    session.dispatch(df('move', 16, [c(-200 * Math.cos(a4), -200 * Math.sin(a4), 16, 1), c(200 * Math.cos(a4), 200 * Math.sin(a4), 16, 2)]));
    expect(events).toHaveLength(0);

    // Rotate by 10 deg -> exceeds 6 deg -> begins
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

  it('transform maintains pre-clamped focal camera state with zero zoom-limit drift', () => {
    const out: TransformPayload[] = [];
    const session = new GestureSession({
      gestures: transform({
        initial: { x: 0, y: 0, scale: 4, rotationRad: 0 },
        minScale: 0.5,
        maxScale: 4,
        onChange: (p) => out.push(p),
      }),
    });

    // At maxScale=4, indirect pinch tries to zoom 1.5x at focal (150, 150) -> zero camera drift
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

  it('transform defaults to centered origin (zero center-pinch/rotate/semantic drift), supports explicit top-left & custom origins, and emits rotationDeg', () => {
    const out: TransformPayload[] = [];
    const session = new GestureSession({
      metrics: { width: 600, height: 400 },
      gestures: transform({
        minScale: 0.25,
        maxScale: 4,
        onChange: (p) => out.push(p),
      }),
    });

    // 1. 2-finger pinch 2x centered at (300, 200) -> zero translation drift
    session.dispatch(df('down', 0, [c(250, 200, 0, 1), c(350, 200, 0, 2)]));
    session.dispatch(df('move', 16, [c(200, 200, 16, 1), c(400, 200, 16, 2)]));
    expect(out.at(-1)?.scale).toBeCloseTo(2, 5);
    expect(out.at(-1)?.x).toBeCloseTo(0, 5);
    expect(out.at(-1)?.y).toBeCloseTo(0, 5);
    expect(out.at(-1)?.deltaX).toBeCloseTo(0, 5);
    expect(out.at(-1)?.deltaY).toBeCloseTo(0, 5);

    // 2. 2-finger rotate 90deg centered at (300, 200) -> zero translation drift + rotationDeg === 90
    session.dispatch(df('move', 32, [c(300, 100, 32, 1), c(300, 300, 32, 2)]));
    expect(out.at(-1)?.x).toBeCloseTo(0, 5);
    expect(out.at(-1)?.y).toBeCloseTo(0, 5);
    expect(out.at(-1)?.rotationDeg).toBeCloseTo(90, 4);
    session.dispatch(df('up', 48, [], [c(300, 100, 48, 1), c(300, 300, 48, 2)]));

    // 3. Semantic zoom at default surface center keeps (x, y) pinned at (0, 0)
    session.dispatch({ kind: 'semantic', action: 'zoom', scaleFactor: 1.5, timeStamp: 60, isTrusted: true });
    expect(out.at(-1)?.scale).toBeCloseTo(3, 5);
    expect(out.at(-1)?.x).toBeCloseTo(0, 5);
    expect(out.at(-1)?.y).toBeCloseTo(0, 5);

    // 4. Off-center pinch 2x at (400, 200) on fresh centered transform pins (400, 200) -> x = -100, y = 0
    const offOut: TransformPayload[] = [];
    const offSession = new GestureSession({
      metrics: { width: 600, height: 400 },
      gestures: transform({ onChange: (p) => offOut.push(p) }),
    });
    offSession.dispatch(df('down', 0, [c(350, 200, 0, 1), c(450, 200, 0, 2)]));
    offSession.dispatch(df('move', 16, [c(300, 200, 16, 1), c(500, 200, 16, 2)]));
    expect(offOut.at(-1)?.scale).toBeCloseTo(2, 5);
    expect(offOut.at(-1)?.x).toBeCloseTo(-100, 5);
    expect(offOut.at(-1)?.y).toBeCloseTo(0, 5);

    // 5. Explicit origin: 'top-left' preserves CSS transform-origin: 0 0 camera behavior
    const tlOut: TransformPayload[] = [];
    const tlSession = new GestureSession({
      metrics: { width: 600, height: 400 },
      gestures: transform({ origin: 'top-left', onChange: (p) => tlOut.push(p) }),
    });
    tlSession.dispatch(df('down', 0, [c(250, 200, 0, 1), c(350, 200, 0, 2)]));
    tlSession.dispatch(df('move', 16, [c(200, 200, 16, 1), c(400, 200, 16, 2)]));
    expect(tlOut.at(-1)?.x).toBeCloseTo(-300, 5);
    expect(tlOut.at(-1)?.y).toBeCloseTo(-200, 5);

    // 6. Custom origin: { x, y } pins around that exact resting pivot
    const customOut: TransformPayload[] = [];
    const customSession = new GestureSession({
      metrics: { width: 600, height: 400 },
      gestures: transform({ origin: { x: 300, y: 220 }, onChange: (p) => customOut.push(p) }),
    });
    customSession.dispatch(df('down', 0, [c(250, 220, 0, 1), c(350, 220, 0, 2)]));
    customSession.dispatch(df('move', 16, [c(200, 220, 16, 1), c(400, 220, 16, 2)]));
    expect(customOut.at(-1)?.x).toBeCloseTo(0, 5);
    expect(customOut.at(-1)?.y).toBeCloseTo(0, 5);
  });

  it('transform rebases cleanly on mid-gesture contact-set changes (chord) and syncs external resets via getState()', () => {
    const external = { x: 0, y: 0, scale: 1, rotationRad: 0 };
    const out: TransformPayload[] = [];
    const session = new GestureSession({
      metrics: { width: 600, height: 400 },
      gestures: transform({
        getState: () => external,
        onChange: (p) => {
          external.x = p.x;
          external.y = p.y;
          external.scale = p.scale;
          external.rotationRad = p.rotationRad;
          out.push(p);
        },
      }),
    });

    // 1F drag (+20, 0), then a chord frame joins finger 2 200px away while finger 1 moves +5px -> zero centroid jump
    session.dispatch(df('down', 0, [c(100, 200, 0, 1)]));
    session.dispatch(df('move', 16, [c(120, 200, 16, 1)]));
    expect(out.at(-1)?.x).toBeCloseTo(20, 5);
    session.dispatch(df('chord', 32, [c(125, 200, 32, 1), c(325, 200, 32, 2)]));
    expect(out.at(-1)?.deltaX).toBeCloseTo(5, 5);
    expect(out.at(-1)?.x).toBeCloseTo(25, 5);
    session.dispatch(df('up', 48, [], [c(125, 200, 48, 1), c(325, 200, 48, 2)]));

    // External spring/reset restores pose to (0, 0, 1, 0) between gestures; next pinch at center must not drift
    external.x = 0;
    external.y = 0;
    external.scale = 1;
    external.rotationRad = 0;
    session.dispatch(df('down', 100, [c(250, 200, 100, 3), c(350, 200, 100, 4)]));
    session.dispatch(df('move', 116, [c(200, 200, 116, 3), c(400, 200, 116, 4)]));
    expect(out.at(-1)?.scale).toBeCloseTo(2, 5);
    expect(out.at(-1)?.x).toBeCloseTo(0, 5);
    expect(out.at(-1)?.y).toBeCloseTo(0, 5);
  });

  it('quickScale recognizes 40..300ms tap-and-a-half vertical drag and aborts on release without drag', () => {
    const clock = createManualClock(0);
    const out: QuickScalePayload[] = [];
    const session = new GestureSession({
      clock,
      gestures: quickScale({ dragSlopPx: 8, onChange: (p) => out.push(p) }),
    });

    // Tap 1 + Tap 2 release without drag -> aborts (zero scale events)
    session.dispatch(df('down', 0, [c(100, 100, 0, 1)]));
    session.dispatch(df('up', 40, [], [c(100, 100, 40, 1)]));
    session.dispatch(df('down', 120, [c(100, 100, 120, 2)]));
    session.dispatch(df('up', 160, [], [c(100, 100, 160, 2)]));
    expect(out).toHaveLength(0);

    // Tap 1 + Tap 2 + vertical drag down -> smooth exponential zoom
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

  it('pinch and rotate ignore stray indirect end frames while a direct 2-finger gesture is possible', () => {
    let pinchBegan = 0;
    let rotBegan = 0;
    const session = new GestureSession({
      gestures: simultaneous(
        pinch({ slopPx: 8, onStart: () => { pinchBegan++; } }),
        rotate({ minAngleDeg: 6, onStart: () => { rotBegan++; } }),
      ),
    });

    // Direct 2-finger down puts both pinch and rotate into 'possible'
    session.dispatch(df('down', 0, [c(100, 100, 0, 1), c(200, 100, 0, 2)]));
    // Stray indirect pinch/rotate end must not reset direct 'possible' back to 'idle'
    session.dispatch({
      kind: 'indirect',
      modality: 'pinch',
      phase: 'end',
      timeStamp: 8,
      x: 150,
      y: 100,
      deltaScale: 1,
      scale: 1,
      deltaRotationRad: 0,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    });
    // Subsequent direct 2-finger spread + rotate must immediately cross slop and begin
    session.dispatch(df('move', 16, [c(50, 70, 16, 1), c(250, 130, 16, 2)]));
    expect(pinchBegan).toBe(1);
    expect(rotBegan).toBe(1);
    session.dispose();
  });

  it('supports callback shorthand on pinch, rotate, transform, and quickScale', () => {
    const clock = createManualClock(0);
    const hits: string[] = [];
    const session = new GestureSession({
      clock,
      gestures: simultaneous(
        pinch(() => hits.push('pinch')),
        rotate(() => hits.push('rotate')),
        transform(() => hits.push('transform')),
        quickScale(() => hits.push('quickScale')),
      ),
    });

    // 2-finger spread + rotate triggers pinch, rotate, and transform
    session.dispatch(df('down', 0, [c(100, 100, 0, 1), c(200, 100, 0, 2)]));
    session.dispatch(df('move', 16, [c(50, 70, 16, 1), c(250, 130, 16, 2)]));
    session.dispatch(df('up', 32, [], [c(50, 70, 32, 1), c(250, 130, 32, 2)]));
    expect(hits).toContain('pinch');
    expect(hits).toContain('rotate');
    expect(hits).toContain('transform');

    // Tap + tap-down + drag down triggers quickScale
    hits.length = 0;
    clock.set(500);
    session.dispatch(df('down', 500, [c(100, 100, 500, 3)]));
    session.dispatch(df('up', 540, [], [c(100, 100, 540, 3)]));
    session.dispatch(df('down', 620, [c(100, 100, 620, 4)]));
    session.dispatch(df('move', 650, [c(100, 160, 650, 4)]));
    expect(hits).toContain('quickScale');
    session.dispose();
  });
});
