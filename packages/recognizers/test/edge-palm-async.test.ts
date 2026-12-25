import { describe, expect, it } from 'vitest';
import { asContactEpoch, GestureSession, sequence, simultaneous, type DirectContact, type DirectContactFrame } from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import {
  asyncRecognizer,
  edge,
  PalmGuard,
  pan,
  pinch,
  withPalmGuard,
  type EdgePayload,
} from '../src/index.js';
import { makeContact, makeDirectFrame } from './helpers.js';

const c = (x: number, y: number, t: number, overrides: Partial<DirectContact> = {}): DirectContact =>
  makeContact(x, y, t, overrides.epoch ?? 1, { pointerId: overrides.pointerId ?? 1, isPrimary: overrides.isPrimary ?? true, ...overrides });

const df = (phase: DirectContactFrame['phase'], t: number, contacts: DirectContact[]): DirectContactFrame =>
  makeDirectFrame(phase, t, phase === 'up' || phase === 'cancel' ? [] : contacts, contacts);

describe('edge, PalmGuard, and AsyncRecognizerAdapter', () => {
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

    // Offset surface in viewport coordinates (originX=200, originY=100): left edge band is [220, 244]
    const offsetOut: EdgePayload[] = [];
    const offsetSession = new GestureSession({
      metrics: { width: 400, height: 800, originX: 200, originY: 100, safeInsets: { top: 0, right: 0, bottom: 0, left: 20 } },
      gestures: edge({ edge: 'left', edgeWidthPx: 24, slopPx: 10, onChange: (p) => offsetOut.push(p) }),
    });
    offsetSession.dispatch(df('down', 0, [c(230, 200, 0)]));
    offsetSession.dispatch(df('move', 16, [c(270, 200, 16)]));
    expect(offsetOut).toHaveLength(1);
    expect(offsetOut[0]?.totalX).toBeCloseTo(30, 4);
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

  it('preserves live 2-finger pinch under allowMultiTouchDuringCooldown when a 3rd palm lands, and preserves 2F sequence onActivate seeds', () => {
    const events: string[] = [];
    const session = new GestureSession({
      gestures: withPalmGuard(
        pinch({
          slopPx: 4,
          onStart: () => events.push('pinch:start'),
          onChange: () => events.push('pinch:change'),
          onEnd: () => events.push('pinch:end'),
          onCancel: ({ reason }) => events.push(`pinch:cancel:${reason}`),
        }),
        { penOnly: true, allowMultiTouchDuringCooldown: true },
      ),
    });

    const f1 = (x: number, t: number) => c(x, 100, t, { epoch: asContactEpoch(1), pointerId: 1, deviceKind: 'touch', width: 60, height: 60 });
    const f2 = (x: number, t: number) => c(x, 100, t, { epoch: asContactEpoch(2), pointerId: 2, isPrimary: false, deviceKind: 'touch', width: 52, height: 52 });
    const palm = (t: number) => c(300, 300, t, { epoch: asContactEpoch(3), pointerId: 3, isPrimary: false, deviceKind: 'touch', width: 100, height: 100 });

    session.dispatch(makeDirectFrame('down', 0, [f1(100, 0), f2(200, 0)], [f1(100, 0), f2(200, 0)]));
    session.dispatch(makeDirectFrame('move', 16, [f1(80, 16), f2(220, 16)], [f1(80, 16), f2(220, 16)]));
    expect(events).toContain('pinch:start');

    // A 3rd oversized palm lands while the 2-finger pinch is live: filterFrame returns null,
    // hasSurvivor MUST still recognize the 2 valid fingers via allowMultiTouchDuringCooldown instead of cancelling!
    session.dispatch(makeDirectFrame('down', 32, [f1(80, 32), f2(220, 32), palm(32)], [palm(32)]));
    expect(events.filter((e) => e.startsWith('pinch:cancel'))).toEqual([]);

    // Pinch continues and ends cleanly
    session.dispatch(makeDirectFrame('move', 48, [f1(60, 48), f2(240, 48), palm(48)], [f1(60, 48), f2(240, 48)]));
    session.dispatch(makeDirectFrame('up', 64, [palm(64)], [f1(60, 64), f2(240, 64)]));
    expect(events).toContain('pinch:end');
    session.dispose();

    // Sequence onActivate seed in penOnly + allowMultiTouchDuringCooldown must retain both valid fingers
    const seqEvents: string[] = [];
    const step1 = pinch({ slopPx: 4, onStart: () => seqEvents.push('s1:start') });
    const step2 = withPalmGuard(
      pinch({ slopPx: 4, onStart: () => seqEvents.push('s2:start') }),
      { penOnly: true, allowMultiTouchDuringCooldown: true },
    );
    const seqSession = new GestureSession({ gestures: sequence(step1, step2) });
    seqSession.dispatch(makeDirectFrame('down', 0, [f1(100, 0), f2(200, 0)], [f1(100, 0), f2(200, 0)]));
    seqSession.dispatch(makeDirectFrame('move', 16, [f1(80, 16), f2(220, 16)], [f1(80, 16), f2(220, 16)]));
    // Next move should immediately recognize step2 (was seeded with 2 valid fingers onActivate)
    seqSession.dispatch(makeDirectFrame('move', 32, [f1(60, 32), f2(240, 32)], [f1(60, 32), f2(240, 32)]));
    expect(seqEvents).toEqual(['s1:start', 's2:start']);
    seqSession.dispose();

    // Rejected latched palm epoch must not leak into coalesced on a multi-contact cancel frame
    const guard = new PalmGuard({ maxTouchDiameterPx: 45 });
    const latchedPalm = c(300, 300, 10, { epoch: asContactEpoch(10), pointerId: 10, deviceKind: 'touch', width: 10, height: 10 });
    const validTouch = c(100, 100, 10, { epoch: asContactEpoch(11), pointerId: 11, deviceKind: 'touch', width: 10, height: 10 });
    guard.rejectEpoch(asContactEpoch(10));
    const filteredCancel = guard.filterFrame(
      makeDirectFrame('cancel', 20, [], [latchedPalm, validTouch], { coalesced: [latchedPalm, validTouch] }),
    );
    expect(filteredCancel?.coalesced.map((pt) => pt.epoch)).toEqual([asContactEpoch(11)]);
  });

  it('recognizes a pinch when fingers land one after another under penOnly + allowMultiTouchDuringCooldown', () => {
    const events: string[] = [];
    const session = new GestureSession({
      gestures: withPalmGuard(pinch({ slopPx: 4, onStart: () => events.push('pinch:start') }), {
        penOnly: true,
        allowMultiTouchDuringCooldown: true,
      }),
    });
    const f1 = (x: number, t: number) => c(x, 100, t, { epoch: asContactEpoch(1), pointerId: 1, deviceKind: 'touch', width: 12, height: 12 });
    const f2 = (x: number, t: number) => c(x, 100, t, { epoch: asContactEpoch(2), pointerId: 2, isPrimary: false, deviceKind: 'touch', width: 12, height: 12 });

    // Real fingers never land in the same frame: the lone first finger is held back, not banned for good.
    session.dispatch(makeDirectFrame('down', 0, [f1(100, 0)], [f1(100, 0)]));
    session.dispatch(makeDirectFrame('down', 40, [f1(100, 40), f2(200, 40)], [f2(200, 40)]));
    session.dispatch(makeDirectFrame('move', 56, [f1(80, 56), f2(220, 56)], [f1(80, 56), f2(220, 56)]));
    session.dispatch(makeDirectFrame('move', 72, [f1(60, 72), f2(240, 72)], [f1(60, 72), f2(240, 72)]));
    expect(events).toContain('pinch:start');
    session.dispose();
  });

  it('keeps active-pen and single-finger cooldown rejections latched even when allowMultiTouchDuringCooldown is true', () => {
    const events: string[] = [];
    const session = new GestureSession({
      gestures: withPalmGuard(pan({ axis: 'x', slopPx: 4, onStart: () => events.push('pan:start') }), {
        penCooldownMs: 300,
        allowMultiTouchDuringCooldown: true,
      }),
    });
    const pen = (x: number, t: number) => c(x, 100, t, { epoch: asContactEpoch(1), pointerId: 1, deviceKind: 'pen' });
    const rest = (x: number, t: number) => c(x, 100, t, { epoch: asContactEpoch(2), pointerId: 2, isPrimary: false, deviceKind: 'touch', width: 12, height: 12 });
    const f1 = (x: number, t: number) => c(x, 100, t, { epoch: asContactEpoch(3), pointerId: 3, deviceKind: 'touch', width: 12, height: 12 });

    // 1. Touch landing while pen is actively down must stay rejected even after pen lifts + cooldown expires
    session.dispatch(makeDirectFrame('down', 0, [pen(10, 0)], [pen(10, 0)]));
    session.dispatch(makeDirectFrame('down', 10, [pen(10, 10), rest(50, 10)], [rest(50, 10)]));
    session.dispatch(makeDirectFrame('up', 20, [rest(50, 20)], [pen(10, 20)]));
    session.dispatch(makeDirectFrame('move', 400, [rest(120, 400)], [rest(120, 400)]));
    session.dispatch(makeDirectFrame('up', 420, [], [rest(120, 420)]));
    expect(events).toEqual([]);

    // 2. Single touch landing during cooldown must stay rejected after cooldown expires (no mid-stroke leak)
    session.dispatch(makeDirectFrame('down', 500, [pen(10, 500)], [pen(10, 500)]));
    session.dispatch(makeDirectFrame('up', 510, [], [pen(10, 510)]));
    session.dispatch(makeDirectFrame('down', 600, [f1(100, 600)], [f1(100, 600)]));
    session.dispatch(makeDirectFrame('move', 900, [f1(180, 900)], [f1(180, 900)]));
    session.dispatch(makeDirectFrame('up', 920, [], [f1(180, 920)]));
    expect(events).toEqual([]);
    session.dispose();

    // Direct PalmGuard filter check: neither resting touch nor cooldown-rejected single touch may leak a move frame later
    const guard = new PalmGuard({ penCooldownMs: 300, allowMultiTouchDuringCooldown: true });
    guard.filterFrame(makeDirectFrame('down', 0, [pen(10, 0)], [pen(10, 0)]));
    expect(guard.filterFrame(makeDirectFrame('down', 10, [pen(10, 10), rest(50, 10)], [rest(50, 10)]))).toBeNull();
    guard.filterFrame(makeDirectFrame('up', 20, [rest(50, 20)], [pen(10, 20)]));
    expect(guard.filterFrame(makeDirectFrame('move', 400, [rest(120, 400)], [rest(120, 400)]))).toBeNull();
    guard.filterFrame(makeDirectFrame('up', 420, [], [rest(120, 420)]));

    guard.filterFrame(makeDirectFrame('down', 500, [pen(10, 500)], [pen(10, 500)]));
    guard.filterFrame(makeDirectFrame('up', 510, [], [pen(10, 510)]));
    expect(guard.filterFrame(makeDirectFrame('down', 600, [f1(100, 600)], [f1(100, 600)]))).toBeNull();
    expect(guard.filterFrame(makeDirectFrame('move', 900, [f1(180, 900)], [f1(180, 900)]))).toBeNull();
  });

  it('withPalmGuard recursively wraps combinator subtrees instead of silently bypassing palm filtering', () => {
    const events: string[] = [];
    const tree = withPalmGuard(
      simultaneous(
        pan({ axis: 'x', slopPx: 4, onStart: () => events.push('pan') }),
        pinch({ slopPx: 4, onStart: () => events.push('pinch') }),
      ),
      { penOnly: true, allowMultiTouchDuringCooldown: true },
    );
    const session = new GestureSession({ gestures: tree });

    // 1-finger touch must be rejected by penOnly across the wrapped combinator tree
    session.dispatch(df('down', 0, [c(10, 10, 0, { deviceKind: 'touch' })]));
    session.dispatch(df('move', 16, [c(60, 10, 16, { deviceKind: 'touch' })]));
    session.dispatch(df('up', 32, [c(60, 10, 32, { deviceKind: 'touch' })]));
    expect(events).toEqual([]);

    // 1-finger pen passes through
    session.dispatch(df('down', 100, [c(10, 10, 100, { deviceKind: 'pen', epoch: asContactEpoch(2) })]));
    session.dispatch(df('move', 116, [c(60, 10, 116, { deviceKind: 'pen', epoch: asContactEpoch(2) })]));
    session.dispatch(df('up', 132, [c(60, 10, 132, { deviceKind: 'pen', epoch: asContactEpoch(2) })]));
    expect(events).toEqual(['pan']);

    // 2-finger touch pinch passes through via allowMultiTouchDuringCooldown
    const f1 = c(100, 100, 200, { epoch: asContactEpoch(3), pointerId: 3, deviceKind: 'touch' });
    const f2 = c(200, 100, 200, { epoch: asContactEpoch(4), pointerId: 4, deviceKind: 'touch', isPrimary: false });
    session.dispatch(makeDirectFrame('down', 200, [f1, f2], [f1, f2]));
    const f1m = c(80, 100, 216, { epoch: asContactEpoch(3), pointerId: 3, deviceKind: 'touch' });
    const f2m = c(220, 100, 216, { epoch: asContactEpoch(4), pointerId: 4, deviceKind: 'touch', isPrimary: false });
    session.dispatch(makeDirectFrame('move', 216, [f1m, f2m], [f1m, f2m]));
    expect(events).toContain('pinch');
    session.dispose();
  });

  it('guards required edge and classify fields when updateOptions is called with partial options', () => {
    const edgeRec = edge({ edge: 'left', edgeWidthPx: 24 });
    edgeRec.updateOptions?.({ edgeWidthPx: 40 });
    expect(edgeRec.config?.['edge']).toBe('left');
    expect(edgeRec.config?.['edgeWidthPx']).toBe(40);

    const classify = () => 'ok';
    const asyncRec = asyncRecognizer({ classify, minPoints: 2 });
    asyncRec.updateOptions?.({ minPoints: 5 });
    expect(asyncRec.config?.['classify']).toBe(classify);
    expect(asyncRec.config?.['minPoints']).toBe(5);
  });
});
