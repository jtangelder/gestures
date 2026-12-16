import { finiteOr, isFin, nonNegOr, TAU } from './shared.js';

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

/** Closed-form analytical WWDC23 (durationMs, bounce) spring with C1-continuous retargeting. */
export class Spring {
  #w0: number;
  #zeta: number;
  #from: number;
  #to: number;
  #v0: number;
  #eps: number;
  #veps: number;
  #reduced: boolean;

  constructor(options: SpringOptions) {
    const durMs = Math.min(1e9, Math.max(0.1, finiteOr(options.durationMs, 500)));
    const bounce = Math.min(0.99, Math.max(-0.99, finiteOr(options.bounce, 0)));
    this.#w0 = TAU / (durMs * 0.001);
    this.#zeta = bounce >= 0 ? 1 - bounce : 1 / (1 + bounce);
    this.#from = finiteOr(options.from, 0);
    this.#to = finiteOr(options.to, 0);
    this.#v0 = finiteOr(options.velocity, 0);
    this.#eps = nonNegOr(options.precision, 1e-2);
    this.#veps = nonNegOr(options.velocityPrecision, 1e-1);
    this.#reduced = options.reducedMotion ?? false;
  }

  /** Current target value of the spring. */
  get to(): number {
    return this.#to;
  }

  /** Evaluates position and velocity (units/sec) at elapsed `timeMs >= 0`. */
  evaluate(timeMs: number): SpringSample {
    const to = this.#to;
    let y = 0;
    let v = 0;

    if (!this.#reduced) {
      const y0 = this.#from - to;
      const v0 = this.#v0;
      // Also catches NaN safely without entering transcendental evaluation
      if (!(timeMs > 0)) {
        y = y0;
        v = v0;
      } else {
        const t = timeMs * 0.001;
        const w0 = this.#w0;
        const z = this.#zeta;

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

    if (!isFin(y) || !isFin(v) || (Math.abs(y) <= this.#eps && Math.abs(v) <= this.#veps)) {
      return { value: to, velocity: 0, done: true };
    }
    return { value: to + y, velocity: v, done: false };
  }

  /**
   * Smoothly retargets the spring at `atTimeMs`, resetting the local time origin to `0 ms`
   * while preserving C1 position and velocity continuity (or overriding velocity if given).
   */
  retarget(nextTo: number, atTimeMs: number, velocity?: number): void {
    const cur = this.evaluate(atTimeMs);
    this.#from = cur.value;
    this.#v0 = finiteOr(velocity, cur.velocity);
    if (isFin(nextTo)) this.#to = nextTo;
  }
}
