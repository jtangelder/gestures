import { describe, expect, it } from 'vitest';
import {
  asContactEpoch,
  asRecognizerId,
  exclusive,
  GestureGraphCycleError,
  GestureSession,
  race,
  simultaneous,
  type DirectContact,
  type DirectContactFrame,
  type GestureNode,
  type IndirectScrollFrame,
  type Recognizer,
} from '../src/index.js';
import { MultiTouchGeometry } from '../src/geometry.js';
import { createManualClock } from '../src/testing.js';
import { impulse, lsq2Restricted, VelocityEngine, wlsq2Central } from '../src/velocity.js';

function contact(epoch: number, x: number, y: number, t = 0): DirectContact {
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
  };
}

describe('Core branch & edge-case coverage', () => {
  it('covers VelocityEngine edge cases: out-of-order timestamps, singular det, wlsq2 age brackets, empty endSample', () => {
    const ve = new VelocityEngine({ strategy: wlsq2Central(), minSpeedPxPerSec: 0 });
    ve.endSample(10); // empty no-op
    ve.addSample(20, 0, 0);
    ve.addSample(10, 50, 0); // out-of-order dt < 0 ignored cleanly
    expect(ve.compute().speed).toBe(0);
    ve.reset();

    // Cover all wlsq2Central age brackets: >60ms, 50-60ms, 10-50ms, <10ms
    const times = [0, 20, 35, 50, 65, 80, 92, 98];
    for (const t of times) {
      ve.addSample(t, t * 2, 0); // 2000 px/s
    }
    expect(ve.compute().vx).toBeCloseTo(2000, -1);

    // M <= 4 linear fallback on wlsq2Central and impulse <2 samples
    expect(wlsq2Central().compute(new Float64Array([0, 10, 20]), new Float64Array([0, 10, 20]), 3, 20)).toBeCloseTo(1000, 1);
    expect(wlsq2Central().compute(new Float64Array([0]), new Float64Array([0]), 1, 0)).toBe(0);
    expect(impulse().compute(new Float64Array([0]), new Float64Array([0]), 1, 0)).toBe(0);
    expect(impulse().compute(new Float64Array([10, 10, 20]), new Float64Array([0, 5, 15]), 3, 20)).toBeCloseTo(1000, 1);

    // Singular timestamps (all identical) -> det < EPS -> 0
    expect(lsq2Restricted().compute(new Float64Array([5, 5, 5, 5, 5]), new Float64Array([0, 1, 2, 3, 4]), 5, 5)).toBe(0);

    // Pause > assumeStoppedMs resets ring buffer cleanly
    const ve2 = new VelocityEngine({ strategy: lsq2Restricted() });
    ve2.addSample(0, 0, 0);
    ve2.addSample(10, 10, 0);
    ve2.addSample(100, 100, 0); // gap 90ms > 40ms -> reset to 1 sample
    expect(ve2.compute().speed).toBe(0);
  });

  it('covers MultiTouchGeometry empty contacts and near-zero cross-covariance', () => {
    const geom = new MultiTouchGeometry();
    const empty = geom.update([]);
    expect(empty.contactCount).toBe(0);
    expect(empty.scale).toBe(1);

    // 180 deg antipodal reflection creates near-zero cross-covariance in non-rigid collapse
    geom.update([contact(1, 0, 0, 0), contact(2, 100, 0, 0), contact(3, 50, 86, 0)]);
    const collapsed = geom.update([contact(1, 50, 28, 16), contact(2, 50, 28, 16), contact(3, 50, 28, 16)]);
    expect(Number.isFinite(collapsed.rotationRad)).toBe(true);
    geom.reset();
    expect(geom.update([]).totalX).toBe(0);
  });

  it('covers GestureSession updateOptions, updateMetrics, wheel interception, 1F->2F escalation, cancelAll, and cycle guard', () => {
    const cyclicNode: { combinator: 'race'; children: GestureNode[] } = { combinator: 'race', children: [] };
    cyclicNode.children.push(cyclicNode);
    expect(() => new GestureSession({ gestures: cyclicNode })).toThrow(GestureGraphCycleError);

    const clock = createManualClock(0);
    const cancels: string[] = [];
    const captures: number[] = [];
    let yielded = false;
    let logicalInline = 0;

    const pan1f: Recognizer<string> = {
      id: asRecognizerId('pan'),
      kind: 'pan',
      policy: { claimPanX: true, minContacts: 1 },
      shouldInterceptWheel: (f) =>
        f.modality === 'scroll' && Math.abs(f.deltaX) > Math.abs(f.deltaY) ? 'intercept' : 'passthrough',
      onFrame(f, ctx) {
        if (f.kind === 'direct' && f.phase === 'move') {
          const first = f.active[0];
          if (first) ctx.requestCapture(first.epoch);
          logicalInline = ctx.projectLogical(10, 0).inlineHandle;
          yielded = ctx.yieldBoundary(5, 0);
          return { state: 'began', payload: 'p1' };
        }
        return { state: 'possible' };
      },
      onCancel: (r) => cancels.push(`pan:${r}`),
      reset() {},
    };

    const pinch2f: Recognizer<string> = {
      id: asRecognizerId('pinch'),
      kind: 'pinch',
      policy: { claimPinchZoom: true, minContacts: 2 },
      onFrame(f) {
        if (f.kind === 'direct' && f.active.length >= 2) {
          return { state: 'began', payload: 'pinch' };
        }
        return { state: 'idle' };
      },
      onCancel: (r) => cancels.push(`pinch:${r}`),
      reset() {},
    };

    const emitted: string[] = [];
    const session = new GestureSession({
      clock,
      gestures: [pan1f, pinch2f],
      onEmit: (e) => emitted.push(`${e.recognizerId}:${e.state}`),
      onYieldBoundary: () => true,
      onRequestCapture: (ep) => captures.push(ep),
    });

    session.updateMetrics({ direction: 'rtl' });
    expect(session.policy.claimPanX).toBe(true);
    expect(session.policy.claimPinchZoom).toBe(true);

    const scrollTickX: IndirectScrollFrame = {
      kind: 'indirect',
      modality: 'scroll',
      phase: 'start',
      timeStamp: 0,
      x: 0,
      y: 0,
      deltaX: 20,
      deltaY: 2,
      isMomentum: false,
      isDiscrete: false,
      isTrusted: true,
      modifiers: 0,
    };
    const scrollTickY: IndirectScrollFrame = { ...scrollTickX, deltaX: 1, deltaY: 20 };
    expect(session.shouldInterceptWheel(scrollTickX)).toBe('intercept');
    expect(session.shouldInterceptWheel(scrollTickY)).toBe('passthrough');

    // 1F begins pan
    const c1 = contact(1, 0, 0, 10);
    const down1: DirectContactFrame = {
      kind: 'direct', phase: 'down', timeStamp: 10, changed: [c1], active: [c1], coalesced: [c1], predicted: [], isTrusted: true, modifiers: 0,
    };
    session.dispatch(down1);
    const move1: DirectContactFrame = { ...down1, phase: 'move', timeStamp: 20 };
    session.dispatch(move1);
    expect(session.isActive).toBe(true);
    expect(captures).toEqual([1]);
    expect(yielded).toBe(true);
    expect(logicalInline).toBe(-10); // RTL projection

    // 2nd finger lands -> 1F->2F escalation cancels pan with 'escalated'
    const c2 = contact(2, 100, 0, 30);
    session.dispatch({
      kind: 'direct', phase: 'down', timeStamp: 30, changed: [c2], active: [c1, c2], coalesced: [c2], predicted: [], isTrusted: true, modifiers: 0,
    });
    expect(cancels).toContain('pan:escalated');
    expect(emitted).toContain('pinch:began');

    // CancelAll cleans up active pinch
    session.cancelAll('window-blur');
    expect(session.isActive).toBe(false);
    expect(cancels).toContain('pinch:window-blur');

    // In-place updateOptions (same structure vs new structure)
    session.updateOptions({ gestures: [pan1f, pinch2f], onEmit: (e) => emitted.push(`u:${e.recognizerId}`) });
    session.updateOptions({ gestures: simultaneous(pan1f) });
    session.dispatch({ kind: 'semantic', action: 'tap', timeStamp: 40, isTrusted: true });

    // Exclusive where blocker wins -> cancels deferred waiter
    const blockerWins = new GestureSession({
      gestures: exclusive(
        {
          id: asRecognizerId('b'), kind: 'b', policy: {},
          onFrame: (f) => (f.kind === 'direct' && f.phase === 'move' ? { state: 'began', payload: undefined } : { state: 'possible' }),
          onCancel() {}, reset() {},
        },
        {
          id: asRecognizerId('w'), kind: 'w', policy: {},
          onFrame: () => ({ state: 'ended', payload: undefined }),
          onCancel: (r) => cancels.push(`waiter:${r}`), reset() {},
        },
      ),
    });
    blockerWins.dispatch(down1);
    blockerWins.dispatch(move1);
    expect(cancels).toContain('waiter:arbitration-denied');

    // Indirect terminal reset + disposed guards
    session.dispatch({ ...scrollTickX, phase: 'end', timeStamp: 50 });
    session.dispose();
    expect(session.isDisposed).toBe(true);
    expect(session.shouldInterceptWheel(scrollTickX)).toBe('passthrough');
    session.cancelAll('disposed');
    session.updateOptions({ gestures: race(pan1f) });
  });
});
