interface DelegatedInkTrailPresenterLike {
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
 * on Chrome/Edge, enforcing `diameter >= 1`, `isTrusted`, `isConnected`, and async-dispose safety.
 */
export function createDelegatedInkBridge(
  presentationArea: Element | null,
  options: DelegatedInkBridgeOptions = {},
): DelegatedInkBridge {
  let presenter: DelegatedInkTrailPresenterLike | null = null;
  let disposed = false;

  return {
    get isActive() {
      return presenter !== null && !disposed;
    },
    async attach(): Promise<boolean> {
      if (disposed) return false;
      const realmNav = presentationArea?.ownerDocument?.defaultView?.navigator;
      const nav = realmNav ?? (typeof window !== 'undefined' && typeof navigator !== 'undefined' ? navigator : undefined);
      const api = options.inkApi ?? (nav as (Navigator & { readonly ink?: NavigatorInkLike }) | undefined)?.ink;
      if (!api || typeof api.requestPresenter !== 'function') return false;
      try {
        const next = await api.requestPresenter(presentationArea ? { presentationArea } : undefined);
        // Prevent async resurrection if dispose() ran while requestPresenter() was in flight
        if (disposed) return false;
        presenter = next;
        return true;
      } catch {
        presenter = null;
        return false;
      }
    },
    update(event: PointerEvent, color: string, diameterPx: number): boolean {
      if (!presenter || disposed || !event.isTrusted) return false;
      if (presentationArea && !presentationArea.isConnected) return false;
      // Blink DelegatedInkTrailPresenter::updateInkTrailStartPoint() throws NotSupportedError whenever !(diameter > 0),
      // which crashes naive `event.pressure * width` formulas on zero-pressure hover or touch frames.
      const diameter = Number.isFinite(diameterPx) ? Math.max(1, diameterPx) : 1;
      try {
        presenter.updateInkTrailStartPoint(event, { color, diameter });
        return true;
      } catch {
        // Do not latch disabled: Chromium can throw transient InvalidStateError before first paint or off-surface
        // and recovers cleanly on the next pointermove frame.
        return false;
      }
    },
    dispose(): void {
      disposed = true;
      presenter = null;
    },
  };
}
