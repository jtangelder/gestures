import { isFin } from './shared.js';

const invalid = (x: number, d: number, c: number): boolean =>
  Number.isNaN(x) || x === 0 || !isFin(d) || !(d > 0) || !isFin(c) || !(c > 0);

/** Hyperbolic iOS UIScrollView rubber-band overscroll resistance (overflow- and NaN-safe). */
export function rubberBand(offset: number, dimension: number, constant = 0.55): number {
  if (invalid(offset, dimension, constant)) return 0;
  return Math.sign(offset) * (dimension / (1 + dimension / (constant * Math.abs(offset))));
}

/** Exact inverse of rubberBand with finite singularity clamp when |band| >= dimension. */
export function rubberBandInverse(band: number, dimension: number, constant = 0.55): number {
  if (invalid(band, dimension, constant)) return 0;
  const sign = Math.sign(band);
  const a = Math.min(Math.abs(band), dimension * (1 - 1e-6));
  const out = sign * (a / (constant * (1 - a / dimension)));
  return isFin(out) ? out : sign * Number.MAX_VALUE;
}
