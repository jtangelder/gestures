/** Hyperbolic iOS UIScrollView rubber-band overscroll resistance. */
export function rubberBand(offset: number, dimension: number, constant = 0.55): number {
  if (
    !Number.isFinite(offset) ||
    offset === 0 ||
    Number.isNaN(dimension) ||
    dimension <= 0 ||
    !Number.isFinite(constant) ||
    constant <= 0
  ) {
    return 0;
  }
  if (!Number.isFinite(dimension)) return constant * offset;
  return Math.sign(offset) * (dimension / (1 + dimension / (constant * Math.abs(offset))));
}

/** Exact inverse of rubberBand with singularity clamp when |band| >= dimension. */
export function rubberBandInverse(band: number, dimension: number, constant = 0.55): number {
  if (
    !Number.isFinite(band) ||
    band === 0 ||
    Number.isNaN(dimension) ||
    dimension <= 0 ||
    !Number.isFinite(constant) ||
    constant <= 0
  ) {
    return 0;
  }
  if (!Number.isFinite(dimension)) return band / constant;
  const a = Math.min(Math.abs(band), dimension * (1 - 1e-6));
  return Math.sign(band) * (a / (constant * (1 - a / dimension)));
}
