import type { GestureNode } from '@gestures/core';
import { useCallback, useEffect, useRef, type RefCallback, type RefObject } from 'react';
import {
  attachSurface,
  type AttachSurfaceOptions,
  type GestureHandle,
  type SemanticActionInput,
} from '@gestures/dom';

/** Target accepted by `useSurface()`: either a React RefObject or a direct DOM Element. */
export type SurfaceTarget<T extends Element = Element> = RefObject<T | null> | T | null | undefined;

/**
 * Options for `useSurface()`, extending `@gestures/dom`'s `AttachSurfaceOptions` with React lifecycle controls.
 * `sensors`, `plugins`, `sensorOptions`, and `pluginOptions` are applied at mount/attach time only; changing them
 * after attach requires remounting or toggling `enabled` / `target` to re-attach.
 */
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

interface SyncedSurfaceFields<T extends Element> {
  readonly gestures: UseSurfaceOptions<T>['gestures'];
  readonly touchActionMode: UseSurfaceOptions<T>['touchActionMode'];
  readonly projector: UseSurfaceOptions<T>['projector'];
  readonly onEmit: UseSurfaceOptions<T>['onEmit'];
  readonly onFrame: UseSurfaceOptions<T>['onFrame'];
}

function resolveTarget<T extends Element>(target: SurfaceTarget<T>, fallbackNode: Element | null): Element | null {
  if (target === undefined) return fallbackNode;
  if (target === null) return null;
  if ('current' in target) return target.current;
  return target;
}

/** Internal shared implementation allowing `<GestureSurface>` to clear `handleRef` synchronously on signal abort. */
export function useSurfaceCore<T extends Element = HTMLElement>(
  options: UseSurfaceOptions<T>,
  onDetach?: () => void,
): UseSurfaceResult<T> {
  const optionsRef = useRef<UseSurfaceOptions<T>>(options);
  optionsRef.current = options;
  const onDetachRef = useRef(onDetach);
  onDetachRef.current = onDetach;

  const nodeRef = useRef<Element | null>(null);
  const handleRef = useRef<GestureHandle | null>(null);
  const attachedElRef = useRef<Element | null>(null);
  const attachedSignalRef = useRef<AbortSignal | undefined>(undefined);
  const abortListenerRef = useRef<(() => void) | null>(null);
  const lastSyncedFieldsRef = useRef<SyncedSurfaceFields<T> | null>(null);

  const detach = useCallback(() => {
    const prevSignal = attachedSignalRef.current;
    const prevListener = abortListenerRef.current;
    if (prevSignal && prevListener) {
      prevSignal.removeEventListener('abort', prevListener);
    }
    attachedSignalRef.current = undefined;
    abortListenerRef.current = null;
    const existing = handleRef.current;
    if (existing) {
      handleRef.current = null;
      attachedElRef.current = null;
      lastSyncedFieldsRef.current = null;
      existing.dispose();
      onDetachRef.current?.();
    } else {
      attachedElRef.current = null;
      lastSyncedFieldsRef.current = null;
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
      if (
        existing &&
        !existing.isDisposed &&
        attachedElRef.current === el &&
        attachedSignalRef.current === opts.signal
      ) {
        const prev = lastSyncedFieldsRef.current;
        if (
          prev &&
          Object.is(prev.gestures, opts.gestures) &&
          Object.is(prev.touchActionMode, explicitTouchMode) &&
          Object.is(prev.projector, opts.projector) &&
          Object.is(prev.onEmit, opts.onEmit) &&
          Object.is(prev.onFrame, opts.onFrame)
        ) {
          return;
        }
        const gesturesChanged = !prev || !Object.is(prev.gestures, opts.gestures);
        const touchModeChanged = !prev || !Object.is(prev.touchActionMode, explicitTouchMode);
        const projectorChanged = !prev || !Object.is(prev.projector, opts.projector);
        const onEmitChanged = !prev || !Object.is(prev.onEmit, opts.onEmit);
        const onFrameChanged = !prev || !Object.is(prev.onFrame, opts.onFrame);
        lastSyncedFieldsRef.current = {
          gestures: opts.gestures,
          touchActionMode: explicitTouchMode,
          projector: opts.projector,
          onEmit: opts.onEmit,
          onFrame: opts.onFrame,
        };
        existing.update({
          ...(gesturesChanged ? { gestures: opts.gestures } : {}),
          ...(touchModeChanged ? { touchActionMode: explicitTouchMode ?? 'auto' } : {}),
          ...(projectorChanged ? { projector: opts.projector } : {}),
          ...(onEmitChanged ? { onEmit: opts.onEmit } : {}),
          ...(onFrameChanged ? { onFrame: opts.onFrame } : {}),
        });
        return;
      }

      detach();
      attachedElRef.current = el;
      attachedSignalRef.current = opts.signal;
      lastSyncedFieldsRef.current = {
        gestures: opts.gestures,
        touchActionMode: explicitTouchMode,
        projector: opts.projector,
        onEmit: opts.onEmit,
        onFrame: opts.onFrame,
      };
      handleRef.current = attachSurface(el, opts);
      if (opts.signal) {
        const onAbort = () => detach();
        abortListenerRef.current = onAbort;
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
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

  // Sync updated gestures, options, enabled state, signal, or external target after every commit without detaching.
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

/**
 * React hook wrapping `@gestures/dom`'s `attachSurface()` (`standardSensors()` + `standardPlugins()`).
 * Updates gesture trees and callbacks in place across re-renders without tearing down active gestures or DOM listeners.
 * Customize or disable individual sensors/plugins at mount time via `sensors`, `plugins`, `sensorOptions`, and `pluginOptions`.
 */
export function useSurface<T extends Element = HTMLElement>(options: UseSurfaceOptions<T>): UseSurfaceResult<T>;
export function useSurface<T extends Element = HTMLElement>(
  gestures: GestureNode | readonly GestureNode[],
  options?: Omit<UseSurfaceOptions<T>, 'gestures'>,
): UseSurfaceResult<T>;
export function useSurface<T extends Element = HTMLElement>(
  optionsOrGestures: UseSurfaceOptions<T> | GestureNode | readonly GestureNode[],
  extraOptions?: Omit<UseSurfaceOptions<T>, 'gestures'>,
): UseSurfaceResult<T> {
  const options: UseSurfaceOptions<T> =
    !Array.isArray(optionsOrGestures) && 'gestures' in optionsOrGestures
      ? optionsOrGestures
      : ({ ...extraOptions, gestures: optionsOrGestures } as UseSurfaceOptions<T>);
  return useSurfaceCore(options);
}
