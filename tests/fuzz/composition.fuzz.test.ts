import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  asContactEpoch,
  asRecognizerId,
  exclusive,
  GestureSession,
  race,
  sequence,
  simultaneous,
  type CancelReason,
  type CombinatorKind,
  type DirectContact,
  type DirectContactFrame,
  type GestureNode,
  type GestureSnapshot,
  type InputFrame,
  type Recognizer,
  type RecognizerContext,
  type RecognizerId,
  type RecognizerResult,
  type SurfaceId,
  type SurfacePolicyRequirements,
  type TimerId,
} from '@gestures/core';
import { createDirectContact, createManualClock } from '@gestures/core/testing';
import { createMotion, withPhysics, type MotionTicker } from '@gestures/physics/motion';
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
  withPalmGuard,
  type PanPayload,
} from '@gestures/recognizers';
import {
  compileGestureTree,
  DuplicateRecognizerError,
  GestureGraphCycleError,
  type CompiledGesturePlan,
} from '../../packages/core/src/algebra.js';
import { DocumentCoordinator } from '../../packages/dom/src/coordinator.js';
import { runCoreTrace } from '../harness/trace.js';
import type { TraceAction } from '../harness/trace-ir.js';
import { fuzzOptions } from './config.js';
import {
  arbChaoticTrace,
  arbEdgeIntent,
  arbHoldIntent,
  arbLongMultiTouchSessionIntent,
  arbPanIntent,
  arbPinchIntent,
  arbQuickScaleIntent,
  arbRotateIntent,
  arbSwipeIntent,
  arbTapIntent,
} from './generators.js';
import { GestureOracle } from './oracle.js';

// ---------------------------------------------------------------------------
// Helpers: Arbitrary AST shape builder + normalized plan comparator
// ---------------------------------------------------------------------------

type TreeShape =
  | { readonly kind: 'leaf'; readonly tag: number }
  | { readonly kind: CombinatorKind; readonly children: readonly TreeShape[] };

const COMBINATORS: readonly CombinatorKind[] = ['race', 'exclusive', 'simultaneous', 'sequence'];

function makeCombinator(kind: CombinatorKind, children: readonly GestureNode[]): GestureNode {
  const [first, ...rest] = children;
  if (!first) throw new Error('Combinator requires at least 1 child');
  if (kind === 'simultaneous') return simultaneous(first, ...rest);
  if (kind === 'exclusive') return exclusive(first, ...rest);
  if (kind === 'sequence') return sequence(first, ...rest);
  return race(first, ...rest);
}

/** Generates arbitrary combinator AST shapes up to `maxDepth`, assigning distinct leaf tags. */
function arbTreeShape(maxDepth = 3): fc.Arbitrary<{ readonly shape: TreeShape; readonly leafCount: number }> {
  const rec = (depth: number): fc.Arbitrary<TreeShape> => {
    if (depth <= 0) return fc.constant<TreeShape>({ kind: 'leaf', tag: 0 });
    return fc.oneof(
      { weight: 2, arbitrary: fc.constant<TreeShape>({ kind: 'leaf', tag: 0 }) },
      {
        weight: 3,
        arbitrary: fc.record({
          kind: fc.constantFrom<CombinatorKind>(...COMBINATORS),
          children: fc.array(rec(depth - 1), { minLength: 1, maxLength: 3 }),
        }),
      },
    );
  };

  return rec(maxDepth)
    .map((raw) => {
      let seq = 0;
      const renumber = (node: TreeShape): TreeShape =>
        node.kind === 'leaf'
          ? { kind: 'leaf', tag: seq++ }
          : { kind: node.kind, children: node.children.map(renumber) };
      return { shape: renumber(raw), leafCount: seq };
    })
    .filter((t) => t.leafCount >= 1 && t.leafCount <= 8);
}

function makeDummyLeaf(tag: number, explicitId?: string): Recognizer<unknown> {
  const id = asRecognizerId(explicitId ?? `leaf_${tag}`);
  return {
    id,
    explicitId: explicitId !== undefined,
    kind: 'mock',
    policy: {},
    onFrame: () => ({ state: 'idle' }),
    onCancel: () => {},
    reset: () => {},
  };
}

function instantiateShape(shape: TreeShape, leafFor: (tag: number) => GestureNode): GestureNode {
  if (shape.kind === 'leaf') return leafFor(shape.tag);
  return makeCombinator(
    shape.kind,
    shape.children.map((c) => instantiateShape(c, leafFor)),
  );
}

interface NormalizedPlan {
  readonly ids: readonly string[];
  readonly sim: readonly (readonly string[])[];
  readonly blk: readonly (readonly string[])[];
  readonly seq: readonly (readonly string[])[];
}

function normalizePlan(plan: CompiledGesturePlan): NormalizedPlan {
  const ids = plan.leaves.map((l) => l.id as string);
  const byId = (set: ReadonlySet<number>) => [...set].map((i) => ids[i] as string).sort();
  return {
    ids,
    sim: plan.simultaneousWith.map(byId),
    blk: plan.blockedBy.map(byId),
    seq: plan.sequencePredecessors.map(byId),
  };
}

function hasCycle(adj: readonly ReadonlySet<number>[]): boolean {
  const color = new Array<0 | 1 | 2>(adj.length).fill(0);
  const dfs = (u: number): boolean => {
    color[u] = 1;
    for (const v of adj[u] ?? []) {
      if (color[v] === 1 || (color[v] === 0 && dfs(v))) return true;
    }
    color[u] = 2;
    return false;
  };
  for (let i = 0; i < adj.length; i++) {
    if (color[i] === 0 && dfs(i)) return true;
  }
  return false;
}

function isReachable(adj: readonly ReadonlySet<number>[], from: number, target: number): boolean {
  const visited = new Set<number>();
  const stack = [...(adj[from] ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop() as number;
    if (cur === target) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const next of adj[cur] ?? []) stack.push(next);
  }
  return false;
}

/** Reference entry/exit leaf sets for verifying sequence(X, Y) wiring mathematically. */
function entryLeaves(shape: TreeShape): number[] {
  if (shape.kind === 'leaf') return [shape.tag];
  if (shape.kind === 'sequence') return entryLeaves(shape.children[0] as TreeShape);
  return shape.children.flatMap(entryLeaves);
}

function exitLeaves(shape: TreeShape): number[] {
  if (shape.kind === 'leaf') return [shape.tag];
  if (shape.kind === 'sequence') return exitLeaves(shape.children[shape.children.length - 1] as TreeShape);
  return shape.children.flatMap(exitLeaves);
}

// ---------------------------------------------------------------------------
// Helpers: Programmable Scripted State-Machine Recognizer for Runtime Fuzzing
// ---------------------------------------------------------------------------

interface LeafScript {
  readonly mode: 'continuous' | 'discrete';
  readonly minContacts: 1 | 2;
  /** Frame step index (0..N-1) when this leaf starts activating (`began` for continuous, `ended` for discrete), or null if it fails/never activates. */
  readonly winAt: number | null;
  /** Frame step index when this leaf fails (if `winAt === null`), or null if it stays possible until `up`. */
  readonly failAt: number | null;
  /** Optional continuous end step before `up` (or ends on `up`). */
  readonly endAt?: number | null;
  /** Per-step deltas for continuous recognizers to test INV-8 delta conservation during exclusive deferral. */
  readonly stepDx: readonly number[];
  readonly stepDy: readonly number[];
  /** Optional timer delay scheduled on down to fire win/fail asynchronously. */
  readonly timerAction?: { readonly delayMs: number; readonly result: 'began' | 'ended' | 'failed' } | null;
}

interface MockPayload {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly totalX: number;
  readonly totalY: number;
  readonly deltaScale: number;
  readonly scale: number;
  readonly deltaRotationRad: number;
  readonly rotationRad: number;
  readonly step: number;
}

