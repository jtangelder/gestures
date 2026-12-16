export interface OneEuroFilter2DOptions {
  readonly minCutoff?: number;
  readonly beta?: number;
  readonly dCutoff?: number;
}

export interface FilteredPoint {
  readonly x: number;
  readonly y: number;
}

const alpha = (cutoff: number, dt: number): number => {
  const r = 2 * Math.PI * cutoff * dt;
  return r > 0 ? 1 / (1 + 1 / r) : 0;
};

const nonNeg = (v: number | undefined, fallback: number): number =>
  v !== undefined && Number.isFinite(v) ? Math.max(0, v) : fallback;

/** Vector-coupled isotropic 2D 1-Euro low-pass filter with dt <= 0 and tiny-dt overflow guards. */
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

  constructor(o: OneEuroFilter2DOptions = {}) {
    this.#minC = nonNeg(o.minCutoff, 1.0);
    this.#beta = nonNeg(o.beta, 0.007);
    this.#dC = nonNeg(o.dCutoff, 1.0);
  }

  filter(timeStampMs: number, x: number, y: number): FilteredPoint {
    if (!Number.isFinite(timeStampMs) || !Number.isFinite(x) || !Number.isFinite(y)) {
      return { x: this.#x, y: this.#y };
    }
    if (!this.#init) {
      this.#init = true;
      this.#t = timeStampMs;
      this.#x = x;
      this.#y = y;
      this.#dx = 0;
      this.#dy = 0;
      return { x, y };
    }
    const dtMs = timeStampMs - this.#t;
    if (dtMs <= 0) return { x: this.#x, y: this.#y };
    const dt = dtMs * 0.001;
    // Division-free exact identity for low-pass derivative avoids (dx / dt) overflow on tiny dt
    const kd = 2 * Math.PI * this.#dC;
    const inv = 1 / (1 + kd * dt);
    this.#dx = (this.#dx + kd * (x - this.#x)) * inv;
    this.#dy = (this.#dy + kd * (y - this.#y)) * inv;
    const a = alpha(this.#minC + this.#beta * Math.hypot(this.#dx, this.#dy), dt);
    this.#x += a * (x - this.#x);
    this.#y += a * (y - this.#y);
    this.#t = timeStampMs;
    return { x: this.#x, y: this.#y };
  }

  reset(): void {
    this.#init = false;
    this.#dx = 0;
    this.#dy = 0;
  }
}
