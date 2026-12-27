import { describe, expect, it, vi } from 'vitest';
import {
  asContactEpoch,
  asSurfaceId,
  GestureSession,
  type DirectContact,
  type IndirectPinchFrame,
  type IndirectRotateFrame,
  type IndirectScrollFrame,
  type Recognizer,
  type RecognizerContext,
  type RecognizerResult,
  type SemanticActionFrame,
  type SurfaceMetrics,
  type TimerId,
} from '@gestures/core';
import { simultaneous } from '@gestures/core/algebra';
import { hold } from '../src/hold.js';
import { PalmGuard, withPalmGuard } from '../src/palm-guard.js';
import { pan } from '../src/pan.js';
import { pinch } from '../src/pinch.js';
import { quickScale } from '../src/quick-scale.js';
import { rotate } from '../src/rotate.js';
import { isMouseContactAllowed } from '../src/shared.js';
import { swipe } from '../src/swipe.js';
import { tap } from '../src/tap.js';
import { transform } from '../src/transform.js';
import { makeContact, makeDirectFrame } from './helpers.js';

function makeCtx(overrides: Partial<SurfaceMetrics> = {}) {
  const timers = new Map<TimerId, number>();
  let nextTimer = 1;
  const cancelled: TimerId[] = [];
  const captures: number[] = [];
  const ctx: RecognizerContext = {
    surfaceId: asSurfaceId(1),
    metrics: {
      width: 400,
      height: 300,
      visualScale: 1,
      direction: 'ltr',
      reducedMotion: false,
      ...overrides,
    },
    scheduleTimer: (ms) => {
      const id = nextTimer++ as unknown as TimerId;
      timers.set(id, ms);
      return id;
    },
    cancelTimer: (id) => {
      cancelled.push(id);
      timers.delete(id);
    },
    requestCapture: (epoch) => captures.push(epoch),
    yieldBoundary: () => false,
  };
  return { ctx, timers, cancelled, captures };
}

function makePinchFrame(
  phase: IndirectPinchFrame['phase'],
  t: number,
  scale: number,
  deltaScale: number,
  overrides: Partial<IndirectPinchFrame> = {},
): IndirectPinchFrame {
  return {
    kind: 'indirect',
    modality: 'pinch',
    phase,
    x: 100,
    y: 100,
    scale,
    deltaScale,
    timeStamp: t,
    isTrusted: true,
    isDiscrete: false,
    modifiers: 0,
    ...overrides,
  };
}

function makeRotateFrame(
  phase: IndirectRotateFrame['phase'],
  t: number,
  rotationRad: number,
  deltaRotationRad: number,
  overrides: Partial<IndirectRotateFrame> = {},
): IndirectRotateFrame {
  return {
    kind: 'indirect',
    modality: 'rotate',
    phase,
    x: 100,
    y: 100,
    rotationRad,
    deltaRotationRad,
    timeStamp: t,
    isTrusted: true,
    modifiers: 0,
    ...overrides,
  };
}

function makeScrollFrame(
  phase: IndirectScrollFrame['phase'],
  t: number,
  deltaX: number,
  deltaY: number,
  overrides: Partial<IndirectScrollFrame> = {},
): IndirectScrollFrame {
  return {
    kind: 'indirect',
    modality: 'scroll',
    phase,
    x: 100,
    y: 100,
    deltaX,
    deltaY,
    timeStamp: t,
    isTrusted: true,
    isDiscrete: false,
    isMomentum: false,
    modifiers: 0,
    ...overrides,
  };
}

