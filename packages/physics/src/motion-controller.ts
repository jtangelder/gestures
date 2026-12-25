import {
  decayHitBoundary,
  IOS_DECEL_FAST,
  IOS_DECEL_NORMAL,
  projectAndroidSpline,
  projectDecay,
  sampleDecay,
} from './decay.js';
import { rubberBand, rubberBandInverse } from './rubber-band.js';
import { finiteOr } from './shared.js';
import { compileSpring, SPRING_BOUNCY, SPRING_SMOOTH, SPRING_SNAPPY, type SpringPreset } from './spring.js';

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

/** Overscroll damping past bounds: `true` (80 px), custom positive dimension for x/y, `false` (hard clamp), or per-axis overrides. */
export type RubberBandConfig =
  | boolean
  | number
  | Partial<Record<'x' | 'y' | 'scale' | 'rotationRad', boolean | number>>;

export interface MotionOptions {
  readonly initial?: Partial<MotionPose>;
  /** Static bounds or a dynamic resolver evaluated against the current/target pose (e.g. zoom-dependent pan limits). */
  readonly bounds?: MotionBoundsOption;
  /** Overscroll damping past bounds: `true` (80 px), custom positive dimension for x/y, `false` (hard clamp), or per-axis overrides. Default: `true`. */
  readonly rubberBand?: RubberBandConfig;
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

export interface MotionFocalAnchor {
  readonly anchorX: number;
  readonly anchorY: number;
  readonly payloadX: number;
  readonly payloadY: number;
}

interface MotionInternalBridge {
  setAutoReducedMotion(value: boolean): void;
  replaceOptions(options: MotionOptions): void;
  moveWithFocal(delta: MotionDelta, focal: MotionFocalAnchor): void;
}

const MOTION_BRIDGES = /* @__PURE__ */ new WeakMap<MotionController, MotionInternalBridge>();

export interface MotionController {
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

interface AxisAnimRecord {
  readonly isDecay: boolean;
  readonly target: number;
  readonly bounds?: AxisBounds | undefined;
  readonly step: (now: number) => boolean;
}
type AxisAnim = AxisAnimRecord | null;
type AxisKey = 'x' | 'y' | 'scale' | 'rotationRad';

const DEFAULT_RUBBER_DIM = 80;
const MAX_FLING_VEL = 3600;
const MIN_DECAY_LAUNCH_VEL = 60;
const DECAY_STOP_VEL = 12;
const MIN_SCALE_FLOOR = 0.05;
const ANDROID_SPLINE_INFLECTION = 0.35;
const ANDROID_SPLINE_EXP = 1 / ANDROID_SPLINE_INFLECTION;
const ANDROID_DECAY_SENTINEL = -1;
const OVERSCROLL_RELEASE_DAMPING = 0.35;
const WALL_IMPACT_DAMPING = 0.45;
const AXES: readonly AxisKey[] = ['scale', 'rotationRad', 'x', 'y'];

const isOut = (value: number, bounds?: AxisBounds): boolean =>
  Boolean(bounds && (value < bounds[0] || value > bounds[1]));

const sameAxisBounds = (a?: AxisBounds, b?: AxisBounds): boolean =>
  a === b || (a !== undefined && b !== undefined && a[0] === b[0] && a[1] === b[1]);

function createDefaultTicker(): MotionTicker {
  const host = globalThis as unknown as GlobalTickerHost;
  const { requestAnimationFrame: raf, cancelAnimationFrame: caf, performance: perf } = host;
  const now = () => perf?.now() ?? Date.now();
  if (typeof raf === 'function' && typeof caf === 'function') {
    return { now, requestFrame: raf.bind(host), cancelFrame: caf.bind(host) };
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
  return !opt || opt === 'snappy' ? SPRING_SNAPPY : opt === 'smooth' ? SPRING_SMOOTH : opt === 'bouncy' ? SPRING_BOUNCY : opt;
}

/** Returns 0 for disabled, ANDROID_DECAY_SENTINEL (-1) for Android spline, or >0 iOS decel rate. */
function resolveDecay(opt?: MotionDecayOption): number {
  if (opt === false) return 0;
  if (opt === 'android') return ANDROID_DECAY_SENTINEL;
  return opt === 'fast'
    ? IOS_DECEL_FAST
    : typeof opt === 'object' && opt !== null
      ? Math.max(1e-6, finiteOr(opt.rate, IOS_DECEL_NORMAL))
      : IOS_DECEL_NORMAL;
}

function resolveRubberDim(opt: RubberBandConfig | undefined, axis: AxisKey, bounds?: AxisBounds): number {
  const axisOpt = typeof opt === 'object' && opt !== null ? opt[axis] : opt;
  if (axisOpt === false) return 0;
  if (typeof axisOpt === 'number') {
    if (typeof opt === 'number' && Number.isFinite(axisOpt) && axisOpt > 0 && (axis === 'scale' || axis === 'rotationRad')) {
      // Bare numeric rubberBand dimensions are CSS px for x/y; keep axis-appropriate defaults for scale/rotation
    } else {
      return Number.isFinite(axisOpt) && axisOpt > 0 ? axisOpt : 0;
    }
  }
  if (axis === 'scale' && bounds) {
    const span = bounds[1] - bounds[0];
    return Number.isFinite(span) ? Math.max(0.25, span * 0.4) : 1;
  }
  if (axis === 'rotationRad') return Math.PI / 3;
  return DEFAULT_RUBBER_DIM;
}

function clampToBounds(value: number, bounds?: AxisBounds): number {
  if (!bounds) return value;
  return value < bounds[0] ? bounds[0] : value > bounds[1] ? bounds[1] : value;
}

const clampFloor = (value: number, minFloor?: number): number =>
  minFloor !== undefined && value < minFloor ? minFloor : value;

let boundVal = 0;
let boundOver = 0;

function applyBound(raw: number, bounds: AxisBounds | undefined, rubberDim: number, minFloor?: number): void {
  if (!bounds) {
    boundVal = clampFloor(raw, minFloor);
    boundOver = 0;
    return;
  }
  const [min, max] = bounds;
  if (raw > max) {
    boundOver = rubberDim > 0 ? rubberBand(raw - max, rubberDim) : 0;
    boundVal = max + boundOver;
    return;
  }
  if (raw < min) {
    const over = rubberDim > 0 ? rubberBand(raw - min, rubberDim) : 0;
    boundVal = clampFloor(min + over, minFloor);
    boundOver = boundVal - min;
    return;
  }
  boundVal = raw;
  boundOver = 0;
}

// Cap inverted overscroll so grabbing a deep wall-bounce or shrunk-bound pose never hits the rubberBandInverse singularity
const MAX_INVERT_RATIO = 0.9;

function invertBound(
  value: number,
  bounds: AxisBounds | undefined,
  rubberDim: number,
  minFloor?: number,
): number {
  if (!bounds || rubberDim <= 0) return value;
  const [min, max] = bounds;
  const maxOver = rubberDim * MAX_INVERT_RATIO;
  let raw = value;
  if (value > max) raw = max + rubberBandInverse(Math.min(value - max, maxOver), rubberDim);
  else if (value < min) raw = min + rubberBandInverse(Math.max(value - min, -maxOver), rubberDim);
  return clampFloor(raw, minFloor);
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

interface BoundaryImpact {
  readonly bound: number;
  readonly timeMs: number;
  readonly velocity: number;
}

interface CoastFrame {
  readonly value: number;
  readonly velocity: number;
  readonly done: boolean;
}

/** Analytical boundary collision time & impact velocity for both Android spline and iOS exponential decay. */
function computeBoundaryImpact(
  current: number,
  v: number,
  bounds: AxisBounds,
  rate: number,
  spline?: ReturnType<typeof projectAndroidSpline>,
): BoundaryImpact | null {
  const bound = v >= 0 ? bounds[1] : bounds[0];
  if (spline) {
    const delta = bound - current;
    if (delta === 0) return { bound, timeMs: 0, velocity: v };
    if (delta * spline.distance > 0 && Math.abs(delta) < Math.abs(spline.distance)) {
      const remainingRatio = 1 - delta / spline.distance;
      return {
        bound,
        timeMs: spline.durationMs * (1 - remainingRatio ** ANDROID_SPLINE_INFLECTION),
        velocity: v * remainingRatio ** (1 - ANDROID_SPLINE_INFLECTION),
      };
    }
    return null;
  }
  const hit = decayHitBoundary(current, v, bound, rate);
  return hit.hit ? { bound, timeMs: hit.timeMs, velocity: hit.velocity } : null;
}

/** Evaluates a single coasting frame for Android OverScroller spline or iOS exponential decay. */
function sampleCoastFrame(
  current: number,
  v: number,
  elapsedMs: number,
  rate: number,
  spline?: ReturnType<typeof projectAndroidSpline>,
): CoastFrame {
  if (spline) {
    if (elapsedMs >= spline.durationMs) {
      return { value: current + spline.distance, velocity: 0, done: true };
    }
    // Monotone power-law OverScroller curve matching initial velocity v (since distance * (1/0.35) / T ≈ v)
    const remainingTimeRatio = 1 - elapsedMs / spline.durationMs;
    return {
      value: current + spline.distance * (1 - remainingTimeRatio ** ANDROID_SPLINE_EXP),
      velocity: v * remainingTimeRatio ** (ANDROID_SPLINE_EXP - 1),
      done: false,
    };
  }
  const sample = sampleDecay(current, v, elapsedMs, rate);
  return Math.abs(sample.velocity) < DECAY_STOP_VEL
    ? { value: sample.value, velocity: 0, done: true }
    : { value: sample.value, velocity: sample.velocity, done: false };
}

export function isMotionController(v: unknown): v is MotionController {
  return typeof v === 'object' && v !== null && MOTION_BRIDGES.has(v as MotionController);
}

export function setMotionAutoReducedMotion(controller: MotionController, value: boolean): void {
  MOTION_BRIDGES.get(controller)?.setAutoReducedMotion(value);
}

export function replaceMotionOptions(controller: MotionController, options: MotionOptions): void {
  MOTION_BRIDGES.get(controller)?.replaceOptions(options);
}

export function moveMotionWithFocal(
  controller: MotionController,
  delta: MotionDelta,
  focal: MotionFocalAnchor,
): void {
  MOTION_BRIDGES.get(controller)?.moveWithFocal(delta, focal);
}

/**
 * Stateful, zero-DOM physics motion controller combining rubber-band bounds, iOS/Android fling decay,
 * analytical boundary impact handoffs (`decayHitBoundary`), snap detents, and WWDC23 springs.
 */
export function createMotion(options: MotionOptions = {}): MotionController {
  let opts: MotionOptions = { ...options };
  let ticker: MotionTicker = opts.ticker ?? createDefaultTicker();
  let clockShift = 0;
  const curTime = () => ticker.now() + clockShift;

  const init = opts.initial;
  const raw: Record<AxisKey, number> = {
    x: finiteOr(init?.x, 0),
    y: finiteOr(init?.y, 0),
    scale: Math.max(MIN_SCALE_FLOOR, finiteOr(init?.scale, 1)),
    rotationRad: finiteOr(init?.rotationRad, 0),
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

  const setAxisRest = (axis: AxisKey, value: number) => {
    pos[axis] = value;
    raw[axis] = value;
    vel[axis] = 0;
    anims[axis] = null;
  };

  const resolveBounds = (pose: MotionPose = pos): MotionBounds | undefined =>
    typeof opts.bounds === 'function' ? opts.bounds(pose) : opts.bounds;

  let autoReducedMotion = false;
  const isReducedMotion = () => opts.reducedMotion ?? autoReducedMotion;

  const startSpring = (
    axis: AxisKey,
    from: number,
    to: number,
    velocity: number,
    startMs: number,
    bounceOverride?: number,
  ) => {
    const sp = resolveSpring(opts.spring);
    const fine = axis === 'scale' || axis === 'rotationRad';
    const evaluate = compileSpring({
      ...sp,
      ...(bounceOverride !== undefined ? { bounce: bounceOverride } : {}),
      from,
      to,
      velocity,
      reducedMotion: Boolean(isReducedMotion()),
      precision: sp.precision ?? (fine ? 1e-3 : 0.1),
      velocityPrecision: sp.velocityPrecision ?? (fine ? 1e-2 : 0.5),
    });
    if (evaluate(0).done) {
      setAxisRest(axis, to);
      return;
    }
    vel[axis] = finiteOr(velocity, 0);
    anims[axis] = {
      isDecay: false,
      target: to,
      bounds: undefined,
      step: (now) => {
        const sample = evaluate(Math.max(0, now - startMs));
        if (sample.done) {
          setAxisRest(axis, to);
          return false;
        }
        pos[axis] = raw[axis] = axis === 'scale' ? Math.max(MIN_SCALE_FLOOR, sample.value) : sample.value;
        vel[axis] = sample.velocity;
        return true;
      },
    };
  };

  const settleAxisTo = (axis: AxisKey, target: number, velocity: number, now: number) => {
    if (isReducedMotion()) setAxisRest(axis, target);
    else startSpring(axis, pos[axis], target, velocity, now);
  };

  const axisFloor = (axis: AxisKey) => (axis === 'scale' ? MIN_SCALE_FLOOR : undefined);

  const axisOverscroll = (value: number, bounds?: AxisBounds): number =>
    !bounds ? 0 : value > bounds[1] ? value - bounds[1] : value < bounds[0] ? value - bounds[0] : 0;

  const syncOverscroll = (b = resolveBounds()) => {
    over.x = axisOverscroll(pos.x, b?.x);
    over.y = axisOverscroll(pos.y, b?.y);
    over.scale = axisOverscroll(pos.scale, b?.scale);
  };
  syncOverscroll();

  let animGen = 0;

  const clearAnims = () => {
    animGen++;
    if (frameId !== null) {
      ticker.cancelFrame(frameId);
      frameId = null;
    }
    for (const axis of AXES) {
      anims[axis] = null;
      vel[axis] = 0;
    }
  };

  const computeAnimPhase = (): MotionPhase => {
    let hasSpring = false;
    for (const axis of AXES) {
      const a = anims[axis];
      if (a) {
        if (a.isDecay) return 'decaying';
        hasSpring = true;
      }
    }
    return hasSpring ? 'settling' : 'idle';
  };

  const tick = (now: number) => {
    frameId = null;
    if (disposed) return;
    const gen = animGen;
    const t = now + clockShift;

    let anyActive = false;
    for (const axis of AXES) {
      if (anims[axis]?.step(t)) anyActive = true;
    }

    syncOverscroll();
    phase = anyActive ? computeAnimPhase() : 'idle';
    emitUpdate();

    // Bail if onUpdate() called stop(), grab(), move(), dispose(), or started a new animation re-entrantly
    if (disposed || animGen !== gen) return;
    if (anyActive) frameId = ticker.requestFrame(tick);
    else opts.onSettle?.(snapshot());
  };

  const ensureRunning = () => {
    const nextPhase = computeAnimPhase();
    if (nextPhase === 'idle') {
      if (frameId !== null) {
        ticker.cancelFrame(frameId);
        frameId = null;
      }
      const gen = animGen;
      phase = 'idle';
      for (const axis of AXES) vel[axis] = 0;
      syncOverscroll();
      emitUpdate();
      if (!disposed && animGen === gen) opts.onSettle?.(snapshot());
      return;
    }
    phase = nextPhase;
    if (frameId === null) frameId = ticker.requestFrame(tick);
  };

  const planAxisRelease = (
    axis: AxisKey,
    rawV: number,
    startMs: number,
    resolvedBounds?: MotionBounds,
    skipLaunchThreshold = false,
  ): number => {
    const v = finiteOr(rawV, 0);
    const bounds = resolvedBounds?.[axis];
    const snap = opts.snap?.[axis];
    const current = pos[axis];
    const isSpatial = axis === 'x' || axis === 'y';
    const rate = isSpatial ? resolveDecay(opts.decay) : 0;
    const spline = rate < 0 ? projectAndroidSpline(v) : undefined;
    const project = () => (rate > 0 ? projectDecay(current, v, rate) : spline ? current + spline.distance : current);

    // 1. Overscrolled past a bound: rebound directly via Spring (never coast further outside)
    if (isOut(current, bounds)) {
      const clampedEdge = clampToBounds(current, bounds);
      const target = snap ? clampToBounds(resolveSnap(snap, clampedEdge, current, v), bounds) : clampedEdge;
      settleAxisTo(axis, target, v * OVERSCROLL_RELEASE_DAMPING, startMs);
      return target;
    }

    // 2. Snap detents configured: project landing (when decay enabled) then spring to resolved detent
    if (snap) {
      const target = clampToBounds(resolveSnap(snap, project(), current, v), bounds);
      if (Math.abs(target - current) < 1e-4 && Math.abs(v) < 1) setAxisRest(axis, target);
      else settleAxisTo(axis, target, v, startMs);
      return target;
    }

    // 3. Free coasting with iOS exponential decay or Android OverScroller spline (x / y only)
    const minLaunchVel = skipLaunchThreshold ? DECAY_STOP_VEL : MIN_DECAY_LAUNCH_VEL;
    if (
      !rate ||
      Math.abs(v) < minLaunchVel ||
      (spline && (spline.durationMs <= 0 || Math.abs(spline.distance) < 0.1))
    ) {
      vel[axis] = 0;
      anims[axis] = null;
      return current;
    }

    const projected = project();
    if (isReducedMotion()) {
      const rest = clampToBounds(projected, bounds);
      setAxisRest(axis, rest);
      return rest;
    }

    const impact = bounds ? computeBoundaryImpact(current, v, bounds, rate, spline) : null;
    const bounce = opts.bounceOnBoundary !== false;
    if (impact && impact.timeMs === 0 && !bounce) {
      setAxisRest(axis, impact.bound);
      return impact.bound;
    }
    vel[axis] = v;
    anims[axis] = {
      isDecay: true,
      target: projected,
      bounds,
      step: (now) => {
        const elapsedMs = Math.max(0, now - startMs);
        if (impact && elapsedMs >= impact.timeMs) {
          if (bounce) {
            // Critically damped (bounce: 0) wall absorption starting at exact impact time (startMs + impact.timeMs)
            // so the axis overshoots smoothly past impact.bound and returns monotonically without oscillating back inside.
            startSpring(axis, impact.bound, impact.bound, impact.velocity * WALL_IMPACT_DAMPING, startMs + impact.timeMs, 0);
            return Boolean(anims[axis]?.step(now));
          }
          setAxisRest(axis, impact.bound);
          return false;
        }
        const frame = sampleCoastFrame(current, v, elapsedMs, rate, spline);
        if (frame.done) {
          setAxisRest(axis, frame.value);
          return false;
        }
        pos[axis] = raw[axis] = frame.value;
        vel[axis] = frame.velocity;
        return true;
      },
    };
    return clampToBounds(projected, bounds);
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

  const resolveAxisTarget = (axis: AxisKey, target: Partial<MotionPose>, b?: MotionBounds): number | undefined => {
    const next = target[axis];
    const rawTarget = next !== undefined ? next : isOut(pos[axis], b?.[axis]) ? pos[axis] : undefined;
    if (rawTarget === undefined || Number.isNaN(rawTarget)) return undefined;
    const clamped = clampTarget(axis, rawTarget, b);
    return Number.isFinite(clamped) ? clamped : undefined;
  };

  const targetBoundsFor = (target: Partial<MotionPose>, baseBounds?: MotionBounds): MotionBounds | undefined => {
    const base = baseBounds ?? resolveBounds();
    if (typeof opts.bounds !== 'function') return base;
    const nextScale = resolveAxisTarget('scale', target, base) ?? pos.scale;
    const nextRot = resolveAxisTarget('rotationRad', target, base) ?? pos.rotationRad;
    return opts.bounds({
      x: finiteOr(target.x, pos.x),
      y: finiteOr(target.y, pos.y),
      scale: nextScale,
      rotationRad: nextRot,
    });
  };

  const reconcileAxis = (axis: AxisKey, b: MotionBounds | undefined, now: number): boolean => {
    const nextBound = b?.[axis];
    const anim = anims[axis];
    if (anim?.isDecay) {
      const boundsChanged = !sameAxisBounds(anim.bounds, nextBound);
      if (boundsChanged && (isOut(pos[axis], nextBound) || isOut(anim.target, nextBound) || anim.bounds !== undefined)) {
        planAxisRelease(axis, vel[axis], now, b, true);
        return true;
      }
      return false;
    }
    if (anim) {
      if (isOut(anim.target, nextBound)) {
        settleAxisTo(axis, clampToBounds(anim.target, nextBound), vel[axis], now);
        return true;
      }
      return false;
    }
    if (isOut(pos[axis], nextBound)) {
      settleAxisTo(axis, clampToBounds(pos[axis], nextBound), 0, now);
      return true;
    }
    return false;
  };

  const reconcileAxisBounds = (curBounds: MotionBounds | undefined): void => {
    const now = curTime();
    let changed = false;
    // Reconcile scale and rotation first so dynamic bounds(pose) for x/y uses their planned resting targets
    const scaleChanged = reconcileAxis('scale', curBounds, now);
    const rotChanged = reconcileAxis('rotationRad', curBounds, now);
    if (scaleChanged || rotChanged) changed = true;
    const spatialBounds =
      typeof opts.bounds === 'function' &&
      (scaleChanged || rotChanged || anims.scale !== null || anims.rotationRad !== null)
        ? targetBoundsFor(
            {
              scale: anims.scale?.target ?? pos.scale,
              rotationRad: anims.rotationRad?.target ?? pos.rotationRad,
            },
            curBounds,
          )
        : curBounds;
    if (reconcileAxis('x', spatialBounds, now)) changed = true;
    if (reconcileAxis('y', spatialBounds, now)) changed = true;
    if (changed) {
      animGen++;
      ensureRunning();
    }
  };

  const applyOptionsUpdate = (next: MotionOptions, replace: boolean) => {
    if (disposed) return;
    if (next.ticker && next.ticker !== ticker) {
      // Rebase clock whenever an animation is running — including inside tick() where frameId is temporarily null
      if (frameId !== null || computeAnimPhase() !== 'idle') {
        clockShift += ticker.now() - next.ticker.now();
      } else {
        clockShift = 0;
      }
      if (frameId !== null) ticker.cancelFrame(frameId);
      ticker = next.ticker;
      if (frameId !== null) frameId = ticker.requestFrame(tick);
    }
    opts = replace ? { ...next } : { ...opts, ...next };
    if ((replace || 'bounds' in next) && phase !== 'dragging') {
      const b = resolveBounds();
      syncOverscroll(b);
      reconcileAxisBounds(b);
    }
  };

  const applyAxisBound = (axis: AxisKey, resolved: MotionBounds | undefined): void => {
    const bounds = resolved?.[axis];
    const dim = resolveRubberDim(opts.rubberBand, axis, bounds);
    applyBound(raw[axis], bounds, dim, axisFloor(axis));
    pos[axis] = boundVal;
    // Under hard clamping (rubberBand: false), keep raw pinned to the bound so reversing moves immediately
    if (dim <= 0) raw[axis] = boundVal;
    if (axis !== 'rotationRad') over[axis] = boundOver;
  };

  const applyMove = (delta: MotionDelta, focal?: MotionFocalAnchor): void => {
    if (disposed) return;
    if (phase !== 'dragging') {
      clearAnims();
      syncRawFromPos();
    }
    phase = 'dragging';

    const dx = finiteOr(delta.deltaX, 0);
    const dy = finiteOr(delta.deltaY, 0);
    const ds = finiteOr(delta.deltaScale, 1);
    const dRot = finiteOr(delta.deltaRotationRad, 0);
    const prevPosX = pos.x;
    const prevPosY = pos.y;
    const prevScale = pos.scale;
    const prevRot = pos.rotationRad;

    if (ds > 0 && ds !== 1) raw.scale = Math.max(MIN_SCALE_FLOOR, raw.scale * ds);
    raw.rotationRad += dRot;

    let resolved = resolveBounds();
    applyAxisBound('scale', resolved);
    applyAxisBound('rotationRad', resolved);
    // Re-resolve dynamic bounds once after scale/rotation if either changed, preserving 1x bounds() on pan-only moves
    if (pos.scale !== prevScale || pos.rotationRad !== prevRot) {
      resolved = resolveBounds();
    }

    let effDx = dx;
    let effDy = dy;
    if (focal && ds > 0 && prevScale > 0) {
      const actualRatio = pos.scale / prevScale;
      const actualDRot = pos.rotationRad - prevRot;
      const camPrevX = focal.payloadX - dx;
      const camPrevY = focal.payloadY - dy;
      if (
        actualRatio !== ds ||
        actualDRot !== dRot ||
        ((actualRatio !== 1 || actualDRot !== 0) && (camPrevX !== prevPosX || camPrevY !== prevPosY))
      ) {
        const ux = focal.payloadX - focal.anchorX;
        const uy = focal.payloadY - focal.anchorY;
        const invCos = Math.cos(dRot);
        const invSin = Math.sin(dRot);
        const pDx = (ux * invCos + uy * invSin) / ds;
        const pDy = (-ux * invSin + uy * invCos) / ds;
        const vx = prevPosX - camPrevX + pDx;
        const vy = prevPosY - camPrevY + pDy;
        const actCos = Math.cos(actualDRot);
        const actSin = Math.sin(actualDRot);
        const nextX = focal.anchorX + (vx * actCos - vy * actSin) * actualRatio;
        const nextY = focal.anchorY + (vx * actSin + vy * actCos) * actualRatio;
        if (Number.isFinite(nextX) && Number.isFinite(nextY)) {
          effDx = nextX - prevPosX;
          effDy = nextY - prevPosY;
        }
      }
    }

    raw.x += effDx;
    raw.y += effDy;
    applyAxisBound('x', resolved);
    applyAxisBound('y', resolved);
    emitUpdate();
  };

  const controller: MotionController = {
    get state() {
      return snapshot();
    },
    grab() {
      if (disposed) return;
      clearAnims();
      syncRawFromPos();
      phase = 'dragging';
    },
    move(delta) {
      applyMove(delta);
    },
    release(velocity = {}) {
      if (disposed) return;
      clearAnims();
      let vx = finiteOr(velocity.vx, 0);
      let vy = finiteOr(velocity.vy, 0);
      // Clamp 2D fling speed Euclideanly so diagonal flings preserve their exact heading angle
      const speed = Math.hypot(vx, vy);
      if (speed > MAX_FLING_VEL) {
        const scale = MAX_FLING_VEL / speed;
        vx *= scale;
        vy *= scale;
      }
      const now = curTime();
      const curBounds = resolveBounds();
      const settledScale = planAxisRelease('scale', 0, now, curBounds);
      const settledRot = planAxisRelease('rotationRad', 0, now, curBounds);
      // Evaluate dynamic spatial bounds at the planned resting scale & rotation (including snaps)
      const spatialBounds = targetBoundsFor({ scale: settledScale, rotationRad: settledRot }, curBounds);
      planAxisRelease('x', vx, now, spatialBounds);
      planAxisRelease('y', vy, now, spatialBounds);
      ensureRunning();
    },
    fling(velocity) {
      controller.release(velocity);
    },
    animateTo(target, velocity = {}) {
      if (disposed) return;
      const prevVel = { ...vel };
      clearAnims();
      const now = curTime();
      const b = targetBoundsFor(target);

      for (const axis of AXES) {
        const clamped = resolveAxisTarget(axis, target, b);
        if (clamped === undefined) continue;
        const rawV = axis === 'x' ? (velocity.vx ?? prevVel.x) : axis === 'y' ? (velocity.vy ?? prevVel.y) : prevVel[axis];
        settleAxisTo(axis, clamped, finiteOr(rawV, 0), now);
      }
      ensureRunning();
    },
    zoomTo(scale, focal, origin) {
      if (disposed || Number.isNaN(scale)) return;
      const s = clampTarget('scale', scale, resolveBounds());
      if (!Number.isFinite(s)) return;
      if (!focal || !Number.isFinite(focal.x + focal.y)) return controller.animateTo({ scale: s });
      const ratio = s / Math.max(MIN_SCALE_FLOOR, pos.scale);
      const fx = focal.x - (origin?.x ?? 0);
      const fy = focal.y - (origin?.y ?? 0);
      controller.animateTo({ x: (pos.x - fx) * ratio + fx, y: (pos.y - fy) * ratio + fy, scale: s });
    },
    jumpTo(target) {
      if (disposed) return;
      clearAnims();
      const prevScale = pos.scale;
      const prevRot = pos.rotationRad;
      const b = targetBoundsFor(target);
      for (const axis of AXES) {
        const clamped = resolveAxisTarget(axis, target, b);
        if (clamped !== undefined) setAxisRest(axis, clamped);
      }
      syncOverscroll(pos.scale === prevScale && pos.rotationRad === prevRot ? b : undefined);
      phase = 'idle';
      emitUpdate();
    },
    updateOptions(next) {
      applyOptionsUpdate(next, false);
    },
    stop() {
      clearAnims();
      phase = 'idle';
    },
    dispose() {
      disposed = true;
      controller.stop();
      opts = {};
    },
  };

  MOTION_BRIDGES.set(controller, {
    setAutoReducedMotion: (value: boolean) => {
      autoReducedMotion = value;
    },
    replaceOptions: (next: MotionOptions) => {
      applyOptionsUpdate(next, true);
    },
    moveWithFocal: (delta: MotionDelta, focal: MotionFocalAnchor) => {
      applyMove(delta, focal);
    },
  });

  return controller;
}
