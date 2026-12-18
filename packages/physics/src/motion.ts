import {
  decayHitBoundary,
  IOS_DECEL_FAST,
  IOS_DECEL_NORMAL,
  projectAndroidSpline,
  projectDecay,
  sampleDecay,
} from './decay.js';
import { rubberBand, rubberBandInverse } from './rubber-band.js';
import { Spring, SPRING_BOUNCY, SPRING_SMOOTH, SPRING_SNAPPY, type SpringPreset } from './spring.js';

export interface MotionPose {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
  readonly rotationRad: number;
}

export interface MotionDelta {
  readonly deltaX?: number;
  readonly deltaY?: number;
  readonly deltaScale?: number;
  readonly deltaRotationRad?: number;
}

export interface MotionVelocity {
  readonly vx?: number;
  readonly vy?: number;
}

export type MotionPhase = 'idle' | 'dragging' | 'decaying' | 'settling';

export interface MotionState extends MotionPose {
  readonly vx: number;
  readonly vy: number;
  readonly overscrollX: number;
  readonly overscrollY: number;
  readonly overscrollScale: number;
  readonly phase: MotionPhase;
}

export type AxisBounds = readonly [min: number, max: number];

export interface MotionBounds {
  readonly x?: AxisBounds;
  readonly y?: AxisBounds;
  readonly scale?: AxisBounds;
  readonly rotationRad?: AxisBounds;
}

export type SnapAxis =
  | readonly number[]
  | ((projected: number, current: number, velocity: number) => number);

export interface MotionSnap {
  readonly x?: SnapAxis;
  readonly y?: SnapAxis;
  readonly scale?: SnapAxis;
  readonly rotationRad?: SnapAxis;
}

export type MotionDecayOption =
  | boolean
  | 'ios'
  | 'fast'
  | 'android'
  | { readonly rate: number };

export type MotionSpringOption = 'snappy' | 'smooth' | 'bouncy' | SpringPreset;

export interface MotionTicker {
  now(): number;
  requestFrame(callback: (now: number) => void): number;
  cancelFrame(id: number): void;
}

export interface MotionOptions {
  readonly initial?: Partial<MotionPose>;
  readonly bounds?: MotionBounds;
  /** Overscroll damping past bounds: `true` (80 px), custom positive dimension, or `false` (hard clamp). Default: `true`. */
  readonly rubberBand?: boolean | number;
  /** Release momentum: `true` / `'ios'` (0.998), `'fast'` (0.99), `'android'` (OverScroller spline), `{ rate }`, or `false`. Default: `'ios'`. */
  readonly decay?: MotionDecayOption;
  /** Spring curve for rebounds, snaps, and `animateTo()`: `'snappy'` | `'smooth'` | `'bouncy'` | `{ durationMs, bounce }`. Default: `'snappy'`. */
  readonly spring?: MotionSpringOption;
  /** When decaying into a bound, hand off exact impact velocity into the spring via `decayHitBoundary()`. Default: `true`. */
  readonly bounceOnBoundary?: boolean;
  /** Optional snap detents (array of stops or resolver callback) evaluated after decay projection on release. */
  readonly snap?: MotionSnap;
  /** Skip bounce/decay animations and jump straight to targets. Auto-synced from `GestureSession` inside `withPhysics()`. */
  readonly reducedMotion?: boolean;
  /** Optional custom frame ticker for deterministic headless Node / worker tests. */
  readonly ticker?: MotionTicker;
  /** Invoked on every drag frame, animation tick, and imperative jump/settle. */
  readonly onUpdate?: (state: MotionState) => void;
  /** Invoked once motion settles back to `'idle'`. */
  readonly onSettle?: (state: MotionState) => void;
}

export type WithPhysicsOptions = MotionOptions;

const MOTION_CONTROLLER_TAG: unique symbol = Symbol('gestures.motionController');
const PHYSICS_CONFIG_TAG: unique symbol = Symbol('gestures.physicsConfig');
const AUTO_GET_STATE_TAG: unique symbol = Symbol('gestures.autoMotionGetState');

export interface MotionController {
  readonly [MOTION_CONTROLLER_TAG]: true;
  readonly state: MotionState;
  grab(): void;
  move(delta: MotionDelta): void;
  release(velocity?: MotionVelocity): void;
  fling(velocity: MotionVelocity): void;
  animateTo(target: Partial<MotionPose>, velocity?: MotionVelocity): void;
  jumpTo(target: Partial<MotionPose>): void;
  updateOptions(options: MotionOptions): void;
  stop(): void;
  dispose(): void;
}

