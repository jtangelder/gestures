import { finiteOr, TAU } from './shared.js';

export interface OneEuroFilter2DOptions {
  readonly minCutoff?: number;
  readonly beta?: number;
  readonly dCutoff?: number;
}

export interface FilterSample {
  readonly x: number;
  readonly y: number;
  readonly timeStamp: number;
}

export interface FilteredPoint {
  readonly x: number;
  readonly y: number;
}

export type OneEuroFilterOptions = OneEuroFilter2DOptions;

/** Scalar 1D 1-Euro low-pass filter with dt <= 0 guard and division-free high-rate stability. */
export class OneEuroFilter {
  readonly #minC: number;
  readonly #beta: number;
  readonly #dC: number;
  #init = false;
  #t = 0;
  #x = 0;
  #dx = 0;

  constructor(options: OneEuroFilterOptions = {}) {
    const minC = finiteOr(options.minCutoff, 1.0);
    const beta = finiteOr(options.beta, 0.007);
    const dC = finiteOr(options.dCutoff, 1.0);
    this.#minC = minC > 0 ? minC : 1.0;
    this.#beta = beta >= 0 ? beta : 0.007;
    this.#dC = dC > 0 ? dC : 1.0;
  }

  /** Filters a scalar `value` at timestamp `timeStamp` (ms). */
  filter(value: number, timeStamp: number): number {
    if (!Number.isFinite(value + timeStamp)) return this.#x;
    if (!this.#init) {
      this.#init = true;
      this.#t = timeStamp;
      this.#x = value;
      this.#dx = 0;
    } else {
      const dt = (timeStamp - this.#t) * 0.001;
      if (dt > 0) {
        const kd = TAU * this.#dC;
        this.#dx = (this.#dx + kd * (value - this.#x)) / (1 + kd * dt);
        const r = TAU * (this.#minC + this.#beta * Math.abs(this.#dx)) * dt;
        const a = r > 0 ? 1 / (1 + 1 / r) : 0;
        this.#x += a * (value - this.#x);
        this.#t = timeStamp;
      }
    }
    return this.#x;
  }

  reset(): void {
    this.#init = false;
    this.#t = this.#x = this.#dx = 0;
  }
}

/** Vector-coupled isotropic 2D 1-Euro low-pass filter with dt <= 0 and division-free high-rate stability. */
export class OneEuroFilter2D {
  readonly #minC: number;
  readonly #beta: number;
  readonly #dC: number;
  #init = false;
  #t = 0;
  #x = 0;
  #y = 0;
  #dx = 0;
  #dy = 0;

  constructor(options: OneEuroFilter2DOptions = {}) {
    const minC = finiteOr(options.minCutoff, 1.0);
    const beta = finiteOr(options.beta, 0.007);
    const dC = finiteOr(options.dCutoff, 1.0);
    this.#minC = minC > 0 ? minC : 1.0;
    this.#beta = beta >= 0 ? beta : 0.007;
    this.#dC = dC > 0 ? dC : 1.0;
  }

  /** Filters a `{ x, y, timeStamp }` sample (timeStamp in ms) without mutating the input. */
  filter(sample: FilterSample): FilteredPoint {
    const { x, y, timeStamp } = sample;
    if (!Number.isFinite(x + y + timeStamp)) {
      return { x: this.#x, y: this.#y };
    }
    if (!this.#init) {
      this.#init = true;
      this.#t = timeStamp;
      this.#x = x;
      this.#y = y;
      this.#dx = this.#dy = 0;
    } else {
      const dt = (timeStamp - this.#t) * 0.001;
      if (dt > 0) {
        // Division-free exact identity for low-pass derivative avoids (dx / dt) overflow on tiny dt
        const kd = TAU * this.#dC;
        const inv = 1 / (1 + kd * dt);
        this.#dx = (this.#dx + kd * (x - this.#x)) * inv;
        this.#dy = (this.#dy + kd * (y - this.#y)) * inv;
        const r = TAU * (this.#minC + this.#beta * Math.hypot(this.#dx, this.#dy)) * dt;
        const a = r > 0 ? 1 / (1 + 1 / r) : 0;
        this.#x += a * (x - this.#x);
        this.#y += a * (y - this.#y);
        this.#t = timeStamp;
      }
    }
    return { x: this.#x, y: this.#y };
  }

  reset(): void {
    this.#init = false;
    this.#t = this.#x = this.#y = this.#dx = this.#dy = 0;
  }
}
