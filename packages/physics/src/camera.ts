export interface CameraState {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
  readonly rotationRad: number;
}

export interface FocalDelta {
  readonly prevFocalX: number;
  readonly prevFocalY: number;
  readonly focalX: number;
  readonly focalY: number;
  readonly deltaScale: number;
  readonly deltaRotationRad: number;
}

export interface FocalBounds {
  readonly minScale?: number;
  readonly maxScale?: number;
}

/** Pre-clamps scale BEFORE solving focal-pinned translation to eliminate zoom-limit drift. */
export function applyFocalTransform(
  state: CameraState,
  delta: FocalDelta,
  bounds?: FocalBounds,
): CameraState {
  const minS = bounds?.minScale ?? 1e-4;
  const maxS = bounds?.maxScale ?? Infinity;
  const scale = Math.min(maxS, Math.max(minS, state.scale * delta.deltaScale));
  const ratio = state.scale > 0 ? scale / state.scale : 1;
  const c = Math.cos(delta.deltaRotationRad);
  const s = Math.sin(delta.deltaRotationRad);
  const vx = state.x - delta.prevFocalX;
  const vy = state.y - delta.prevFocalY;
  return {
    x: delta.focalX + (vx * c - vy * s) * ratio,
    y: delta.focalY + (vx * s + vy * c) * ratio,
    scale,
    rotationRad: state.rotationRad + delta.deltaRotationRad,
  };
}
