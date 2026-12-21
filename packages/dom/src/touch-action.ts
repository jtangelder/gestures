import type { SurfacePolicyRequirements } from '@gestures/core';

export type TouchActionMode = 'auto' | 'pan-y' | 'pan-x' | 'manual';

/** Strict minimal touch-action lattice: avoids directional tokens and standalone pinch-zoom. */
export function computeTouchAction(
  req: SurfacePolicyRequirements,
  mode: Exclude<TouchActionMode, 'manual'> = 'auto',
): string {
  const pinch = req.preservePinchZoom && !req.claimPinchZoom ? ' pinch-zoom' : '';
  const isAuto = mode === 'auto';
  if (req.claimPinchZoom || (req.claimPanX && req.claimPanY)) return isAuto ? 'none' : mode + pinch;
  if (req.claimPanX) return (isAuto ? 'pan-y' : mode) + pinch;
  if (req.claimPanY) return (isAuto ? 'pan-x' : mode) + pinch;
  return req.suppressDoubleTapZoom ? 'manipulation' : '';
}
