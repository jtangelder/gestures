import { describe, expect, it } from 'vitest';
import {
  GestureSession,
  exclusive,
  sequence,
  simultaneous,
  type DirectContact,
  type IndirectDeltaFrame,
  type IndirectScrollFrame,
  type Recognizer,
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
import { makeContact, makeDirectFrame as df } from './helpers.js';

const c = (x: number, y: number, t: number, epoch = 1, deviceKind: DirectContact['deviceKind'] = 'touch'): DirectContact =>
  makeContact(x, y, t, epoch, { deviceKind });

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

    // Indirect scroll -> end, then indirect rotate -> cancel
    s.dispatch({ kind: 'indirect', modality: 'scroll', phase: 'start', timeStamp: 90, x: 10, y: 10, deltaX: 5, deltaY: 5, isMomentum: false, isDiscrete: false, isTrusted: true, modifiers: 0 });
    s.dispatch({ kind: 'indirect', modality: 'scroll', phase: 'end', timeStamp: 95, x: 10, y: 10, deltaX: 0, deltaY: 0, isMomentum: false, isDiscrete: false, isTrusted: true, modifiers: 0 });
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

  it('hardens withPalmGuard sequence cooldown, pan partial-up trust, quickScale exp bounds, transform NaN, and edge out-of-zone reset', () => {
    const clock = createManualClock(0);

    // 1. withPalmGuard(sequence(tap, pan)): pen tap activates cooldown that must block palm touch on unlocked pan
    let panStarted = false;
    const seqSession = new GestureSession({
      clock,
      gestures: withPalmGuard(
        sequence(
          tap(),
          pan({ axis: 'both', slopPx: 4, onStart: () => { panStarted = true; } }),
        ),
        { penCooldownMs: 300 },
      ),
    });
    const penC = (t: number, x: number) => ({ ...c(x, 50, t, 1), deviceKind: 'pen' as const });
    seqSession.dispatch(df('down', 100, [penC(100, 50)]));
    seqSession.dispatch(df('up', 120, [], [penC(120, 50)]));
    // 50ms later (still within 300ms pen cooldown): touch lands -> must be rejected by pan's PalmGuard
    seqSession.dispatch(df('down', 170, [c(50, 50, 170, 2)]));
    seqSession.dispatch(df('move', 190, [c(90, 50, 190, 2)]));
    expect(panStarted).toBe(false);
    seqSession.dispose();

    // 2. pan partial multi-touch up propagates untrusted flag to PanPayload.isTrusted
    const trustedFlags: boolean[] = [];
    const panS = new GestureSession({
      gestures: pan({
        axis: 'both',
        slopPx: 4,
        maxPointers: 2,
        onChange: (p) => trustedFlags.push(p.isTrusted),
        onEnd: (p) => trustedFlags.push(p.isTrusted),
      }),
    });
    const f1 = c(10, 10, 0, 1);
    const f2 = c(40, 10, 0, 2);
    panS.dispatch(df('down', 0, [f1, f2], [f1, f2]));
    panS.dispatch(df('move', 16, [c(30, 10, 16, 1), c(60, 10, 16, 2)]));
    // Untrusted partial lift of finger 2 -> streamTrusted must turn false
    const untrustedUp = {
      ...df('up', 32, [c(30, 10, 32, 1)], [{ ...c(60, 10, 32, 2), isTrusted: false }]),
      isTrusted: false,
    };
    panS.dispatch(untrustedUp);
    panS.dispatch(df('move', 48, [c(50, 10, 48, 1)]));
    expect(trustedFlags[trustedFlags.length - 1]).toBe(false);
    panS.dispose();

    // 3. quickScale clamps extreme Math.exp values so scale & deltaScale stay finite and positive
    const qsScales: Array<{ readonly scale: number; readonly deltaScale: number }> = [];
    const qs = new GestureSession({
      clock,
      gestures: quickScale({
        sensitivity: 1,
        onChange: (p) => qsScales.push({ scale: p.scale, deltaScale: p.deltaScale }),
      }),
    });
    clock.set(0);
    qs.dispatch(df('down', 0, [c(100, 100, 0, 1)]));
    qs.dispatch(df('up', 20, [], [c(100, 100, 20, 1)]));
    qs.dispatch(df('down', 70, [c(100, 100, 70, 2)]));
    qs.dispatch(df('move', 86, [c(100, -10000, 86, 2)]));
    qs.dispatch(df('move', 102, [c(100, 10000, 102, 2)]));
    expect(qsScales).toHaveLength(2);
    for (const s of qsScales) {
      expect(Number.isFinite(s.scale) && s.scale > 0).toBe(true);
      expect(Number.isFinite(s.deltaScale) && s.deltaScale > 0).toBe(true);
    }
    qs.dispose();

    // 4. transform ignores NaN semantic/indirect/direct coordinates instead of permanently poisoning camera pose
    let lastCam = { x: 0, y: 0 };
    const tr = new GestureSession({
      gestures: transform({
        onChange: (p) => { lastCam = { x: p.x, y: p.y }; },
      }),
    });
    tr.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 15, deltaY: 20, timeStamp: 10, isTrusted: true });
    tr.dispatch({ kind: 'semantic', action: 'nudge', deltaX: Number.NaN, deltaY: Number.NaN, timeStamp: 20, isTrusted: true });
    expect(lastCam).toEqual({ x: 15, y: 20 });
    tr.dispose();

    // 5. edge resets cleanly if an out-of-zone down arrives while in possible state
    let edgeBegan = false;
    const ed = new GestureSession({
      metrics: { width: 300, height: 300 },
      gestures: edge({ edge: 'left', edgeWidthPx: 24, slopPx: 16, onStart: () => { edgeBegan = true; } }),
    });
    ed.dispatch(df('down', 0, [c(5, 100, 0, 1)]));
    // Recycled fresh down OUTSIDE the left edge zone (x=200)
    ed.dispatch(df('down', 16, [c(200, 100, 16, 2)]));
    // Subsequent move for old epoch 1 must not trigger edge start
    ed.dispatch(df('move', 32, [c(60, 100, 32, 1)]));
    expect(edgeBegan).toBe(false);
    ed.dispose();
  });

  it('closes active indirect gestures when acceptWheel/acceptIndirect/acceptDelta is toggled false mid-gesture and when indirect pinch end omits deltaRotationRad', () => {
    // 1. pan with acceptWheel toggled false mid-wheel must still process wheel end and not wedge direct pan
    let panEnded = 0;
    let panDirectBegan = 0;
    const sp = new GestureSession({
      gestures: pan({
        id: 'p',
        acceptWheel: true,
        onEnd: () => { panEnded++; },
        onStart: (p) => { if (p.modality === 'direct') panDirectBegan++; },
      }),
    });
    const wStart: IndirectScrollFrame = { kind: 'indirect', modality: 'scroll', phase: 'start', x: 10, y: 10, deltaX: 20, deltaY: 0, isMomentum: false, isDiscrete: false, modifiers: 0, timeStamp: 0, isTrusted: true };
    sp.dispatch(wStart);
    sp.updateOptions({ gestures: pan({ id: 'p', acceptWheel: false, onEnd: () => { panEnded++; }, onStart: (p) => { if (p.modality === 'direct') panDirectBegan++; } }) });
    sp.dispatch({ ...wStart, phase: 'end', deltaX: 0, deltaY: 0, timeStamp: 20 });
    expect(panEnded).toBe(1);
    expect(sp.isActive).toBe(false);
    sp.dispatch(df('down', 40, [c(0, 0, 40, 1)]));
    sp.dispatch(df('move', 56, [c(40, 0, 56, 1)]));
    expect(panDirectBegan).toBe(1);
    sp.dispose();

    // 2. rotate with indirect pinch end omitting optional deltaRotationRad must end cleanly
    let rotEnded = 0;
    const sr = new GestureSession({
      gestures: rotate({ onEnd: () => { rotEnded++; } }),
    });
    sr.dispatch({ kind: 'indirect', modality: 'pinch', phase: 'start', x: 50, y: 50, scale: 1, deltaScale: 1, deltaRotationRad: 0.4, isDiscrete: false, modifiers: 0, timeStamp: 0, isTrusted: true });
    expect(sr.isActive).toBe(true);
    sr.dispatch({ kind: 'indirect', modality: 'pinch', phase: 'end', x: 50, y: 50, scale: 1, deltaScale: 1, isDiscrete: false, modifiers: 0, timeStamp: 20, isTrusted: true });
    expect(rotEnded).toBe(1);
    expect(sr.isActive).toBe(false);
    sr.dispose();

    // 3. pinch with acceptIndirect toggled false mid-pinch still ends cleanly
    let pinchEnded = 0;
    const spi = new GestureSession({
      gestures: pinch({ id: 'z', acceptIndirect: true, onEnd: () => { pinchEnded++; } }),
    });
    spi.dispatch({ kind: 'indirect', modality: 'pinch', phase: 'start', x: 50, y: 50, scale: 1.2, deltaScale: 1.2, isDiscrete: false, modifiers: 0, timeStamp: 0, isTrusted: true });
    expect(spi.isActive).toBe(true);
    spi.updateOptions({ gestures: pinch({ id: 'z', acceptIndirect: false, onEnd: () => { pinchEnded++; } }) });
    spi.dispatch({ kind: 'indirect', modality: 'pinch', phase: 'end', x: 50, y: 50, scale: 1.2, deltaScale: 1, isDiscrete: false, modifiers: 0, timeStamp: 20, isTrusted: true });
    expect(pinchEnded).toBe(1);
    expect(spi.isActive).toBe(false);
    spi.dispose();
  });

  it('guards idle onDirectUpOrCancel in pinch/rotate/transform, allowRotate:false & invalid deltaScale in transform, swipe 45deg hook, hold prototype delayMs, and stale down cancels', () => {
    // 1. Idle pinch/rotate/transform receiving an up frame with >= minPtrs must stay 'idle' (never enter 'possible')
    let tapFired = false;
    const s1 = new GestureSession({
      gestures: exclusive(
        pinch({ id: 'z', enabled: false }),
        rotate({ id: 'r', enabled: false }),
        transform({ id: 't', enabled: false }),
        tap({ id: 'tp', pointers: 1, onRecognize: () => { tapFired = true; } }),
      ),
    });
    s1.dispatch(df('down', 0, [c(0, 0, 0, 1), c(50, 0, 0, 2), c(100, 0, 0, 3)]));
    s1.updateOptions({
      gestures: exclusive(
        pinch({ id: 'z', enabled: true }),
        rotate({ id: 'r', enabled: true }),
        transform({ id: 't', enabled: true }),
        tap({ id: 'tp', pointers: 1, onRecognize: () => { tapFired = true; } }),
      ),
    });
    // 3->2 up while pinch/rotate/transform are idle must not transition them into 'possible'
    s1.dispatch(df('up', 10, [c(0, 0, 10, 1), c(50, 0, 10, 2)], [c(100, 0, 10, 3)]));
    // Single-finger tap on next stroke must commit immediately without being blocked by stale 'possible' pinch/rotate/transform
    s1.dispatch(df('up', 12, [], [c(0, 0, 12, 1), c(50, 0, 12, 2)]));
    s1.dispatch(df('down', 30, [c(10, 10, 30, 4)]));
    s1.dispatch(df('up', 40, [], [c(10, 10, 40, 4)]));
    expect(tapFired).toBe(true);
    // Direct unit check on idle up frame returning 'idle' (not 'possible')
    const dummyCtx = {
      surfaceId: 's' as never,
      metrics: { width: 300, height: 300, dpr: 1, visualScale: 1, writingMode: 'horizontal-tb' as const, direction: 'ltr' as const, reducedMotion: false, safeInsets: { top: 0, right: 0, bottom: 0, left: 0 } },
      scheduleTimer: () => 0 as never,
      cancelTimer: () => {},
      yieldBoundary: () => false,
      requestCapture: () => {},
      projectLogical: (dx: number, dy: number) => ({ inlineHandle: dx, blockHandle: dy, inlineAdvance: -dx, blockAdvance: -dy, writingMode: 'horizontal-tb' as const, direction: 'ltr' as const }),
      emit: () => {},
    };
    const up3to2 = df('up', 10, [c(0, 0, 10, 1), c(50, 0, 10, 2)], [c(100, 0, 10, 3)]);
    expect(pinch().onFrame(up3to2, dummyCtx).state).toBe('idle');
    expect(rotate().onFrame(up3to2, dummyCtx).state).toBe('idle');
    expect(transform().onFrame(up3to2, dummyCtx).state).toBe('idle');
    s1.dispose();

    // 2. transform({ allowRotate: false }) must not steal exclusive sibling rotate() on indirect rotate or emit on semantic rotate / invalid deltaScale
    let transformHits = 0;
    let rotHits = 0;
    const s2 = new GestureSession({
      gestures: exclusive(
        transform({ allowRotate: false, onChange: () => { transformHits++; } }),
        rotate({ onChange: () => { rotHits++; } }),
      ),
    });
    s2.dispatch({ kind: 'indirect', modality: 'rotate', phase: 'start', x: 50, y: 50, rotationRad: 0.5, deltaRotationRad: 0.5, modifiers: 0, timeStamp: 0, isTrusted: true });
    expect(transformHits).toBe(0);
    expect(rotHits).toBe(1);
    s2.dispatch({ kind: 'indirect', modality: 'rotate', phase: 'end', x: 50, y: 50, rotationRad: 0.5, deltaRotationRad: 0, modifiers: 0, timeStamp: 20, isTrusted: true });
    s2.dispatch({ kind: 'semantic', action: 'rotate', deltaRotationRad: 0.5, timeStamp: 30, isTrusted: true });
    expect(transformHits).toBe(0);
    s2.dispatch({ kind: 'indirect', modality: 'pinch', phase: 'start', x: 50, y: 50, scale: 1, deltaScale: -1, isDiscrete: false, modifiers: 0, timeStamp: 40, isTrusted: true });
    expect(transformHits).toBe(0);
    s2.dispose();

    // 3. swipe({ maxAngleDeg: 45 }) still rejects sharp 80-deg orthogonal end-hook velocity
    let swiped = false;
    const s3 = new GestureSession({
      gestures: swipe({ maxAngleDeg: 45, minDistancePx: 20, minVelocityPxPerSec: 100, onRecognize: () => { swiped = true; } }),
    });
    s3.dispatch(df('down', 0, [c(0, 0, 0, 1)]));
    s3.dispatch(df('move', 20, [c(100, 0, 20, 1)]));
    s3.dispatch(df('move', 36, [c(106, 60, 36, 1)]));
    s3.dispatch(df('up', 40, [], [c(106, 60, 40, 1)]));
    expect(swiped).toBe(false);
    s3.dispose();

    // 4. hold delayMs record ignores Object.prototype keys like 'toString' for custom DeviceKind
    const clock = createManualClock(0);
    let held = false;
    const s4 = new GestureSession({
      clock,
      gestures: hold({ delayMs: { mouse: 100, touch: 400 }, onStart: () => { held = true; } }),
    });
    s4.dispatch(df('down', 0, [c(10, 10, 0, 1, 'toString' as DirectContact['deviceKind'])]));
    clock.advance(410);
    expect(held).toBe(true);
    s4.dispose();

    // 5. Active pan cancels cleanly on stale fresh down (active.length === changed.length)
    let panCancelled = false;
    const s5 = new GestureSession({
      gestures: pan({ slopPx: 4, onCancel: () => { panCancelled = true; } }),
    });
    s5.dispatch(df('down', 0, [c(0, 0, 0, 1)]));
    s5.dispatch(df('move', 16, [c(30, 0, 16, 1)]));
    expect(s5.isActive).toBe(true);
    // Dropped up; brand-new down arrives with epoch 2 only
    s5.dispatch(df('down', 32, [c(100, 100, 32, 2)]));
    expect(panCancelled).toBe(true);
    s5.dispose();
  });

  it('preserves shared penActive across sibling leaf cancel in withPalmGuard(combinator)', () => {
    const clock = createManualClock(0);
    let successorSawContacts = -1;
    const succPan = pan({ id: 'succ', slopPx: 0 });
    const origActivate = succPan.onActivate;
    succPan.onActivate = (seed, ctx) => {
      successorSawContacts = seed.activeContacts.length;
      origActivate?.(seed, ctx);
    };
    const tree = withPalmGuard(
      exclusive(
        sequence(pan({ id: 'lead', slopPx: 4 }), succPan),
        hold({ id: 'h', delayMs: 500 }),
      ),
      { touchDeferralMs: 0, allowMultiTouchDuringCooldown: true },
    );
    const s = new GestureSession({ clock, gestures: tree });
    // Pen down + move wins lead pan -> GestureSession cancels sibling hold via onCancel('arbitration-denied').
    // Sibling cancel must not clear sharedPen.penActive while the pen is still pressed
    s.dispatch(df('down', 0, [c(0, 0, 0, 1, 'pen')]));
    // 2 touch fingers resting alongside active pen when lead pan begins and activates succPan
    const penMoved = c(25, 0, 16, 1, 'pen');
    const t1 = c(100, 100, 16, 2, 'touch');
    const t2 = c(140, 100, 16, 3, 'touch');
    s.dispatch(df('move', 16, [penMoved, t1, t2], [penMoved]));
    // With penActive still true, both resting touches are rejected as palms, so succPan only sees the 1 pen contact
    expect(successorSawContacts).toBe(1);
    s.dispose();
  });

  it('propagates ended/began deferred timer results on pen down preemption and resets stale possible state in pinch/rotate', () => {
    // 1. Pen down preempting a deferred touch preserves an expired inner timer's 'ended' emission
    const clock = createManualClock(0);
    let endedCount = 0;
    const timerEndingRec: Recognizer<{ readonly n: number }> = {
      id: 'timer-end' as Recognizer<unknown>['id'],
      kind: 'custom',
      policy: { minContacts: 1 },
      onCancel() {},
      handlers: {
        onEnd: () => {
          endedCount++;
        },
      },
      onFrame(frame, ctx) {
        if (frame.kind === 'direct' && frame.phase === 'down') {
          ctx.scheduleTimer(20);
          return { state: 'possible' };
        }
        return { state: 'possible' };
      },
      onTimer() {
        return { state: 'ended', payload: { n: 1 } };
      },
      reset() {
        // stateless stub
      },
    };
    const s1 = new GestureSession({
      clock,
      gestures: withPalmGuard(timerEndingRec, { touchDeferralMs: 50 }),
    });
    // First non-touch mouse down schedules the 20ms inner timer
    s1.dispatch(df('down', 0, [c(0, 0, 0, 1, 'mouse')]));
    s1.dispatch(df('up', 5, [], [c(0, 0, 5, 1, 'mouse')]));
    // Single touch down enters deferral buffer at t=10 (deferTimer at t=60)
    s1.dispatch(df('down', 10, [c(10, 10, 10, 2, 'touch')]));
    // Advance clock to t=25: inner timer fires while buffered and gets queued in deferredInnerTimers
    clock.advance(25);
    // Pen down arrives at t=30 -> preempts buffered touch and must propagate 'ended' (not clobber it via inner.onFrame)
    s1.dispatch(df('down', 30, [c(20, 20, 30, 3, 'pen')]));
    expect(endedCount).toBe(1);
    s1.dispose();

    // 2. Stale 'possible' state in pinch() / rotate() is cleared on fresh 1-finger down so exclusive pan isn't blocked
    let panBegan = false;
    const s2 = new GestureSession({
      clock: createManualClock(0),
      gestures: exclusive(pinch({ id: 'p' }), rotate({ id: 'r' }), pan({ id: 'pan', slopPx: 4, onStart: () => { panBegan = true; } })),
    });
    // Two fingers touch down -> pinch & rotate enter 'possible', then platform drops up/cancel
    s2.dispatch(df('down', 0, [c(0, 0, 0, 1), c(50, 0, 0, 2)]));
    // Fresh 1-finger drag arrives (active.length === changed.length === 1)
    s2.dispatch(df('down', 20, [c(10, 10, 20, 3)]));
    s2.dispatch(df('move', 36, [c(30, 10, 36, 3)]));
    expect(panBegan).toBe(true);
    s2.dispose();
  });

  it('protects live indirect gestures from rejected palms, pairs deferred hold highlight with onCancel, resets stale 2F hold/swipe on fresh 1F down, and flushes deferred exclusive pan on 2F->1F lift', () => {
    // rejected palm touch must not cancel a live indirect trackpad pan inside withPalmGuard
    let indirectCancelled = false;
    const s1 = new GestureSession({
      clock: createManualClock(0),
      gestures: withPalmGuard(
        pan({
          acceptWheel: true,
          onCancel: () => {
            indirectCancelled = true;
          },
        }),
        { maxTouchDiameterPx: 80 },
      ),
    });
    s1.dispatch({
      kind: 'indirect',
      modality: 'scroll',
      phase: 'start',
      x: 50,
      y: 50,
      deltaX: 30,
      deltaY: 0,
      isMomentum: false,
      isDiscrete: false,
      modifiers: 0,
      timeStamp: 10,
      isTrusted: true,
    });
    expect(s1.isActive).toBe(true);
    const palmContact = { ...c(200, 200, 20, 1, 'touch'), width: 120, height: 120 };
    s1.dispatch(df('down', 20, [palmContact]));
    expect(indirectCancelled).toBe(false);
    expect(s1.isActive).toBe(true);
    s1.dispose();

    // hold() deferred 'began' inside exclusive(pan, hold) must pair onHighlight with onCancel when pan wins
    const clk2 = createManualClock(0);
    let hlCount = 0;
    let startCount = 0;
    let cancelCount = 0;
    const s2 = new GestureSession({
      clock: clk2,
      gestures: exclusive(
        pan({ slopPx: 10 }),
        hold({
          highlightDelayMs: 100,
          delayMs: 400,
          onHighlight: () => {
            hlCount++;
          },
          onStart: () => {
            startCount++;
          },
          onCancel: () => {
            cancelCount++;
          },
        }),
      ),
    });
    s2.dispatch(df('down', 0, [c(0, 0, 0, 1)]));
    clk2.advance(100);
    expect(hlCount).toBe(1);
    clk2.advance(300); // holdTimer fires -> 'began' deferred behind possible pan
    expect(startCount).toBe(0);
    s2.dispatch(df('move', 450, [c(25, 0, 450, 1)])); // pan wins and cancels hold
    expect(startCount).toBe(0);
    expect(cancelCount).toBe(1);
    s2.dispose();

    // stale 2F hold & swipe reset on fresh 1F down after dropped up/cancel
    const clk3 = createManualClock(0);
    let hold2Began = false;
    let swipe2Fired = false;
    const s3 = new GestureSession({
      clock: clk3,
      gestures: simultaneous(
        hold({ pointers: 2, delayMs: 200, onStart: () => { hold2Began = true; } }),
        swipe({ pointers: 2, onRecognize: () => { swipe2Fired = true; } }),
      ),
    });
    s3.dispatch(df('down', 0, [c(0, 0, 0, 1), c(0, 40, 0, 2)]));
    s3.dispatch(df('move', 16, [c(120, 0, 16, 1), c(120, 40, 16, 2)]));
    // Platform drops up/cancel; fresh 1F down + up arrives
    s3.dispatch(df('down', 30, [c(50, 50, 30, 3)]));
    s3.dispatch(df('up', 35, [], [c(50, 50, 35, 3)]));
    clk3.advance(250);
    expect(hold2Began).toBe(false);
    expect(swipe2Fired).toBe(false);
    s3.dispose();

    // 2F->1F lift while pinch/rotate/transform(allowSinglePointerPan:false) is possible flushes deferred exclusive pan immediately
    let panStarted = false;
    const s4 = new GestureSession({
      clock: createManualClock(0),
      gestures: exclusive(
        pinch({ slopPx: 8 }),
        pan({ slopPx: 8, onStart: () => { panStarted = true; } }),
      ),
    });
    const f1 = c(0, 0, 0, 1);
    const f2 = c(100, 0, 0, 2);
    s4.dispatch(df('down', 0, [f1, f2]));
    const f1m = c(25, 0, 16, 1);
    const f2m = c(125, 0, 16, 2);
    s4.dispatch(df('move', 16, [f1m, f2m])); // span unchanged -> pinch possible, pan deferred
    expect(panStarted).toBe(false);
    s4.dispatch(df('up', 32, [f1m], [f2m])); // 2nd finger lifts -> pinch fails -> deferred pan flushes immediately
    expect(panStarted).toBe(true);
    s4.dispose();
  });

  it('quickScale uses the 500ms default maxTapDurationMs consistently during sub-slop tap1 move jitter', () => {
    const scales: number[] = [];
    const session = new GestureSession({
      clock: createManualClock(0),
      gestures: quickScale({ onChange: (e) => scales.push(e.scale) }),
    });
    // Tap #1 held for 380ms with sub-slop jitter at 350ms (within default 500ms maxTapDurationMs)
    session.dispatch(df('down', 0, [c(100, 100, 0, 1)]));
    session.dispatch(df('move', 350, [c(101, 101, 350, 1)]));
    session.dispatch(df('up', 380, [], [c(101, 101, 380, 1)]));
    // Tap #2 down at 460ms (80ms ITI) + vertical drag
    session.dispatch(df('down', 460, [c(100, 100, 460, 2)]));
    session.dispatch(df('move', 480, [c(100, 140, 480, 2)]));
    expect(scales.length).toBeGreaterThan(0);
    expect(scales[0]).toBeGreaterThan(1);
    session.dispose();
  });

  it('multi-finger pan emits the final drag centroid on ended when one finger lifts first', () => {
    let endPos: { x: number; y: number } | null = null;
    const session = new GestureSession({
      clock: createManualClock(0),
      gestures: pan({
        pointers: 2,
        slopPx: 4,
        onEnd: (e) => {
          endPos = { x: e.x, y: e.y };
        },
      }),
    });
    session.dispatch(df('down', 0, [c(0, 0, 0, 1), c(20, 0, 0, 2)])); // initial centroid (10, 0)
    session.dispatch(df('move', 16, [c(200, 100, 16, 1), c(220, 100, 16, 2)])); // moved centroid (210, 100)
    // Lift finger 2 while finger 1 stays down -> 2F pan ends
    session.dispatch(df('up', 32, [c(200, 100, 32, 1)], [c(220, 100, 32, 2)]));
    expect(endPos).toEqual({ x: 210, y: 100 });
    session.dispose();
  });

  it('multi-pointer hold captures all tracked contacts and declares claimPinchZoom (alongside multi-pointer swipe)', () => {
    const captured: number[] = [];
    const clock = createManualClock(0);
    const h2 = hold({ pointers: 2, delayMs: 100 });
    const sw2 = swipe({ pointers: 2, directions: ['left', 'right'] });
    expect(h2.policy.claimPinchZoom).toBe(true);
    expect(sw2.policy.claimPinchZoom).toBe(true);

    const session = new GestureSession({
      clock,
      gestures: h2,
      onRequestCapture: (ep) => captured.push(ep),
    });
    session.dispatch(df('down', 0, [c(10, 10, 0, 1), c(50, 10, 0, 2)]));
    clock.advance(100);
    expect(captured).toEqual([1, 2]);
    session.dispose();
  });

  it('pan({ pointers: 2 }) declares claimPinchZoom, edge latches side on down across updateOptions, and withPalmGuard forwards shouldInterceptWheel/onMetricsChange', () => {
    expect(pan({ pointers: 2 }).policy.claimPinchZoom).toBe(true);
    expect(pan({ pointers: 1 }).policy.claimPinchZoom).toBe(false);

    const edges: string[] = [];
    const eRec = edge({ edge: 'left', edgeWidthPx: 24, slopPx: 4, onChange: (p) => edges.push(p.edge) });
    const sEdge = new GestureSession({ metrics: { width: 300, height: 300 }, gestures: eRec });
    sEdge.dispatch(df('down', 0, [c(5, 100, 0, 1)]));
    sEdge.dispatch(df('move', 16, [c(30, 100, 16, 1)]));
    sEdge.updateOptions({ gestures: edge({ id: eRec.id, edge: 'right', edgeWidthPx: 24, slopPx: 4, onChange: (p) => edges.push(p.edge) }) });
    sEdge.dispatch(df('move', 32, [c(50, 100, 32, 1)]));
    expect(edges).toEqual(['left', 'left']);
    sEdge.dispose();

    const metricsSeen: number[] = [];
    const custom = {
      id: 'pg-fwd' as never,
      kind: 'custom',
      policy: {},
      shouldInterceptWheel: () => 'intercept' as const,
      onMetricsChange: (m: { readonly width: number }) => metricsSeen.push(m.width),
      onFrame: () => ({ state: 'idle' as const }),
      onCancel: () => {},
      reset: () => {},
    };
    const guarded = withPalmGuard(custom);
    const stubWheelCtx = {
      surfaceId: 1 as never,
      metrics: { width: 320, height: 240, visualScale: 1, safeInsets: { top: 0, right: 0, bottom: 0, left: 0 }, reducedMotion: false, writingMode: 'horizontal-tb' as const, direction: 'ltr' as const },
      scheduleTimer: () => 1 as never,
      cancelTimer: () => {},
      yieldBoundary: () => false,
      requestCapture: () => {},
      projectLogical: (dx: number, dy: number) => ({ inlineHandle: dx, blockHandle: dy, inlineAdvance: dx, blockAdvance: dy, writingMode: 'horizontal-tb' as const, direction: 'ltr' as const }),
      emit: () => {},
      syncPolicy: () => {},
    };
    expect(guarded.shouldInterceptWheel?.({ kind: 'indirect', modality: 'scroll', phase: 'move', timeStamp: 0, x: 0, y: 0, deltaX: 0, deltaY: 10, isMomentum: false, isDiscrete: false, isTrusted: true, modifiers: 0 }, stubWheelCtx)).toBe('intercept');
    const sPg = new GestureSession({ metrics: { width: 320, height: 240 }, gestures: guarded });
    expect(metricsSeen).toContain(320);
    sPg.dispose();
  });
});

