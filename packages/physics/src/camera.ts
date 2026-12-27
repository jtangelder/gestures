import { finiteOr } from './shared.js';

export interface CameraState {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
  readonly rotationRad: number;
}

export interface FocalDelta {
  readonly focalX: number;
  readonly focalY: number;
  /** Previous focal X (defaults to `focalX` for stationary zoom/rotate payloads). */
  readonly prevFocalX?: number;
  /** Previous focal Y (defaults to `focalY` for stationary zoom/rotate payloads). */
  readonly prevFocalY?: number;
  /** Multiplicative scale step (defaults to 1). */
  readonly deltaScale?: number;
  /** Incremental rotation step in radians (defaults to 0). */
  readonly deltaRotationRad?: number;
}

export interface FocalBounds {
  readonly minScale?: number;
  readonly maxScale?: number;
}

/** Rotates and scales `(baseX, baseY)` about `(prevFocalX, prevFocalY)` and maps the pivot to `(focalX, focalY)`. */
export function solveFocalTranslation(
  baseX: number,
  baseY: number,
  prevFocalX: number,
  prevFocalY: number,
  focalX: number,
  focalY: number,
  ratio: number,
  deltaRotationRad: number,
): readonly [x: number, y: number] {
  const c = Math.cos(deltaRotationRad);
  const s = Math.sin(deltaRotationRad);
  const vx = baseX - prevFocalX;
  const vy = baseY - prevFocalY;
  return [focalX + (vx * c - vy * s) * ratio, focalY + (vx * s + vy * c) * ratio];
}

/**
 * Pre-clamps scale BEFORE solving focal-pinned translation to eliminate zoom-limit drift.
 * Assumes CSS `transform-origin: 0 0` with `translate(x, y) scale(scale) rotate(rotationRad)`.
 */
export function applyFocalTransform(
  state: CameraState,
  delta: FocalDelta,
  bounds?: FocalBounds,
): CameraState {
  const sScale = Number.isFinite(state.scale) && state.scale > 0 ? state.scale : 1;
  const fx = delta.focalX;
  const fy = delta.focalY;
  const minS = Math.max(1e-4, finiteOr(bounds?.minScale, 1e-4));
  const maxS = Math.max(minS, finiteOr(bounds?.maxScale, Infinity));
  const dr = delta.deltaRotationRad ?? 0;
  const dScale =
    delta.deltaScale !== undefined && Number.isFinite(delta.deltaScale) && delta.deltaScale > 0
      ? delta.deltaScale
      : 1;
  const scale = Math.min(maxS, Math.max(minS, sScale * dScale));
  const [x, y] = solveFocalTranslation(
    state.x,
    state.y,
    delta.prevFocalX ?? fx,
    delta.prevFocalY ?? fy,
    fx,
    fy,
    scale / sScale,
    dr,
  );
  return { x, y, scale, rotationRad: state.rotationRad + dr };
}
