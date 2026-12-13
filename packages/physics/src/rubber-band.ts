/** Hyperbolic iOS UIScrollView rubber-band overscroll resistance. */
export function rubberBand(offset: number, dimension: number, constant = 0.55): number {
  if (offset === 0 || dimension <= 0 || constant <= 0) return 0;
  const a = Math.abs(offset);
  return Math.sign(offset) * ((a * dimension * constant) / (dimension + constant * a));
}

/** Exact inverse of rubberBand with finite singularity clamp when |band| >= dimension. */
export function rubberBandInverse(band: number, dimension: number, constant = 0.55): number {
  if (band === 0 || dimension <= 0 || constant <= 0) return 0;
  const max = dimension * (1 - 1e-6);
  const a = Math.min(Math.abs(band), max);
  return Math.sign(band) * ((a * dimension) / (constant * (dimension - a)));
}
