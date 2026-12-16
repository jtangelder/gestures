import type { SurfacePolicyRequirements } from '@gestures/core';

/** Strict minimal touch-action lattice: avoids W20 directional tokens and W23 standalone pinch-zoom. */
export function computeTouchAction(req: SurfacePolicyRequirements): string {
  if (req.claimPinchZoom || (req.claimPanX && req.claimPanY)) return 'none';
  if (req.claimPanX) return req.preservePinchZoom ? 'pan-y pinch-zoom' : 'pan-y';
  if (req.claimPanY) return req.preservePinchZoom ? 'pan-x pinch-zoom' : 'pan-x';
  if (req.suppressDoubleTapZoom) return 'manipulation';
  return '';
}