/** Structural recognizer shape so @gestures/physics stays standalone with zero @gestures/core imports. */
export interface PhysicsRecognizerLike {
  readonly id: string;
  readonly explicitId?: boolean;
  readonly kind: string;
  readonly policy: object;
  readonly handlers?: object;
  readonly config?: Readonly<Record<string, unknown>>;
  onFrame(frame: never, ctx: never): unknown;
  onTimer?(timerId: never, now: number, ctx: never): unknown;
  onActivate?(seed: never, ctx: never): void;
  updateOptions?(options: Readonly<Record<string, unknown>>): void;
  onCancel(reason: never, ctx: never): void;
  reset(): void;
}

/** Structural combinator node shape matching `GestureCombinatorNode`. */
export interface PhysicsCombinatorLike {
  readonly combinator: string;
  readonly children: readonly PhysicsGestureNodeLike[];
}

export type PhysicsGestureNodeLike = PhysicsRecognizerLike | PhysicsCombinatorLike;

interface GlobalTickerHost {
  requestAnimationFrame?: (cb: (now: number) => void) => number;
  cancelAnimationFrame?: (id: number) => void;
  performance?: { now(): number };
  setTimeout?: (cb: () => void, ms: number) => unknown;
  clearTimeout?: (id: unknown) => void;
}

interface AxisDecayAnim {
  readonly kind: 'decay';
  readonly startPos: number;
  readonly velocity: number;
  readonly rate: number;
  readonly startMs: number;
  readonly hitBoundary?: number;
  readonly hitTimeMs?: number;
  readonly hitVelocity?: number;
  readonly bounceOnBoundary: boolean;
}

interface AxisSpringAnim {
  readonly kind: 'spring';
  readonly spring: Spring;
  readonly startMs: number;
}

type AxisAnim = AxisDecayAnim | AxisSpringAnim | null;
type AxisKey = 'x' | 'y' | 'scale' | 'rotationRad';

const DEFAULT_RUBBER_DIM = 80;
const MAX_FLING_VEL = 3600;
const MIN_DECAY_LAUNCH_VEL = 60;
const DECAY_STOP_VEL = 12;
const MIN_SCALE_FLOOR = 0.05;
const AXES: readonly AxisKey[] = ['x', 'y', 'scale', 'rotationRad'];

function createDefaultTicker(): MotionTicker {
  const host = globalThis as unknown as GlobalTickerHost;
  const now = () => host.performance?.now() ?? Date.now();
  if (typeof host.requestAnimationFrame === 'function' && typeof host.cancelAnimationFrame === 'function') {
    const raf = host.requestAnimationFrame.bind(host);
    const caf = host.cancelAnimationFrame.bind(host);
    return { now, requestFrame: raf, cancelFrame: caf };
  }
  let seq = 1;
  const timers = new Map<number, unknown>();
  return {
    now,
    requestFrame(cb) {
      const id = seq++;
      if (typeof host.setTimeout === 'function') {
        timers.set(
          id,
          host.setTimeout(() => {
            timers.delete(id);
            cb(now());
          }, 16),
        );
      }
      return id;
    },
    cancelFrame(id) {
      const handle = timers.get(id);
      if (handle !== undefined) {
        timers.delete(id);
        host.clearTimeout?.(handle);
      }
    },
  };
}

function resolveSpring(opt?: MotionSpringOption): SpringPreset {
  if (!opt || opt === 'snappy') return SPRING_SNAPPY;
  if (opt === 'smooth') return SPRING_SMOOTH;
  if (opt === 'bouncy') return SPRING_BOUNCY;
  return opt;
}

function resolveDecay(opt?: MotionDecayOption): { readonly mode: 'none' | 'ios' | 'android'; readonly rate: number } {
  if (opt === false) return { mode: 'none', rate: IOS_DECEL_NORMAL };
  if (opt === 'android') return { mode: 'android', rate: IOS_DECEL_NORMAL };
  if (opt === 'fast') return { mode: 'ios', rate: IOS_DECEL_FAST };
  if (typeof opt === 'object' && opt !== null) return { mode: 'ios', rate: opt.rate };
  return { mode: 'ios', rate: IOS_DECEL_NORMAL };
}

