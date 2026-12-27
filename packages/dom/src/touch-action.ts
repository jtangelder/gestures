import type { SurfacePolicyRequirements } from '@gestures/core';
import type { ElementSensorState } from './sensor-state.js';

export type TouchActionMode = 'auto' | 'pan-y' | 'pan-x' | 'manual';

export interface TouchActionEntry {
  readonly policy: SurfacePolicyRequirements;
  readonly mode: Exclude<TouchActionMode, 'manual'>;
}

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

const sortTokens = (value: string): string => value.trim().split(/\s+/).sort().join(' ');

/**
 * Shared per-element ref-counted inline `touch-action` registry (including `!important` restoration)
 * so base `attach()` and `attachSurface()`/`surfacePolicyPlugin()` never clobber or leak each other's styles.
 * Returns true when the inline `touch-action` value or priority actually changed.
 */
export function syncElementTouchAction(
  style: CSSStyleDeclaration,
  elState: ElementSensorState,
  owner: object,
  entry: TouchActionEntry | null,
  editable: boolean,
): boolean {
  const existing = elState.autoTouch;
  if (!entry && !existing?.[0].has(owner)) return false;
  const prop = 'touch-action';
  const autoTouch = (elState.autoTouch ??= [new Map(), null]);
  const map = autoTouch[0];
  if (entry) {
    map.set(owner, entry);
  } else {
    map.delete(owner);
  }
  let allowX = true;
  let allowY = true;
  let hasAxisClaim = false;
  let hasDblTap = false;
  let claimPinch = false;
  let preservePinch = false;
  if (!editable) {
    map.forEach((held) => {
      const ta = computeTouchAction(held.policy, held.mode);
      if (!ta) return;
      if (ta === 'manipulation') {
        hasDblTap = true;
        return;
      }
      hasAxisClaim = true;
      const tokens = ta.split(/\s+/);
      if (!tokens.includes('pan-x')) allowX = false;
      if (!tokens.includes('pan-y')) allowY = false;
      if (tokens.includes('pinch-zoom')) preservePinch = true;
      else claimPinch = true;
    });
  }
  const computed =
    !hasAxisClaim
      ? hasDblTap
        ? 'manipulation'
        : ''
      : !allowX && !allowY
        ? 'none'
        : (allowX && allowY ? 'pan-x pan-y' : allowX ? 'pan-x' : 'pan-y') +
          (preservePinch && !claimPinch ? ' pinch-zoom' : '');
  if (computed) {
    autoTouch[1] ??= [style.getPropertyValue(prop), style.getPropertyPriority(prop)];
  }
  const saved = autoTouch[1];
  if (!saved) return false;
  const [nextValue, nextPrio] = computed ? [computed, ''] : saved;
  const curValue = style.getPropertyValue(prop);
  const sameValue = curValue === nextValue || (nextValue.includes(' ') && sortTokens(curValue) === sortTokens(nextValue));
  const changed = !sameValue || style.getPropertyPriority(prop) !== nextPrio;
  if (changed) {
    if (nextValue) style.setProperty(prop, nextValue, nextPrio);
    else style.removeProperty(prop);
  }
  if (!computed) autoTouch[1] = null;
  return changed;
}
