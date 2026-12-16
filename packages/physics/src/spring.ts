export interface SpringPreset {
  readonly duration: number;
  readonly bounce: number;
}

export const SPRING_SMOOTH: SpringPreset = { duration: 0.5, bounce: 0 };
export const SPRING_SNAPPY: SpringPreset = { duration: 0.5, bounce: 0.15 };
export const SPRING_BOUNCY: SpringPreset = { duration: 0.5, bounce: 0.3 };

export interface SpringOptions {
  readonly duration?: number;
  readonly bounce?: number;
  readonly from: number;
  readonly to: number;
  readonly velocity?: number;
  readonly precision?: number;
  readonly velocityPrecision?: number;
  readonly reducedMotion?: boolean;
}

export interface SpringSample {
  readonly value: number;
  readonly velocity: number;
  readonly done: boolean;
}

/** Closed-form analytical WWDC23 (duration, bounce) spring with C1-continuous retargeting. */
export class Spring {
  #w0: number;
  #zeta: number;
  #from: number;
  #to: number;
  #v0: number;
  #eps: number;
  #veps: number;
  #reduced: boolean;

  constructor(o: SpringOptions) {
    const rawDur = o.duration;
    const dur =
      rawDur !== undefined && Number.isFinite(rawDur)
        ? Math.min(1e6, Math.max(1e-4, rawDur))
        : SPRING_SMOOTH.duration;
    const rawBounce = o.bounce;
    const bounce =
      rawBounce !== undefined && Number.isFinite(rawBounce)
        ? Math.min(0.99, Math.max(-0.99, rawBounce))
        : SPRING_SMOOTH.bounce;
    this.#w0 = (2 * Math.PI) / dur;
    this.#zeta = bounce >= 0 ? 1 - bounce : 1 / (1 + bounce);
    this.#from = Number.isFinite(o.from) ? o.from : 0;
    this.#to = Number.isFinite(o.to) ? o.to : 0;
    this.#v0 = o.velocity !== undefined && Number.isFinite(o.velocity) ? o.velocity : 0;
    this.#eps = o.precision ?? 1e-2;
    this.#veps = o.velocityPrecision ?? 1e-1;
    this.#reduced = o.reducedMotion ?? false;
  }

  evaluate(t: number): SpringSample {
    if (this.#reduced) return { value: this.#to, velocity: 0, done: true };
    const y0 = this.#from - this.#to;
    const v0 = this.#v0;
    // Also catches NaN safely without entering transcendental evaluation
    if (!(t > 0)) {
      const done = Math.abs(y0) <= this.#eps && Math.abs(v0) <= this.#veps;
      return done ? { value: this.#to, velocity: 0, done: true } : { value: this.#from, velocity: v0, done: false };
    }

    const w0 = this.#w0;
    const z = this.#zeta;
    let y: number;
    let v: number;

    if (z < 1 - 1e-6) {
      const e = Math.exp(-z * w0 * t);
      // Avoid 0 * cos(Infinity) / 0 * sin(Infinity) = NaN for huge or infinite t
      if (e === 0) return { value: this.#to, velocity: 0, done: true };
      const wd = w0 * Math.sqrt(1 - z * z);
      const b = (v0 + z * w0 * y0) / wd;
      const c = Math.cos(wd * t);
      const s = Math.sin(wd * t);
      y = e * (y0 * c + b * s);
      v = e * ((b * wd - y0 * z * w0) * c - (y0 * wd + b * z * w0) * s);
    } else if (z <= 1 + 1e-6) {
      const e = Math.exp(-w0 * t);
      // Avoid 0 * Infinity = NaN in (y0 + b * t) * e
      if (e === 0) return { value: this.#to, velocity: 0, done: true };
      const b = v0 + w0 * y0;
      y = e * (y0 + b * t);
      v = e * (b - w0 * (y0 + b * t));
    } else {
      const g = w0 * Math.sqrt(z * z - 1);
      const r1 = -w0 * z + g;
      const r2 = -w0 * z - g;
      const e1 = Math.exp(r1 * t);
      const e2 = Math.exp(r2 * t);
      if (e1 === 0 && e2 === 0) return { value: this.#to, velocity: 0, done: true };
      const c1 = (v0 - r2 * y0) / (2 * g);
      const c2 = (r1 * y0 - v0) / (2 * g);
      y = c1 * e1 + c2 * e2;
      v = c1 * r1 * e1 + c2 * r2 * e2;
    }

    if (!Number.isFinite(y) || !Number.isFinite(v) || (Math.abs(y) <= this.#eps && Math.abs(v) <= this.#veps)) {
      return { value: this.#to, velocity: 0, done: true };
    }
    return { value: this.#to + y, velocity: v, done: false };
  }

  retarget(nextTo: number, atTimeSec: number): void {
    const cur = this.evaluate(atTimeSec);
    this.#from = cur.value;
    this.#v0 = cur.velocity;
    this.#to = nextTo;
  }
}
