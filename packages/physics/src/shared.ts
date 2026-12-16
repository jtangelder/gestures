export const TAU = 2 * Math.PI;
export const isFin = Number.isFinite;

export const finiteOr = (v: number | undefined, fallback: number): number =>
  isFin(v) ? (v as number) : fallback;

export const positiveOr = (v: number | undefined, fallback: number): number =>
  isFin(v) && (v as number) > 0 ? (v as number) : fallback;

export const nonNegOr = (v: number | undefined, fallback: number): number =>
  isFin(v) && (v as number) >= 0 ? (v as number) : fallback;