function resolveRubberDim(opt: boolean | number | undefined, axis: AxisKey, bounds?: AxisBounds): number {
  if (opt === false) return 0;
  if (typeof opt === 'number') return opt > 0 ? opt : 0;
  if (axis === 'scale' && bounds) return Math.max(0.25, (bounds[1] - bounds[0]) * 0.4);
  if (axis === 'rotationRad') return Math.PI / 3;
  return DEFAULT_RUBBER_DIM;
}

function clampToBounds(value: number, bounds?: AxisBounds): number {
  if (!bounds) return value;
  return value < bounds[0] ? bounds[0] : value > bounds[1] ? bounds[1] : value;
}

function applyBound(
  raw: number,
  bounds: AxisBounds | undefined,
  rubberDim: number,
  minFloor?: number,
): { readonly value: number; readonly overscroll: number } {
  if (!bounds) {
    const floored = minFloor !== undefined && raw < minFloor ? minFloor : raw;
    return { value: floored, overscroll: 0 };
  }
  const [min, max] = bounds;
  if (raw > max) {
    const over = rubberDim > 0 ? rubberBand(raw - max, rubberDim) : 0;
    return { value: max + over, overscroll: over };
  }
  if (raw < min) {
    const over = rubberDim > 0 ? rubberBand(raw - min, rubberDim) : 0;
    const damped = min + over;
    const value = minFloor !== undefined && damped < minFloor ? minFloor : damped;
    return { value, overscroll: value - min };
  }
  return { value: raw, overscroll: 0 };
}

function invertBound(
  value: number,
  bounds: AxisBounds | undefined,
  rubberDim: number,
  minFloor?: number,
): number {
  if (!bounds || rubberDim <= 0) return value;
  const [min, max] = bounds;
  let raw = value;
  if (value > max) raw = max + rubberBandInverse(value - max, rubberDim);
  else if (value < min) raw = min + rubberBandInverse(value - min, rubberDim);
  return minFloor !== undefined && raw < minFloor ? minFloor : raw;
}

function resolveSnap(snap: SnapAxis, projected: number, current: number, velocity: number): number {
  if (typeof snap === 'function') return snap(projected, current, velocity);
  if (snap.length === 0) return projected;
  let best = snap[0] as number;
  let bestDist = Math.abs(best - projected);
  for (let i = 1; i < snap.length; i++) {
    const candidate = snap[i] as number;
    const d = Math.abs(candidate - projected);
    if (d < bestDist) {
      best = candidate;
      bestDist = d;
    }
  }
  return best;
}

function isMotionController(v: unknown): v is MotionController {
  return typeof v === 'object' && v !== null && MOTION_CONTROLLER_TAG in v;
}

function isCombinatorNode(node: PhysicsGestureNodeLike): node is PhysicsCombinatorLike {
  return 'combinator' in node && Array.isArray((node as PhysicsCombinatorLike).children);
}

/**
 * Stateful, zero-DOM physics motion controller combining rubber-band bounds, iOS/Android fling decay,
 * analytical boundary impact handoffs (`decayHitBoundary`), snap detents, and WWDC23 springs.
 */
