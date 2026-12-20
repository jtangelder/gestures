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

export type MotionBoundsOption = MotionBounds | ((state: MotionPose) => MotionBounds);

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

export interface MotionSpringConfig extends SpringPreset {
  readonly precision?: number;
  readonly velocityPrecision?: number;
}

export type MotionSpringOption = 'snappy' | 'smooth' | 'bouncy' | MotionSpringConfig;

export interface MotionTicker {
  now(): number;
  requestFrame(callback: (now: number) => void): number;
  cancelFrame(id: number): void;
}

export interface MotionOptions {
  readonly initial?: Partial<MotionPose>;
  /** Static bounds or a dynamic resolver evaluated against the current/target pose (e.g. zoom-dependent pan limits). */
  readonly bounds?: MotionBoundsOption;
  /** Overscroll damping past bounds: `true` (80 px), custom positive dimension, or `false` (hard clamp). Default: `true`. */
  readonly rubberBand?: boolean | number;
  /** Release momentum: `true` / `'ios'` (0.998), `'fast'` (0.99), `'android'` (OverScroller spline), `{ rate }`, or `false`. Default: `'ios'`. */
  readonly decay?: MotionDecayOption;
  /** Spring curve for rebounds, snaps, and `animateTo()`: `'snappy'` | `'smooth'` | `'bouncy'` | `{ durationMs, bounce, precision?, velocityPrecision? }`. Default: `'snappy'`. */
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

export const MOTION_CONTROLLER_TAG: unique symbol = Symbol('gestures.motionController');
export const EXPLICIT_REDUCED_MOTION_TAG: unique symbol = Symbol('gestures.explicitReducedMotion');

export interface MotionController {
  readonly [MOTION_CONTROLLER_TAG]: true;
  readonly [EXPLICIT_REDUCED_MOTION_TAG]?: boolean;
  readonly state: MotionState;
  grab(): void;
  move(delta: MotionDelta): void;
  release(velocity?: MotionVelocity): void;
  fling(velocity: MotionVelocity): void;
  animateTo(target: Partial<MotionPose>, velocity?: MotionVelocity): void;
  /** Animates to `scale` while keeping `focal` stationary relative to `origin` (default `{ x: 0, y: 0 }`). */
  zoomTo(
    scale: number,
    focal?: { readonly x: number; readonly y: number },
    origin?: { readonly x: number; readonly y: number },
  ): void;
  jumpTo(target: Partial<MotionPose>): void;
  updateOptions(options: MotionOptions): void;
  stop(): void;
  dispose(): void;
}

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
const AXES: readonly AxisKey[] = ['scale', 'rotationRad', 'x', 'y'];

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

function resolveSpring(opt?: MotionSpringOption): MotionSpringConfig {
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

export function isMotionController(v: unknown): v is MotionController {
  return typeof v === 'object' && v !== null && MOTION_CONTROLLER_TAG in v;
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

  const zeroVelocity = () => {
    for (const axis of AXES) vel[axis] = 0;
  };

  const setAxisRest = (axis: AxisKey, value: number) => {
    pos[axis] = value;
    raw[axis] = value;
    vel[axis] = 0;
    anims[axis] = null;
  };

  const resolveBounds = (pose: MotionPose = pos): MotionBounds | undefined =>
    typeof opts.bounds === 'function' ? opts.bounds(pose) : opts.bounds;

  const startSpring = (axis: AxisKey, from: number, to: number, velocity: number, now: number) => {
    const sp = resolveSpring(opts.spring);
    const fine = axis === 'scale' || axis === 'rotationRad';
    anims[axis] = {
      kind: 'spring',
      spring: new Spring({
        ...sp,
        from,
        to,
        velocity,
        reducedMotion: Boolean(opts.reducedMotion),
        precision: sp.precision ?? (fine ? 1e-3 : 0.1),
        velocityPrecision: sp.velocityPrecision ?? (fine ? 1e-2 : 0.5),
      }),
      startMs: now,
    };
  };

  const settleAxisTo = (axis: AxisKey, target: number, velocity: number, now: number) => {
    if (opts.reducedMotion) {
      setAxisRest(axis, target);
    } else {
      startSpring(axis, pos[axis], target, velocity, now);
    }
  };

  const axisFloor = (axis: AxisKey) => (axis === 'scale' ? MIN_SCALE_FLOOR : undefined);

  const axisOverscroll = (value: number, bounds?: AxisBounds): number =>
    !bounds ? 0 : value > bounds[1] ? value - bounds[1] : value < bounds[0] ? value - bounds[0] : 0;

  const syncOverscroll = () => {
    const b = resolveBounds();
    over.x = axisOverscroll(pos.x, b?.x);
    over.y = axisOverscroll(pos.y, b?.y);
    over.scale = axisOverscroll(pos.scale, b?.scale);
  };

  const clearAnims = () => {
    if (frameId !== null) {
      ticker.cancelFrame(frameId);
      frameId = null;
    }
    for (const axis of AXES) anims[axis] = null;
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

    let anyActive = false;

    for (const axis of AXES) {
      const anim = anims[axis];
      if (!anim) continue;
      const elapsedMs = Math.max(0, now - anim.startMs);

      if (anim.kind === 'decay') {
        if (anim.hitBoundary !== undefined && anim.hitTimeMs !== undefined && elapsedMs >= anim.hitTimeMs) {
          pos[axis] = raw[axis] = anim.hitBoundary;
          if (anim.bounceOnBoundary && anim.hitVelocity !== undefined) {
            const impactV = anim.hitVelocity * 0.45;
            vel[axis] = impactV;
            startSpring(axis, anim.hitBoundary, anim.hitBoundary, impactV, now);
            anyActive = true;
          } else {
            setAxisRest(axis, anim.hitBoundary);
          }
          continue;
        }

        const sample = sampleDecay(anim.startPos, anim.velocity, elapsedMs, anim.rate);
        pos[axis] = raw[axis] = sample.value;
        vel[axis] = sample.velocity;
        if (Math.abs(sample.velocity) < DECAY_STOP_VEL) {
          vel[axis] = 0;
          anims[axis] = null;
        } else {
          anyActive = true;
        }
      } else {
        const sample = anim.spring.evaluate(elapsedMs);
        if (sample.done) {
          setAxisRest(axis, anim.spring.to);
        } else {
          pos[axis] = raw[axis] = axis === 'scale' ? Math.max(MIN_SCALE_FLOOR, sample.value) : sample.value;
          vel[axis] = sample.velocity;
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
      zeroVelocity();
      syncOverscroll();
      emitUpdate();
      opts.onSettle?.(snapshot());
      return;
    }
    phase = nextPhase;
    if (frameId === null) frameId = ticker.requestFrame(tick);
  };

  const planAxisRelease = (axis: AxisKey, rawVelocity: number, now: number, resolvedBounds?: MotionBounds) => {
    const bounds = resolvedBounds?.[axis];
    const snap = opts.snap?.[axis];
    const current = pos[axis];
    const v = Math.max(-MAX_FLING_VEL, Math.min(MAX_FLING_VEL, rawVelocity));
    const isSpatial = axis === 'x' || axis === 'y';
    const decay = isSpatial ? resolveDecay(opts.decay) : { mode: 'none' as const, rate: IOS_DECEL_NORMAL };
    const project = () =>
      decay.mode === 'ios'
        ? projectDecay(current, v, decay.rate)
        : decay.mode === 'android'
          ? current + projectAndroidSpline(v).distance
          : current;

    // 1. Overscrolled past a bound: rebound directly via Spring (never coast further outside)
    if (bounds && (current < bounds[0] || current > bounds[1])) {
      const clampedEdge = clampToBounds(current, bounds);
      const target = snap ? clampToBounds(resolveSnap(snap, clampedEdge, current, v), bounds) : clampedEdge;
      settleAxisTo(axis, target, v * 0.35, now);
      return;
    }

    // 2. Snap detents configured: project landing (when decay enabled) then spring to resolved detent
    if (snap) {
      const target = clampToBounds(resolveSnap(snap, project(), current, v), bounds);
      if (Math.abs(target - current) < 1e-4 && Math.abs(v) < 1) {
        setAxisRest(axis, target);
        return;
      }
      settleAxisTo(axis, target, v, now);
      return;
    }

    // 3. Free coasting with iOS or Android decay (x / y only)
    if (!isSpatial || decay.mode === 'none' || Math.abs(v) < MIN_DECAY_LAUNCH_VEL) {
      vel[axis] = 0;
      anims[axis] = null;
      return;
    }

    if (decay.mode === 'android') {
      settleAxisTo(axis, clampToBounds(project(), bounds), v, now);
      return;
    }

    // iOS exponential decay with optional analytical boundary collision handoff
    if (opts.reducedMotion) {
      setAxisRest(axis, clampToBounds(project(), bounds));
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
    const b = resolveBounds();
    for (const axis of AXES) {
      const bounds = b?.[axis];
      raw[axis] = invertBound(pos[axis], bounds, resolveRubberDim(opts.rubberBand, axis, bounds), axisFloor(axis));
    }
  };

  const clampTarget = (axis: AxisKey, value: number, resolvedBounds?: MotionBounds) =>
    clampToBounds(axis === 'scale' ? Math.max(MIN_SCALE_FLOOR, value) : value, resolvedBounds?.[axis]);

  const targetBoundsFor = (target: Partial<MotionPose>): MotionBounds | undefined => {
    const base = resolveBounds();
    if (typeof opts.bounds !== 'function') return base;
    const nextScale = target.scale !== undefined ? clampTarget('scale', target.scale, base) : pos.scale;
    return opts.bounds({
      x: target.x ?? pos.x,
      y: target.y ?? pos.y,
      scale: nextScale,
      rotationRad: target.rotationRad ?? pos.rotationRad,
    });
  };

  const controller: MotionController = {
    [MOTION_CONTROLLER_TAG]: true,
    get [EXPLICIT_REDUCED_MOTION_TAG]() {
      return opts.reducedMotion !== undefined;
    },
    get state() {
      return snapshot();
    },
    grab() {
      if (disposed) return;
      clearAnims();
      syncRawFromPos();
      zeroVelocity();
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

      for (const axis of ['scale', 'rotationRad', 'x', 'y'] as const) {
        const bounds = resolveBounds()?.[axis];
        const res = applyBound(raw[axis], bounds, resolveRubberDim(opts.rubberBand, axis, bounds), axisFloor(axis));
        pos[axis] = res.value;
        if (axis !== 'rotationRad') over[axis] = res.overscroll;
      }
      emitUpdate();
    },
    release(velocity = {}) {
      if (disposed) return;
      clearAnims();
      const now = ticker.now();
      const curBounds = resolveBounds();
      const spatialBounds = targetBoundsFor({ scale: pos.scale });
      planAxisRelease('scale', 0, now, curBounds);
      planAxisRelease('rotationRad', 0, now, curBounds);
      planAxisRelease('x', velocity.vx ?? 0, now, spatialBounds);
      planAxisRelease('y', velocity.vy ?? 0, now, spatialBounds);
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
      const b = targetBoundsFor(target);

      for (const axis of AXES) {
        const rawTarget = target[axis];
        const axisBounds = b?.[axis];
        const clamped =
          rawTarget !== undefined
            ? clampTarget(axis, rawTarget, b)
            : axisBounds && (pos[axis] < axisBounds[0] || pos[axis] > axisBounds[1])
              ? clampTarget(axis, pos[axis], b)
              : undefined;
        if (clamped === undefined) continue;
        const initialV = axis === 'x' ? (velocity.vx ?? vel.x) : axis === 'y' ? (velocity.vy ?? vel.y) : vel[axis];
        settleAxisTo(axis, clamped, initialV, now);
      }
      ensureRunning();
    },
    zoomTo(scale, focal, origin) {
      if (disposed) return;
      const s = clampTarget('scale', scale, resolveBounds());
      if (!focal) return controller.animateTo({ scale: s });
      const ratio = s / Math.max(MIN_SCALE_FLOOR, pos.scale);
      const fx = focal.x - (origin?.x ?? 0);
      const fy = focal.y - (origin?.y ?? 0);
      controller.animateTo({ x: (pos.x - fx) * ratio + fx, y: (pos.y - fy) * ratio + fy, scale: s });
    },
    jumpTo(target) {
      if (disposed) return;
      clearAnims();
      const b = targetBoundsFor(target);
      for (const axis of AXES) {
        const next = target[axis];
        const axisBounds = b?.[axis];
        if (next !== undefined) setAxisRest(axis, clampTarget(axis, next, b));
        else if (axisBounds && (pos[axis] < axisBounds[0] || pos[axis] > axisBounds[1])) setAxisRest(axis, clampTarget(axis, pos[axis], b));
      }
      syncOverscroll();
      phase = 'idle';
      emitUpdate();
    },
    updateOptions(next) {
      if (next.ticker && next.ticker !== ticker) {
        if (frameId !== null) {
          ticker.cancelFrame(frameId);
          ticker = next.ticker;
          frameId = ticker.requestFrame(tick);
        } else {
          ticker = next.ticker;
        }
      }
      opts = { ...opts, ...next };
      if (!disposed && 'bounds' in next && phase === 'idle') {
        syncOverscroll();
        let needsSettle = false;
        const now = ticker.now();
        const b = resolveBounds();
        for (const axis of AXES) {
          const bounds = b?.[axis];
          if (bounds && (pos[axis] < bounds[0] || pos[axis] > bounds[1])) {
            settleAxisTo(axis, clampTarget(axis, pos[axis], b), 0, now);
            needsSettle = true;
          }
        }
        if (needsSettle) ensureRunning();
      }
    },
    stop() {
      clearAnims();
      zeroVelocity();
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
