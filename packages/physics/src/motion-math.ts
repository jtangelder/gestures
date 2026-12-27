import { decayHitBoundary, IOS_DECEL_FAST, IOS_DECEL_NORMAL, sampleDecay } from './decay.js';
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
  | { readonly rate: number };

export interface MotionSpringConfig extends Partial<SpringPreset> {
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
const ABS_MIN_SCALE_FLOOR = 1e-4;
export const boundMin = (bounds: AxisBounds): number => (bounds[0] <= bounds[1] ? bounds[0] : bounds[1]);
export const boundMax = (bounds: AxisBounds): number => (bounds[0] <= bounds[1] ? bounds[1] : bounds[0]);

export const scaleFloorFor = (bounds?: MotionBounds): number => {
  const min = bounds?.scale ? boundMin(bounds.scale) : undefined;
  return min !== undefined && Number.isFinite(min) && min > 0 && min < MIN_SCALE_FLOOR
    ? Math.max(ABS_MIN_SCALE_FLOOR, min)
    : MIN_SCALE_FLOOR;
};
export const OVERSCROLL_RELEASE_DAMPING = 0.35;
export const WALL_IMPACT_DAMPING = 0.45;
export const AXES: readonly AxisKey[] = ['scale', 'rotationRad', 'x', 'y'];
// Cap inverted overscroll so grabbing a deep wall-bounce or shrunk-bound pose never hits the rubberBandInverse singularity
const MAX_INVERT_RATIO = 0.9;

export const axisOverscroll = (value: number, bounds?: AxisBounds): number => {
  if (!bounds) return 0;
  const min = boundMin(bounds);
  const max = boundMax(bounds);
  return value > max ? value - max : value < min ? value - min : 0;
};

export const isOut = (value: number, bounds?: AxisBounds): boolean =>
  Boolean(bounds && (value < boundMin(bounds) || value > boundMax(bounds)));

export const sameAxisBounds = (a?: AxisBounds, b?: AxisBounds): boolean =>
  a === b || (a !== undefined && b !== undefined && boundMin(a) === boundMin(b) && boundMax(a) === boundMax(b));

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

export function resolveSpring(opt?: MotionSpringOption): SpringPreset & MotionSpringConfig {
  if (!opt || opt === 'snappy') return SPRING_SNAPPY;
  if (opt === 'smooth') return SPRING_SMOOTH;
  if (opt === 'bouncy') return SPRING_BOUNCY;
  return { ...SPRING_SNAPPY, ...opt };
}

/** Returns 0 for disabled or >0 exponential decel rate. */
export function resolveDecay(opt?: MotionDecayOption): number {
  if (opt === false) return 0;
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
    const span = boundMax(bounds) - boundMin(bounds);
    return Number.isFinite(span) ? Math.max(0.25, span * 0.4) : 1;
  }
  if (axis === 'rotationRad') return Math.PI / 3;
  return DEFAULT_RUBBER_DIM;
}

export function clampToBounds(value: number, bounds?: AxisBounds): number {
  if (!bounds) return value;
  const min = boundMin(bounds);
  const max = boundMax(bounds);
  return value < min ? min : value > max ? max : value;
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
  const min = boundMin(bounds);
  const max = boundMax(bounds);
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
  const min = boundMin(bounds);
  const max = boundMax(bounds);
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

/** Analytical boundary collision time & impact velocity for exponential decay. */
export function computeBoundaryImpact(
  current: number,
  v: number,
  bounds: AxisBounds,
  rate: number,
): BoundaryImpact | null {
  const bound = v >= 0 ? boundMax(bounds) : boundMin(bounds);
  const hit = decayHitBoundary(current, v, bound, rate);
  return hit.hit ? { bound, timeMs: hit.timeMs, velocity: hit.velocity } : null;
}

/** Evaluates a single coasting frame for exponential decay. */
export function sampleCoastFrame(
  current: number,
  v: number,
  elapsedMs: number,
  rate: number,
): CoastFrame {
  const sample = sampleDecay(current, v, elapsedMs, rate);
  return Math.abs(sample.velocity) < DECAY_STOP_VEL
    ? { value: sample.value, velocity: 0, done: true }
    : { value: sample.value, velocity: sample.velocity, done: false };
}