export function createMotion(options: MotionOptions = {}): MotionController {
  let opts: MotionOptions = { ...options };
  let ticker: MotionTicker = opts.ticker ?? createDefaultTicker();

  const raw: Record<AxisKey, number> = {
    x: opts.initial?.x ?? 0,
    y: opts.initial?.y ?? 0,
    scale: opts.initial?.scale ?? 1,
    rotationRad: opts.initial?.rotationRad ?? 0,
  };
  const pos: Record<AxisKey, number> = { ...raw };
  const vel: Record<AxisKey, number> = { x: 0, y: 0, scale: 0, rotationRad: 0 };
  const over: Record<'x' | 'y' | 'scale', number> = { x: 0, y: 0, scale: 0 };
  const anims: Record<AxisKey, AxisAnim> = { x: null, y: null, scale: null, rotationRad: null };

  let phase: MotionPhase = 'idle';
  let frameId: number | null = null;
  let disposed = false;

  const snapshot = (): MotionState => ({
    x: pos.x,
    y: pos.y,
    scale: pos.scale,
    rotationRad: pos.rotationRad,
    vx: vel.x,
    vy: vel.y,
    overscrollX: over.x,
    overscrollY: over.y,
    overscrollScale: over.scale,
    phase,
  });

  const emitUpdate = () => {
    opts.onUpdate?.(snapshot());
  };

  const syncOverscroll = () => {
    const bx = opts.bounds?.x;
    const by = opts.bounds?.y;
    const bs = opts.bounds?.scale;
    over.x = bx ? (pos.x > bx[1] ? pos.x - bx[1] : pos.x < bx[0] ? pos.x - bx[0] : 0) : 0;
    over.y = by ? (pos.y > by[1] ? pos.y - by[1] : pos.y < by[0] ? pos.y - by[0] : 0) : 0;
    over.scale = bs ? (pos.scale > bs[1] ? pos.scale - bs[1] : pos.scale < bs[0] ? pos.scale - bs[0] : 0) : 0;
  };

  const clearAnims = () => {
    if (frameId !== null) {
      ticker.cancelFrame(frameId);
      frameId = null;
    }
    anims.x = null;
    anims.y = null;
    anims.scale = null;
    anims.rotationRad = null;
  };

  const computeAnimPhase = (): MotionPhase => {
    let hasSpring = false;
    for (const axis of AXES) {
      const a = anims[axis];
      if (a?.kind === 'decay') return 'decaying';
      if (a?.kind === 'spring') hasSpring = true;
    }
    return hasSpring ? 'settling' : 'idle';
  };

  const tick = (now: number) => {
    frameId = null;
    if (disposed) return;

    const springPreset = resolveSpring(opts.spring);
    let anyActive = false;

    for (const axis of AXES) {
      const anim = anims[axis];
      if (!anim) continue;
      const elapsedMs = Math.max(0, now - anim.startMs);

      if (anim.kind === 'decay') {
        if (anim.hitBoundary !== undefined && anim.hitTimeMs !== undefined && elapsedMs >= anim.hitTimeMs) {
          pos[axis] = anim.hitBoundary;
          raw[axis] = anim.hitBoundary;
          if (anim.bounceOnBoundary && anim.hitVelocity !== undefined) {
            const impactV = anim.hitVelocity * 0.45;
            vel[axis] = impactV;
            anims[axis] = {
              kind: 'spring',
              spring: new Spring({ ...springPreset, from: anim.hitBoundary, to: anim.hitBoundary, velocity: impactV }),
              startMs: now,
            };
            anyActive = true;
          } else {
            vel[axis] = 0;
            anims[axis] = null;
          }
          continue;
        }

        const sample = sampleDecay(anim.startPos, anim.velocity, elapsedMs, anim.rate);
        pos[axis] = sample.value;
        raw[axis] = sample.value;
        vel[axis] = sample.velocity;
        if (Math.abs(sample.velocity) < DECAY_STOP_VEL) {
          vel[axis] = 0;
          anims[axis] = null;
        } else {
          anyActive = true;
        }
      } else {
        const sample = anim.spring.evaluate(elapsedMs);
        pos[axis] = axis === 'scale' ? Math.max(MIN_SCALE_FLOOR, sample.value) : sample.value;
        raw[axis] = pos[axis];
        vel[axis] = sample.velocity;
        if (sample.done) {
          pos[axis] = anim.spring.to;
          raw[axis] = anim.spring.to;
          vel[axis] = 0;
          anims[axis] = null;
        } else {
          anyActive = true;
        }
      }
    }

    syncOverscroll();
    phase = anyActive ? computeAnimPhase() : 'idle';
    emitUpdate();

    if (anyActive) {
      frameId = ticker.requestFrame(tick);
    } else {
      opts.onSettle?.(snapshot());
    }
  };

  const ensureRunning = () => {
    const nextPhase = computeAnimPhase();
    if (nextPhase === 'idle') {
      phase = 'idle';
      vel.x = 0;
      vel.y = 0;
      vel.scale = 0;
      vel.rotationRad = 0;
      syncOverscroll();
      emitUpdate();
      opts.onSettle?.(snapshot());
      return;
    }
    phase = nextPhase;
    if (frameId === null) frameId = ticker.requestFrame(tick);
  };

  const planAxisRelease = (axis: AxisKey, rawVelocity: number, now: number) => {
    const bounds = opts.bounds?.[axis];
    const snap = opts.snap?.[axis];
    const springPreset = resolveSpring(opts.spring);
    const current = pos[axis];
    const v = Math.max(-MAX_FLING_VEL, Math.min(MAX_FLING_VEL, Number.isFinite(rawVelocity) ? rawVelocity : 0));
    const isSpatial = axis === 'x' || axis === 'y';
    const decay = isSpatial ? resolveDecay(opts.decay) : { mode: 'none' as const, rate: IOS_DECEL_NORMAL };

    const isOverscrolled = bounds !== undefined && (current < bounds[0] || current > bounds[1]);

    // 1. Overscrolled past a bound: snap/rebound directly via Spring (never coast further outside)
    if (isOverscrolled) {
      const clampedEdge = clampToBounds(current, bounds);
      const target = snap ? clampToBounds(resolveSnap(snap, clampedEdge, current, v), bounds) : clampedEdge;
      if (opts.reducedMotion) {
        pos[axis] = target;
        raw[axis] = target;
        vel[axis] = 0;
        anims[axis] = null;
        return;
      }
      anims[axis] = {
        kind: 'spring',
        spring: new Spring({ ...springPreset, from: current, to: target, velocity: v * 0.35 }),
        startMs: now,
      };
      return;
    }

    // 2. Snap points configured: project landing (when decay enabled) then spring to resolved detent
    if (snap) {
      let projected = current;
      if (decay.mode === 'ios') projected = projectDecay(current, v, decay.rate);
      else if (decay.mode === 'android') projected = current + projectAndroidSpline(v).distance;
      const target = clampToBounds(resolveSnap(snap, projected, current, v), bounds);
      if (opts.reducedMotion || (Math.abs(target - current) < 1e-4 && Math.abs(v) < 1)) {
        pos[axis] = target;
        raw[axis] = target;
        vel[axis] = 0;
        anims[axis] = null;
        return;
      }
      anims[axis] = {
        kind: 'spring',
        spring: new Spring({ ...springPreset, from: current, to: target, velocity: v }),
        startMs: now,
      };
      return;
    }

    // 3. Free coasting with iOS or Android decay (x / y only)
    if (!isSpatial || decay.mode === 'none' || Math.abs(v) < MIN_DECAY_LAUNCH_VEL) {
      vel[axis] = 0;
      anims[axis] = null;
      return;
    }

    if (decay.mode === 'android') {
      const spline = projectAndroidSpline(v);
      const target = clampToBounds(current + spline.distance, bounds);
      if (opts.reducedMotion) {
        pos[axis] = target;
        raw[axis] = target;
        vel[axis] = 0;
        anims[axis] = null;
        return;
      }
      anims[axis] = {
        kind: 'spring',
        spring: new Spring({ ...springPreset, from: current, to: target, velocity: v }),
        startMs: now,
      };
      return;
    }

    // iOS exponential decay with optional analytical boundary collision handoff
    const projected = projectDecay(current, v, decay.rate);
    if (opts.reducedMotion) {
      const finalVal = clampToBounds(projected, bounds);
      pos[axis] = finalVal;
      raw[axis] = finalVal;
      vel[axis] = 0;
      anims[axis] = null;
      return;
    }

    let hitInfo: { readonly hitBoundary: number; readonly hitTimeMs: number; readonly hitVelocity: number } | undefined;
    if (bounds) {
      const boundary = v >= 0 ? bounds[1] : bounds[0];
      const hit = decayHitBoundary(current, v, boundary, decay.rate);
      if (hit.hit) {
        hitInfo = { hitBoundary: boundary, hitTimeMs: hit.timeMs, hitVelocity: hit.velocity };
      }
    }

    anims[axis] = {
      kind: 'decay',
      startPos: current,
      velocity: v,
      rate: decay.rate,
      startMs: now,
      ...hitInfo,
      bounceOnBoundary: opts.bounceOnBoundary !== false,
    };
  };

  const syncRawFromPos = () => {
    raw.x = invertBound(pos.x, opts.bounds?.x, resolveRubberDim(opts.rubberBand, 'x', opts.bounds?.x));
    raw.y = invertBound(pos.y, opts.bounds?.y, resolveRubberDim(opts.rubberBand, 'y', opts.bounds?.y));
    raw.scale = invertBound(
      pos.scale,
      opts.bounds?.scale,
      resolveRubberDim(opts.rubberBand, 'scale', opts.bounds?.scale),
      MIN_SCALE_FLOOR,
    );
    raw.rotationRad = invertBound(
      pos.rotationRad,
      opts.bounds?.rotationRad,
      resolveRubberDim(opts.rubberBand, 'rotationRad', opts.bounds?.rotationRad),
    );
  };

  const controller: MotionController = {
    [MOTION_CONTROLLER_TAG]: true,
    get state() {
      return snapshot();
    },
    grab() {
      if (disposed) return;
      clearAnims();
      syncRawFromPos();
      vel.x = 0;
      vel.y = 0;
      vel.scale = 0;
      vel.rotationRad = 0;
      phase = 'dragging';
    },
    move(delta) {
      if (disposed) return;
      if (frameId !== null) {
        clearAnims();
        syncRawFromPos();
      }
      phase = 'dragging';

      if (delta.deltaX) raw.x += delta.deltaX;
      if (delta.deltaY) raw.y += delta.deltaY;
      if (delta.deltaScale !== undefined && delta.deltaScale > 0 && delta.deltaScale !== 1) {
        raw.scale = Math.max(MIN_SCALE_FLOOR, raw.scale * delta.deltaScale);
      }
      if (delta.deltaRotationRad) raw.rotationRad += delta.deltaRotationRad;

      const bx = applyBound(raw.x, opts.bounds?.x, resolveRubberDim(opts.rubberBand, 'x', opts.bounds?.x));
      const by = applyBound(raw.y, opts.bounds?.y, resolveRubberDim(opts.rubberBand, 'y', opts.bounds?.y));
      const bs = applyBound(
        raw.scale,
        opts.bounds?.scale,
        resolveRubberDim(opts.rubberBand, 'scale', opts.bounds?.scale),
        MIN_SCALE_FLOOR,
      );
      const br = applyBound(
        raw.rotationRad,
        opts.bounds?.rotationRad,
        resolveRubberDim(opts.rubberBand, 'rotationRad', opts.bounds?.rotationRad),
      );

      pos.x = bx.value;
      pos.y = by.value;
      pos.scale = bs.value;
      pos.rotationRad = br.value;
      over.x = bx.overscroll;
      over.y = by.overscroll;
      over.scale = bs.overscroll;
      emitUpdate();
    },
    release(velocity = {}) {
      if (disposed) return;
      clearAnims();
      const now = ticker.now();
      planAxisRelease('x', velocity.vx ?? 0, now);
      planAxisRelease('y', velocity.vy ?? 0, now);
      planAxisRelease('scale', 0, now);
      planAxisRelease('rotationRad', 0, now);
      ensureRunning();
    },
    fling(velocity) {
      if (disposed) return;
      controller.release(velocity);
    },
    animateTo(target, velocity = {}) {
      if (disposed) return;
      clearAnims();
      const now = ticker.now();
      const springPreset = resolveSpring(opts.spring);

      for (const axis of AXES) {
        const rawTarget = target[axis];
        if (rawTarget === undefined) continue;
        const clamped = clampToBounds(
          axis === 'scale' ? Math.max(MIN_SCALE_FLOOR, rawTarget) : rawTarget,
          opts.bounds?.[axis],
        );
        if (opts.reducedMotion) {
          pos[axis] = clamped;
          raw[axis] = clamped;
          vel[axis] = 0;
        } else {
          const initialV = axis === 'x' ? (velocity.vx ?? vel.x) : axis === 'y' ? (velocity.vy ?? vel.y) : vel[axis];
          anims[axis] = {
            kind: 'spring',
            spring: new Spring({ ...springPreset, from: pos[axis], to: clamped, velocity: initialV }),
            startMs: now,
          };
        }
      }
      ensureRunning();
    },
    jumpTo(target) {
      if (disposed) return;
      clearAnims();
      for (const axis of AXES) {
        const next = target[axis];
        if (next === undefined) continue;
        const clamped = clampToBounds(
          axis === 'scale' ? Math.max(MIN_SCALE_FLOOR, next) : next,
          opts.bounds?.[axis],
        );
        pos[axis] = clamped;
        raw[axis] = clamped;
        vel[axis] = 0;
      }
      syncOverscroll();
      phase = 'idle';
      emitUpdate();
    },
    updateOptions(next) {
      opts = { ...opts, ...next };
      if (next.ticker) ticker = next.ticker;
    },
    stop() {
      clearAnims();
      vel.x = 0;
      vel.y = 0;
      vel.scale = 0;
      vel.rotationRad = 0;
      phase = 'idle';
    },
    dispose() {
      disposed = true;
      clearAnims();
      opts = {};
      phase = 'idle';
    },
  };

  return controller;
}

