import { describe, expect, it } from 'vitest';
import {
  asContactEpoch,
  GestureSession,
  type DirectContact,
  type DirectContactFrame,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import {
  asyncRecognizer,
  edge,
  PalmGuard,
  pan,
  withPalmGuard,
  type EdgePayload,
} from '../src/index.js';

function c(x: number, y: number, t: number, overrides: Partial<DirectContact> = {}): DirectContact {
  return {
    epoch: asContactEpoch(overrides.epoch ?? 1),
    pointerId: overrides.pointerId ?? 1,
    deviceKind: overrides.deviceKind ?? 'touch',
    isPrimary: overrides.isPrimary ?? true,
    x,
    y,
    width: overrides.width ?? 10,
    height: overrides.height ?? 10,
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

function df(phase: DirectContactFrame['phase'], t: number, contacts: DirectContact[]): DirectContactFrame {
  return {
    kind: 'direct',
    phase,
    timeStamp: t,
    changed: contacts,
    active: phase === 'up' || phase === 'cancel' ? [] : contacts,
    coalesced: contacts,
    predicted: [],
    isTrusted: true,
    modifiers: 0,
  };
}

describe('edge, PalmGuard, and AsyncRecognizerAdapter (Task 8)', () => {
  it('edge respects safeInsets deadzone and activates only on inward drags from the configured edge', () => {
    const out: EdgePayload[] = [];
    const session = new GestureSession({
      metrics: { width: 400, height: 800, safeInsets: { top: 44, right: 0, bottom: 34, left: 20 } },
      gestures: edge({ edge: 'left', edgeWidthPx: 24, slopPx: 10, onChange: (p) => out.push(p) }),
    });

    // Inside OS safeInsets.left (< 20px) -> ignored (protects iOS/Android system back gesture)
    session.dispatch(df('down', 0, [c(8, 200, 0)]));
    session.dispatch(df('move', 16, [c(40, 200, 16)]));
    session.dispatch(df('up', 32, [c(40, 200, 32)]));
    expect(out).toHaveLength(0);

    // Inside valid edge band [20, 44] dragging inward (+X) -> triggers with 10px slop subtracted (zero jump-cut)!
    session.dispatch(df('down', 100, [c(28, 200, 100)]));
    session.dispatch(df('move', 116, [c(68, 200, 116)]));
    expect(out).toHaveLength(1);
    expect(out[0]?.edge).toBe('left');
    expect(out[0]?.resolvedEdge).toBe('left');
    expect(out[0]?.totalX).toBeCloseTo(30, 4);
    expect(out[0]?.progress).toBeCloseTo(30 / 400, 4);
  });

  it('PalmGuard blocks palm >45px and touches during pen+300ms cooldown, but never rejects W3C default 1x1 touch', () => {
    const guard = new PalmGuard({ penCooldownMs: 300, maxTouchDiameterPx: 45 });

    // W3C default width=1, height=1 MUST be accepted
    const w3cDefault = df('down', 0, [c(50, 50, 0, { width: 1, height: 1 })]);
    expect(guard.filterFrame(w3cDefault)?.active).toHaveLength(1);

    // Oversized palm (60x50) MUST be rejected
    const palm = df('down', 10, [c(50, 50, 10, { width: 60, height: 50 })]);
    expect(guard.filterFrame(palm)).toBeNull();

    // Pen hover/down engages 300ms cooldown for touch
    const penHover = df('hover', 100, [c(10, 10, 100, { deviceKind: 'pen', epoch: asContactEpoch(2) })]);
    expect(guard.filterFrame(penHover)).not.toBeNull();

    const touchDuringCooldown = df('down', 250, [c(80, 80, 250, { deviceKind: 'touch', epoch: asContactEpoch(3) })]);
    expect(guard.filterFrame(touchDuringCooldown)).toBeNull();

    const touchAfterCooldown = df('down', 450, [c(80, 80, 450, { deviceKind: 'touch', epoch: asContactEpoch(4) })]);
    expect(guard.filterFrame(touchAfterCooldown)?.active).toHaveLength(1);

    // Wrapper protects any recognizer transparently, has distinct kind, and supports live option updates
    const moves: number[] = [];
    const guarded = withPalmGuard(pan({ axis: 'x', slopPx: 5, onStart: (p) => moves.push(p.totalX) }));
    expect(guarded.kind).toBe('palm-guard:pan');
    expect(guarded.policy.claimPanX).toBe(true);
    expect(guarded.policy.claimPanY).toBe(false);
    expect(guarded.policy.requireHoverFrames).toBe(true);

    const session = new GestureSession({ gestures: guarded });
    session.updateOptions({
      gestures: withPalmGuard(pan({ axis: 'y', slopPx: 5, onStart: (p) => moves.push(p.totalY) }), { penOnly: true }),
    });
    expect(guarded.policy.claimPanX).toBe(false);
    expect(guarded.policy.claimPanY).toBe(true);
    expect((guarded.config?.['innerConfig'] as Record<string, unknown> | undefined)?.['axis']).toBe('y');

    // Touch is rejected because penOnly was updated to true via updateOptions
    session.dispatch(df('down', 0, [c(0, 0, 0, { deviceKind: 'touch' })]));
    session.dispatch(df('move', 16, [c(0, 30, 16, { deviceKind: 'touch' })]));
    expect(moves).toEqual([]);
  });

  it('AsyncRecognizerAdapter caps stroke buffer at 1024 points, drops stale completions, and stays silent after dispose', async () => {
    let capturedLen = 0;
    let lastX = 0;
    const results: string[] = [];
    const snapshots: string[] = [];
    let resolveFirst: ((v: string | null) => void) | undefined;

    const rec = asyncRecognizer<string>({
      classify: (points) => {
        capturedLen = points.length;
        lastX = points.at(-1)?.x ?? 0;
        return new Promise((r) => {
          resolveFirst = r;
        });
      },
      onRecognize: (r) => results.push(r),
    });

    const session = new GestureSession({
      gestures: rec,
      onEmit: (snap) => snapshots.push(`${snap.state}:${String(snap.payload)}`),
    });
    session.dispatch(df('down', 0, [c(0, 0, 0)]));
    for (let i = 1; i <= 1500; i++) {
      session.dispatch(df('move', i, [c(i, i, i)]));
    }
    session.dispatch(df('up', 1600, [c(1500, 1500, 1600)]));
    expect(capturedLen).toBeGreaterThan(512);
    expect(capturedLen).toBeLessThanOrEqual(1024);
    expect(lastX).toBe(1500);

    // Start a new gesture (bumps generation) before first promise resolves -> stale result ignored!
    session.dispatch(df('down', 2000, [c(0, 0, 2000)]));
    resolveFirst?.('stale-circle');
    await Promise.resolve();
    expect(results).toEqual([]);

    // Complete second stroke (>= default 4 points) and let it resolve -> fires both onRecognize and session onEmit
    session.dispatch(df('move', 2016, [c(10, 10, 2016)]));
    session.dispatch(df('move', 2024, [c(15, 15, 2024)]));
    session.dispatch(df('up', 2032, [c(20, 20, 2032)]));
    resolveFirst?.('fresh-circle');
    await Promise.resolve();
    await Promise.resolve();
    expect(results).toEqual(['fresh-circle']);
    expect(snapshots).toEqual(['ended:fresh-circle']);

    // Dispose while a third classification is in flight -> promise resolution after dispose emits nothing
    session.dispatch(df('down', 3000, [c(0, 0, 3000)]));
    session.dispatch(df('move', 3016, [c(10, 10, 3016)]));
    session.dispatch(df('move', 3024, [c(15, 15, 3024)]));
    session.dispatch(df('up', 3032, [c(20, 20, 3032)]));
    session.dispose();
    resolveFirst?.('after-dispose');
    await Promise.resolve();
    await Promise.resolve();
    expect(results).toEqual(['fresh-circle']);
  });

  it('withPalmGuard({ touchDeferralMs }) preserves full accumulated deltaX/deltaY on flush and forwards updated handlers', () => {
    const clock = createManualClock(0);
    let sumDx = 0;
    let finalTotalX = 0;
    const session = new GestureSession({
      clock,
      gestures: withPalmGuard(
        pan({
          id: 'pg-pan',
          axis: 'x',
          slopPx: 8,
          onChange: (p) => {
            sumDx += p.deltaX;
          },
          onEnd: (p) => {
            sumDx += p.deltaX;
            finalTotalX = p.totalX;
          },
        }),
        { touchDeferralMs: 30 },
      ),
    });

    // 3 rapid move frames inside the 30ms deferral buffer -> flush MUST preserve all deltas (INV-8)
    session.dispatch(df('down', 0, [c(160, 160, 0, { deviceKind: 'touch' })]));
    session.dispatch(df('move', 8, [c(128, 160, 8, { deviceKind: 'touch' })]));
    session.dispatch(df('move', 16, [c(96, 160, 16, { deviceKind: 'touch' })]));
    session.dispatch(df('move', 24, [c(64, 160, 24, { deviceKind: 'touch' })]));
    clock.advance(40);
    session.dispatch(df('up', 50, [c(64, 160, 50, { deviceKind: 'touch' })]));
    expect(finalTotalX).toBeLessThan(-50);
    expect(sumDx).toBeCloseTo(finalTotalX, 4);

    // Live updateOptions() must forward the new onChange handler dynamically through withPalmGuard
    let updatedCalls = 0;
    session.updateOptions({
      gestures: withPalmGuard(
        pan({
          id: 'pg-pan',
          axis: 'x',
          slopPx: 8,
          onChange: () => {
            updatedCalls++;
          },
        }),
        { touchDeferralMs: 0 },
      ),
    });
    session.dispatch(df('down', 100, [c(100, 100, 100, { deviceKind: 'touch' })]));
    session.dispatch(df('move', 116, [c(140, 100, 116, { deviceKind: 'touch' })]));
    session.dispatch(df('up', 132, [c(140, 100, 132, { deviceKind: 'touch' })]));
    expect(updatedCalls).toBeGreaterThan(0);
    session.dispose();
  });
});
