import { finiteOr, isFin } from './shared.js';

export const IOS_DECEL_NORMAL = 0.998;
export const IOS_DECEL_FAST = 0.99;

export interface DecaySample {
  readonly value: number;
  readonly velocity: number;
}

export type DecayBoundaryHit =
  | { readonly hit: true; readonly timeMs: number; readonly velocity: number }
  | { readonly hit: false };

export interface AndroidSplineResult {
  readonly distance: number;
  readonly durationMs: number;
}

const DECEL_RATE = Math.log(0.78) / Math.log(0.9);
const INFLEXION = 0.35;

const rateK = (d: number): number => -1000 * Math.log(Math.min(1 - 1e-6, Math.max(1e-6, d)));

/** Analytical landing position for continuous iOS exponential decay (velocity in px/s). */
export function projectDecay(position: number, velocity: number, decelRate = IOS_DECEL_NORMAL): number {
  if (!isFin(position) || !isFin(velocity) || !isFin(decelRate)) return finiteOr(position, 0);
  const out = position + velocity / rateK(decelRate);
  return isFin(out) ? out : position;
}

/** Evaluates position and velocity (px/s) at elapsed `timeMs >= 0` under continuous iOS decay. */
export function sampleDecay(
  position: number,
  velocity: number,
  timeMs: number,
  decelRate = IOS_DECEL_NORMAL,
): DecaySample {
  if (!isFin(position) || !isFin(velocity) || !isFin(decelRate) || Number.isNaN(timeMs)) {
    return { value: finiteOr(position, 0), velocity: 0 };
  }
  if (timeMs <= 0) return { value: position, velocity };
  // For timeMs === Infinity, Math.exp(-Infinity) === 0 converges naturally to asymptotic landing
  const k = rateK(decelRate);
  const e = Math.exp(-k * timeMs * 0.001);
  const value = position + (velocity / k) * (1 - e);
  return { value: isFin(value) ? value : position, velocity: velocity * e };
}

/** Exact impact time (ms) and velocity (px/s) when an exponential decay trajectory reaches `boundary`. */
export function decayHitBoundary(
  position: number,
  velocity: number,
  boundary: number,
  decelRate = IOS_DECEL_NORMAL,
): DecayBoundaryHit {
  if (isFin(position) && isFin(velocity) && isFin(boundary) && isFin(decelRate)) {
    const delta = boundary - position;
    if (delta === 0) return { hit: true, timeMs: 0, velocity };
    if (velocity !== 0 && delta * velocity > 0) {
      const k = rateK(decelRate);
      const rem = 1 - (k * delta) / velocity;
      if (rem > 0) return { hit: true, timeMs: (-Math.log(rem) / k) * 1000, velocity: velocity * rem };
    }
  }
  return { hit: false };
}

/** AOSP OverScroller super-linear power-law fling spline (distance ~ |v|^1.7363); defaults to CSS 96 ppi. */
export function projectAndroidSpline(
  velocity: number,
  friction = 0.015,
  ppi = 96,
): AndroidSplineResult {
  const fPhys = friction * ppi * (9.80665 * 39.37 * 0.84);
  if (isFin(velocity) && velocity !== 0 && friction > 0 && ppi > 0 && isFin(fPhys) && fPhys > 0) {
    const clamped = Math.max(1e-6, fPhys);
    const l = Math.log((INFLEXION * Math.min(1e12, Math.abs(velocity))) / clamped);
    const dm1 = DECEL_RATE - 1;
    const distance = Math.sign(velocity) * clamped * Math.exp((DECEL_RATE / dm1) * l);
    const durationMs = 1000 * Math.exp(l / dm1);
    if (isFin(distance) && isFin(durationMs)) return { distance, durationMs };
  }
  return { distance: 0, durationMs: 0 };
}
