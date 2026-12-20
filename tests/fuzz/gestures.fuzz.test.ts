import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  asContactEpoch,
  exclusive,
  GestureSession,
  mergePolicies,
  race,
  sequence,
  simultaneous,
  type GestureNode,
  type SurfacePolicyRequirements,
  type TextDirection,
  type WritingMode,
} from '@gestures/core';
import { projectLogicalAxes } from '@gestures/core/geometry';
import { createManualClock } from '@gestures/core/testing';
import { computeTouchAction } from '@gestures/dom';
import {
  edge,
  hold,
  pan,
  pinch,
  quickScale,
  rotate,
  swipe,
  tap,
  transform,
  type EdgePayload,
  type PanPayload,
  type PinchPayload,
  type QuickScalePayload,
  type RotatePayload,
  type SwipePayload,
  type TapPayload,
  type TransformPayload,
} from '@gestures/recognizers';
import { createMotion, withPhysics, type MotionState, type MotionTicker } from '@gestures/physics/motion';
import { runCoreTrace, type ActiveCorePointer } from '../harness/trace.js';
import { fuzzOptions } from './config.js';
import {
  arbChaoticTrace,
  arbEdgeIntent,
  arbHoldIntent,
  arbLongMultiTouchSessionIntent,
  arbMultiPointerRebaseIntent,
  arbPanIntent,
  arbPhysicsMotionIntent,
  arbPinchIntent,
  arbQuickScaleIntent,
  arbRotateIntent,
  arbSwipeIntent,
  arbTapIntent,
  arbTransformSessionIntent,
} from './generators.js';
import { GestureOracle, verifyCoreSentinelRecovery } from './oracle.js';

function createFullGestureTree(): GestureNode {
  return race(
    exclusive(tap({ id: 'dbl', taps: 2 }), tap({ id: 'single', taps: 1 })),
    simultaneous(
      pan({ id: 'pan', axis: 'both', slopPx: 10 }),
      pinch({ id: 'pinch', scaleSlop: 0.05 }),
      rotate({ id: 'rotate', minAngleDeg: 6 }),
    ),
    swipe({ id: 'swipe' }),
    hold({ id: 'hold', delayMs: 220 }),
    quickScale({ id: 'qs' }),
    transform({ id: 'xform', minScale: 0.25, maxScale: 4 }),
  );
}

