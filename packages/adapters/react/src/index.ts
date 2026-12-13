import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { attach, type AttachOptions, type GestureHandle } from '@gestures/dom';

/**
 * React 18/19 StrictMode- & SSR-safe hook.
 * Updates gesture callbacks/options in place via handle.update() without tearing down active drags.
 */
export function useGestures<T extends Element>(
  ref: RefObject<T | null>,
  options: AttachOptions,
): RefObject<GestureHandle | null> {
  const handleRef = useRef<GestureHandle | null>(null);
  const latestRef = useRef<AttachOptions>(options);
  latestRef.current = options;

  // Keep callbacks & options fresh in-place without recreating the DOM handle
  useEffect(() => {
    const h = handleRef.current;
    if (!h || h.isDisposed) return;
    h.update({
      gestures: options.gestures,
      ...(options.touchActionMode !== undefined ? { touchActionMode: options.touchActionMode } : {}),
      ...(options.onEmit !== undefined ? { onEmit: options.onEmit } : {}),
    });
  }, [options.gestures, options.touchActionMode, options.onEmit]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const handle = attach(el, latestRef.current);
    handleRef.current = handle;
    return () => {
      handle.dispose();
      if (handleRef.current === handle) handleRef.current = null;
    };
  }, [ref, options.projector, options.signal]);

  return handleRef;
}

/** Callback-ref alternative for conditional/dynamic React elements (React 19 ref cleanup compatible). */
export function useGestureRef(options: AttachOptions): (el: Element | null) => void {
  const handleRef = useRef<GestureHandle | null>(null);
  const latestRef = useRef<AttachOptions>(options);
  latestRef.current = options;

  useEffect(() => {
    const h = handleRef.current;
    if (!h || h.isDisposed) return;
    h.update({
      gestures: options.gestures,
      ...(options.touchActionMode !== undefined ? { touchActionMode: options.touchActionMode } : {}),
      ...(options.onEmit !== undefined ? { onEmit: options.onEmit } : {}),
    });
  }, [options.gestures, options.touchActionMode, options.onEmit]);

  return useCallback((el: Element | null) => {
    handleRef.current?.dispose();
    handleRef.current = el ? attach(el, latestRef.current) : null;
  }, []);
}
