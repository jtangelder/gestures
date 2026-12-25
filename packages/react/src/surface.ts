import { useCallback, useEffect, useRef, type RefCallback, type RefObject } from 'react';
import {
  attachSurface,
  type AttachSurfaceOptions,
  type GestureHandle,
  type SemanticActionInput,
} from '@gestures/dom';

/** Target accepted by `useSurface()`: either a React RefObject or a direct DOM Element. */
export type SurfaceTarget<T extends Element = Element> = RefObject<T | null> | T | null | undefined;

/** Options for `useSurface()`, extending `@gestures/dom`'s `AttachSurfaceOptions` with React lifecycle controls. */
export interface UseSurfaceOptions<T extends Element = HTMLElement> extends AttachSurfaceOptions {
  /** Optional external target element or RefObject. Omit to attach via the returned callback `ref`. */
  readonly target?: SurfaceTarget<T>;
  /** Enables or disables the attached surface (default: `true`). Disposes listeners when `false`. */
  readonly enabled?: boolean;
}

/** Return value of `useSurface()`. */
export interface UseSurfaceResult<T extends Element = HTMLElement> {
  /** Stable callback ref to pass to a JSX element (`<div ref={ref} />`). */
  readonly ref: RefCallback<T>;
  /** Live ref to the active `GestureHandle` (or `null` when detached/disabled). */
  readonly handleRef: RefObject<GestureHandle | null>;
  /** Stable helper to dispatch a semantic action (`nudge`, `zoom`, `rotate`, `tap`, `cancel`) to the attached surface. */
  readonly trigger: (
    action: SemanticActionInput,
    sourceEvent?: { readonly isTrusted?: boolean; readonly timeStamp?: number },
  ) => boolean;
}

function resolveTarget<T extends Element>(target: SurfaceTarget<T>, fallbackNode: Element | null): Element | null {
  if (target === undefined) return fallbackNode;
  if (target === null) return null;
  if ('current' in target) return target.current;
  return target;
}

/**
 * React hook wrapping `@gestures/dom`'s `attachSurface()` (`standardSensors()` + `standardPlugins()`).
 * Updates gesture trees and callbacks in place across re-renders without tearing down active gestures or DOM listeners.
 * Customize or disable individual sensors/plugins via `sensorOptions` and `pluginOptions`.
 */
export function useSurface<T extends Element = HTMLElement>(options: UseSurfaceOptions<T>): UseSurfaceResult<T> {
  const optionsRef = useRef<UseSurfaceOptions<T>>(options);
  optionsRef.current = options;

  const nodeRef = useRef<Element | null>(null);
  const handleRef = useRef<GestureHandle | null>(null);
  const attachedElRef = useRef<Element | null>(null);
  const lastSyncedOptsRef = useRef<UseSurfaceOptions<T> | null>(null);
  const lastExplicitTouchModeRef = useRef<UseSurfaceOptions<T>['touchActionMode']>(undefined);

  const detach = useCallback(() => {
    const existing = handleRef.current;
    if (existing) {
      handleRef.current = null;
      attachedElRef.current = null;
      lastSyncedOptsRef.current = null;
      lastExplicitTouchModeRef.current = undefined;
      existing.dispose();
    }
  }, []);

  const sync = useCallback(
    (el: Element | null) => {
      const opts = optionsRef.current;
      if (!el || opts.enabled === false || opts.signal?.aborted) {
        detach();
        return;
      }

      const pluginTouchMode =
        typeof opts.pluginOptions?.surfacePolicy === 'object' ? opts.pluginOptions.surfacePolicy.touchActionMode : undefined;
      // Match surfacePolicyPlugin mount precedence (plugin option overrides top-level default)
      const explicitTouchMode = pluginTouchMode ?? opts.touchActionMode;

      const existing = handleRef.current;
      if (existing && !existing.isDisposed && attachedElRef.current === el) {
        if (lastSyncedOptsRef.current === opts) return;
        lastSyncedOptsRef.current = opts;
        const shouldSyncTouchMode =
          explicitTouchMode !== undefined || lastExplicitTouchModeRef.current !== undefined;
        lastExplicitTouchModeRef.current = explicitTouchMode;
        existing.update({
          gestures: opts.gestures,
          ...(shouldSyncTouchMode ? { touchActionMode: explicitTouchMode ?? 'auto' } : {}),
          projector: opts.projector,
          onEmit: opts.onEmit,
          onFrame: opts.onFrame,
        });
        return;
      }

      detach();
      attachedElRef.current = el;
      lastSyncedOptsRef.current = opts;
      lastExplicitTouchModeRef.current = explicitTouchMode;
      handleRef.current = attachSurface(el, opts);
    },
    [detach],
  );

  // Returning void ensures both React 18 and React 19 invoke ref(el) on mount and ref(null) on unmount.
  const ref = useCallback<RefCallback<T>>(
    (node) => {
      nodeRef.current = node;
      if (optionsRef.current.target === undefined) {
        sync(node);
      }
    },
    [sync],
  );

  // Sync updated gestures, options, enabled state, or external target after every commit without detaching.
  useEffect(() => {
    const el = resolveTarget(optionsRef.current.target, nodeRef.current);
    sync(el);
  });

  // Always dispose on unmount (including StrictMode simulated unmount) for both callback-ref and external-target modes.
  useEffect(() => () => detach(), [detach]);

  const trigger = useCallback<UseSurfaceResult<T>['trigger']>((action, sourceEvent) => {
    const handle = handleRef.current;
    if (!handle || handle.isDisposed) return false;
    return handle.trigger(action, sourceEvent);
  }, []);

  return { ref, handleRef, trigger };
}