interface SharedPhysicsBinding {
  readonly motion: MotionController;
  readonly activeLeaves: Set<object>;
  hasExplicitReducedMotion: boolean;
  lastVx: number;
  lastVy: number;
}

interface RecognizerResultLike {
  readonly state: string;
  readonly payload?: Record<string, unknown>;
  readonly cancelReason?: string;
}

interface RecognizerContextLike {
  readonly metrics?: { readonly reducedMotion?: boolean };
}

interface WrappedPhysicsConfig {
  readonly [PHYSICS_CONFIG_TAG]: true;
  readonly innerConfig?: Readonly<Record<string, unknown>> | undefined;
  readonly physicsOptions?: MotionOptions | undefined;
}

interface PhysicsHandlersLike {
  readonly onSync?: (payload: unknown, state: string) => void;
  readonly onCancel?: (payload: { readonly reason: string }) => void;
  readonly [key: string]: unknown;
}

function wrapPhysicsLeaf(inner: PhysicsRecognizerLike, shared: SharedPhysicsBinding, physicsOptions?: MotionOptions): PhysicsRecognizerLike {
  const leafToken = {};
  const isQuickScale = inner.kind.endsWith('quick-scale');
  const isTransform = inner.kind === 'transform';
  const motionGetState = Object.assign(() => shared.motion.state, { [AUTO_GET_STATE_TAG]: true as const });
  const ensureTransformStateSync = (cfg?: Readonly<Record<string, unknown>>) => {
    if (!isTransform) return;
    const gs = cfg?.['getState'];
    if (gs === undefined || (typeof gs === 'function' && AUTO_GET_STATE_TAG in gs)) {
      inner.updateOptions?.({ ...(cfg ?? {}), getState: motionGetState });
    }
  };
  ensureTransformStateSync(inner.config);

  let leafState = 'idle';
  let expectIdleReset = false;
  let optsSnapshot = physicsOptions;

  const markExpectIdleReset = () => {
    expectIdleReset = true;
    void Promise.resolve().then(() => {
      expectIdleReset = false;
    });
  };

  const applyPayload = (payload: Record<string, unknown> | undefined) => {
    if (!payload) return;
    const hasSpatial =
      'deltaX' in payload ||
      'deltaY' in payload ||
      'deltaScale' in payload ||
      'deltaRotationRad' in payload;
    if (!hasSpatial) return;

    const deltaX = !isQuickScale && typeof payload['deltaX'] === 'number' ? payload['deltaX'] : 0;
    const deltaY = !isQuickScale && typeof payload['deltaY'] === 'number' ? payload['deltaY'] : 0;
    const deltaScale = typeof payload['deltaScale'] === 'number' ? payload['deltaScale'] : 1;
    const deltaRotationRad = typeof payload['deltaRotationRad'] === 'number' ? payload['deltaRotationRad'] : 0;

    if (typeof payload['vx'] === 'number') shared.lastVx = payload['vx'];
    if (typeof payload['vy'] === 'number') shared.lastVy = payload['vy'];

    if (deltaX !== 0 || deltaY !== 0 || deltaScale !== 1 || deltaRotationRad !== 0) {
      shared.motion.move({ deltaX, deltaY, deltaScale, deltaRotationRad });
    }
  };

  const trackLifecycle = (rawRes: unknown, ctx?: RecognizerContextLike): unknown => {
    const res = rawRes as RecognizerResultLike | null | undefined;
    if (!res || typeof res !== 'object') return rawRes;

    if (!shared.hasExplicitReducedMotion && ctx?.metrics?.reducedMotion !== undefined) {
      shared.motion.updateOptions({ reducedMotion: ctx.metrics.reducedMotion });
    }

    const st = res.state;
    const wasPossible = leafState === 'possible';
    if (st !== 'unchanged') leafState = st;
    if (st === 'ended' || st === 'cancelled' || ((st === 'failed' || st === 'idle') && wasPossible)) {
      markExpectIdleReset();
    }
    return rawRes;
  };

  const wrapped: PhysicsRecognizerLike = {
    ...inner,
    kind: `physics:${inner.kind}`,
    get policy() {
      return inner.policy;
    },
    get handlers() {
      const innerH = inner.handlers as PhysicsHandlersLike | undefined;
      return {
        ...innerH,
        onSync(rawPayload: unknown, state: string) {
          const payload = rawPayload && typeof rawPayload === 'object' ? (rawPayload as Record<string, unknown>) : undefined;
          if (state === 'began') {
            const firstActive = shared.activeLeaves.size === 0;
            shared.activeLeaves.add(leafToken);
            if (firstActive) {
              shared.lastVx = 0;
              shared.lastVy = 0;
              shared.motion.grab();
            }
            applyPayload(payload);
          } else if (state === 'changed') {
            applyPayload(payload);
          } else if (state === 'ended' && shared.activeLeaves.delete(leafToken)) {
            applyPayload(payload);
            if (shared.activeLeaves.size === 0) {
              shared.motion.release({ vx: shared.lastVx, vy: shared.lastVy });
            }
          }
          innerH?.onSync?.(rawPayload, state);
        },
        onCancel(cancelPayload: { readonly reason: string }) {
          const wasLive = shared.activeLeaves.delete(leafToken);
          if (cancelPayload?.reason === 'disposed') {
            shared.motion.stop();
          } else if (wasLive && shared.activeLeaves.size === 0) {
            shared.motion.release({ vx: 0, vy: 0 });
          }
          innerH?.onCancel?.(cancelPayload);
        },
      };
    },
    get config() {
      return {
        [PHYSICS_CONFIG_TAG]: true,
        innerConfig: inner.config,
        physicsOptions: optsSnapshot,
      } as unknown as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      const wrappedNext = next as unknown as WrappedPhysicsConfig;
      if (wrappedNext && PHYSICS_CONFIG_TAG in wrappedNext) {
        if (wrappedNext.physicsOptions) {
          optsSnapshot = wrappedNext.physicsOptions;
          shared.hasExplicitReducedMotion = wrappedNext.physicsOptions.reducedMotion !== undefined;
          shared.motion.updateOptions(wrappedNext.physicsOptions);
        }
        if (wrappedNext.innerConfig !== undefined) {
          inner.updateOptions?.(wrappedNext.innerConfig);
          ensureTransformStateSync(wrappedNext.innerConfig);
        }
      } else {
        inner.updateOptions?.(next);
        ensureTransformStateSync(next);
      }
    },
    onFrame(frame, ctx) {
      return trackLifecycle(inner.onFrame(frame, ctx), ctx as unknown as RecognizerContextLike);
    },
    ...(inner.onTimer
      ? {
          onTimer(timerId, now, ctx) {
            return trackLifecycle(inner.onTimer?.(timerId, now, ctx), ctx as unknown as RecognizerContextLike);
          },
        }
      : {}),
    onCancel(reason, ctx) {
      leafState = 'idle';
      inner.onCancel(reason, ctx);
      if ((reason as unknown as string) === 'disposed') {
        shared.activeLeaves.delete(leafToken);
        shared.motion.stop();
      }
      markExpectIdleReset();
    },
    reset() {
      leafState = 'idle';
      inner.reset();
      if (expectIdleReset) {
        expectIdleReset = false;
        return;
      }
      // Reset outside a gesture termination cycle indicates session dispose/reconfiguration: stop running ticks
      shared.activeLeaves.delete(leafToken);
      shared.motion.stop();
    },
  };

  return wrapped;
}

