import { TAU } from './shared.js';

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
  #inner: OneEuroFilter2D;

  constructor(options: OneEuroFilterOptions = {}) {
    this.#inner = new OneEuroFilter2D(options);
  }

  /** Filters a scalar `value` at timestamp `timeStamp` (ms). */
  filter(value: number, timeStamp: number): number {
    return this.#inner.filter({ x: value, y: 0, timeStamp }).x;
  }

  reset(): void {
    this.#inner.reset();
  }
}

/** Vector-coupled isotropic 2D 1-Euro low-pass filter with dt <= 0 and division-free high-rate stability. */
export class OneEuroFilter2D {
  #minC: number;
  #beta: number;
  #dC: number;
  #init = false;
  #t = 0;
  #x = 0;
  #y = 0;
  #dx = 0;
  #dy = 0;

  constructor(options: OneEuroFilter2DOptions = {}) {
    this.#minC =
      options.minCutoff !== undefined && Number.isFinite(options.minCutoff) && options.minCutoff > 0
        ? options.minCutoff
        : 1.0;
    this.#beta = options.beta !== undefined && Number.isFinite(options.beta) && options.beta >= 0 ? options.beta : 0.007;
    this.#dC =
      options.dCutoff !== undefined && Number.isFinite(options.dCutoff) && options.dCutoff > 0 ? options.dCutoff : 1.0;
  }

  /** Filters a `{ x, y, timeStamp }` sample (timeStamp in ms) without mutating the input. */
  filter(sample: FilterSample): FilteredPoint {
    const { x, y, timeStamp } = sample;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(timeStamp)) {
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