describe('Tier-1 Deep Fuzzing: Intent Oracles, Combinator Graphs, Metamorphic Invariance & Re-Entrancy', () => {
  it('chaotic 1–5 finger, mixed-modality (touch/pen/mouse/wheel/semantic), malformed traces preserve all invariants and recover cleanly', () => {
    fc.assert(
      fc.property(
        arbChaoticTrace({
          maxPointers: 5,
          minSteps: 6,
          maxSteps: 36,
          pointerTypes: ['touch', 'pen', 'mouse'],
          allowMalformed: true,
          includeWheel: true,
          includeSemantic: true,
        }),
        (actions) => {
          const clock = createManualClock(0);
          const gestures = createFullGestureTree();
          const oracle = new GestureOracle(gestures);
          const session = new GestureSession({
            clock,
            metrics: { width: 400, height: 400 },
            gestures,
            onEmit: oracle.onEmit,
          });

          try {
            runCoreTrace(session, clock, actions, {
              allowMalformed: true,
              autoFinish: true,
              settleMs: 500,
            });
            oracle.assertAll({ checkQuiescence: true, session });
            verifyCoreSentinelRecovery(session, clock, oracle);
            oracle.assertAll({ checkQuiescence: true, session });
          } finally {
            session.dispose();
          }
          expect(session.isDisposed).toBe(true);
        },
      ),
      fuzzOptions(100, { seedOffset: 10 }),
    );
  });

  it('validates positive and negative Tap & multi-tap detection (duration, slop, ITI, touch bounce, pointer count)', () => {
    fc.assert(
      fc.property(arbTapIntent({ maxPointers: 3, maxTaps: 3 }), (intent) => {
        const clock = createManualClock(0);
        const gestures = tap({
          taps: intent.taps,
          pointers: intent.pointers,
          slopPx: 10,
          maxDurationMs: 280,
          maxIntervalMs: 300,
        });
        const oracle = new GestureOracle(gestures);
        const session = new GestureSession({ clock, gestures, onEmit: oracle.onEmit });

        try {
          runCoreTrace(session, clock, intent.actions, { autoFinish: true, settleMs: 400 });
          oracle.assertAll({ checkQuiescence: true, session });

          const taps = oracle.ofKind('tap', 'ended');
          if (intent.positive) {
            expect(taps).toHaveLength(1);
            const payload = taps[0]?.event.payload as TapPayload;
            expect(payload.taps).toBe(intent.taps);
            expect(payload.pointers).toBe(intent.pointers);
          } else {
            expect(taps).toHaveLength(0);
          }
        } finally {
          session.dispose();
        }
      }),
      fuzzOptions(80, { seedOffset: 11 }),
    );
  });

  it('validates Hold lifecycle (began -> ended, began -> cancelled, highlight -> cancelled, negative short/moved)', () => {
    fc.assert(
      fc.property(arbHoldIntent({ delayMs: 200, highlightDelayMs: 70, allowBlur: true, includeHighlightAborts: true }), (intent) => {
        const clock = createManualClock(0);
        let highlights = 0;
        let handlerCancels = 0;
        const gestures = hold({
          delayMs: intent.delayMs,
          highlightDelayMs: intent.highlightDelayMs,
          allowableMovementPx: intent.allowableMovementPx,
          slopPx: 10,
          onHighlight: () => {
            highlights++;
          },
          onCancel: () => {
            handlerCancels++;
          },
        });
        const oracle = new GestureOracle(gestures);
        const session = new GestureSession({ clock, gestures, onEmit: oracle.onEmit });

        try {
          runCoreTrace(session, clock, intent.actions, { autoFinish: true, settleMs: 100 });
          oracle.assertAll({ checkQuiescence: true, session });

          const starts = oracle.ofKind('hold', 'began');
          const ends = oracle.ofKind('hold', 'ended');
          const cancels = oracle.ofKind('hold', 'cancelled');

          if (intent.outcome === 'ended') {
            expect(highlights).toBe(1);
            expect(starts).toHaveLength(1);
            expect(ends).toHaveLength(1);
            expect(cancels).toHaveLength(0);
            expect(handlerCancels).toBe(0);
          } else if (intent.outcome === 'cancelled') {
            expect(highlights).toBe(1);
            expect(starts).toHaveLength(1);
            expect(cancels).toHaveLength(1);
            expect(handlerCancels).toBe(1);
            expect(ends).toHaveLength(0);
          } else if (intent.outcome === 'highlight_cancelled') {
            expect(highlights).toBe(1);
            expect(starts).toHaveLength(0);
            expect(ends).toHaveLength(0);
            expect(handlerCancels).toBe(1);
          } else {
            expect(highlights).toBe(0);
            expect(starts).toHaveLength(0);
            expect(ends).toHaveLength(0);
            expect(cancels).toHaveLength(0);
            expect(handlerCancels).toBe(0);
          }
        } finally {
          session.dispose();
        }
      }),
      fuzzOptions(100, { seedOffset: 12 }),
    );
  });

  it('validates Pan axis clamping (x, y, both, lock), slop rejection, and displacement accuracy', () => {
    fc.assert(
      fc.property(arbPanIntent({ slopPx: 10 }), (intent) => {
        const clock = createManualClock(0);
        const gestures = pan({ axis: intent.axis, slopPx: 10, catchUpDistancePx: 20 });
        const oracle = new GestureOracle(gestures);
        const session = new GestureSession({ clock, gestures, onEmit: oracle.onEmit });

        try {
          runCoreTrace(session, clock, intent.actions, { autoFinish: true, settleMs: 100 });
          oracle.assertAll({ checkQuiescence: true, session });

          const starts = oracle.ofKind('pan', 'began');
          const ends = oracle.ofKind('pan', 'ended');
          if (intent.positive) {
            expect(starts).toHaveLength(1);
            expect(ends).toHaveLength(1);
            const endPayload = ends[0]?.event.payload as PanPayload;
            expect(Math.abs(endPayload.totalX - intent.expectedTotalX)).toBeLessThanOrEqual(4);
            expect(Math.abs(endPayload.totalY - intent.expectedTotalY)).toBeLessThanOrEqual(4);
            if (intent.axis === 'x') expect(endPayload.totalY).toBe(0);
            if (intent.axis === 'y') expect(endPayload.totalX).toBe(0);
          } else {
            expect(starts).toHaveLength(0);
            expect(ends).toHaveLength(0);
          }
        } finally {
          session.dispose();
        }
      }),
      fuzzOptions(80, { seedOffset: 13 }),
    );
  });

  it('validates Swipe 4-gate detection and negative zones (slow, short, paused, wrong-axis, reverse-flick, too-long)', () => {
    fc.assert(
      fc.property(arbSwipeIntent(), (intent) => {
        const clock = createManualClock(0);
        const gestures = swipe({ directions: intent.allowedDirections });
        const oracle = new GestureOracle(gestures);
        const session = new GestureSession({ clock, gestures, onEmit: oracle.onEmit });

        try {
          runCoreTrace(session, clock, intent.actions, { autoFinish: true, settleMs: 100 });
          oracle.assertAll({ checkQuiescence: true, session });

          const swipes = oracle.ofKind('swipe', 'ended');
          if (intent.positive) {
            expect(swipes).toHaveLength(1);
            const payload = swipes[0]?.event.payload as SwipePayload;
            expect(payload.direction).toBe(intent.direction);
            expect(payload.speed).toBeGreaterThanOrEqual(300);
          } else {
            expect(swipes).toHaveLength(0);
          }
        } finally {
          session.dispose();
        }
      }),
      fuzzOptions(80, { seedOffset: 14 }),
    );
  });

  it('validates Pinch RMS scale, Rotate ±180° unwrapping, and 2->3->2 multi-finger rebasing continuity', () => {
    fc.assert(
      fc.property(arbPinchIntent(), (intent) => {
        const clock = createManualClock(0);
        const gestures = pinch({ scaleSlop: 0.08, slopPx: 8 });
        const oracle = new GestureOracle(gestures);
        const session = new GestureSession({ clock, gestures, onEmit: oracle.onEmit });

        try {
          runCoreTrace(session, clock, intent.actions, { autoFinish: true, settleMs: 80 });
          oracle.assertAll({ checkQuiescence: true, session });

          const starts = oracle.ofKind('pinch', 'began');
          const ends = oracle.ofKind('pinch', 'ended');
          if (intent.positive) {
            expect(starts).toHaveLength(1);
            expect(ends).toHaveLength(1);
            const endPayload = ends[0]?.event.payload as PinchPayload;
            expect(Math.abs(endPayload.scale - intent.expectedScale)).toBeLessThan(0.2);
          } else {
            expect(starts).toHaveLength(0);
          }
        } finally {
          session.dispose();
        }
      }),
      fuzzOptions(60, { seedOffset: 15 }),
    );

    fc.assert(
      fc.property(arbRotateIntent(), (intent) => {
        const clock = createManualClock(0);
        const gestures = rotate({ minAngleDeg: 6, arcSlopPx: 10 });
        const oracle = new GestureOracle(gestures);
        const session = new GestureSession({ clock, gestures, onEmit: oracle.onEmit });

        try {
          runCoreTrace(session, clock, intent.actions, { autoFinish: true, settleMs: 80 });
          oracle.assertAll({ checkQuiescence: true, session });

          const starts = oracle.ofKind('rotate', 'began');
          const ends = oracle.ofKind('rotate', 'ended');
          if (intent.positive) {
            expect(starts).toHaveLength(1);
            expect(ends).toHaveLength(1);
            const endPayload = ends[0]?.event.payload as RotatePayload;
            expect(Math.abs(endPayload.rotationDeg - intent.expectedDegrees)).toBeLessThan(12);
          } else {
            expect(starts).toHaveLength(0);
          }
        } finally {
          session.dispose();
        }
      }),
      fuzzOptions(60, { seedOffset: 16 }),
    );

    // 2 -> 3 -> 2 finger join/drop anchor-rebasing with simultaneous pinch + rotate + pan
    fc.assert(
      fc.property(arbMultiPointerRebaseIntent(), (intent) => {
        const clock = createManualClock(0);
        const gestures = simultaneous(
          pinch({ scaleSlop: 0.05, slopPx: 4 }),
          rotate({ minAngleDeg: 5, arcSlopPx: 6 }),
          pan({ axis: 'both', slopPx: 6 }),
        );
        const oracle = new GestureOracle(gestures);
        const session = new GestureSession({ clock, gestures, onEmit: oracle.onEmit });

        try {
          runCoreTrace(session, clock, intent.actions, { autoFinish: true, settleMs: 80 });
          oracle.assertAll({ checkQuiescence: true, session });

          const pinchEnds = oracle.ofKind('pinch', 'ended');
          const rotateEnds = oracle.ofKind('rotate', 'ended');
          expect(oracle.ofKind('pinch', 'began')).toHaveLength(1);
          expect(pinchEnds).toHaveLength(1);
          expect(oracle.ofKind('rotate', 'began')).toHaveLength(1);
          expect(rotateEnds).toHaveLength(1);

          const expectedScale = intent.firstScale * intent.secondScale;
          const expectedRot = intent.firstRotDeg + intent.secondRotDeg;
          const pEnd = pinchEnds[0]?.event.payload as PinchPayload;
          const rEnd = rotateEnds[0]?.event.payload as RotatePayload;
          expect(Math.abs(pEnd.scale - expectedScale)).toBeLessThan(0.25);
          expect(Math.abs(rEnd.rotationDeg - expectedRot)).toBeLessThan(14);
        } finally {
          session.dispose();
        }
      }),
      fuzzOptions(50, { seedOffset: 17 }),
    );
  });

  it('validates QuickScale focal anchor locking, exponential scale, tap-only abort, and 2F cancel', () => {
    fc.assert(
      fc.property(arbQuickScaleIntent(), (intent) => {
        const clock = createManualClock(0);
        const gestures = quickScale({ sensitivity: intent.sensitivity });
        const oracle = new GestureOracle(gestures);
        const session = new GestureSession({ clock, gestures, onEmit: oracle.onEmit });

        try {
          runCoreTrace(session, clock, intent.actions, { autoFinish: true, settleMs: 360 });
          oracle.assertAll({ checkQuiescence: true, session });

          const starts = oracle.ofKind('quick-scale', 'began');
          const ends = oracle.ofKind('quick-scale', 'ended');
          const cancels = oracle.ofKind('quick-scale', 'cancelled');

          if (intent.positive) {
            expect(starts).toHaveLength(1);
            expect(ends).toHaveLength(1);
            expect(cancels).toHaveLength(0);
            const p = ends[0]?.event.payload as QuickScalePayload;
            expect(Math.abs(p.focalX - intent.anchorX)).toBeLessThanOrEqual(2);
            expect(Math.abs(p.focalY - intent.anchorY)).toBeLessThanOrEqual(2);
            const relErr = Math.abs(p.scale - intent.expectedScale) / intent.expectedScale;
            expect(relErr).toBeLessThan(0.15);
          } else if (intent.reason === 'second_finger_cancel') {
            if (starts.length > 0) {
              expect(cancels).toHaveLength(1);
              expect(ends).toHaveLength(0);
            }
          } else {
            expect(starts).toHaveLength(0);
          }
        } finally {
          session.dispose();
        }
      }),
      fuzzOptions(70, { seedOffset: 18 }),
    );
  });

  it('enforces arbitrary combinator graphs (race, exclusive, simultaneous, sequence) under random traces', () => {
    const arbCombKind = fc.constantFrom<'race' | 'exclusive' | 'simultaneous' | 'sequence'>(
      'race',
      'exclusive',
      'simultaneous',
      'sequence',
    );
    fc.assert(
      fc.property(
        arbCombKind,
        arbCombKind,
        fc.shuffledSubarray([0, 1, 2, 3], { minLength: 4, maxLength: 4 }),
        fc.oneof(
          arbMultiPointerRebaseIntent().map((i) => [...i.actions]),
          arbChaoticTrace({
            maxPointers: 4,
            minSteps: 6,
            maxSteps: 24,
            pointerTypes: ['touch'],
            allowMalformed: false,
          }),
        ),
        (outerKind, innerKind, perm, actions) => {
          const clock = createManualClock(0);
          const pool: GestureNode[] = [
            pan({ id: 'p', axis: 'both', slopPx: 8 }),
            pinch({ id: 'z', scaleSlop: 0.05 }),
            rotate({ id: 'r', minAngleDeg: 5 }),
            hold({ id: 'h', delayMs: 80 }),
          ];
          const ordered = perm.map((i) => pool[i] as GestureNode);
          const wrap = (k: typeof outerKind, nodes: GestureNode[]): GestureNode => {
            if (k === 'simultaneous') return simultaneous(...nodes);
            if (k === 'exclusive') return exclusive(...nodes);
            if (k === 'sequence') return sequence(...nodes);
            return race(...nodes);
          };
          const tree = wrap(outerKind, [
            wrap(innerKind, [ordered[0] as GestureNode, ordered[1] as GestureNode]),
            ordered[2] as GestureNode,
            ordered[3] as GestureNode,
          ]);

          const oracle = new GestureOracle(tree);
          const session = new GestureSession({ clock, gestures: tree, onEmit: oracle.onEmit });
          try {
            runCoreTrace(session, clock, actions, { autoFinish: true, settleMs: 360 });
            oracle.assertAll({ checkQuiescence: true, session });
          } finally {
            session.dispose();
          }
        },
      ),
      fuzzOptions(70, { seedOffset: 19 }),
    );
  });

  it('metamorphic invariance: translation & time-shift, radial-scale, SurfacePolicy lattice, and logical axes', () => {
    // 1. Translation & time-shift invariance
    fc.assert(
      fc.property(
        arbChaoticTrace({
          maxPointers: 3,
          minSteps: 5,
          maxSteps: 18,
          pointerTypes: ['touch'],
          allowMalformed: false,
        }),
        fc.integer({ min: -250, max: 250 }),
        fc.integer({ min: -250, max: 250 }),
        fc.integer({ min: 500, max: 50_000 }),
        (actions, ox, oy, tShift) => {
          const runWith = (opts: { offsetX?: number; offsetY?: number; timeOffsetMs?: number }) => {
            const clock = createManualClock(0);
            const tree = simultaneous(
              pan({ id: 'p', axis: 'both', slopPx: 10 }),
              pinch({ id: 'z', scaleSlop: 0.06 }),
              rotate({ id: 'r', minAngleDeg: 6 }),
            );
            const oracle = new GestureOracle(tree);
            const session = new GestureSession({ clock, gestures: tree, onEmit: oracle.onEmit });
            try {
              runCoreTrace(session, clock, actions, { ...opts, autoFinish: true, settleMs: 360 });
              oracle.assertAll({ checkQuiescence: true, session });
              return oracle.records.map((r) => ({
                kind: r.event.kind,
                state: r.event.state,
                payload: r.snapshot,
              }));
            } finally {
              session.dispose();
            }
          };

          const base = runWith({ timeOffsetMs: 100 });
          const shifted = runWith({ offsetX: ox, offsetY: oy, timeOffsetMs: 100 + tShift });
          expect(shifted).toHaveLength(base.length);
          for (let i = 0; i < base.length; i++) {
            const b = base[i];
            const s = shifted[i];
            expect(s?.kind).toBe(b?.kind);
            expect(s?.state).toBe(b?.state);
            if (b?.kind === 'pan' && b.state !== 'cancelled') {
              const bp = b.payload as unknown as PanPayload;
              const sp = s?.payload as unknown as PanPayload;
              expect(Math.abs(sp.totalX - bp.totalX)).toBeLessThan(1e-6);
              expect(Math.abs(sp.totalY - bp.totalY)).toBeLessThan(1e-6);
              expect(Math.abs(sp.vx - bp.vx)).toBeLessThan(1e-5);
              expect(Math.abs(sp.vy - bp.vy)).toBeLessThan(1e-5);
            }
            if (b?.kind === 'pinch' && b.state !== 'cancelled') {
              const bp = b.payload as unknown as PinchPayload;
              const sp = s?.payload as unknown as PinchPayload;
              expect(Math.abs(sp.scale - bp.scale)).toBeLessThan(1e-6);
            }
            if (b?.kind === 'rotate' && b.state !== 'cancelled') {
              const bp = b.payload as unknown as RotatePayload;
              const sp = s?.payload as unknown as RotatePayload;
              expect(Math.abs(sp.rotationRad - bp.rotationRad)).toBeLessThan(1e-6);
            }
          }
        },
      ),
      fuzzOptions(60, { seedOffset: 20 }),
    );

    // 2. Radial-scale invariance for Pinch & Rotate
    fc.assert(
      fc.property(
        fc.oneof(arbPinchIntent(), arbRotateIntent()),
        fc.double({ min: 0.75, max: 1.75, noNaN: true, noDefaultInfinity: true }),
        (intent, k) => {
          const measure = (scaleFactor: number) => {
            const clock = createManualClock(0);
            const tree = simultaneous(
              pinch({ scaleSlop: 0.08, slopPx: 0 }),
              rotate({ minAngleDeg: 6, arcSlopPx: 0 }),
            );
            const oracle = new GestureOracle(tree);
            const session = new GestureSession({ clock, gestures: tree, onEmit: oracle.onEmit });
            try {
              runCoreTrace(session, clock, intent.actions, {
                scaleFactor,
                scaleOriginX: 160,
                scaleOriginY: 160,
                autoFinish: true,
                settleMs: 80,
              });
              oracle.assertAll({ checkQuiescence: true, session });
              const pEnd = (oracle.ofKind('pinch', 'ended')[0]?.event.payload as PinchPayload | undefined)?.scale;
              const rEnd = (oracle.ofKind('rotate', 'ended')[0]?.event.payload as RotatePayload | undefined)?.rotationDeg;
              return { pEnd, rEnd };
            } finally {
              session.dispose();
            }
          };

          const base = measure(1);
          const scaled = measure(k);
          expect(scaled.pEnd !== undefined).toBe(base.pEnd !== undefined);
          expect(scaled.rEnd !== undefined).toBe(base.rEnd !== undefined);
          if (base.pEnd !== undefined && scaled.pEnd !== undefined) {
            expect(Math.abs(base.pEnd - scaled.pEnd)).toBeLessThan(0.08);
          }
          if (base.rEnd !== undefined && scaled.rEnd !== undefined) {
            expect(Math.abs(base.rEnd - scaled.rEnd)).toBeLessThan(2);
          }
        },
      ),
      fuzzOptions(50, { seedOffset: 21 }),
    );

    // 3. SurfacePolicy lattice algebra: commutativity, idempotence, dominance
    const arbPolicy = fc.record<SurfacePolicyRequirements>({
      claimPanX: fc.boolean(),
      claimPanY: fc.boolean(),
      claimPinchZoom: fc.boolean(),
      preservePinchZoom: fc.boolean(),
      suppressSelection: fc.constantFrom('never', 'while-active', 'surface'),
      suppressCallout: fc.boolean(),
      suppressNativeDrag: fc.constantFrom('none', 'surface', 'all'),
      suppressTouchContextMenu: fc.boolean(),
      minContacts: fc.integer({ min: 1, max: 3 }),
    });

    fc.assert(
      fc.property(fc.array(arbPolicy, { minLength: 0, maxLength: 8 }), (policies) => {
        const merged = mergePolicies(policies);
        const reversed = mergePolicies([...policies].reverse());
        const doubled = mergePolicies([...policies, ...policies]);

        expect(merged).toEqual(reversed);
        expect(merged).toEqual(doubled);
        expect(computeTouchAction(merged)).toBe(computeTouchAction(reversed));

        if (policies.some((p) => p.claimPinchZoom) || (policies.some((p) => p.claimPanX) && policies.some((p) => p.claimPanY))) {
          expect(computeTouchAction(merged)).toBe('none');
        }
        if (policies.every((p) => !p.claimPanX && !p.claimPanY && !p.claimPinchZoom)) {
          expect(computeTouchAction(merged)).toBe('');
        }
      }),
      fuzzOptions(100, { seedOffset: 22 }),
    );

    // 4. projectLogicalAxes norm preservation & handle/advance negation across all 10 writingMode x direction combos
    const arbMode = fc.constantFrom<WritingMode>(
      'horizontal-tb',
      'vertical-rl',
      'vertical-lr',
      'sideways-rl',
      'sideways-lr',
    );
    const arbDir = fc.constantFrom<TextDirection>('ltr', 'rtl');
    fc.assert(
      fc.property(
        fc.double({ min: -1000, max: 1000, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: -1000, max: 1000, noNaN: true, noDefaultInfinity: true }),
        arbMode,
        arbDir,
        (dx, dy, mode, dir) => {
          const l = projectLogicalAxes(dx, dy, mode, dir);
          expect(l.inlineAdvance).toBeCloseTo(-l.inlineHandle, 9);
          expect(l.blockAdvance).toBeCloseTo(-l.blockHandle, 9);
          expect(Math.hypot(l.inlineHandle, l.blockHandle)).toBeCloseTo(Math.hypot(dx, dy), 7);
        },
      ),
      fuzzOptions(100, { seedOffset: 23 }),
    );
  });

  it('stateful API interleaving & re-entrant handler chaos (updateOptions, cancelAll, dispose inside onStart) stay leak-free', () => {
    type ApiStep =
      | { readonly kind: 'trace'; readonly actions: readonly ReturnType<typeof arbChaoticTrace> extends fc.Arbitrary<infer T> ? T[number] : never[] }
      | { readonly kind: 'cancelAll' }
      | { readonly kind: 'updateMetrics'; readonly visualScale: number; readonly reducedMotion: boolean }
      | { readonly kind: 'updateOptions'; readonly axis: 'x' | 'y' | 'both' | 'lock' }
      | { readonly kind: 'reentrant_next'; readonly action: 'cancelAll' | 'dispose' | 'updateOptions' };

    const arbStep: fc.Arbitrary<ApiStep> = fc.oneof(
      {
        weight: 5,
        arbitrary: fc.record({
          kind: fc.constant('trace' as const),
          actions: arbChaoticTrace({
            maxPointers: 3,
            minSteps: 3,
            maxSteps: 10,
            pointerTypes: ['touch', 'pen', 'mouse'],
            allowMalformed: true,
            includeWheel: true,
          }),
        }),
      },
      { weight: 1, arbitrary: fc.constant<ApiStep>({ kind: 'cancelAll' }) },
      {
        weight: 1,
        arbitrary: fc.record({
          kind: fc.constant('updateMetrics' as const),
          visualScale: fc.constantFrom(1, 1.5, 2),
          reducedMotion: fc.boolean(),
        }),
      },
      {
        weight: 1,
        arbitrary: fc.record({
          kind: fc.constant('updateOptions' as const),
          axis: fc.constantFrom<'x' | 'y' | 'both' | 'lock'>('x', 'y', 'both', 'lock'),
        }),
      },
      {
        weight: 1,
        arbitrary: fc.record({
          kind: fc.constant('reentrant_next' as const),
          action: fc.constantFrom<'cancelAll' | 'dispose' | 'updateOptions'>('cancelAll', 'dispose', 'updateOptions'),
        }),
      },
    );

    fc.assert(
      fc.property(fc.array(arbStep, { minLength: 4, maxLength: 12 }), (steps) => {
        const clock = createManualClock(0);
        let pendingReentrant: 'cancelAll' | 'dispose' | 'updateOptions' | null = null;
        let sessionRef: GestureSession | null = null;

        const buildTree = (axis: 'x' | 'y' | 'both' | 'lock' = 'both'): GestureNode =>
          race(
            pan({
              id: 'pan',
              axis,
              slopPx: 8,
              onStart: () => {
                const act = pendingReentrant;
                pendingReentrant = null;
                if (!sessionRef || !act) return;
                if (act === 'cancelAll') {
                  sessionRef.cancelAll('arbitration-denied');
                } else if (act === 'dispose') {
                  sessionRef.dispose();
                } else if (act === 'updateOptions') {
                  sessionRef.updateOptions({ gestures: buildTree(axis === 'x' ? 'y' : 'x') });
                }
              },
            }),
            tap({ id: 'tap' }),
            pinch({ id: 'pinch' }),
          );

        const initTree = buildTree('both');
        const oracle = new GestureOracle(initTree, { allowMidEmitInterrupt: true });
        const session = new GestureSession({
          clock,
          metrics: { width: 320, height: 320 },
          gestures: initTree,
          onEmit: oracle.onEmit,
        });
        sessionRef = session;

        const sharedActive = new Map<number, ActiveCorePointer>();
        const epochCounter = { value: 0 };
        const sharedWheel: { open: 'scroll' | 'pinch' | null; pinchScale: number; lastX: number; lastY: number } = {
          open: null,
          pinchScale: 1,
          lastX: 0,
          lastY: 0,
        };

        try {
          for (const step of steps) {
            if (session.isDisposed) break;
            switch (step.kind) {
              case 'trace':
                runCoreTrace(session, clock, step.actions as readonly Parameters<typeof runCoreTrace>[2][number][], {
                  allowMalformed: true,
                  autoFinish: false,
                  active: sharedActive,
                  epochCounter,
                  wheelState: sharedWheel,
                });
                break;
              case 'cancelAll':
                session.cancelAll('window-blur');
                break;
              case 'updateMetrics':
                session.updateMetrics({
                  visualScale: step.visualScale,
                  reducedMotion: step.reducedMotion,
                });
                break;
              case 'updateOptions':
                session.updateOptions({ gestures: buildTree(step.axis) });
                break;
              case 'reentrant_next':
                pendingReentrant = step.action;
                break;
            }
          }

          if (!session.isDisposed) {
            runCoreTrace(session, clock, [], {
              autoFinish: true,
              settleMs: 400,
              active: sharedActive,
              epochCounter,
              wheelState: sharedWheel,
            });
            oracle.assertAll({ checkQuiescence: true, session });
          } else {
            oracle.assertAll({ checkQuiescence: false });
          }
        } finally {
          session.dispose();
        }
        expect(session.isDisposed).toBe(true);
      }),
      fuzzOptions(80, { seedOffset: 24 }),
    );
  });

  it('fuzzes long uninterrupted 2F->1F->2F multi-phase sessions (pinch, rotate, 1F pan, finger-walking) with strict per-phase liveness', () => {
    // 1. Site-style canvas tree: race(exclusive(dbl, sgl), quickScale, simultaneous(pan, swipe, pinch, rotate), hold)
    fc.assert(
      fc.property(arbLongMultiTouchSessionIntent({ minPhases: 2, maxPhases: 4 }), (intent) => {
        const clock = createManualClock(0);
        const gestures = race(
          exclusive(tap({ id: 'dbl', taps: 2 }), tap({ id: 'single', taps: 1 })),
          quickScale({ id: 'qs' }),
          simultaneous(
            pan({ id: 'pan', axis: 'both', slopPx: 8 }),
            swipe({ id: 'swipe', mode: 'fling' }),
            pinch({ id: 'pinch', scaleSlop: 0.05, slopPx: 6 }),
            rotate({ id: 'rotate', minAngleDeg: 5, arcSlopPx: 8 }),
          ),
          hold({ id: 'hold', delayMs: 260 }),
        );
        const oracle = new GestureOracle(gestures);
        const session = new GestureSession({ clock, metrics: { width: 320, height: 320 }, gestures, onEmit: oracle.onEmit });

        try {
          runCoreTrace(session, clock, intent.actions, { autoFinish: true, settleMs: 400 });
          oracle.assertAll({ checkQuiescence: true, session });

          expect(oracle.ofKind('pan', 'began')).toHaveLength(1);
          expect(oracle.ofKind('pan', 'ended')).toHaveLength(1);
          expect(oracle.ofKind('pinch', 'began')).toHaveLength(intent.expectedPinches);
          expect(oracle.ofKind('pinch', 'ended')).toHaveLength(intent.expectedPinches);
          expect(oracle.ofKind('rotate', 'began')).toHaveLength(intent.expectedRotates);
          expect(oracle.ofKind('rotate', 'ended')).toHaveLength(intent.expectedRotates);
          expect(oracle.ofKind('tap', 'ended')).toHaveLength(0);
          expect(oracle.ofKind('hold', 'began')).toHaveLength(0);
          expect(oracle.ofKind('quick-scale', 'began')).toHaveLength(0);
        } finally {
          session.dispose();
        }
      }),
      fuzzOptions(80, { seedOffset: 25 }),
    );

    // 2. Competing 2F race(pinch, rotate): rotating in phase 1 cancels pinch, dropping to 1F ends rotate, re-landing 2F lets pinch win!
    fc.assert(
      fc.property(
        arbLongMultiTouchSessionIntent({ minPhases: 2, maxPhases: 4 }).filter(
          (i) => !i.phases.includes('both'),
        ),
        (intent) => {
          const clock = createManualClock(0);
          const gestures = race(
            pinch({ id: 'pinch', scaleSlop: 0.05, slopPx: 6 }),
            rotate({ id: 'rotate', minAngleDeg: 5, arcSlopPx: 8 }),
          );
          const oracle = new GestureOracle(gestures);
          const session = new GestureSession({ clock, metrics: { width: 320, height: 320 }, gestures, onEmit: oracle.onEmit });

          try {
            runCoreTrace(session, clock, intent.actions, { autoFinish: true, settleMs: 120 });
            oracle.assertAll({ checkQuiescence: true, session });
            expect(oracle.ofKind('pinch', 'began')).toHaveLength(intent.expectedPinches);
            expect(oracle.ofKind('pinch', 'ended')).toHaveLength(intent.expectedPinches);
            expect(oracle.ofKind('rotate', 'began')).toHaveLength(intent.expectedRotates);
            expect(oracle.ofKind('rotate', 'ended')).toHaveLength(intent.expectedRotates);
          } finally {
            session.dispose();
          }
        },
      ),
      fuzzOptions(50, { seedOffset: 26 }),
    );
  });

  it('fuzzes long multi-stroke sessions reusing a single GestureSession across 5–8 mixed gestures with per-stroke liveness', () => {
    type Stroke =
      | { readonly kind: 'tap'; readonly taps: number; readonly actions: readonly Parameters<typeof runCoreTrace>[2][number][] }
      | { readonly kind: 'hold'; readonly outcome: 'ended' | 'highlight_cancelled'; readonly actions: readonly Parameters<typeof runCoreTrace>[2][number][] }
      | { readonly kind: 'pan'; readonly actions: readonly Parameters<typeof runCoreTrace>[2][number][] }
      | { readonly kind: 'multi'; readonly expectedPinches: number; readonly expectedRotates: number; readonly actions: readonly Parameters<typeof runCoreTrace>[2][number][] };

    const arbStroke: fc.Arbitrary<Stroke> = fc.oneof(
      arbTapIntent({ pointerTypes: ['touch'], maxPointers: 1, maxTaps: 2, maxDurationMs: 240, maxIntervalMs: 260 })
        .filter((i) => i.positive)
        .map((i) => ({ kind: 'tap' as const, taps: i.taps, actions: i.actions })),
      arbHoldIntent({ pointerTypes: ['touch'], delayMs: 240, highlightDelayMs: 70, allowBlur: false, includeHighlightAborts: true })
        .filter((i) => i.outcome === 'ended' || i.outcome === 'highlight_cancelled')
        .map((i) => ({ kind: 'hold' as const, outcome: i.outcome as 'ended' | 'highlight_cancelled', actions: i.actions })),
      arbPanIntent({ pointerTypes: ['touch'], axes: ['both'], slopPx: 10 })
        .filter((i) => i.positive)
        .map((i) => ({ kind: 'pan' as const, actions: i.actions })),
      arbLongMultiTouchSessionIntent({ minPhases: 2, maxPhases: 3 }).map((i) => ({
        kind: 'multi' as const,
        expectedPinches: i.expectedPinches,
        expectedRotates: i.expectedRotates,
        actions: i.actions,
      })),
    );

    fc.assert(
      fc.property(fc.array(arbStroke, { minLength: 5, maxLength: 8 }), (strokes) => {
        const clock = createManualClock(0);
        let holdHighlights = 0;
        let holdCancels = 0;
        const gestures = race(
          exclusive(
            tap({ id: 'dbl', taps: 2, maxDurationMs: 240, maxIntervalMs: 260, slopPx: 10 }),
            tap({ id: 'sgl', taps: 1, maxDurationMs: 240, maxIntervalMs: 260, slopPx: 10 }),
          ),
          simultaneous(
            pan({ id: 'pan', axis: 'both', slopPx: 10 }),
            pinch({ id: 'pinch', scaleSlop: 0.05, slopPx: 6 }),
            rotate({ id: 'rotate', minAngleDeg: 5, arcSlopPx: 8 }),
          ),
          hold({
            id: 'hold',
            highlightDelayMs: 70,
            delayMs: 240,
            slopPx: 10,
            onHighlight: () => {
              holdHighlights++;
            },
            onCancel: () => {
              holdCancels++;
            },
          }),
        );
        const oracle = new GestureOracle(gestures);
        const session = new GestureSession({ clock, metrics: { width: 320, height: 320 }, gestures, onEmit: oracle.onEmit });
        const epochCounter = { value: 0 };

        try {
          let cursor = 0;
          for (const stroke of strokes) {
            const prevHl = holdHighlights;
            const prevCancel = holdCancels;
            runCoreTrace(session, clock, stroke.actions, {
              timeOffsetMs: clock.now() + 420,
              autoFinish: true,
              settleMs: 320,
              epochCounter,
            });
            const slice = oracle.records.slice(cursor);
            cursor = oracle.records.length;
            const count = (k: string, s: string) => slice.filter((r) => r.event.kind === k && r.event.state === s).length;

            if (stroke.kind === 'tap') {
              expect(count('tap', 'ended')).toBe(1);
            } else if (stroke.kind === 'hold') {
              expect(holdHighlights - prevHl).toBe(1);
              if (stroke.outcome === 'ended') {
                expect(count('hold', 'began')).toBe(1);
                expect(count('hold', 'ended')).toBe(1);
              } else {
                expect(count('hold', 'began')).toBe(0);
                expect(holdCancels - prevCancel).toBe(1);
              }
            } else if (stroke.kind === 'pan') {
              expect(count('pan', 'began')).toBe(1);
              expect(count('pan', 'ended')).toBe(1);
            } else {
              expect(count('pan', 'began')).toBe(1);
              expect(count('pan', 'ended')).toBe(1);
              expect(count('pinch', 'began')).toBe(stroke.expectedPinches);
              expect(count('pinch', 'ended')).toBe(stroke.expectedPinches);
              expect(count('rotate', 'began')).toBe(stroke.expectedRotates);
              expect(count('rotate', 'ended')).toBe(stroke.expectedRotates);
            }
          }
          oracle.assertAll({ checkQuiescence: true, session });
        } finally {
          session.dispose();
        }
      }),
      fuzzOptions(50, { seedOffset: 27 }),
    );
  });

  it('fuzzes real-life unified transform() sessions with Sticky-Finger focal pinning, centered zero-drift, and external getState() resets', () => {
    fc.assert(
      fc.property(arbTransformSessionIntent({ minStrokes: 2, maxStrokes: 4 }), (intent) => {
        const clock = createManualClock(0);
        const liveState = { x: 0, y: 0, scale: 1, rotationRad: 0 };
        const origin =
          intent.originMode === 'top-left'
            ? ('top-left' as const)
            : intent.originMode === 'custom'
              ? { x: intent.originX, y: intent.originY }
              : ('center' as const);

        const gestures = transform({
          id: 'xform',
          origin,
          minScale: 0.1,
          maxScale: 20,
          getState: () => liveState,
          onChange: (p: TransformPayload) => {
            liveState.x = p.x;
            liveState.y = p.y;
            liveState.scale = p.scale;
            liveState.rotationRad = p.rotationRad;
          },
        });

        const oracle = new GestureOracle(gestures);
        const session = new GestureSession({
          clock,
          metrics: { width: intent.width, height: intent.height },
          gestures,
          onEmit: oracle.onEmit,
        });
        const epochCounter = { value: 0 };

        try {
          for (const stroke of intent.strokes) {
            if (stroke.resetBefore) {
              liveState.x = 0;
              liveState.y = 0;
              liveState.scale = 1;
              liveState.rotationRad = 0;
            }
            const before = { ...liveState };
            const ox = intent.originX;
            const oy = intent.originY;

            // Local element coordinates under initial focal point before stroke
            const dx0 = stroke.startFocalX - (ox + before.x);
            const dy0 = stroke.startFocalY - (oy + before.y);
            const c0 = Math.cos(-before.rotationRad);
            const s0 = Math.sin(-before.rotationRad);
            const localU = (dx0 * c0 - dy0 * s0) / before.scale;
            const localV = (dx0 * s0 + dy0 * c0) / before.scale;

            runCoreTrace(session, clock, stroke.actions, {
              timeOffsetMs: clock.now() + 250,
              autoFinish: true,
              settleMs: 140,
              epochCounter,
            });

            // Sticky-Finger Invariant: sub-slop 1F touch jitter leaves camera untouched; activated strokes pin (localU, localV) under final focal point!
            const subSlopPan =
              stroke.kind === 'pan1f' &&
              Math.hypot(stroke.endFocalX - stroke.startFocalX, stroke.endFocalY - stroke.startFocalY) < 10;
            const targetFX = subSlopPan ? stroke.startFocalX : stroke.endFocalX;
            const targetFY = subSlopPan ? stroke.startFocalY : stroke.endFocalY;
            const c1 = Math.cos(liveState.rotationRad);
            const s1 = Math.sin(liveState.rotationRad);
            const pinnedX = ox + liveState.x + (localU * c1 - localV * s1) * liveState.scale;
            const pinnedY = oy + liveState.y + (localU * s1 + localV * c1) * liveState.scale;
            expect(Math.abs(pinnedX - targetFX)).toBeLessThan(1e-3);
            expect(Math.abs(pinnedY - targetFY)).toBeLessThan(1e-3);

            // Centered pinch/rotate from rest MUST produce zero translation drift
            if (stroke.kind === 'centered_pinch_rotate') {
              expect(Math.abs(liveState.x)).toBeLessThan(1e-3);
              expect(Math.abs(liveState.y)).toBeLessThan(1e-3);
              expect(Math.abs(liveState.scale - stroke.expectedScaleRatio)).toBeLessThan(1e-3);
            }
          }
          oracle.assertAll({ checkQuiescence: true, session });
        } finally {
          session.dispose();
        }
      }),
      fuzzOptions(80, { seedOffset: 28 }),
    );
  });

  it('fuzzes real-life edge() drawer swipes across physical/RTL sides, safe-area insets, aborts, and INV-8 continuity', () => {
    fc.assert(
      fc.property(arbEdgeIntent(), (intent) => {
        const clock = createManualClock(0);
        const gestures = edge({ edge: intent.edge, edgeWidthPx: 28, slopPx: 8 });
        const oracle = new GestureOracle(gestures);
        const session = new GestureSession({
          clock,
          metrics: {
            width: intent.width,
            height: intent.height,
            direction: intent.direction,
            safeInsets: {
              top: intent.safeInset,
              right: intent.safeInset,
              bottom: intent.safeInset,
              left: intent.safeInset,
            },
          },
          gestures,
          onEmit: oracle.onEmit,
        });

        try {
          runCoreTrace(session, clock, intent.actions, { autoFinish: true, settleMs: 80 });
          oracle.assertAll({ checkQuiescence: true, session });

          const starts = oracle.ofKind('edge', 'began');
          const ends = oracle.ofKind('edge', 'ended');
          const cancels = oracle.ofKind('edge', 'cancelled');

          if (intent.positive) {
            expect(starts).toHaveLength(1);
            expect(ends).toHaveLength(1);
            const endPayload = ends[0]?.event.payload as EdgePayload;
            expect(endPayload.progress).toBeGreaterThan(0);
            expect(endPayload.progress).toBeLessThanOrEqual(1);
          } else if (intent.reason === 'two_finger_abort') {
            expect(ends).toHaveLength(0);
            if (starts.length > 0) expect(cancels).toHaveLength(1);
          } else {
            expect(starts).toHaveLength(0);
            expect(ends).toHaveLength(0);
          }
        } finally {
          session.dispose();
        }
      }),
      fuzzOptions(80, { seedOffset: 29 }),
    );
  });

  it('fuzzes real-life withPhysics() & createMotion() overscroll, mid-rebound catch continuity, bounds settlement, and transform() sync', () => {
    fc.assert(
      fc.property(arbPhysicsMotionIntent(), (intent) => {
        let nowMs = 0;
        let nextFrameId = 1;
        const frames = new Map<number, (now: number) => void>();
        const ticker: MotionTicker = {
          now: () => nowMs,
          requestFrame: (cb) => {
            const id = nextFrameId++;
            frames.set(id, cb);
            return id;
          },
          cancelFrame: (id) => {
            frames.delete(id);
          },
        };
        const stepFrame = (dt = 16) => {
          nowMs += dt;
          const batch = [...frames.entries()];
          frames.clear();
          for (const [, cb] of batch) cb(nowMs);
        };

        const history: MotionState[] = [];
        const validSnaps = intent.snapStops
          ? intent.snapStops.map((s) => Math.max(-intent.boundX, Math.min(intent.boundX, s)))
          : undefined;
        const motion = createMotion({
          bounds: { x: [-intent.boundX, intent.boundX] },
          rubberBand: intent.rubberDim,
          ...(validSnaps ? { snap: { x: validSnaps } } : {}),
          ticker,
          onUpdate: (s) => history.push(s),
        });

        try {
          // 1. Pull past upper bound into overscroll
          motion.grab();
          motion.move({ deltaX: intent.boundX + intent.overPullPx });
          expect(motion.state.x).toBeGreaterThan(intent.boundX);
          expect(motion.state.x).toBeLessThan(intent.boundX + intent.rubberDim);

          // 2. Release so spring starts rebounding, advance a few frames while still overscrolled, then RE-GRAB!
          motion.release({ vx: 0 });
          for (let i = 0; i < intent.reboundAdvanceFrames; i++) stepFrame(16);
          const beforeCatchX = motion.state.x;

          motion.grab();
          motion.move({ deltaX: intent.catchStepPx });
          const afterCatchX = motion.state.x;

          // Real-life continuity invariant: catching mid-rebound & pushing +catchStepPx MUST move forward (never teleport backward!)
          expect(afterCatchX).toBeGreaterThanOrEqual(beforeCatchX - 1e-6);
          expect(afterCatchX - beforeCatchX).toBeLessThanOrEqual(intent.catchStepPx + 1e-6);

          // 3. Fling and settle completely -> must land strictly inside bounds (or on a snap stop) with phase='idle'
          motion.fling({ vx: intent.flingVelocity });
          for (let i = 0; i < 400 && frames.size > 0; i++) stepFrame(16);

          expect(motion.state.phase).toBe('idle');
          expect(motion.state.x).toBeGreaterThanOrEqual(-intent.boundX - 1e-4);
          expect(motion.state.x).toBeLessThanOrEqual(intent.boundX + 1e-4);
          expect(Math.abs(motion.state.vx)).toBeLessThan(1e-4);
          if (validSnaps) {
            expect(validSnaps.some((stop) => Math.abs(motion.state.x - stop) < 1e-3)).toBe(true);
          }

          // 4. withPhysics(transform(), motion2) stays synced after imperative motion2.animateTo(origin) reset
          const clock = createManualClock(0);
          const tMotion = createMotion({ bounds: { x: [-200, 200], scale: [0.5, 4] }, ticker });
          const tSession = new GestureSession({
            clock,
            metrics: { width: 600, height: 400 },
            gestures: withPhysics(transform({ minScale: 0.5, maxScale: 4 }), tMotion),
          });
          try {
            // Drag +80px, then imperative reset to (0, 0, 1, 0), then centered 2x pinch -> x MUST stay 0!
            runCoreTrace(tSession, clock, [
              { kind: 'down', id: 1, x: 300, y: 200, pointerType: 'touch' },
              { kind: 'wait', ms: 16 },
              { kind: 'move', id: 1, x: 380, y: 200, pointerType: 'touch' },
              { kind: 'wait', ms: 80 },
              { kind: 'up', id: 1, x: 380, y: 200, pointerType: 'touch' },
            ], { autoFinish: true, settleMs: 60 });
            tMotion.jumpTo({ x: 0, y: 0, scale: 1, rotationRad: 0 });
            runCoreTrace(tSession, clock, [
              { kind: 'down', id: 2, x: 250, y: 200, pointerType: 'touch' },
              { kind: 'down', id: 3, x: 350, y: 200, pointerType: 'touch' },
              { kind: 'wait', ms: 16 },
              { kind: 'move', id: 2, x: 200, y: 200, pointerType: 'touch' },
              { kind: 'move', id: 3, x: 400, y: 200, pointerType: 'touch' },
              { kind: 'wait', ms: 16 },
              { kind: 'up', id: 3, pointerType: 'touch' },
              { kind: 'up', id: 2, pointerType: 'touch' },
            ], { timeOffsetMs: clock.now() + 200, autoFinish: true, settleMs: 60 });
            expect(Math.abs(tMotion.state.x)).toBeLessThan(1e-3);
            expect(Math.abs(tMotion.state.y)).toBeLessThan(1e-3);
            expect(Math.abs(tMotion.state.scale - 2)).toBeLessThan(1e-2);
          } finally {
            tSession.dispose();
            tMotion.dispose();
          }
        } finally {
          motion.dispose();
        }
      }),
      fuzzOptions(80, { seedOffset: 30 }),
    );
  });

  it('fuzzes pan({ axis: "lock", breakoutDistancePx }) rail-lock & breakout continuity and mouse buttons / allowCtrlPrimary routing', () => {
    // 1. Real-life diagonal/curved drags on axis: 'lock' with breakoutDistancePx
    fc.assert(
      fc.property(
        fc.constantFrom<'x' | 'y'>('x', 'y'),
        fc.integer({ min: 15, max: 40 }), // breakoutDistancePx
        fc.integer({ min: 30, max: 90 }), // primary leg distance
        fc.integer({ min: 0, max: 80 }), // orthogonal veer distance
        fc.constantFrom(-1, 1),
        fc.constantFrom(-1, 1),
        (firstAxis, breakoutPx, primaryDist, orthoDist, dirPrimary, dirOrtho) => {
          const clock = createManualClock(0);
          const rec = pan({ id: 'lock-pan', axis: 'lock', slopPx: 8, breakoutDistancePx: breakoutPx });
          const oracle = new GestureOracle(rec);
          const session = new GestureSession({ clock, gestures: rec, onEmit: oracle.onEmit });

          try {
            const x0 = 160;
            const y0 = 160;
            const actions: TraceAction[] = [{ kind: 'down', id: 1, x: x0, y: y0, pointerType: 'touch' }];
            let cx = x0;
            let cy = y0;
            // Leg 1: move cleanly along firstAxis to establish rail lock
            for (let i = 1; i <= 4; i++) {
              actions.push({ kind: 'wait', ms: 16 });
              cx = x0 + (firstAxis === 'x' ? dirPrimary * (primaryDist * i) / 4 : 0);
              cy = y0 + (firstAxis === 'y' ? dirPrimary * (primaryDist * i) / 4 : 0);
              actions.push({ kind: 'move', id: 1, x: cx, y: cy, pointerType: 'touch' });
            }
            // Leg 2: veer purely orthogonally by orthoDist (either staying locked or breaking out past breakoutPx & 45° cone)
            const leg2StartX = cx;
            const leg2StartY = cy;
            for (let i = 1; i <= 5; i++) {
              actions.push({ kind: 'wait', ms: 16 });
              cx = leg2StartX + (firstAxis === 'y' ? dirOrtho * (orthoDist * i) / 5 : 0);
              cy = leg2StartY + (firstAxis === 'x' ? dirOrtho * (orthoDist * i) / 5 : 0);
              actions.push({ kind: 'move', id: 1, x: cx, y: cy, pointerType: 'touch' });
            }
            actions.push({ kind: 'wait', ms: 40 });
            actions.push({ kind: 'up', id: 1, x: cx, y: cy, pointerType: 'touch' });

            runCoreTrace(session, clock, actions, { autoFinish: true, settleMs: 60 });
            oracle.assertAll({ checkQuiescence: true, session });

            const ended = oracle.ofKind('pan', 'ended');
            expect(ended).toHaveLength(1);
            const payload = ended[0]?.event.payload as { totalX: number; totalY: number; lockedAxis?: string };
            // While below breakout threshold, orthogonal total MUST stay strictly 0!
            if (orthoDist < breakoutPx - 1) {
              if (firstAxis === 'x') expect(Math.abs(payload.totalY)).toBeLessThan(1e-6);
              else expect(Math.abs(payload.totalX)).toBeLessThan(1e-6);
            } else if (orthoDist > Math.max(breakoutPx, primaryDist) + 10) {
              // Past both breakoutDistancePx and the 45° sticky-rail cone, orthogonal motion MUST break free smoothly!
              if (firstAxis === 'x') expect(Math.abs(payload.totalY)).toBeGreaterThan(5);
              else expect(Math.abs(payload.totalX)).toBeGreaterThan(5);
            }
          } finally {
            session.dispose();
          }
        },
      ),
      fuzzOptions(100, { seedOffset: 31 }),
    );

    // 2. Desktop mouse button routing (left / middle / right + macOS Ctrl+Left)
    fc.assert(
      fc.property(
        fc.constantFrom<readonly number[]>([0], [1], [2], [0, 2]),
        fc.constantFrom<0 | 1 | 2>(0, 1, 2),
        fc.boolean(), // allowCtrlPrimary
        fc.boolean(), // ctrlHeld
        (allowedButtons, pressedButton, allowCtrlPrimary, ctrlHeld) => {
          const clock = createManualClock(0);
          const rec = pan({ id: 'mouse-pan', axis: 'both', slopPx: 8, buttons: allowedButtons, allowCtrlPrimary });
          const oracle = new GestureOracle(rec);
          const session = new GestureSession({ clock, gestures: rec, onEmit: oracle.onEmit });

          try {
            const buttonsMask = pressedButton === 0 ? 1 : pressedButton === 1 ? 4 : 2;
            const mods = ctrlHeld ? 2 : 0; // MOD_CTRL = 2
            const mk = (x: number, y: number, ts: number, active: boolean) => ({
              epoch: asContactEpoch(1),
              pointerId: 1,
              deviceKind: 'mouse' as const,
              isPrimary: true,
              x,
              y,
              width: 1,
              height: 1,
              pressure: active ? 0.5 : 0,
              hasPressure: false,
              altitudeAngle: Math.PI / 2,
              azimuthAngle: 0,
              tiltX: 0,
              tiltY: 0,
              twist: 0,
              tangentialPressure: 0,
              button: pressedButton,
              buttons: active ? buttonsMask : 0,
              isEraser: false,
              timeStamp: ts,
              isTrusted: true,
            });
            const d0 = mk(100, 100, 10, true);
            session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 10, active: [d0], changed: [d0], coalesced: [d0], predicted: [], isTrusted: true, modifiers: mods });
            const d1 = mk(160, 110, 26, true);
            session.dispatch({ kind: 'direct', phase: 'move', timeStamp: 26, active: [d1], changed: [d1], coalesced: [d1], predicted: [], isTrusted: true, modifiers: mods });
            const d2 = mk(160, 110, 42, false);
            session.dispatch({ kind: 'direct', phase: 'up', timeStamp: 42, active: [], changed: [d2], coalesced: [d2], predicted: [], isTrusted: true, modifiers: mods });

            oracle.assertAll({ checkQuiescence: true, session });
            const shouldRecognize =
              allowedButtons.includes(pressedButton) && !(pressedButton === 0 && ctrlHeld && !allowCtrlPrimary);
            expect(oracle.ofKind('pan', 'began')).toHaveLength(shouldRecognize ? 1 : 0);
          } finally {
            session.dispose();
          }
        },
      ),
      fuzzOptions(80, { seedOffset: 32 }),
    );
  });
});