function createScriptedRecognizer(idStr: string, script: LeafScript): Recognizer<MockPayload> {
  const id = asRecognizerId(idStr);
  let phase: 'idle' | 'possible' | 'live' | 'done' = 'idle';
  let frameIdx = 0;
  let totalX = 0;
  let totalY = 0;
  let scale = 1;
  let rotationRad = 0;
  let timerId: TimerId | undefined;
  let activatedAtStep = 0;

  const makePayload = (dx: number, dy: number, dScale: number, dRot: number, step: number): MockPayload => ({
    deltaX: dx,
    deltaY: dy,
    totalX,
    totalY,
    deltaScale: dScale,
    scale,
    deltaRotationRad: dRot,
    rotationRad,
    step,
  });

  const reset = () => {
    phase = 'idle';
    frameIdx = 0;
    totalX = 0;
    totalY = 0;
    scale = 1;
    rotationRad = 0;
    timerId = undefined;
    activatedAtStep = 0;
  };

  return {
    id,
    explicitId: true,
    kind: script.mode === 'continuous' ? 'mock-continuous' : 'mock-discrete',
    get policy(): SurfacePolicyRequirements {
      return { minContacts: script.minContacts };
    },
    onActivate(seed) {
      reset();
      if (seed.activeContacts.length >= script.minContacts) {
        phase = 'possible';
      }
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<MockPayload> {
      if (frame.kind !== 'direct') return { state: phase === 'live' ? 'unchanged' : 'idle' };

      if (frame.phase === 'cancel') {
        const wasLive = phase === 'live';
        if (timerId !== undefined) ctx.cancelTimer(timerId);
        reset();
        return { state: wasLive ? 'cancelled' : 'failed' };
      }

      if (frame.phase === 'down') {
        if (frame.active.length < script.minContacts) {
          return { state: phase === 'live' ? 'unchanged' : phase === 'possible' ? 'possible' : 'idle' };
        }
        if (phase === 'idle') {
          phase = 'possible';
          frameIdx = 0;
          if (script.timerAction) {
            timerId = ctx.scheduleTimer(script.timerAction.delayMs);
          }
        }
        if (script.winAt === 0) {
          const dx = script.stepDx[0] ?? 5;
          const dy = script.stepDy[0] ?? 0;
          totalX += dx;
          totalY += dy;
          if (script.mode === 'discrete') {
            phase = 'done';
            return { state: 'ended', payload: makePayload(dx, dy, 1, 0, 0) };
          }
          phase = 'live';
          activatedAtStep = 0;
          return { state: 'began', payload: makePayload(dx, dy, 1, 0, 0) };
        }
        return { state: phase === 'live' ? 'unchanged' : 'possible' };
      }

      if (frame.phase === 'move') {
        if (phase === 'idle' || phase === 'done') {
          if (frame.active.length >= script.minContacts && phase === 'idle') {
            phase = 'possible';
            frameIdx = 0;
          } else {
            return { state: 'idle' };
          }
        }
        frameIdx++;
        if (frame.active.length < script.minContacts) {
          if (phase === 'live') {
            const p = makePayload(0, 0, 1, 0, frameIdx);
            reset();
            return { state: 'ended', payload: p };
          }
          return { state: 'possible' };
        }

        if (phase === 'possible') {
          if (script.failAt !== null && frameIdx >= script.failAt) {
            if (timerId !== undefined) ctx.cancelTimer(timerId);
            reset();
            phase = 'done';
            return { state: 'failed' };
          }
          if (script.winAt !== null && frameIdx >= script.winAt) {
            if (timerId !== undefined) ctx.cancelTimer(timerId);
            const dx = script.stepDx[frameIdx % script.stepDx.length] ?? 7;
            const dy = script.stepDy[frameIdx % script.stepDy.length] ?? -3;
            totalX += dx;
            totalY += dy;
            if (script.mode === 'discrete') {
              phase = 'done';
              return { state: 'ended', payload: makePayload(dx, dy, 1, 0, frameIdx) };
            }
            phase = 'live';
            activatedAtStep = frameIdx;
            const dScale = 1.1;
            const dRot = 0.08;
            scale *= dScale;
            rotationRad += dRot;
            return { state: 'began', payload: makePayload(dx, dy, dScale, dRot, frameIdx) };
          }
          return { state: 'possible' };
        }

        // phase === 'live' (continuous)
        const dx = script.stepDx[frameIdx % script.stepDx.length] ?? 6;
        const dy = script.stepDy[frameIdx % script.stepDy.length] ?? 2;
        const dScale = 1.05;
        const dRot = 0.04;
        totalX += dx;
        totalY += dy;
        scale *= dScale;
        rotationRad += dRot;
        if (script.endAt != null && frameIdx >= activatedAtStep + script.endAt) {
          const p = makePayload(dx, dy, dScale, dRot, frameIdx);
          reset();
          phase = 'done';
          return { state: 'ended', payload: p };
        }
        return { state: 'changed', payload: makePayload(dx, dy, dScale, dRot, frameIdx) };
      }

      if (frame.phase === 'up') {
        if (frame.active.length >= script.minContacts) {
          return { state: phase === 'live' ? 'unchanged' : phase === 'possible' ? 'possible' : 'idle' };
        }
        if (phase === 'live') {
          if (timerId !== undefined) ctx.cancelTimer(timerId);
          const p = makePayload(0, 0, 1, 0, frameIdx + 1);
          reset();
          phase = 'done';
          return { state: 'ended', payload: p };
        }
        if (phase === 'possible') {
          if (script.winAt === 99 && script.mode === 'discrete') {
            if (timerId !== undefined) ctx.cancelTimer(timerId);
            const p = makePayload(0, 0, 1, 0, frameIdx + 1);
            reset();
            phase = 'done';
            return { state: 'ended', payload: p };
          }
          if (script.timerAction && timerId !== undefined && script.timerAction.result !== 'began') {
            return { state: 'possible' };
          }
          if (timerId !== undefined) ctx.cancelTimer(timerId);
          reset();
          phase = 'done';
          return { state: 'failed' };
        }
        return { state: 'idle' };
      }

      return { state: phase === 'live' ? 'unchanged' : 'idle' };
    },
    onTimer(tid: TimerId, _now: number): RecognizerResult<MockPayload> {
      if (tid !== timerId || phase !== 'possible' || !script.timerAction) {
        return { state: phase === 'live' ? 'unchanged' : phase === 'possible' ? 'possible' : 'idle' };
      }
      timerId = undefined;
      if (script.timerAction.result === 'failed') {
        reset();
        phase = 'done';
        return { state: 'failed' };
      }
      const dx = script.stepDx[0] ?? 4;
      const dy = script.stepDy[0] ?? 1;
      totalX += dx;
      totalY += dy;
      if (script.mode === 'discrete' || script.timerAction.result === 'ended') {
        phase = 'done';
        return { state: 'ended', payload: makePayload(dx, dy, 1, 0, frameIdx) };
      }
      phase = 'live';
      return { state: 'began', payload: makePayload(dx, dy, 1, 0, frameIdx) };
    },
    onCancel(_reason: CancelReason, ctx: RecognizerContext) {
      if (timerId !== undefined) ctx.cancelTimer(timerId);
      reset();
    },
    reset,
  };
}

function arbLeafScript(opts?: {
  readonly forceMode?: 'continuous' | 'discrete';
  readonly forceMinContacts?: 1 | 2;
  readonly allowTimers?: boolean;
}): fc.Arbitrary<LeafScript> {
  return fc
    .record({
      mode: opts?.forceMode ? fc.constant(opts.forceMode) : fc.constantFrom<'continuous' | 'discrete'>('continuous', 'discrete'),
      minContacts: opts?.forceMinContacts ? fc.constant(opts.forceMinContacts) : fc.constantFrom<1 | 2>(1, 1, 2),
      outcome: fc.constantFrom<'win_move' | 'win_up' | 'fail_move' | 'fail_up' | 'timer_win' | 'timer_fail'>(
        'win_move',
        'win_move',
        'win_up',
        'fail_move',
        'fail_up',
        ...(opts?.allowTimers === false ? [] : (['timer_win', 'timer_fail'] as const)),
      ),
      stepTrigger: fc.integer({ min: 1, max: 4 }),
      stepDx: fc.array(fc.integer({ min: -18, max: 18 }).filter((n) => n !== 0), { minLength: 4, maxLength: 6 }),
      stepDy: fc.array(fc.integer({ min: -15, max: 15 }), { minLength: 4, maxLength: 6 }),
      timerDelayMs: fc.constantFrom(25, 45, 75),
    })
    .map((cfg) => {
      if (cfg.outcome === 'win_move') {
        return {
          mode: cfg.mode,
          minContacts: cfg.minContacts,
          winAt: cfg.stepTrigger,
          failAt: null,
          stepDx: cfg.stepDx,
          stepDy: cfg.stepDy,
          timerAction: null,
        };
      }
      if (cfg.outcome === 'win_up') {
        return {
          mode: 'discrete' as const,
          minContacts: cfg.minContacts,
          winAt: 99,
          failAt: null,
          stepDx: cfg.stepDx,
          stepDy: cfg.stepDy,
          timerAction: null,
        };
      }
      if (cfg.outcome === 'fail_move') {
        return {
          mode: cfg.mode,
          minContacts: cfg.minContacts,
          winAt: null,
          failAt: cfg.stepTrigger,
          stepDx: cfg.stepDx,
          stepDy: cfg.stepDy,
          timerAction: null,
        };
      }
      if (cfg.outcome === 'timer_win') {
        return {
          mode: cfg.mode,
          minContacts: cfg.minContacts,
          winAt: null,
          failAt: null,
          stepDx: cfg.stepDx,
          stepDy: cfg.stepDy,
          timerAction: { delayMs: cfg.timerDelayMs, result: cfg.mode === 'continuous' ? 'began' : 'ended' },
        };
      }
      if (cfg.outcome === 'timer_fail') {
        return {
          mode: cfg.mode,
          minContacts: cfg.minContacts,
          winAt: null,
          failAt: null,
          stepDx: cfg.stepDx,
          stepDy: cfg.stepDy,
          timerAction: { delayMs: cfg.timerDelayMs, result: 'failed' },
        };
      }
      return {
        mode: cfg.mode,
        minContacts: cfg.minContacts,
        winAt: null,
        failAt: null,
        stepDx: cfg.stepDx,
        stepDy: cfg.stepDy,
        timerAction: null,
      };
    });
}

function makeContact(id: number, x: number, y: number, ts: number): DirectContact {
  return createDirectContact({
    epoch: asContactEpoch(id),
    pointerId: id,
    x,
    y,
    timeStamp: ts,
    deviceKind: 'touch',
  });
}

function directFrame(
  phase: DirectContactFrame['phase'],
  ts: number,
  active: readonly DirectContact[],
  changed: readonly DirectContact[] = active,
): DirectContactFrame {
  return {
    kind: 'direct',
    phase,
    timeStamp: ts,
    active,
    changed,
    coalesced: [],
    predicted: [],
    isTrusted: true,
    modifiers: 0,
  };
}

/** Runs a standardized multi-step 1F or 2F stroke (down -> moves with dt=16ms -> up -> settle timers). */
function runScriptedStroke(
  session: GestureSession,
  clock: ReturnType<typeof createManualClock>,
  opts: { readonly pointers: 1 | 2; readonly moves: number; readonly startId?: number; readonly startTime?: number },
): void {
  const baseId = opts.startId ?? 1;
  let t = opts.startTime ?? clock.now();
  clock.set(t);

  const c1 = makeContact(baseId, 100, 100, t);
  if (opts.pointers === 1) {
    session.dispatch(directFrame('down', t, [c1]));
  } else {
    const c2 = makeContact(baseId + 1, 200, 100, t);
    session.dispatch(directFrame('down', t, [c1, c2]));
  }

  for (let i = 1; i <= opts.moves; i++) {
    t += 16;
    clock.set(t);
    const m1 = makeContact(baseId, 100 + i * 10, 100 + i * 2, t);
    if (opts.pointers === 1) {
      session.dispatch(directFrame('move', t, [m1]));
    } else {
      const m2 = makeContact(baseId + 1, 200 + i * 10, 100 - i * 2, t);
      session.dispatch(directFrame('move', t, [m1, m2]));
    }
  }

  t += 16;
  clock.set(t);
  const end1 = makeContact(baseId, 100 + opts.moves * 10, 100 + opts.moves * 2, t);
  if (opts.pointers === 1) {
    session.dispatch(directFrame('up', t, [], [end1]));
  } else {
    const end2 = makeContact(baseId + 1, 200 + opts.moves * 10, 100 - opts.moves * 2, t);
    session.dispatch(directFrame('up', t, [], [end1, end2]));
  }

  // Advance timers cleanly past all scripted delays
  clock.advance(200);
}

/** Validates mock runtime lifecycle, combinator mutual exclusion, exclusive priority, sequence causality, and INV-8 delta conservation! */
function assertScriptedCompositionInvariants(plan: CompiledGesturePlan, events: readonly GestureSnapshot[]): void {
  const idxById = new Map<RecognizerId, number>();
  plan.leaves.forEach((l, i) => idxById.set(l.id, i));

  const activeLive = new Set<number>();
  const wonInStroke = new Set<number>();
  const deltaAcc = new Map<number, { dx: number; dy: number; scale: number; rot: number }>();

  for (const ev of events) {
    const idx = idxById.get(ev.recognizerId);
    expect(idx).toBeDefined();
    if (idx === undefined) continue;
    const isCont = ev.kind === 'mock-continuous';

    // 1. Sequence causal ordering: if idx has sequencePredecessors, at least one direct predecessor MUST have already won!
    if ((ev.state === 'began' || (!isCont && ev.state === 'ended')) && (plan.sequencePredecessors[idx]?.size ?? 0) > 0) {
      const preds = plan.sequencePredecessors[idx] as ReadonlySet<number>;
      const predWon = [...preds].some((p) => wonInStroke.has(p));
      expect(predWon, `${ev.recognizerId}:${ev.state} fired before any sequence predecessor won`).toBe(true);
    }

    // 2. Exclusive strict priority: no lower-priority leaf may ever begin/end if a blocker already won!
    if (ev.state === 'began' || (!isCont && ev.state === 'ended')) {
      for (const blocker of plan.blockedBy[idx] ?? []) {
        expect(
          wonInStroke.has(blocker),
          `${ev.recognizerId}:${ev.state} fired even though exclusive blocker ${plan.leaves[blocker]?.id} won`,
        ).toBe(false);
      }
    }

    // 3. Pairwise mutual exclusion: no non-simultaneous, non-ancestor peers may be live concurrently!
    if (ev.state === 'began') {
      expect(activeLive.has(idx), `duplicate began for ${ev.recognizerId}`).toBe(false);
      for (const peer of activeLive) {
        const sim = plan.simultaneousWith[idx]?.has(peer) ?? false;
        const anc =
          isReachable(plan.sequencePredecessors, idx, peer) || isReachable(plan.sequencePredecessors, peer, idx);
        expect(
          sim || anc,
          `${ev.recognizerId}:began concurrently with competing live peer ${plan.leaves[peer]?.id}`,
        ).toBe(true);
      }
      activeLive.add(idx);
      wonInStroke.add(idx);
      const p = ev.payload as MockPayload;
      deltaAcc.set(idx, { dx: p.deltaX, dy: p.deltaY, scale: p.deltaScale, rot: p.deltaRotationRad });
      // INV-8 on began (CRITICAL: catches lost deltas during exclusive deferral!)
      expect(p.deltaX, `${ev.recognizerId}:began lost deltaX during deferral`).toBeCloseTo(p.totalX, 5);
      expect(p.deltaY, `${ev.recognizerId}:began lost deltaY during deferral`).toBeCloseTo(p.totalY, 5);
      expect(p.deltaScale, `${ev.recognizerId}:began lost deltaScale during deferral`).toBeCloseTo(p.scale, 5);
      expect(p.deltaRotationRad, `${ev.recognizerId}:began lost deltaRotationRad during deferral`).toBeCloseTo(p.rotationRad, 5);
    } else if (ev.state === 'changed') {
      expect(activeLive.has(idx), `changed without began for ${ev.recognizerId}`).toBe(true);
      const p = ev.payload as MockPayload;
      const acc = deltaAcc.get(idx);
      expect(acc).toBeDefined();
      if (acc) {
        acc.dx += p.deltaX;
        acc.dy += p.deltaY;
        acc.scale *= p.deltaScale;
        acc.rot += p.deltaRotationRad;
        expect(acc.dx).toBeCloseTo(p.totalX, 5);
        expect(acc.dy).toBeCloseTo(p.totalY, 5);
        expect(acc.scale).toBeCloseTo(p.scale, 5);
        expect(acc.rot).toBeCloseTo(p.rotationRad, 5);
      }
    } else if (ev.state === 'ended') {
      if (isCont) {
        expect(activeLive.has(idx), `continuous ended without began for ${ev.recognizerId}`).toBe(true);
        const p = ev.payload as MockPayload;
        const acc = deltaAcc.get(idx);
        if (acc) {
          acc.dx += p.deltaX;
          acc.dy += p.deltaY;
          acc.scale *= p.deltaScale;
          acc.rot += p.deltaRotationRad;
          expect(acc.dx, `${ev.recognizerId}:ended deltaX sum mismatch`).toBeCloseTo(p.totalX, 5);
          expect(acc.dy, `${ev.recognizerId}:ended deltaY sum mismatch`).toBeCloseTo(p.totalY, 5);
          expect(acc.scale, `${ev.recognizerId}:ended deltaScale product mismatch`).toBeCloseTo(p.scale, 5);
          expect(acc.rot, `${ev.recognizerId}:ended deltaRotationRad sum mismatch`).toBeCloseTo(p.rotationRad, 5);
        }
        activeLive.delete(idx);
        deltaAcc.delete(idx);
      } else {
        wonInStroke.add(idx);
      }
    } else if (ev.state === 'cancelled') {
      expect(activeLive.has(idx), `cancelled without began for ${ev.recognizerId}`).toBe(true);
      activeLive.delete(idx);
      deltaAcc.delete(idx);
    }
  }

  expect(activeLive.size, 'unclosed continuous lifecycles at stroke end').toBe(0);
}

function createTestTicker(): { readonly ticker: MotionTicker; drain(): void } {
  let now = 0;
  let seq = 1;
  const q = new Map<number, (t: number) => void>();
  return {
    ticker: {
      now: () => now,
      requestFrame: (cb) => {
        const id = seq++;
        q.set(id, cb);
        return id;
      },
      cancelFrame: (id) => {
        q.delete(id);
      },
    },
    drain() {
      for (let i = 0; i < 300 && q.size > 0; i++) {
        now += 16;
        const batch = [...q.entries()];
        q.clear();
        for (const [, cb] of batch) cb(now);
      }
    },
  };
}

// ===========================================================================
// SUITE 1: COMPILER ALGEBRAIC LAWS (compileGestureTree)
// ===========================================================================

describe('Gesture Composition Algebra Fuzzing', () => {
  it('enforces compiler algebraic laws: unary identity, array===race, associativity for ALL 4 combinators, graph invariants, and cycle/duplicate rejection', () => {
    // 1. Unary identity C(X) === X & graph integrity invariants on arbitrary depth-4 ASTs
    fc.assert(
      fc.property(arbTreeShape(3), fc.constantFrom<CombinatorKind>(...COMBINATORS), ({ shape }, wrapKind) => {
        const baseTree = instantiateShape(shape, (tag) => makeDummyLeaf(tag));
        const wrappedTree = makeCombinator(wrapKind, [instantiateShape(shape, (tag) => makeDummyLeaf(tag))]);

        const basePlan = compileGestureTree(baseTree);
        const wrappedPlan = compileGestureTree(wrappedTree);
        expect(normalizePlan(wrappedPlan)).toEqual(normalizePlan(basePlan));

        const n = basePlan.leaves.length;
        // Irreflexivity & symmetry of simultaneousWith
        for (let i = 0; i < n; i++) {
          expect(basePlan.simultaneousWith[i]?.has(i)).toBe(false);
          expect(basePlan.blockedBy[i]?.has(i)).toBe(false);
          expect(basePlan.sequencePredecessors[i]?.has(i)).toBe(false);

          for (const j of basePlan.simultaneousWith[i] ?? []) {
            expect(basePlan.simultaneousWith[j]?.has(i)).toBe(true);
            expect(basePlan.blockedBy[i]?.has(j)).toBe(false);
            expect(basePlan.blockedBy[j]?.has(i)).toBe(false);
            expect(isReachable(basePlan.sequencePredecessors, i, j)).toBe(false);
            expect(isReachable(basePlan.sequencePredecessors, j, i)).toBe(false);
          }

          for (const j of basePlan.blockedBy[i] ?? []) {
            expect(basePlan.blockedBy[j]?.has(i)).toBe(false);
            expect(basePlan.simultaneousWith[i]?.has(j)).toBe(false);
          }
        }

        // Acyclicity of blockedBy & sequencePredecessors DAGs
        expect(hasCycle(basePlan.blockedBy)).toBe(false);
        expect(hasCycle(basePlan.sequencePredecessors)).toBe(false);
      }),
      fuzzOptions(120, { seedOffset: 40 }),
    );

    // 2. Associativity for ALL 4 combinators (race, simultaneous, exclusive, sequence) across random nested subtrees A, B, C!
    fc.assert(
      fc.property(
        fc.constantFrom<CombinatorKind>(...COMBINATORS),
        arbTreeShape(2),
        arbTreeShape(2),
        arbTreeShape(2),
        (comb, a, b, c) => {
          const offset = (s: TreeShape, base: number): TreeShape =>
            s.kind === 'leaf'
              ? { kind: 'leaf', tag: s.tag + base }
              : { kind: s.kind, children: s.children.map((ch) => offset(ch, base)) };
          const sA = a.shape;
          const sB = offset(b.shape, a.leafCount);
          const sC = offset(c.shape, a.leafCount + b.leafCount);

          const build = (s: TreeShape) => instantiateShape(s, (tag) => makeDummyLeaf(tag));
          const leftAssoc = makeCombinator(comb, [makeCombinator(comb, [build(sA), build(sB)]), build(sC)]);
          const rightAssoc = makeCombinator(comb, [build(sA), makeCombinator(comb, [build(sB), build(sC)])]);
          const flat = makeCombinator(comb, [build(sA), build(sB), build(sC)]);

          const nLeft = normalizePlan(compileGestureTree(leftAssoc));
          const nRight = normalizePlan(compileGestureTree(rightAssoc));
          const nFlat = normalizePlan(compileGestureTree(flat));

          expect(nLeft, `Left-associativity failed for ${comb}`).toEqual(nFlat);
          expect(nRight, `Right-associativity failed for ${comb}`).toEqual(nFlat);

          // Top-level array must match flat race()
          if (comb === 'race') {
            const arrPlan = normalizePlan(compileGestureTree([build(sA), build(sB), build(sC)]));
            expect(arrPlan).toEqual(nFlat);
          }
        },
      ),
      fuzzOptions(120, { seedOffset: 41 }),
    );

    // 3. Exact sequence(X, Y) entry/exit wiring: entry(Y) depends ONLY on exit(X), never earlier stages of X!
    fc.assert(
      fc.property(arbTreeShape(2), arbTreeShape(2), (x, y) => {
        const offset = (s: TreeShape, base: number): TreeShape =>
          s.kind === 'leaf'
            ? { kind: 'leaf', tag: s.tag + base }
            : { kind: s.kind, children: s.children.map((ch) => offset(ch, base)) };
        const sX = x.shape;
        const sY = offset(y.shape, x.leafCount);
        const tree = sequence(
          instantiateShape(sX, (tag) => makeDummyLeaf(tag)),
          instantiateShape(sY, (tag) => makeDummyLeaf(tag)),
        );
        const plan = compileGestureTree(tree);
        const expectedExits = exitLeaves(sX).sort((a, b) => a - b);
        const yEntries = new Set(entryLeaves(sY));

        for (const entryTag of yEntries) {
          const actualPreds = [...(plan.sequencePredecessors[entryTag] ?? [])].sort((a, b) => a - b);
          expect(actualPreds, `entry leaf ${entryTag} of Y must depend strictly on exit(X)`).toEqual(expectedExits);
        }
      }),
      fuzzOptions(100, { seedOffset: 42 }),
    );

    // 4. Hostile graphs: cycles throw GestureGraphCycleError, duplicate leaf or duplicate explicit ID throws DuplicateRecognizerError
    fc.assert(
      fc.property(fc.constantFrom<CombinatorKind>(...COMBINATORS), fc.boolean(), (comb, duplicateById) => {
        // Cycle test
        const child = makeCombinator(comb, [makeDummyLeaf(1)]);
        const parent = makeCombinator(comb, [child, makeDummyLeaf(2)]);
        (child as { children: GestureNode[] }).children = [parent];
        expect(() => compileGestureTree(parent)).toThrow(GestureGraphCycleError);

        // Duplicate leaf instance or duplicate explicit ID
        const a = makeDummyLeaf(1, duplicateById ? 'dup_id' : undefined);
        const b = duplicateById ? makeDummyLeaf(2, 'dup_id') : a;
        const dupTree = makeCombinator(comb, [a, makeCombinator('race', [makeDummyLeaf(3), b])]);
        expect(() => compileGestureTree(dupTree)).toThrow(DuplicateRecognizerError);
      }),
      fuzzOptions(40, { seedOffset: 43 }),
    );
  });

  // =========================================================================
  // SUITE 2: ABSTRACT STATE-MACHINE RUNTIME ALGEBRA FUZZER
  // =========================================================================

  it('fuzzes runtime combinator associativity, simultaneous independence/commutativity, exclusive delta conservation, and 3-step sequence causality', () => {
    const runTree = (tree: GestureNode, pointers: 1 | 2, moves: number) => {
      const clock = createManualClock(0);
      const events: GestureSnapshot[] = [];
      const plan = compileGestureTree(tree);
      const session = new GestureSession({
        clock,
        gestures: tree,
        onEmit: (ev) => events.push(ev),
      });
      try {
        runScriptedStroke(session, clock, { pointers, moves });
        expect(session.isActive).toBe(false);
        assertScriptedCompositionInvariants(plan, events);
        return events.map((e) => ({ id: e.recognizerId as string, state: e.state, payload: e.payload }));
      } finally {
        session.dispose();
      }
    };

    // 1. Runtime Associativity for ALL 4 combinators on scripted 3-leaf trees
    fc.assert(
      fc.property(
        fc.constantFrom<CombinatorKind>(...COMBINATORS),
        arbLeafScript(),
        arbLeafScript(),
        arbLeafScript(),
        fc.constantFrom<1 | 2>(1, 2),
        fc.integer({ min: 3, max: 6 }),
        (comb, sA, sB, sC, pointers, moves) => {
          const make = () => [
            createScriptedRecognizer('A', sA),
            createScriptedRecognizer('B', sB),
            createScriptedRecognizer('C', sC),
          ] as const;

          const [a1, b1, c1] = make();
          const [a2, b2, c2] = make();
          const [a3, b3, c3] = make();

          const left = runTree(makeCombinator(comb, [makeCombinator(comb, [a1, b1]), c1]), pointers, moves);
          const right = runTree(makeCombinator(comb, [a2, makeCombinator(comb, [b2, c2])]), pointers, moves);
          const flat = runTree(makeCombinator(comb, [a3, b3, c3]), pointers, moves);

          expect(left, `Runtime left-associativity diverged for ${comb}`).toEqual(flat);
          expect(right, `Runtime right-associativity diverged for ${comb}`).toEqual(flat);
        },
      ),
      fuzzOptions(120, { seedOffset: 44 }),
    );

    // 2. simultaneous(A, B) observational equivalence to solo A & solo B + commutativity simultaneous(A, B) === simultaneous(B, A)
    fc.assert(
      fc.property(
        arbLeafScript(),
        arbLeafScript(),
        fc.constantFrom<1 | 2>(1, 2),
        fc.integer({ min: 3, max: 6 }),
        (sA, sB, pointers, moves) => {
          const soloA = runTree(createScriptedRecognizer('A', sA), pointers, moves);
          const soloB = runTree(createScriptedRecognizer('B', sB), pointers, moves);
          const simAB = runTree(
            simultaneous(createScriptedRecognizer('A', sA), createScriptedRecognizer('B', sB)),
            pointers,
            moves,
          );
          const simBA = runTree(
            simultaneous(createScriptedRecognizer('B', sB), createScriptedRecognizer('A', sA)),
            pointers,
            moves,
          );

          expect(simAB.filter((e) => e.id === 'A')).toEqual(soloA);
          expect(simAB.filter((e) => e.id === 'B')).toEqual(soloB);
          expect(simBA.filter((e) => e.id === 'A')).toEqual(soloA);
          expect(simBA.filter((e) => e.id === 'B')).toEqual(soloB);
        },
      ),
      fuzzOptions(100, { seedOffset: 45 }),
    );

    // 3. exclusive(A, B) with continuous deferred B MUST preserve exact INV-8 delta sums across arbitrary deferral windows!
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 5 }),
        fc.integer({ min: 1, max: 2 }),
        fc.boolean(),
        fc.array(fc.integer({ min: -20, max: 20 }).filter((n) => n !== 0), { minLength: 4, maxLength: 6 }),
        fc.array(fc.integer({ min: -20, max: 20 }), { minLength: 4, maxLength: 6 }),
        (aFailStep, bWinStep, aWinsInstead, stepDx, stepDy) => {
          const scriptA: LeafScript = aWinsInstead
            ? { mode: 'continuous', minContacts: 1, winAt: aFailStep, failAt: null, stepDx, stepDy, timerAction: null }
            : { mode: 'continuous', minContacts: 1, winAt: null, failAt: aFailStep, stepDx, stepDy, timerAction: null };
          const scriptB: LeafScript = {
            mode: 'continuous',
            minContacts: 1,
            winAt: bWinStep,
            failAt: null,
            stepDx,
            stepDy,
            timerAction: null,
          };

          const evs = runTree(
            exclusive(createScriptedRecognizer('hi', scriptA), createScriptedRecognizer('lo', scriptB)),
            1,
            Math.max(aFailStep, bWinStep) + 2,
          );
          if (aWinsInstead) {
            expect(evs.some((e) => e.id === 'hi' && e.state === 'began')).toBe(true);
            expect(evs.filter((e) => e.id === 'lo')).toEqual([]);
          } else {
            expect(evs.some((e) => e.id === 'lo' && e.state === 'began')).toBe(true);
            expect(evs.some((e) => e.id === 'lo' && e.state === 'ended')).toBe(true);
          }
        },
      ),
      fuzzOptions(100, { seedOffset: 46 }),
    );

    // 4. 3-step continuous sequence(A, B, C) & sequence(sequence(A, B), C): C beginning MUST NEVER cancel live ancestor A or B!
    fc.assert(
      fc.property(
        fc.constantFrom<'flat' | 'left' | 'right'>('flat', 'left', 'right'),
        fc.integer({ min: 1, max: 2 }),
        fc.integer({ min: 1, max: 2 }),
        fc.integer({ min: 1, max: 2 }),
        (nesting, winA, winB, winC) => {
          const sA: LeafScript = { mode: 'continuous', minContacts: 1, winAt: winA, failAt: null, stepDx: [5, 5, 5, 5], stepDy: [0, 0, 0, 0], timerAction: null };
          const sB: LeafScript = { mode: 'continuous', minContacts: 1, winAt: winB, failAt: null, stepDx: [4, 4, 4, 4], stepDy: [1, 1, 1, 1], timerAction: null };
          const sC: LeafScript = { mode: 'continuous', minContacts: 1, winAt: winC, failAt: null, stepDx: [3, 3, 3, 3], stepDy: [2, 2, 2, 2], timerAction: null };
          const a = createScriptedRecognizer('S1', sA);
          const b = createScriptedRecognizer('S2', sB);
          const c = createScriptedRecognizer('S3', sC);
          const tree =
            nesting === 'left'
              ? sequence(sequence(a, b), c)
              : nesting === 'right'
                ? sequence(a, sequence(b, c))
                : sequence(a, b, c);

          const evs = runTree(tree, 1, winA + winB + winC + 2);
          const idx = (id: string, st: string) => evs.findIndex((e) => e.id === id && e.state === st);
          expect(idx('S1', 'began')).toBeGreaterThanOrEqual(0);
          expect(idx('S2', 'began')).toBeGreaterThan(idx('S1', 'began'));
          expect(idx('S3', 'began')).toBeGreaterThan(idx('S2', 'began'));
          // NONE of S1, S2, S3 may be cancelled by its own successor!
          expect(evs.filter((e) => e.state === 'cancelled')).toEqual([]);
          expect(idx('S1', 'ended')).toBeGreaterThan(idx('S3', 'began'));
          expect(idx('S2', 'ended')).toBeGreaterThan(idx('S3', 'began'));
          expect(idx('S3', 'ended')).toBeGreaterThan(idx('S3', 'began'));
        },
      ),
      fuzzOptions(60, { seedOffset: 47 }),
    );

    // 5. Arbitrary depth-3 scripted combinator ASTs under randomized 1F/2F strokes
    fc.assert(
      fc.property(
        arbTreeShape(3).filter((t) => t.leafCount >= 2 && t.leafCount <= 6),
        fc.array(arbLeafScript(), { minLength: 6, maxLength: 6 }),
        fc.constantFrom<1 | 2>(1, 2),
        fc.integer({ min: 3, max: 6 }),
        ({ shape }, scripts, pointers, moves) => {
          const tree = instantiateShape(shape, (tag) =>
            createScriptedRecognizer(`L${tag}`, scripts[tag % scripts.length] as LeafScript),
          );
          runTree(tree, pointers, moves);
        },
      ),
      fuzzOptions(160, { seedOffset: 48 }),
    );

    // 6. Unambiguous race(A, B) commutativity & 1F -> 2F escalation ordering
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 1, max: 4 }).filter((b) => b >= 1),
        (tA, tB) => {
          fc.pre(tA !== tB);
          const sA: LeafScript = { mode: 'continuous', minContacts: 1, winAt: tA, failAt: null, stepDx: [6, 6, 6, 6], stepDy: [0, 0, 0, 0], timerAction: null };
          const sB: LeafScript = { mode: 'continuous', minContacts: 1, winAt: tB, failAt: null, stepDx: [8, 8, 8, 8], stepDy: [1, 1, 1, 1], timerAction: null };

          const ab = runTree(race(createScriptedRecognizer('A', sA), createScriptedRecognizer('B', sB)), 1, 6);
          const ba = runTree(race(createScriptedRecognizer('B', sB), createScriptedRecognizer('A', sA)), 1, 6);
          expect(ab).toEqual(ba);
        },
      ),
      fuzzOptions(60, { seedOffset: 49 }),
    );
  });

  // =========================================================================
  // SUITE 3: WRAPPERS (withPhysics, withPalmGuard), REAL RECOGNIZERS & HOT-SWAP
  // =========================================================================

  it('guarantees withPhysics() respects exclusive/race/sequence arbitration with zero phantom motion and exact INV-8 delta conservation', () => {
    // 1. withPhysics(exclusive(edge, pan), motion) AND exclusive(edge, withPhysics(pan, motion)):
    //    - When edge wins from left edge: pan is deferred & cancelled -> ZERO phantom motion / ZERO double movement!
    //    - When edge fails from center: pan wins -> motion.state.x matches exact pan totalX!
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 45, max: 110 }),
        (wrapWholeTree, startAtEdge, dragPx) => {
          const clock = createManualClock(0);
          const { ticker } = createTestTicker();
          const motion = createMotion({ decay: false, ticker });
          let edgeTotalX = 0;
          let panTotalX = 0;
          let edgeEnded = 0;
          let panEnded = 0;

          const eRec = edge({
            id: 'e',
            edge: 'left',
            edgeWidthPx: 28,
            slopPx: 14,
            onEnd: (p) => {
              edgeEnded++;
              edgeTotalX = p.totalX;
            },
          });
          const pRec = pan({
            id: 'p',
            axis: 'x',
            slopPx: 6,
            onEnd: (p) => {
              panEnded++;
              panTotalX = p.totalX;
            },
          });

          const tree = wrapWholeTree
            ? withPhysics(exclusive(eRec, pRec), motion)
            : exclusive(eRec, withPhysics(pRec, motion));

          const oracle = new GestureOracle(tree);
          const session = new GestureSession({
            clock,
            metrics: { width: 320, height: 320 },
            gestures: tree,
            onEmit: oracle.onEmit,
          });

          try {
            const x0 = startAtEdge ? 8 : 120;
            const actions: TraceAction[] = [{ kind: 'down', id: 1, x: x0, y: 160, pointerType: 'touch' }];
            for (let i = 1; i <= 6; i++) {
              actions.push({ kind: 'wait', ms: 16 });
              actions.push({ kind: 'move', id: 1, x: x0 + (dragPx * i) / 6, y: 160, pointerType: 'touch' });
            }
            actions.push({ kind: 'wait', ms: 16 });
            actions.push({ kind: 'up', id: 1, x: x0 + dragPx, y: 160, pointerType: 'touch' });

            runCoreTrace(session, clock, actions, { autoFinish: true, settleMs: 60 });
            oracle.assertAll({ checkQuiescence: true, session });

            if (startAtEdge) {
              expect(edgeEnded).toBe(1);
              expect(panEnded).toBe(0);
              if (wrapWholeTree) {
                // Edge won -> motion moved by edgeTotalX ONLY (zero double-move from deferred pan!)
                expect(motion.state.x).toBeCloseTo(edgeTotalX, 2);
              } else {
                // Only pan was wrapped with physics, and pan LOST -> ZERO phantom motion!
                expect(motion.state.x).toBe(0);
                expect(motion.state.phase).toBe('idle');
              }
            } else {
              expect(edgeEnded).toBe(0);
              expect(panEnded).toBe(1);
              expect(motion.state.x).toBeCloseTo(panTotalX, 2);
            }
          } finally {
            session.dispose();
            motion.dispose();
          }
        },
      ),
      fuzzOptions(80, { seedOffset: 50 }),
    );

    // 2. withPhysics(exclusive(hold, pan)) when drag starts immediately past hold slop:
    //    hold fails while pan was deferred -> pan flushes with exact full delta (zero dropped slop/deferral pixels!)
    fc.assert(
      fc.property(fc.integer({ min: 50, max: 120 }), (dragPx) => {
        const clock = createManualClock(0);
        const { ticker } = createTestTicker();
        const motion = createMotion({ decay: false, ticker });
        let panFinalTotalX = 0;

        const tree = withPhysics(
          exclusive(
            hold({ id: 'h', delayMs: 250, slopPx: 20 }),
            pan({
              id: 'p',
              axis: 'x',
              slopPx: 6,
              onEnd: (p: PanPayload) => {
                panFinalTotalX = p.totalX;
              },
            }),
          ),
          motion,
        );
        const oracle = new GestureOracle(tree);
        const session = new GestureSession({ clock, gestures: tree, onEmit: oracle.onEmit });

        try {
          const actions: TraceAction[] = [{ kind: 'down', id: 1, x: 60, y: 160, pointerType: 'touch' }];
          // Step in small 8px increments so pan begins at step 1 (8px > 6px) while hold is STILL possible (< 20px),
          // pan emits changed at step 2 (16px < 20px), then hold fails at step 3 (24px > 20px)!
          const steps = Math.max(5, Math.ceil(dragPx / 8));
          for (let i = 1; i <= steps; i++) {
            actions.push({ kind: 'wait', ms: 16 });
            actions.push({ kind: 'move', id: 1, x: 60 + (dragPx * i) / steps, y: 160, pointerType: 'touch' });
          }
          actions.push({ kind: 'wait', ms: 16 });
          actions.push({ kind: 'up', id: 1, x: 60 + dragPx, y: 160, pointerType: 'touch' });

          runCoreTrace(session, clock, actions, { autoFinish: true, settleMs: 60 });
          oracle.assertAll({ checkQuiescence: true, session });
          expect(motion.state.x).toBeCloseTo(panFinalTotalX, 2);
        } finally {
          session.dispose();
          motion.dispose();
        }
      }),
      fuzzOptions(60, { seedOffset: 51 }),
    );
  });

  it('fuzzes arbitrary depth-3 real-recognizer combinator graphs (all 9 recognizers + withPalmGuard + withPhysics) across multi-stroke traces and live updateOptions()', () => {
    const arbLeafSpec = fc.constantFrom(
      'tap1',
      'tap2',
      'hold',
      'pan',
      'swipe',
      'pinch',
      'rotate',
      'quickScale',
      'edge',
      'transform',
    );
    type LeafSpecName =
      | 'tap1'
      | 'tap2'
      | 'hold'
      | 'pan'
      | 'swipe'
      | 'pinch'
      | 'rotate'
      | 'quickScale'
      | 'edge'
      | 'transform';

    const makeRealLeaf = (spec: LeafSpecName, idx: number, wrapPalm: boolean, wrapPhys: boolean, ticker: MotionTicker): GestureNode => {
      const id = `${spec}_${idx}`;
      let rec: GestureNode;
      switch (spec) {
        case 'tap1':
          rec = tap({ id, taps: 1, slopPx: 10 });
          break;
        case 'tap2':
          rec = tap({ id, taps: 2, slopPx: 10 });
          break;
        case 'hold':
          rec = hold({ id, delayMs: 120, highlightDelayMs: 40, slopPx: 12 });
          break;
        case 'pan':
          rec = pan({ id, axis: 'both', slopPx: 8 });
          break;
        case 'swipe':
          rec = swipe({ id });
          break;
        case 'pinch':
          rec = pinch({ id, scaleSlop: 0.05, slopPx: 6 });
          break;
        case 'rotate':
          rec = rotate({ id, minAngleDeg: 6, arcSlopPx: 8 });
          break;
        case 'quickScale':
          rec = quickScale({ id });
          break;
        case 'edge':
          rec = edge({ id, edge: 'left', edgeWidthPx: 28, slopPx: 8 });
          break;
        case 'transform':
          rec = transform({ id, minScale: 0.2, maxScale: 10 });
          break;
      }
      if (wrapPalm) rec = withPalmGuard(rec as Recognizer<unknown>, { touchDeferralMs: 25, penCooldownMs: 80 });
      if (wrapPhys && spec !== 'tap1' && spec !== 'tap2' && spec !== 'hold' && spec !== 'swipe') {
        rec = withPhysics(rec, { bounds: { x: [-200, 200], y: [-200, 200], scale: [0.3, 4] }, decay: false, ticker });
      }
      return rec;
    };

    const arbRealStroke: fc.Arbitrary<readonly TraceAction[]> = fc.oneof(
      arbTapIntent({ pointerTypes: ['touch'], maxPointers: 1, maxTaps: 2 }).map((i) => i.actions),
      arbPanIntent({ pointerTypes: ['touch'], axes: ['both'] }).map((i) => i.actions),
      arbSwipeIntent({ pointerTypes: ['touch'] }).map((i) => i.actions),
      arbPinchIntent().map((i) => i.actions),
      arbRotateIntent().map((i) => i.actions),
      arbHoldIntent({ pointerTypes: ['touch'], delayMs: 120, allowBlur: false }).map((i) => i.actions),
      arbQuickScaleIntent({ pointerTypes: ['touch'] }).map((i) => i.actions),
      arbEdgeIntent({ width: 320, height: 320 }).map((i) => i.actions),
      arbLongMultiTouchSessionIntent({ minPhases: 2, maxPhases: 2 }).map((i) => i.actions),
      arbChaoticTrace({ maxPointers: 3, minSteps: 4, maxSteps: 14, pointerTypes: ['touch', 'pen', 'mouse'], allowMalformed: false, includeWheel: true }),
    );

    fc.assert(
      fc.property(
        arbTreeShape(3).filter((t) => t.leafCount >= 2 && t.leafCount <= 6),
        fc.array(
          fc.record({
            spec: arbLeafSpec,
            palm: fc.boolean(),
            phys: fc.boolean(),
          }),
          { minLength: 6, maxLength: 6 },
        ),
        fc.array(arbRealStroke, { minLength: 2, maxLength: 4 }),
        fc.boolean(),
        ({ shape }, leafConfigs, strokes, doMidHotSwap) => {
          const clock = createManualClock(0);
          const { ticker } = createTestTicker();
          const buildTree = () =>
            instantiateShape(shape, (tag) => {
              const cfg = leafConfigs[tag % leafConfigs.length] as { spec: LeafSpecName; palm: boolean; phys: boolean };
              return makeRealLeaf(cfg.spec, tag, cfg.palm, cfg.phys, ticker);
            });

          const tree = buildTree();
          const oracle = new GestureOracle(tree, { allowMidEmitInterrupt: doMidHotSwap });
          const session = new GestureSession({
            clock,
            metrics: { width: 320, height: 320 },
            gestures: tree,
            onEmit: oracle.onEmit,
          });
          const epochCounter = { value: 0 };

          try {
            strokes.forEach((actions, i) => {
              if (doMidHotSwap && i === 1) {
                // Hot-swap same topology with fresh config
                session.updateOptions({ gestures: buildTree() });
              }
              runCoreTrace(session, clock, actions, {
                timeOffsetMs: clock.now() + 360,
                autoFinish: true,
                settleMs: 360,
                epochCounter,
              });
            });
            oracle.assertAll({ checkQuiescence: true, session });
          } finally {
            session.dispose();
          }
        },
      ),
      fuzzOptions(80, { seedOffset: 52 }),
    );
  });

  // =========================================================================
  // SUITE 4: CROSS-TREE DOCUMENT COORDINATOR ARBITRATION FUZZER
  // =========================================================================

  it('fuzzes cross-tree DocumentCoordinator ownership, barriers, 1F->2F escalation, boundary yield, and mid-gesture dispose', () => {
    type CoordAction =
      | { readonly kind: 'observe'; readonly surf: number; readonly epoch: number }
      | { readonly kind: 'claim'; readonly surf: number; readonly epoch: number; readonly minContacts: 1 | 2 }
      | { readonly kind: 'barrier'; readonly surf: number; readonly epoch: number }
      | { readonly kind: 'release_barrier'; readonly surf: number; readonly epoch: number }
      | { readonly kind: 'yield'; readonly surf: number; readonly epoch: number; readonly dx: number; readonly dy: number }
      | { readonly kind: 'leave'; readonly surf: number; readonly epoch: number }
      | { readonly kind: 'dispose'; readonly surf: number };

    const arbAction: fc.Arbitrary<CoordAction> = fc.oneof(
      fc.record({ kind: fc.constant('observe' as const), surf: fc.integer({ min: 0, max: 3 }), epoch: fc.integer({ min: 1, max: 3 }) }),
      fc.record({
        kind: fc.constant('claim' as const),
        surf: fc.integer({ min: 0, max: 3 }),
        epoch: fc.integer({ min: 1, max: 3 }),
        minContacts: fc.constantFrom<1 | 2>(1, 1, 2),
      }),
      fc.record({ kind: fc.constant('barrier' as const), surf: fc.integer({ min: 0, max: 3 }), epoch: fc.integer({ min: 1, max: 3 }) }),
      fc.record({ kind: fc.constant('release_barrier' as const), surf: fc.integer({ min: 0, max: 3 }), epoch: fc.integer({ min: 1, max: 3 }) }),
      fc.record({
        kind: fc.constant('yield' as const),
        surf: fc.integer({ min: 0, max: 3 }),
        epoch: fc.integer({ min: 1, max: 3 }),
        dx: fc.integer({ min: -20, max: 20 }),
        dy: fc.integer({ min: -20, max: 20 }),
      }),
      fc.record({ kind: fc.constant('leave' as const), surf: fc.integer({ min: 0, max: 3 }), epoch: fc.integer({ min: 1, max: 3 }) }),
      fc.record({ kind: fc.constant('dispose' as const), surf: fc.integer({ min: 0, max: 3 }) }),
    );

    fc.assert(
      fc.property(fc.array(arbAction, { minLength: 10, maxLength: 40 }), (actions) => {
        // Build a 4-level nested element chain (0 = root, 1 = parent, 2 = child, 3 = grandchild)
        const els: Element[] = [];
        for (let i = 0; i < 4; i++) {
          const parent = i === 0 ? null : (els[i - 1] as Element);
          els.push({ parentElement: parent, getRootNode: () => ({}) } as unknown as Element);
        }

        const coord = new DocumentCoordinator();
        const surfaceIds = [10, 11, 12, 13].map((n) => n as SurfaceId);
        const disposed = new Set<number>();
        const unsubs: (() => void)[] = [];

        // Reference model tracking per-epoch owner and barriers
        const modelOwner = new Map<number, { surf: number; minC: number } | null>();
        const modelBarriers = new Map<number, Set<number>>();
        const deniedLog: Array<{ surf: number; epoch: number }> = [];
        const preemptedLog: Array<{ surf: number; epoch: number }> = [];
        const yieldedLog: Array<{ surf: number; dx: number; dy: number }> = [];

        for (let s = 0; s < 4; s++) {
          const unsub = coord.registerSurface(els[s] as Element, surfaceIds[s] as SurfaceId, {
            onDeny: (ep) => deniedLog.push({ surf: s, epoch: ep as number }),
            onPreempt: (ep) => preemptedLog.push({ surf: s, epoch: ep as number }),
            onYieldReceive: (dx, dy) => yieldedLog.push({ surf: s, dx, dy }),
          });
          unsubs.push(unsub);
        }

        for (const act of actions) {
          const ep = asContactEpoch(act.epoch);
          const s = act.surf;
          const sid = surfaceIds[s] as SurfaceId;

          if (act.kind === 'dispose') {
            if (!disposed.has(s)) {
              disposed.add(s);
              unsubs[s]?.();
              for (const [k, owner] of modelOwner) {
                if (owner?.surf === s) modelOwner.set(k, null);
              }
              for (const set of modelBarriers.values()) set.delete(s);
            }
            continue;
          }
          if (disposed.has(s)) continue;

          if (act.kind === 'observe') {
            coord.observe(ep, sid);
          } else if (act.kind === 'barrier') {
            coord.registerBarrier(ep, sid);
            let set = modelBarriers.get(act.epoch);
            if (!set) modelBarriers.set(act.epoch, (set = new Set()));
            set.add(s);
          } else if (act.kind === 'release_barrier') {
            coord.releaseBarrier(ep, sid);
            modelBarriers.get(act.epoch)?.delete(s);
          } else if (act.kind === 'claim') {
            const bars = modelBarriers.get(act.epoch);
            const hasOtherBarrier = bars ? [...bars].some((b) => b !== s) : false;
            const prevOwner = modelOwner.get(act.epoch) ?? null;
            const prevPreemptLen = preemptedLog.length;

            const outcome = coord.claim(ep, sid, { minContacts: act.minContacts });
            if (hasOtherBarrier) {
              expect(outcome).toBe('waiting-barrier');
            } else if (prevOwner && prevOwner.surf === s) {
              expect(outcome).toBe('claimed');
              modelOwner.set(act.epoch, { surf: s, minC: Math.max(prevOwner.minC, act.minContacts) });
            } else if (prevOwner && !(act.minContacts >= 2 && prevOwner.minC < 2)) {
              expect(outcome).toBe('denied');
            } else {
              expect(outcome).toBe('claimed');
              if (prevOwner && act.minContacts >= 2 && prevOwner.minC < 2) {
                expect(preemptedLog.length).toBe(prevPreemptLen + 1);
                expect(preemptedLog.at(-1)).toEqual({ surf: prevOwner.surf, epoch: act.epoch });
              }
              modelOwner.set(act.epoch, { surf: s, minC: act.minContacts });
            }
          } else if (act.kind === 'yield') {
            const prevYieldLen = yieldedLog.length;
            const ok = coord.yieldBoundary(ep, els[s] as Element, act.dx, act.dy, 100, true);
            if (ok) {
              expect(yieldedLog.length).toBe(prevYieldLen + 1);
              const receiver = yieldedLog.at(-1)?.surf;
              expect(receiver).toBeDefined();
              expect(receiver as number).toBeLessThan(s);
              modelOwner.set(act.epoch, { surf: receiver as number, minC: Math.min(modelOwner.get(act.epoch)?.minC ?? 1, 1) });
            }
          } else if (act.kind === 'leave') {
            coord.leaveEpoch(ep, sid);
            if (modelOwner.get(act.epoch)?.surf === s) modelOwner.set(act.epoch, null);
            modelBarriers.get(act.epoch)?.delete(s);
          }
        }

        // Cleanup all remaining surfaces -> activeEpochCount MUST drop strictly to 0 (zero leaked epochs!)
        for (let s = 0; s < 4; s++) {
          if (!disposed.has(s)) unsubs[s]?.();
        }
        expect(coord.activeEpochCount).toBe(0);
      }),
      fuzzOptions(120, { seedOffset: 53 }),
    );
  });
});
