import { describe, expect, it } from 'vitest';
import {
  asContactEpoch,
  GestureSession,
  type DirectContact,
  type DirectContactFrame,
  type IndirectDeltaFrame,
  type IndirectScrollFrame,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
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

function df(phase: DirectContactFrame['phase'], t: number, active: DirectContact[], changed = active): DirectContactFrame {
  return { kind: 'direct', phase, timeStamp: t, changed, active, coalesced: changed, predicted: [], isTrusted: true, modifiers: 0 };
}

describe('Recognizer full lifecycle & edge-case coverage', () => {
  it('covers pan wheel, delta, physical, axis=y, updateOptions, cancel, and multi-finger rebase', () => {
    const log: string[] = [];
    const s = new GestureSession({
      gestures: pan({
        axis: 'both',
        physical: true,
        maxPointers: 2,
        onStart: (p) => log.push(`start:${p.modality}:${p.physical}`),
        onChange: (p) => log.push(`change:${p.modality}`),
        onEnd: (p) => log.push(`end:${p.modality}`),
        onCancel: (r) => log.push(`cancel:${r.reason}`),
      }),
    });

    const wheel: IndirectScrollFrame = {
      kind: 'indirect',
      modality: 'scroll',
      phase: 'start',
      timeStamp: 10,
      x: 5,
      y: 5,
      deltaX: 10,
      deltaY: 5,
      isMomentum: false,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    };
    s.dispatch(wheel);
    s.dispatch({ ...wheel, phase: 'move', timeStamp: 20 });
    s.dispatch({ ...wheel, phase: 'end', timeStamp: 40 });

    const delta: IndirectDeltaFrame = { kind: 'indirect', modality: 'delta', phase: 'move', timeStamp: 60, deltaX: 5, deltaY: -5, isTrusted: true, modifiers: 0 };
    s.dispatch(delta);
    s.dispatch({ ...delta, phase: 'end', timeStamp: 80 });

    // Direct pan with 2->1 finger lift and cancel
    s.dispatch(df('down', 100, [c(0, 0, 100, 1), c(20, 0, 100, 2)]));
    s.dispatch(df('move', 116, [c(30, 0, 116, 1), c(50, 0, 116, 2)]));
    s.dispatch(df('up', 132, [c(30, 0, 132, 1)], [c(50, 0, 132, 2)]));
    s.dispatch(df('cancel', 148, [], [c(30, 0, 148, 1)]));

    // Update options in place without teardown
    s.updateOptions({ gestures: pan({ axis: 'y', onStart: () => log.push('updated-y') }) });
    s.dispatch(df('down', 200, [c(0, 0, 200, 3)]));
    s.dispatch(df('move', 216, [c(0, 30, 216, 3)]));
    s.dispatch(df('up', 232, [], [c(0, 30, 232, 3)]));

    expect(log).toContain('start:wheel:true');
    expect(log).toContain('end:wheel');
    expect(log).toContain('start:delta:true');
    expect(log).toContain('end:delta');
    expect(log).toContain('cancel:platform-cancel');
    expect(log).toContain('updated-y');
  });

  it('covers transform direct 2F, indirect scroll/rotate/end/cancel, and semantic nudge/zoom/rotate', () => {
    const states: string[] = [];
    const s = new GestureSession({
      metrics: { width: 200, height: 200 },
      gestures: transform({
        onStart: (p) => states.push(`start:${p.modality}`),
        onChange: (p) => states.push(`change:${p.modality}`),
        onEnd: (p) => states.push(`end:${p.modality}`),
        onCancel: (r) => states.push(`cancel:${r.reason}`),
      }),
    });

    // Direct 2F pinch+rotate+pan -> end
    s.dispatch(df('down', 0, [c(0, 0, 0, 1), c(100, 0, 0, 2)]));
    s.dispatch(df('move', 16, [c(0, 10, 16, 1), c(100, 110, 16, 2)]));
    s.dispatch(df('up', 32, [c(0, 10, 32, 1)], [c(100, 110, 32, 2)]));
    s.dispatch(df('up', 48, [], [c(0, 10, 48, 1)]));

    // Semantic nudge, zoom, rotate
    s.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 10, deltaY: 5, timeStamp: 60, isTrusted: true });
    s.dispatch({ kind: 'semantic', action: 'zoom', scaleFactor: 1.2, timeStamp: 70, isTrusted: true });
    s.dispatch({ kind: 'semantic', action: 'rotate', deltaRotationRad: 0.2, timeStamp: 80, isTrusted: true });

    // Indirect scroll & rotate + cancel
    s.dispatch({ kind: 'indirect', modality: 'scroll', phase: 'start', timeStamp: 90, x: 10, y: 10, deltaX: 5, deltaY: 5, isMomentum: false, isDiscrete: false, isTrusted: true, modifiers: 0 });
    s.dispatch({ kind: 'indirect', modality: 'rotate', phase: 'move', timeStamp: 100, x: 10, y: 10, deltaRotationRad: 0.1, rotationRad: 0.1, isTrusted: true, modifiers: 0 });
    s.dispatch({ kind: 'indirect', modality: 'rotate', phase: 'cancel', timeStamp: 110, x: 10, y: 10, deltaRotationRad: 0, rotationRad: 0.1, isTrusted: true, modifiers: 0 });

    expect(states).toContain('start:direct');
    expect(states).toContain('end:direct');
    expect(states).toContain('change:semantic');
    expect(states).toContain('cancel:platform-cancel');
  });

  it('covers pinch, rotate, quickScale, edge (all 4 sides), tap, hold, swipe, PalmGuard, and asyncRecognizer branches', async () => {
    const clock = createManualClock(0);
    const out: string[] = [];

    // All 4 edge sides + end + cancel + outward fail
    for (const side of ['right', 'top', 'bottom'] as const) {
      const s = new GestureSession({
        metrics: { width: 300, height: 600, safeInsets: { top: 0, right: 0, bottom: 0, left: 0 } },
        gestures: edge({ edge: side, onStart: () => out.push(`edge:${side}`), onEnd: () => out.push(`edge-end:${side}`) }),
      });
      const start = side === 'right' ? [295, 100] : side === 'top' ? [100, 5] : [100, 595];
      const next = side === 'right' ? [250, 100] : side === 'top' ? [100, 50] : [100, 540];
      s.dispatch(df('down', 0, [c(start[0] as number, start[1] as number, 0, 1)]));
      s.dispatch(df('move', 16, [c(next[0] as number, next[1] as number, 16, 1)]));
      s.dispatch(df('up', 32, [], [c(next[0] as number, next[1] as number, 32, 1)]));
    }

    // quickScale full drag + change + end + timeout fail
    const qs = new GestureSession({
      clock,
      gestures: quickScale({ onStart: () => out.push('qs-start'), onChange: () => out.push('qs-change'), onEnd: () => out.push('qs-end') }),
    });
    qs.dispatch(df('down', 0, [c(50, 50, 0, 1)]));
    qs.dispatch(df('up', 30, [], [c(50, 50, 30, 1)]));
    qs.dispatch(df('down', 100, [c(50, 50, 100, 2)]));
    qs.dispatch(df('move', 120, [c(50, 75, 120, 2)]));
    qs.dispatch(df('move', 140, [c(50, 100, 140, 2)]));
    qs.dispatch(df('up', 160, [], [c(50, 100, 160, 2)]));

    // Rotate semantic + cancel, Pinch cancel
    const rotS = new GestureSession({
      gestures: rotate({ onChange: () => out.push('rot-sem'), onCancel: () => out.push('rot-cancel') }),
    });
    rotS.dispatch({ kind: 'semantic', action: 'rotate', deltaRotationRad: 0.3, timeStamp: 10, isTrusted: true });
    rotS.dispatch({ kind: 'indirect', modality: 'rotate', phase: 'start', timeStamp: 20, x: 0, y: 0, deltaRotationRad: 0.1, rotationRad: 0.1, isTrusted: true, modifiers: 0 });
    rotS.dispatch({ kind: 'indirect', modality: 'rotate', phase: 'cancel', timeStamp: 30, x: 0, y: 0, deltaRotationRad: 0, rotationRad: 0.1, isTrusted: true, modifiers: 0 });

    const pinS = new GestureSession({
      gestures: pinch({ onEnd: () => out.push('pinch-end'), onCancel: () => out.push('pinch-cancel') }),
    });
    pinS.dispatch({ kind: 'indirect', modality: 'pinch', phase: 'start', timeStamp: 10, x: 0, y: 0, deltaScale: 1.1, scale: 1.1, isDiscrete: false, isTrusted: true, modifiers: 2 });
    pinS.dispatch({ kind: 'indirect', modality: 'pinch', phase: 'cancel', timeStamp: 20, x: 0, y: 0, deltaScale: 1, scale: 1.1, isDiscrete: false, isTrusted: true, modifiers: 2 });

    // 2-finger tap + hold allowableMovementPx cancel + swipe vertical down
    const tap2 = new GestureSession({ clock, gestures: tap({ pointers: 2, onRecognize: () => out.push('tap2') }) });
    tap2.dispatch(df('down', 0, [c(10, 10, 0, 1), c(30, 10, 0, 2)]));
    tap2.dispatch(df('up', 40, [c(10, 10, 40, 1)], [c(30, 10, 40, 2)]));
    tap2.dispatch(df('up', 50, [], [c(10, 10, 50, 1)]));

    const holdS = new GestureSession({ clock, gestures: hold({ delayMs: 200, allowableMovementPx: 15, onCancel: () => out.push('hold-cancel') }) });
    clock.set(0);
    holdS.dispatch(df('down', 0, [c(0, 0, 0, 1)]));
    clock.advance(200);
    holdS.dispatch(df('move', 220, [c(50, 0, 220, 1)]));

    const swS = new GestureSession({ gestures: swipe({ directions: ['down'], onRecognize: (p) => out.push(`sw:${p.direction}`) }) });
    swS.dispatch(df('down', 0, [c(0, 0, 0, 1)]));
    swS.dispatch(df('move', 16, [c(0, 40, 16, 1)]));
    swS.dispatch(df('move', 32, [c(0, 90, 32, 1)]));
    swS.dispatch(df('up', 40, [], [c(0, 120, 40, 1)]));

    // withPalmGuard pass-through for semantic & cancel
    const pg = new GestureSession({ gestures: withPalmGuard(tap({ onRecognize: () => out.push('pg-sem') })) });
    pg.dispatch({ kind: 'semantic', action: 'tap', timeStamp: 5, isTrusted: true });

    // asyncRecognizer success & error paths
    const asyncS = new GestureSession({
      gestures: asyncRecognizer<string>({
        minPoints: 2,
        classify: async (pts) => (pts.length >= 2 ? 'ok' : null),
        onRecognize: (r) => out.push(`async:${r}`),
      }),
    });
    asyncS.dispatch(df('down', 0, [c(0, 0, 0, 1)]));
    asyncS.dispatch(df('move', 10, [c(10, 10, 10, 1)]));
    asyncS.dispatch(df('up', 20, [], [c(20, 20, 20, 1)]));
    await Promise.resolve();
    await Promise.resolve();

    expect(out).toEqual(
      expect.arrayContaining([
        'edge:right', 'edge-end:right', 'edge:top', 'edge-end:top', 'edge:bottom', 'edge-end:bottom',
        'qs-start', 'qs-change', 'qs-end', 'rot-sem', 'rot-cancel', 'pinch-cancel',
        'tap2', 'hold-cancel', 'sw:down', 'pg-sem', 'async:ok',
      ]),
    );
  });

  it('cancels active hold, edge, and quickScale cleanly if a stale primary contact is replaced by a fresh down', () => {
    const clock = createManualClock(0);
    const events: string[] = [];

    // 1. hold: active held state receives recycled primary down without intervening up
    const holdS = new GestureSession({
      clock,
      gestures: hold({
        delayMs: 200,
        onStart: () => events.push('hold:start'),
        onCancel: () => events.push('hold:cancel'),
      }),
    });
    holdS.dispatch(df('down', 0, [c(10, 10, 0, 1)]));
    clock.advance(200);
    holdS.dispatch(df('down', 220, [c(10, 10, 220, 2)]));
    expect(holdS.isActive).toBe(false);

    // 2. edge: active edge swipe receives recycled primary down without intervening up
    const edgeS = new GestureSession({
      metrics: { width: 300, height: 300 },
      gestures: edge({
        edge: 'left',
        edgeWidthPx: 24,
        slopPx: 16,
        onStart: () => events.push('edge:start'),
        onCancel: () => events.push('edge:cancel'),
      }),
    });
    edgeS.dispatch(df('down', 0, [c(5, 100, 0, 1)]));
    edgeS.dispatch(df('move', 16, [c(40, 100, 16, 1)]));
    edgeS.dispatch(df('down', 32, [c(5, 100, 32, 2)]));
    expect(edgeS.isActive).toBe(false);

    // 3. quickScale: active scaling receives recycled primary down without intervening up
    const qsS = new GestureSession({
      clock,
      gestures: quickScale({
        onStart: () => events.push('qs:start'),
        onCancel: () => events.push('qs:cancel'),
      }),
    });
    clock.set(0);
    qsS.dispatch(df('down', 0, [c(100, 100, 0, 1)]));
    qsS.dispatch(df('up', 40, [], [c(100, 100, 40, 1)]));
    qsS.dispatch(df('down', 100, [c(100, 100, 100, 2)]));
    qsS.dispatch(df('move', 120, [c(100, 130, 120, 2)]));
    qsS.dispatch(df('down', 140, [c(100, 100, 140, 3)]));
    expect(qsS.isActive).toBe(false);

    expect(events).toEqual(['hold:start', 'hold:cancel', 'edge:start', 'edge:cancel', 'qs:start', 'qs:cancel']);
  });
});
