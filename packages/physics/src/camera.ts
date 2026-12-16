import { finiteOr, positiveOr } from './shared.js';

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

/**
 * Pre-clamps scale BEFORE solving focal-pinned translation to eliminate zoom-limit drift.
 * Assumes CSS `transform-origin: 0 0` with `translate(x, y) scale(scale) rotate(rotationRad)`.
 */
export function applyFocalTransform(
  state: CameraState,
  delta: FocalDelta,
  bounds?: FocalBounds,
): CameraState {
  const sScale = finiteOr(state.scale, 1);
  const fx = finiteOr(delta.focalX, 0);
  const fy = finiteOr(delta.focalY, 0);
  const minS = Math.max(1e-4, finiteOr(bounds?.minScale, 1e-4));
  const maxS = Math.max(minS, finiteOr(bounds?.maxScale, Infinity));
  const dr = finiteOr(delta.deltaRotationRad, 0);
  const scale = Math.min(maxS, Math.max(minS, sScale * positiveOr(delta.deltaScale, 1)));
  const ratio = sScale > 0 ? scale / sScale : 1;
  const c = Math.cos(dr);
  const s = Math.sin(dr);
  const vx = finiteOr(state.x, 0) - finiteOr(delta.prevFocalX, fx);
  const vy = finiteOr(state.y, 0) - finiteOr(delta.prevFocalY, fy);
  return {
    x: fx + (vx * c - vy * s) * ratio,
    y: fy + (vx * s + vy * c) * ratio,
    scale,
    rotationRad: finiteOr(state.rotationRad, 0) + dr,
  };
}