function wrapPhysicsNode<N extends PhysicsGestureNodeLike>(
  node: N,
  shared: SharedPhysicsBinding,
  physicsOptions?: MotionOptions,
): N {
  if (isCombinatorNode(node)) {
    return {
      ...node,
      children: node.children.map((child) => wrapPhysicsNode(child, shared, physicsOptions)),
    };
  }
  return wrapPhysicsLeaf(node, shared, physicsOptions) as N;
}

/**
 * Composable physics wrapper matching `withPalmGuard()` and the gesture combinators.
 * Wraps any recognizer (`pan`, `pinch`, `rotate`, `transform`, `edge`, `quickScale`) or combinator
 * subtree (`simultaneous`, `sequence`, `exclusive`, `race`) with rubber-band bounds, fling decay,
 * snap detents, and spring settlement.
 *
 * Pass either inline `MotionOptions` (auto-managed) or a shared `MotionController` from `createMotion()`
 * when buttons or sibling gestures also need imperative `animateTo()` / `fling()` control.
 */
export function withPhysics<N extends PhysicsGestureNodeLike>(
  node: N,
  optionsOrMotion: WithPhysicsOptions | MotionController = {},
): N {
  const external = isMotionController(optionsOrMotion);
  const motion = external ? optionsOrMotion : createMotion(optionsOrMotion);
  const physicsOptions = external ? undefined : optionsOrMotion;
  const shared: SharedPhysicsBinding = {
    motion,
    activeLeaves: new Set(),
    hasExplicitReducedMotion: !external && optionsOrMotion.reducedMotion !== undefined,
    lastVx: 0,
    lastVy: 0,
  };
  return wrapPhysicsNode(node, shared, physicsOptions);
}
