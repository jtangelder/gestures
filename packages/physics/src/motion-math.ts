import { decayHitBoundary, IOS_DECEL_FAST, IOS_DECEL_NORMAL, sampleDecay, type projectAndroidSpline } from './decay.js';
import { rubberBand, rubberBandInverse } from './rubber-band.js';
import { finiteOr } from './shared.js';
import { SPRING_BOUNCY, SPRING_SMOOTH, SPRING_SNAPPY, type SpringPreset } from './spring.js';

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
export type AxisKey = 'x' | 'y' | 'scale' | 'rotationRad';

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
  | Partial<Record<AxisKey, boolean | number>>;

/** Structural AbortSignal subset so `@gestures/physics` stays pure ES2022 with zero DOM globals. */
export interface MotionAbortSignal {
  readonly aborted: boolean;
  addEventListener(type: 'abort', listener: () => void, options?: { readonly once?: boolean }): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

/** Evaluates to `{ readonly [Symbol.dispose]: () => void }` when `ESNext.Disposable` is in `lib`, or empty under pure ES2022. */
export type MaybeDisposable = SymbolConstructor extends { readonly dispose: infer S extends symbol }
  ? { readonly [K in S]: () => void }
  : Record<never, never>;

export interface FormatPoseOptions {
  readonly translatePrecision?: number;
  readonly scalePrecision?: number;
  readonly rotatePrecision?: number;
}

export interface BoundaryImpact {
  readonly bound: number;
  readonly timeMs: number;
  readonly velocity: number;
}

export interface CoastFrame {
  readonly value: number;
  readonly velocity: number;
  readonly done: boolean;
}

interface GlobalTickerHost {
  requestAnimationFrame?: (cb: (now: number) => void) => number;
  cancelAnimationFrame?: (id: number) => void;
  performance?: { now(): number };
  setTimeout?: (cb: () => void, ms: number) => unknown;
  clearTimeout?: (id: unknown) => void;
}

export const DEFAULT_RUBBER_DIM = 80;
export const MAX_FLING_VEL = 3600;
export const MIN_DECAY_LAUNCH_VEL = 60;
export const DECAY_STOP_VEL = 12;
export const MIN_SCALE_FLOOR = 0.05;
const ANDROID_SPLINE_INFLECTION = 0.35;
const ANDROID_SPLINE_EXP = 1 / ANDROID_SPLINE_INFLECTION;
const ANDROID_DECAY_SENTINEL = -1;
export const OVERSCROLL_RELEASE_DAMPING = 0.35;
export const WALL_IMPACT_DAMPING = 0.45;
export const AXES: readonly AxisKey[] = ['scale', 'rotationRad', 'x', 'y'];
const RAD_TO_DEG = 180 / Math.PI;
// Cap inverted overscroll so grabbing a deep wall-bounce or shrunk-bound pose never hits the rubberBandInverse singularity
const MAX_INVERT_RATIO = 0.9;

export const isOut = (value: number, bounds?: AxisBounds): boolean =>
  Boolean(bounds && (value < bounds[0] || value > bounds[1]));

export const sameAxisBounds = (a?: AxisBounds, b?: AxisBounds): boolean =>
  a === b || (a !== undefined && b !== undefined && a[0] === b[0] && a[1] === b[1]);

export function createDefaultTicker(): MotionTicker {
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

export function resolveSpring(opt?: MotionSpringOption): MotionSpringConfig {
  return !opt || opt === 'snappy' ? SPRING_SNAPPY : opt === 'smooth' ? SPRING_SMOOTH : opt === 'bouncy' ? SPRING_BOUNCY : opt;
}

/** Returns 0 for disabled, ANDROID_DECAY_SENTINEL (-1) for Android spline, or >0 iOS decel rate. */
export function resolveDecay(opt?: MotionDecayOption): number {
  if (opt === false) return 0;
  if (opt === 'android') return ANDROID_DECAY_SENTINEL;
  return opt === 'fast'
    ? IOS_DECEL_FAST
    : typeof opt === 'object' && opt !== null
      ? Math.max(1e-6, finiteOr(opt.rate, IOS_DECEL_NORMAL))
      : IOS_DECEL_NORMAL;
}

export function resolveRubberDim(opt: RubberBandConfig | undefined, axis: AxisKey, bounds?: AxisBounds): number {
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

export function clampToBounds(value: number, bounds?: AxisBounds): number {
  if (!bounds) return value;
  return value < bounds[0] ? bounds[0] : value > bounds[1] ? bounds[1] : value;
}

export const clampFloor = (value: number, minFloor?: number): number =>
  minFloor !== undefined && value < minFloor ? minFloor : value;

export const boundOut = { value: 0, over: 0 };

export function applyBound(raw: number, bounds: AxisBounds | undefined, rubberDim: number, minFloor?: number): void {
  if (!bounds) {
    boundOut.value = clampFloor(raw, minFloor);
    boundOut.over = 0;
    return;
  }
  const [min, max] = bounds;
  if (raw > max) {
    boundOut.over = rubberDim > 0 ? rubberBand(raw - max, rubberDim) : 0;
    boundOut.value = max + boundOut.over;
    return;
  }
  if (raw < min) {
    const over = rubberDim > 0 ? rubberBand(raw - min, rubberDim) : 0;
    boundOut.value = clampFloor(min + over, minFloor);
    boundOut.over = boundOut.value - min;
    return;
  }
  boundOut.value = raw;
  boundOut.over = 0;
}

export function invertBound(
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

export function resolveSnap(snap: SnapAxis, projected: number, current: number, velocity: number): number {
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

/** Analytical boundary collision time & impact velocity for both Android spline and iOS exponential decay. */
export function computeBoundaryImpact(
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
export function sampleCoastFrame(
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

/** Formats a pose into a GPU-composited CSS `transform` string, omitting identity `scale` and `rotate` terms. */
export function formatPose(pose: Partial<MotionPose>, options: FormatPoseOptions = {}): string {
  const x = finiteOr(pose.x, 0);
  const y = finiteOr(pose.y, 0);
  const scale = finiteOr(pose.scale, 1);
  const rotDeg = finiteOr(pose.rotationRad, 0) * RAD_TO_DEG;
  const tp = options.translatePrecision ?? 1;
  const sp = options.scalePrecision ?? 3;
  const rp = options.rotatePrecision ?? 1;
  const scaleEps = 0.5 * 10 ** -sp;
  const rotEps = 0.5 * 10 ** -rp;
  let out = `translate3d(${x.toFixed(tp)}px, ${y.toFixed(tp)}px, 0)`;
  if (Math.abs(scale - 1) >= scaleEps) out += ` scale(${scale.toFixed(sp)})`;
  if (Math.abs(rotDeg) >= rotEps) out += ` rotate(${rotDeg.toFixed(rp)}deg)`;
  return out;
}
