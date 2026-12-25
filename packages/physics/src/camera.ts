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
  const sScale = state.scale > 0 ? state.scale : 1;
  const fx = delta.focalX;
  const fy = delta.focalY;
  const minS = Math.max(1e-4, bounds?.minScale ?? 1e-4);
  const maxS = Math.max(minS, bounds?.maxScale ?? Infinity);
  const dr = delta.deltaRotationRad ?? 0;
  const dScale =
    delta.deltaScale !== undefined && Number.isFinite(delta.deltaScale) && delta.deltaScale > 0
      ? delta.deltaScale
      : 1;
  const scale = Math.min(maxS, Math.max(minS, sScale * dScale));
  const ratio = scale / sScale;
  const c = Math.cos(dr);
  const s = Math.sin(dr);
  const vx = state.x - (delta.prevFocalX ?? fx);
  const vy = state.y - (delta.prevFocalY ?? fy);
  return {
    x: fx + (vx * c - vy * s) * ratio,
    y: fy + (vx * s + vy * c) * ratio,
    scale,
    rotationRad: state.rotationRad + dr,
  };
}
