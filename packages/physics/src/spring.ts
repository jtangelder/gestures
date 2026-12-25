import { finiteOr, TAU } from './shared.js';

export interface SpringPreset {
  readonly durationMs: number;
  readonly bounce: number;
}

const freezePreset = (bounce: number): SpringPreset =>
  /* @__PURE__ */ Object.freeze({ durationMs: 500, bounce });

export const SPRING_SMOOTH: SpringPreset = /* @__PURE__ */ freezePreset(0);
export const SPRING_SNAPPY: SpringPreset = /* @__PURE__ */ freezePreset(0.15);
export const SPRING_BOUNCY: SpringPreset = /* @__PURE__ */ freezePreset(0.3);

export interface SpringOptions {
  /** Perceptual settling duration in milliseconds (default 500 ms). */
  readonly durationMs?: number;
  /** Damping feel in [-0.99, 0.99]: 0 = critically damped, >0 = bouncy, <0 = overdamped. */
  readonly bounce?: number;
  readonly from: number;
  readonly to: number;
  /** Initial velocity in units per second (matches recognizer `vx`/`vy`). */
  readonly velocity?: number;
  readonly precision?: number;
  readonly velocityPrecision?: number;
  readonly reducedMotion?: boolean;
}

export interface SpringSample {
  readonly value: number;
  /** Instantaneous velocity in units per second. */
  readonly velocity: number;
  readonly done: boolean;
}

/** Compiles a closed-form analytical WWDC23 (durationMs, bounce) spring evaluator. */
export function compileSpring(options: SpringOptions): (timeMs: number) => SpringSample {
  const durMs = Math.max(0.1, finiteOr(options.durationMs, 500));
  const bounce = Math.min(0.99, Math.max(-0.99, finiteOr(options.bounce, 0)));
  const w0 = TAU / (durMs * 0.001);
  const z = bounce >= 0 ? 1 - bounce : 1 / (1 + bounce);
  const from = options.from;
  const to = options.to;
  const v0 = finiteOr(options.velocity, 0);
  const precisionFloor = (v: number | undefined, fallback: number): number => {
    const n = finiteOr(v, fallback);
    return n >= 0 ? Math.max(1e-6, n) : fallback;
  };
  const eps = precisionFloor(options.precision, 1e-2);
  const veps = precisionFloor(options.velocityPrecision, 1e-1);
  const reduced = Boolean(options.reducedMotion) || !Number.isFinite(from + to);

  return (timeMs: number): SpringSample => {
    let y = 0;
    let v = 0;

    if (!reduced && Number.isFinite(timeMs)) {
      const y0 = from - to;
      if (timeMs <= 0) {
        y = y0;
        v = v0;
      } else {
        const t = timeMs * 0.001;
        if (z < 1 - 1e-6) {
          const e = Math.exp(-z * w0 * t);
          if (e !== 0) {
            const wd = w0 * Math.sqrt(1 - z * z);
            const b = (v0 + z * w0 * y0) / wd;
            const c = Math.cos(wd * t);
            const s = Math.sin(wd * t);
            y = e * (y0 * c + b * s);
            v = e * ((b * wd - y0 * z * w0) * c - (y0 * wd + b * z * w0) * s);
          }
        } else if (z <= 1 + 1e-6) {
          const e = Math.exp(-w0 * t);
          if (e !== 0) {
            const b = v0 + w0 * y0;
            y = e * (y0 + b * t);
            v = e * (b - w0 * (y0 + b * t));
          }
        } else {
          const g = w0 * Math.sqrt(z * z - 1);
          const r1 = -w0 * z + g;
          const r2 = -w0 * z - g;
          const e1 = Math.exp(r1 * t);
          const e2 = Math.exp(r2 * t);
          if (e1 !== 0 || e2 !== 0) {
            const c1 = (v0 - r2 * y0) / (2 * g);
            const c2 = (r1 * y0 - v0) / (2 * g);
            y = c1 * e1 + c2 * e2;
            v = c1 * r1 * e1 + c2 * r2 * e2;
          }
        }
      }
    }

    return Math.abs(y) <= eps && Math.abs(v) <= veps
      ? { value: to, velocity: 0, done: true }
      : { value: to + y, velocity: v, done: false };
  };
}

/** Closed-form analytical WWDC23 (durationMs, bounce) spring with C1-continuous retargeting. */
export class Spring {
  #opts: SpringOptions;
  #to: number;
  #eval: (timeMs: number) => SpringSample;

  constructor(options: SpringOptions) {
    this.#opts = options;
    this.#to = options.to;
    this.#eval = compileSpring(options);
  }

  /** Current target value of the spring. */
  get to(): number {
    return this.#to;
  }

  /** Evaluates position and velocity (units/sec) at elapsed `timeMs >= 0`. */
  evaluate(timeMs: number): SpringSample {
    return this.#eval(timeMs);
  }

  /**
   * Smoothly retargets the spring at `atTimeMs`, resetting the local time origin to `0 ms`
   * while preserving C1 position and velocity continuity (or overriding velocity if given).
   */
  retarget(nextTo: number, atTimeMs: number, velocity?: number): void {
    const cur = this.#eval(atTimeMs);
    this.#to = nextTo;
    this.#opts = { ...this.#opts, from: cur.value, to: nextTo, velocity: velocity ?? cur.velocity };
    this.#eval = compileSpring(this.#opts);
  }
}
