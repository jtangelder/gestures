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
  const minS =
    bounds?.minScale !== undefined && Number.isFinite(bounds.minScale) ? Math.max(1e-4, bounds.minScale) : 1e-4;
  const maxS =
    bounds?.maxScale !== undefined && Number.isFinite(bounds.maxScale) ? Math.max(minS, bounds.maxScale) : Infinity;
  const ds = Number.isFinite(delta.deltaScale) && delta.deltaScale > 0 ? delta.deltaScale : 1;
  const dr = Number.isFinite(delta.deltaRotationRad) ? delta.deltaRotationRad : 0;
  const scale = Math.min(maxS, Math.max(minS, state.scale * ds));
  const ratio = state.scale > 0 ? scale / state.scale : 1;
  const c = Math.cos(dr);
  const s = Math.sin(dr);
  const vx = state.x - delta.prevFocalX;
  const vy = state.y - delta.prevFocalY;
  return {
    x: delta.focalX + (vx * c - vy * s) * ratio,
    y: delta.focalY + (vx * s + vy * c) * ratio,
    scale,
    rotationRad: state.rotationRad + dr,
  };
}
