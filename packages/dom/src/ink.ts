import type { DirectContact } from '@gestures/core';
import { sphericalToTilt, tiltToSpherical } from '@gestures/core/geometry';

const HALF_PI = Math.PI / 2;
const ANGLE_EPS = 1e-6;

/**
 * Opt-in W3C Pointer Events L3 stylus telemetry normalizer cross-deriving `(tiltX, tiltY)`
 * and `(altitudeAngle, azimuthAngle)` when a browser or synthetic driver supplies only one pair (W115).
 */
export function normalizeStylusTelemetry(contact: DirectContact): DirectContact {
  const hasTilt = Math.abs(contact.tiltX) > ANGLE_EPS || Math.abs(contact.tiltY) > ANGLE_EPS;
  const hasSpherical = Math.abs(contact.altitudeAngle - HALF_PI) > ANGLE_EPS || Math.abs(contact.azimuthAngle) > ANGLE_EPS;
  if (hasTilt && !hasSpherical) {
    const derived = tiltToSpherical(contact.tiltX, contact.tiltY);
    return { ...contact, altitudeAngle: derived.altitudeAngle, azimuthAngle: derived.azimuthAngle };
  }
  if (!hasTilt && hasSpherical) {
    const derived = sphericalToTilt(contact.altitudeAngle, contact.azimuthAngle);
    return { ...contact, tiltX: derived.tiltX, tiltY: derived.tiltY };
  }
  return contact;
}

export interface DelegatedInkTrailPresenterLike {
  updateInkTrailStartPoint(event: PointerEvent, style: { readonly color: string; readonly diameter: number }): void;
}

export interface NavigatorInkLike {
  requestPresenter(param?: { readonly presentationArea?: Element | null }): Promise<DelegatedInkTrailPresenterLike>;
}

export interface DelegatedInkBridgeOptions {
  readonly inkApi?: NavigatorInkLike;
}

export interface DelegatedInkBridge {
  readonly isActive: boolean;
  attach(): Promise<boolean>;
  update(event: PointerEvent, color: string, diameterPx: number): boolean;
  dispose(): void;
}

/**
 * Progressive Web Ink API (`navigator.ink.requestPresenter`) bridge for OS-composited wet-ink trails
 * on Chrome/Edge (W117 / T75), enforcing `diameter >= 1`, `isTrusted`, and `isConnected` guards.
 */
export function createDelegatedInkBridge(
  presentationArea: Element | null,
  options: DelegatedInkBridgeOptions = {},
): DelegatedInkBridge {
  let presenter: DelegatedInkTrailPresenterLike | null = null;
  let disabled = false;

  return {
    get isActive() {
      return presenter !== null && !disabled;
    },
    async attach(): Promise<boolean> {
      const api =
        options.inkApi ??
        (typeof window !== 'undefined' && typeof navigator !== 'undefined'
          ? (navigator as Navigator & { readonly ink?: NavigatorInkLike }).ink
          : undefined);
      if (!api || typeof api.requestPresenter !== 'function') return false;
      try {
        presenter = await api.requestPresenter(presentationArea ? { presentationArea } : undefined);
        disabled = false;
        return true;
      } catch {
        presenter = null;
        return false;
      }
    },
    update(event: PointerEvent, color: string, diameterPx: number): boolean {
      if (!presenter || disabled) return false;
      if (!event.isTrusted) return false;
      if (presentationArea && !presentationArea.isConnected) return false;
      // W117: Chromium throws RangeError if diameter <= 0 or non-finite
      const diameter = Number.isFinite(diameterPx) ? Math.max(1, diameterPx) : 1;
      try {
        presenter.updateInkTrailStartPoint(event, { color, diameter });
        return true;
      } catch {
        disabled = true;
        return false;
      }
    },
    dispose(): void {
      presenter = null;
      disabled = true;
    },
  };
}