describe('recognizers review regressions', () => {
  describe('shared.isMouseContactAllowed', () => {
    it('checks button index when >= 0 and W3C buttons bitmask when button < 0', () => {
      const left = makeContact(0, 0, 0, 1, { deviceKind: 'mouse', button: 0, buttons: 1 });
      const right = makeContact(0, 0, 0, 2, { deviceKind: 'mouse', button: 2, buttons: 2 });
      const middleNeg = makeContact(0, 0, 0, 3, { deviceKind: 'mouse', button: -1, buttons: 4 });
      const touch = makeContact(0, 0, 0, 4, { deviceKind: 'touch', button: -1, buttons: 0 });
      expect(isMouseContactAllowed(left)).toBe(true);
      expect(isMouseContactAllowed(right)).toBe(false);
      expect(isMouseContactAllowed(right, [2])).toBe(true);
      expect(isMouseContactAllowed(middleNeg, [1])).toBe(true);
      expect(isMouseContactAllowed(middleNeg, [0])).toBe(false);
      expect(isMouseContactAllowed(touch, [2])).toBe(true);
    });
  });

  describe('pinch & two-finger', () => {
    it('returns unchanged (not possible) on ignored frames while possible', () => {
      const r = pinch();
      const { ctx } = makeCtx();
      const c1 = makeContact(0, 0, 0, 1);
      const c2 = makeContact(100, 0, 0, 2);
      expect(r.onFrame(makeDirectFrame('down', 0, [c1, c2]), ctx).state).toBe('possible');
      const res = r.onFrame(makeDirectFrame('hover', 5, [c1, c2]), ctx);
      expect(res.state).toBe('unchanged');
    });

    it('freezes endScale to lastScale when acceptIndirect is disabled before indirect end', () => {
      const r = pinch({ acceptIndirect: true });
      const { ctx } = makeCtx();
      expect(r.onFrame(makePinchFrame('move', 10, 1.5, 1.5), ctx).state).toBe('began');
      r.updateOptions?.({ acceptIndirect: false });
      const end = r.onFrame(makePinchFrame('end', 20, 2.5, 1.67), ctx);
      expect(end.state).toBe('ended');
      if (end.state === 'ended') {
        expect(end.payload.scale).toBeCloseTo(1.5, 6);
        expect(end.payload.deltaScale).toBeCloseTo(1, 6);
      }
    });

    it('promotes startSpan when initial span was 0 and later grows >= minSpanPx', () => {
      const r = pinch({ minSpanPx: 20, slopPx: 8, scaleSlop: 0.05 });
      const { ctx } = makeCtx();
      const c1 = makeContact(50, 50, 0, 1);
      const c2 = makeContact(50, 50, 0, 2);
      expect(r.onFrame(makeDirectFrame('down', 0, [c1, c2]), ctx).state).toBe('possible');
      // Expand to span = 40 (>= 20)
      const c1b = makeContact(30, 50, 16, 1);
      const c2b = makeContact(70, 50, 16, 2);
      expect(r.onFrame(makeDirectFrame('move', 16, [c1b, c2b]), ctx).state).toBe('possible');
    });
  });

  describe('rotate', () => {
    it('does not clamp minAngleDeg > 45 down to default 45deg maxAngleDeg', () => {
      const r = rotate({ minAngleDeg: 60, arcSlopPx: 0 });
      const { ctx } = makeCtx();
      const a1 = makeContact(0, 0, 0, 1);
      const b1 = makeContact(100, 0, 0, 2);
      r.onFrame(makeDirectFrame('down', 0, [a1, b1]), ctx);
      // Rotate 50deg (< 60deg) -> should stay possible
      const rad50 = (50 * Math.PI) / 180;
      const b2 = makeContact(100 * Math.cos(rad50), 100 * Math.sin(rad50), 16, 2);
      expect(r.onFrame(makeDirectFrame('move', 16, [a1, b2]), ctx).state).toBe('possible');
      // Rotate 65deg (>= 60deg) -> begins
      const rad65 = (65 * Math.PI) / 180;
      const b3 = makeContact(100 * Math.cos(rad65), 100 * Math.sin(rad65), 32, 2);
      expect(r.onFrame(makeDirectFrame('move', 32, [a1, b3]), ctx).state).toBe('began');
    });

    it('matches only the active indirectModality on closing frames and freezes rotation when acceptIndirect is false', () => {
      const r = rotate({ acceptIndirect: true });
      const { ctx } = makeCtx();
      expect(r.onFrame(makePinchFrame('move', 10, 1.1, 1.1, { deltaRotationRad: 0.2 }), ctx).state).toBe('began');
      // Unrelated rotate end must NOT close a pinch-sourced rotation
      expect(r.onFrame(makeRotateFrame('end', 15, 2.0, 2.0), ctx).state).toBe('unchanged');
      r.updateOptions?.({ acceptIndirect: false });
      // Matching pinch end without deltaRotationRad closes cleanly and freezes finalRot
      const end = r.onFrame(makePinchFrame('end', 20, 1.2, 1.1), ctx);
      expect(end.state).toBe('ended');
      if (end.state === 'ended') {
        expect(end.payload.rotationRad).toBeCloseTo(0.2, 6);
        expect(end.payload.deltaRotationRad).toBeCloseTo(0, 6);
      }
    });
  });

  describe('tap', () => {
    it('fails a 2-pointer tap if a finger lifts and another lands before the tap completes', () => {
      const r = tap({ pointers: 2 });
      const { ctx } = makeCtx();
      const c1 = makeContact(10, 10, 0, 1);
      const c2 = makeContact(20, 10, 0, 2);
      const c3 = makeContact(30, 10, 20, 3);
      expect(r.onFrame(makeDirectFrame('down', 0, [c1]), ctx).state).toBe('possible');
      expect(r.onFrame(makeDirectFrame('down', 5, [c1, c2], [c2]), ctx).state).toBe('possible');
      expect(r.onFrame(makeDirectFrame('up', 10, [c1], [c2]), ctx).state).toBe('possible');
      expect(r.onFrame(makeDirectFrame('down', 20, [c1, c3], [c3]), ctx).state).toBe('failed');
    });
  });

  describe('hold', () => {
    it('returns idle on move/up/cancel when not active and not waiting', () => {
      const r = hold({ pointers: 2 });
      const { ctx } = makeCtx();
      const c1 = makeContact(10, 10, 0, 1);
      expect(r.onFrame(makeDirectFrame('move', 5, [c1]), ctx).state).toBe('idle');
      expect(r.onFrame(makeDirectFrame('up', 10, [], [c1]), ctx).state).toBe('idle');
      expect(r.onFrame(makeDirectFrame('cancel', 15, [c1]), ctx).state).toBe('idle');
    });

    it('cancels live timers on onDispose and returns unchanged if onHighlight cancels re-entrantly', () => {
      const ref: { current?: Recognizer } = {};
      const r = hold({
        delayMs: 400,
        highlightDelayMs: 100,
        onHighlight: () => {
          ref.current?.onCancel('platform-cancel', ctx);
        },
      });
      ref.current = r;
      const { ctx, timers, cancelled } = makeCtx();
      r.onFrame(makeDirectFrame('down', 0, [makeContact(10, 10, 0, 1)]), ctx);
      const [hlId] = [...timers.keys()];
      if (hlId === undefined) throw new Error('expected hlTimer');
      timers.delete(hlId);
      const res = r.onTimer?.(hlId, 100, ctx);
      expect(res?.state).toBe('unchanged');

      // Now verify onDispose cancels timers
      r.onFrame(makeDirectFrame('down', 200, [makeContact(10, 10, 200, 2)]), ctx);
      expect(timers.size).toBe(2);
      const liveIds = [...timers.keys()];
      r.onDispose?.();
      for (const id of liveIds) expect(cancelled).toContain(id);
      expect(timers.size).toBe(0);
    });

    it('counts only remaining tracked contacts in held onUp payload', () => {
      const r = hold({ delayMs: 0, pointers: 1 });
      const { ctx } = makeCtx();
      const c1 = makeContact(10, 10, 0, 1);
      const c2 = makeContact(20, 20, 10, 2);
      expect(r.onFrame(makeDirectFrame('down', 0, [c1]), ctx).state).toBe('began');
      const end = r.onFrame(makeDirectFrame('up', 20, [c2], [c1]), ctx);
      expect(end.state).toBe('ended');
      if (end.state === 'ended') expect(end.payload.pointers).toBe(0);
    });
  });

  describe('swipe', () => {
    it('schedules maxDurationMs timer, fails on expiry, scales thresholds by visualScale, and rejects disallowed mouse onActivate', () => {
      const r = swipe({ maxDurationMs: 200, minDistancePx: 40, minVelocityPxPerSec: 400 });
      const { ctx, timers, cancelled } = makeCtx({ visualScale: 2 });
      const c1 = makeContact(0, 0, 0, 1);
      r.onFrame(makeDirectFrame('down', 0, [c1]), ctx);
      expect(timers.size).toBe(1);
      const [durId] = [...timers.keys()];
      if (durId === undefined) throw new Error('expected durTimer');
      timers.delete(durId);
      expect(r.onTimer?.(durId, 200, ctx).state).toBe('failed');

      // Dispose clears timer
      r.onFrame(makeDirectFrame('down', 300, [makeContact(0, 0, 300, 2)]), ctx);
      const [durId2] = [...timers.keys()];
      r.onDispose?.();
      expect(cancelled).toContain(durId2);

      // visualScale = 2 halves minDist (20px) and minVel (200px/s)
      const c2 = makeContact(0, 0, 400, 3);
      const c2a = makeContact(12, 0, 420, 3);
      const c2b = makeContact(25, 0, 440, 3);
      r.onFrame(makeDirectFrame('down', 400, [c2]), ctx);
      r.onFrame(makeDirectFrame('move', 420, [c2a]), ctx);
      r.onFrame(makeDirectFrame('move', 440, [c2b]), ctx);
      const up = r.onFrame(makeDirectFrame('up', 450, [], [c2b]), ctx);
      expect(up.state).toBe('ended');

      // onActivate ignores disallowed right-button mouse contact
      const rightMouse = makeContact(0, 0, 500, 4, { deviceKind: 'mouse', button: 2, buttons: 2 });
      r.onActivate?.({ activeContacts: [rightMouse], timeStamp: 500 }, ctx);
      expect(r.onFrame(makeDirectFrame('move', 520, [makeContact(100, 0, 520, 4, { deviceKind: 'mouse', button: 2, buttons: 2 })]), ctx).state).toBe('idle');
    });
  });

  describe('quickScale', () => {
    it('returns unchanged on cancel when await-tap2 has active contacts, accepts exact 45deg angle, and cancels timer on onDispose', () => {
      const r = quickScale({ maxAngleDeg: 45, dragSlopPx: 10 });
      const { ctx, timers, cancelled } = makeCtx();
      const c1 = makeContact(50, 50, 0, 1);
      r.onFrame(makeDirectFrame('down', 0, [c1]), ctx);
      r.onFrame(makeDirectFrame('up', 50, [], [c1]), ctx);
      expect(timers.size).toBe(1);
      const [itiId] = [...timers.keys()];
      const other = makeContact(100, 100, 80, 2);
      expect(r.onFrame(makeDirectFrame('cancel', 80, [other], [makeContact(200, 200, 80, 3)]), ctx).state).toBe('unchanged');
      const c2 = makeContact(50, 50, 120, 4);
      r.onFrame(makeDirectFrame('down', 120, [c2]), ctx);
      // Exact 45deg move (10, 10)
      const c2m = makeContact(60, 60, 140, 4);
      expect(r.onFrame(makeDirectFrame('move', 140, [c2m]), ctx).state).toBe('began');

      // onDispose cancels timer
      r.onFrame(makeDirectFrame('up', 160, [], [c2m]), ctx);
      r.onFrame(makeDirectFrame('down', 200, [makeContact(50, 50, 200, 5)]), ctx);
      const [tId] = [...timers.keys()];
      r.onDispose?.();
      expect(cancelled).toContain(tId);
      void itiId;
    });
  });

  describe('pan', () => {
    it('returns passthrough from shouldInterceptWheel while direct pan is active/possible', () => {
      const r = pan();
      const { ctx } = makeCtx();
      r.onFrame(makeDirectFrame('down', 0, [makeContact(10, 10, 0, 1)]), ctx);
      expect(r.shouldInterceptWheel?.(makeScrollFrame('move', 10, 10, 0), ctx)).toBe('passthrough');
    });

    it('respects canConsume on semantic nudge frames', () => {
      const r = pan({ canConsume: () => ({ consumedX: 0, consumedY: 0 }) });
      const { ctx } = makeCtx();
      const sem: SemanticActionFrame = {
        kind: 'semantic',
        action: 'nudge',
        deltaX: 20,
        deltaY: 0,
        timeStamp: 10,
        isTrusted: true,
      };
      expect(r.onFrame(sem, ctx).state).toBe('unchanged');
    });

    it('returns unchanged on ignored-frame exits and filters disallowed mouse contacts on onActivate', () => {
      const r = pan();
      const { ctx } = makeCtx();
      const c1 = makeContact(10, 10, 0, 1);
      expect(r.onFrame(makeDirectFrame('down', 0, [c1]), ctx).state).toBe('possible');
      expect(r.onFrame(makeDirectFrame('hover', 5, [c1]), ctx).state).toBe('unchanged');

      const right = makeContact(0, 0, 100, 2, { deviceKind: 'mouse', button: 2, buttons: 2 });
      r.onActivate?.({ activeContacts: [right], timeStamp: 100 }, ctx);
      expect(r.onFrame(makeDirectFrame('move', 110, [makeContact(50, 0, 110, 2, { deviceKind: 'mouse', button: 2, buttons: 2 })]), ctx).state).toBe('unchanged');
    });

    it('preserves live ignoredEpochs across stale-contact reset and excludes ignored contacts from endCenter', () => {
      const r = pan({ pointers: 1, slopPx: 0 });
      const { ctx } = makeCtx();
      const left1 = makeContact(0, 0, 0, 10, { deviceKind: 'mouse', button: 0, buttons: 1 });
      const right = makeContact(500, 500, 5, 9, { deviceKind: 'mouse', button: 2, buttons: 2 });
      r.onFrame(makeDirectFrame('down', 0, [left1], [left1]), ctx);
      r.onFrame(makeDirectFrame('down', 5, [left1, right], [right]), ctx);
      // Stale contact reset: left2 replaces left1 while right (epoch 9) stays live
      const left2 = makeContact(10, 10, 10, 1, { deviceKind: 'mouse', button: 0, buttons: 1 });
      r.onFrame(makeDirectFrame('down', 10, [right, left2], [left2]), ctx);
      // Right contact should remain ignored on move
      const rightMove = makeContact(900, 900, 20, 9, { deviceKind: 'mouse', button: 2, buttons: 2 });
      expect(r.onFrame(makeDirectFrame('move', 20, [rightMove, left2], [rightMove]), ctx).state).toBe('unchanged');
      // End with both changed -> endCenter uses left2 (30,10), not right (900,900)
      const leftMove = makeContact(30, 10, 30, 1, { deviceKind: 'mouse', button: 0, buttons: 1 });
      expect(r.onFrame(makeDirectFrame('move', 30, [rightMove, leftMove], [leftMove]), ctx).state).toBe('began');
      const end = r.onFrame(makeDirectFrame('up', 40, [], [rightMove, leftMove]), ctx);
      expect(end.state).toBe('ended');
      if (end.state === 'ended') {
        expect(end.payload.x).toBe(30);
        expect(end.payload.y).toBe(10);
      }
    });

    it('does not advance smoothstep catch-up when moving perpendicular to locked axis', () => {
      const r = pan({ axis: 'lock', slopPx: 10 });
      const { ctx } = makeCtx();
      r.onFrame(makeDirectFrame('down', 0, [makeContact(0, 0, 0, 1)]), ctx);
      const began = r.onFrame(makeDirectFrame('move', 16, [makeContact(12, 0, 16, 1)]), ctx);
      expect(began.state).toBe('began');
      // Move purely perpendicular in Y (+40px); X stays 12 -> X output must not jump forward via catch-up
      const perp = r.onFrame(makeDirectFrame('move', 32, [makeContact(12, 40, 32, 1)]), ctx);
      expect(perp.state).toBe('changed');
      if (perp.state === 'changed' && began.state === 'began') {
        expect(perp.payload.deltaX).toBeCloseTo(0, 6);
        expect(perp.payload.totalX).toBeCloseTo(began.payload.totalX, 6);
      }
    });
  });

  describe('transform', () => {
    it('returns unchanged while indirectPossible and passthrough on wheel while direct-seeded or zero-delta', () => {
      const r = transform({ acceptWheel: true });
      const { ctx } = makeCtx();
      expect(r.shouldInterceptWheel?.(makeScrollFrame('move', 0, 0, 0), ctx)).toBe('passthrough');
      // Zero-delta pinch sets indirectPossible
      expect(r.onFrame(makePinchFrame('move', 10, 1, 1), ctx).state).toBe('possible');
      expect(r.onFrame(makeDirectFrame('down', 20, [makeContact(10, 10, 20, 1)]), ctx).state).toBe('unchanged');
      r.reset();
      r.onFrame(makeDirectFrame('down', 30, [makeContact(10, 10, 30, 2)]), ctx);
      expect(r.shouldInterceptWheel?.(makeScrollFrame('move', 40, 10, 0), ctx)).toBe('passthrough');
    });

    it('ignores closing indirect deltas when acceptIndirect is disabled and normalizes negative minSpanPx', () => {
      const r = transform({ acceptIndirect: true, minSpanPx: -10, origin: 'top-left' });
      const { ctx } = makeCtx();
      expect(r.onFrame(makePinchFrame('move', 10, 1.5, 1.5), ctx).state).toBe('began');
      r.updateOptions?.({ acceptIndirect: false, minSpanPx: -10, origin: 'top-left' });
      const end = r.onFrame(makePinchFrame('end', 20, 3.0, 2.0), ctx);
      expect(end.state).toBe('ended');
      if (end.state === 'ended') {
        expect(end.payload.scale).toBeCloseTo(1.5, 6);
        expect(end.payload.deltaScale).toBeCloseTo(1, 6);
      }
    });

    it('filters disallowed mouse contacts on onActivate', () => {
      const r = transform();
      const { ctx } = makeCtx();
      const right = makeContact(0, 0, 0, 1, { deviceKind: 'mouse', button: 2, buttons: 2 });
      r.onActivate?.({ activeContacts: [right], timeStamp: 0 }, ctx);
      expect(r.onFrame(makeDirectFrame('move', 16, [makeContact(50, 0, 16, 1, { deviceKind: 'mouse', button: 2, buttons: 2 })]), ctx).state).toBe('idle');
    });
  });

  describe('palmGuard', () => {
    it('shares a single PalmGuard instance across combinator leaves with memoized filterFrame', () => {
      const spy = vi.spyOn(PalmGuard.prototype, 'countValidTouches');
      const wrapped = withPalmGuard(simultaneous(pan(), pinch()));
      const session = new GestureSession({ gestures: wrapped });
      const c1 = makeContact(10, 10, 0, 1);
      session.dispatch(makeDirectFrame('down', 0, [c1]));
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockRestore();
    });

    it('preserves latched palm epochs across wrapped.reset() and non-session onCancel()', () => {
      const wrapped = withPalmGuard(pan({ slopPx: 0 }));
      const { ctx } = makeCtx();
      const palm = makeContact(10, 10, 0, 1, { width: 120, height: 120 });
      expect(wrapped.onFrame(makeDirectFrame('down', 0, [palm]), ctx).state).toBe('idle');
      wrapped.reset();
      wrapped.onCancel('arbitration-denied', ctx);
      const palmSmallMove = makeContact(30, 10, 16, 1, { width: 10, height: 10 });
      expect(wrapped.onFrame(makeDirectFrame('move', 16, [palmSmallMove]), ctx).state).toBe('idle');
    });

    it('does not record direct contacts as passed while indirect stream is active and does not leak semantic into innerState', () => {
      const innerOnCancel = vi.fn();
      const inner = pan({ slopPx: 0, onCancel: innerOnCancel });
      const wrapped = withPalmGuard(inner);
      const { ctx } = makeCtx();
      // Start semantic nudge while idle
      const sem: SemanticActionFrame = {
        kind: 'semantic',
        action: 'nudge',
        deltaX: 10,
        deltaY: 0,
        timeStamp: 5,
        isTrusted: true,
      };
      expect(wrapped.onFrame(sem, ctx).state).toBe('changed');
      // Start indirect wheel pan
      expect(wrapped.onFrame(makeScrollFrame('move', 10, -20, 0), ctx).state).toBe('began');
      const touch: DirectContact = makeContact(10, 10, 20, asContactEpoch(1));
      wrapped.onFrame(makeDirectFrame('down', 20, [touch]), ctx);
      // Pen arrives -> touch stripped; must NOT cancel the active indirect wheel stream
      const pen = makeContact(20, 20, 30, asContactEpoch(2), { deviceKind: 'pen' });
      const res = wrapped.onFrame(makeDirectFrame('down', 30, [touch, pen], [pen]), ctx);
      expect(res.state).not.toBe('cancelled');
      expect(innerOnCancel).not.toHaveBeenCalled();
    });

    it('omits updateOptions when inner lacks updateOptions or config', () => {
      const bare: Recognizer = {
        id: 'bare' as Recognizer['id'],
        explicitId: true,
        kind: 'bare',
        policy: {},
        onFrame: (): RecognizerResult => ({ state: 'idle' }),
        onCancel: () => {},
        reset: () => {},
      };
      const wrapped = withPalmGuard(bare);
      expect(wrapped.updateOptions).toBeUndefined();
    });
  });
});
