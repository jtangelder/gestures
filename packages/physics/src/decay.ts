export const IOS_DECEL_NORMAL = 0.998;
export const IOS_DECEL_FAST = 0.99;

export interface DecaySample {
  readonly value: number;
  readonly velocity: number;
}

export interface DecayBoundaryHit {
  readonly hit: boolean;
  readonly timeSec: number;
  readonly velocity: number;
}

export interface AndroidSplineResult {
  readonly distance: number;
  readonly durationMs: number;
}

const DECEL_RATE = Math.log(0.78) / Math.log(0.9);
const INFLEXION = 0.35;

const rateK = (d: number): number => -1000 * Math.log(Math.min(1 - 1e-6, Math.max(1e-6, d)));

/** Analytical landing position for continuous iOS exponential decay. */
export function projectDecay(position: number, velocity: number, decelRate = IOS_DECEL_NORMAL): number {
  if (!Number.isFinite(position) || !Number.isFinite(velocity) || !Number.isFinite(decelRate)) {
    return Number.isFinite(position) ? position : 0;
  }
  const out = position + velocity / rateK(decelRate);
  return Number.isFinite(out) ? out : position;
}

/** Evaluates position and velocity at timeSec >= 0 under continuous iOS decay. */
export function sampleDecay(
  position: number,
  velocity: number,
  timeSec: number,
  decelRate = IOS_DECEL_NORMAL,
): DecaySample {
  if (!Number.isFinite(position) || !Number.isFinite(velocity) || !Number.isFinite(timeSec) || !Number.isFinite(decelRate)) {
    return { value: Number.isFinite(position) ? position : 0, velocity: 0 };
  }
  if (timeSec <= 0) return { value: position, velocity };
  const k = rateK(decelRate);
  const e = Math.exp(-k * timeSec);
  return { value: position + (velocity / k) * (1 - e), velocity: velocity * e };
}

/** Exact time and impact velocity when an exponential decay trajectory reaches boundary. */
export function decayHitBoundary(
  position: number,
  velocity: number,
  boundary: number,
  decelRate = IOS_DECEL_NORMAL,
): DecayBoundaryHit {
  if (
    !Number.isFinite(position) ||
    !Number.isFinite(velocity) ||
    !Number.isFinite(boundary) ||
    !Number.isFinite(decelRate)
  ) {
    return { hit: false, timeSec: Infinity, velocity: 0 };
  }
  const delta = boundary - position;
  if (delta === 0) return { hit: true, timeSec: 0, velocity };
  if (velocity === 0 || delta * velocity < 0) return { hit: false, timeSec: Infinity, velocity: 0 };
  const k = rateK(decelRate);
  const rem = 1 - (k * delta) / velocity;
  if (!(rem > 0)) return { hit: false, timeSec: Infinity, velocity: 0 };
  return { hit: true, timeSec: -Math.log(rem) / k, velocity: velocity * rem };
}

/** AOSP OverScroller super-linear power-law fling spline (distance ~ |v|^1.7363). */
export function projectAndroidSpline(
  velocity: number,
  friction = 0.015,
  ppi = 160,
): AndroidSplineResult {
  if (
    !Number.isFinite(velocity) ||
    velocity === 0 ||
    !Number.isFinite(friction) ||
    !(friction > 0) ||
    !Number.isFinite(ppi) ||
    !(ppi > 0)
  ) {
    return { distance: 0, durationMs: 0 };
  }
  const phys = 9.80665 * 39.37 * ppi * 0.84;
  const fPhys = Math.max(1e-6, friction * phys);
  // Clamp extreme synthetic velocities so exp((DECEL_RATE / (DECEL_RATE - 1)) * l) stays finite
  const vAbs = Math.min(1e12, Math.abs(velocity));
  const l = Math.log((INFLEXION * vAbs) / fPhys);
  const dm1 = DECEL_RATE - 1;
  return {
    distance: Math.sign(velocity) * fPhys * Math.exp((DECEL_RATE / dm1) * l),
    durationMs: 1000 * Math.exp(l / dm1),
  };
}
