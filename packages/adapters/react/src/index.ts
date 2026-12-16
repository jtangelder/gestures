import { useCallback, useEffect, useRef, type RefObject } from 'react';
import {
  attach,
  type AttachOptions,
  type GestureHandle,
  type UpdateAttachOptions,
} from '@gestures/dom';

export type { AttachOptions, GestureHandle, UpdateAttachOptions } from '@gestures/dom';

function toUpdatePatch(options: AttachOptions): UpdateAttachOptions {
  return {
    gestures: options.gestures,
    ...(options.touchActionMode !== undefined ? { touchActionMode: options.touchActionMode } : {}),
    projector: options.projector,
    onEmit: options.onEmit,
    onFrame: options.onFrame,
  };
}

/**
 * React 18/19 StrictMode-, Concurrent-, and SSR-safe hook.
 * Updates gesture callbacks, projector, and policies in place via handle.update()
 * without tearing down active drags or mutating refs during render.
 */
export function useGestures<T extends Element>(
  ref: RefObject<T | null>,
  options: AttachOptions,
): RefObject<GestureHandle | null> {
  const handleRef = useRef<GestureHandle | null>(null);
  const attachedElRef = useRef<T | null>(null);
  const attachedSignalRef = useRef<AbortSignal | undefined>(undefined);

  // Sync mount/unmount transitions (including conditional refs) and update in-place without tearing down drags
  useEffect(() => {
    const el = ref.current;
    if (!el) {
      if (handleRef.current) {
        handleRef.current.dispose();
        handleRef.current = null;
        attachedElRef.current = null;
        attachedSignalRef.current = undefined;
      }
      return;
    }

    if (
      handleRef.current &&
      !handleRef.current.isDisposed &&
      attachedElRef.current === el &&
      attachedSignalRef.current === options.signal
    ) {
      handleRef.current.update(toUpdatePatch(options));
      return;
    }

    handleRef.current?.dispose();
    handleRef.current = attach(el, options);
    attachedElRef.current = el;
    attachedSignalRef.current = options.signal;
  });

  // StrictMode-safe unmount disposal
  useEffect(() => {
    return () => {
      handleRef.current?.dispose();
      handleRef.current = null;
      attachedElRef.current = null;
      attachedSignalRef.current = undefined;
    };
  }, []);

  return handleRef;
}

/**
 * Callback-ref alternative for conditional/dynamic React elements.
 * Idempotent on repeated calls for the same element and returns a React 19 ref cleanup function
 * while remaining fully compatible with React 18 `ref(null)` teardown.
 */
export function useGestureRef(options: AttachOptions): (el: Element | null) => (() => void) | undefined {
  const handleRef = useRef<GestureHandle | null>(null);
  const attachedElRef = useRef<Element | null>(null);
  const attachedSignalRef = useRef<AbortSignal | undefined>(undefined);
  const latestRef = useRef<AttachOptions>(options);

  // Commit latest options and patch (or re-attach on AbortSignal change) without mutating refs during render
  useEffect(() => {
    latestRef.current = options;
    const h = handleRef.current;
    const el = attachedElRef.current;
    if (!el) return;
    if (h && !h.isDisposed && attachedSignalRef.current === options.signal) {
      h.update(toUpdatePatch(options));
      return;
    }
    if (attachedSignalRef.current !== options.signal) {
      h?.dispose();
      handleRef.current = attach(el, options);
      attachedSignalRef.current = options.signal;
    }
  });

  useEffect(() => {
    return () => {
      handleRef.current?.dispose();
      handleRef.current = null;
      attachedElRef.current = null;
      attachedSignalRef.current = undefined;
    };
  }, []);

  return useCallback((el: Element | null) => {
    if (!el) {
      handleRef.current?.dispose();
      handleRef.current = null;
      attachedElRef.current = null;
      attachedSignalRef.current = undefined;
      return;
    }

    // Idempotent: do not tear down an active gesture if React re-invokes with the same node and signal
    if (
      attachedElRef.current === el &&
      handleRef.current &&
      !handleRef.current.isDisposed &&
      attachedSignalRef.current === latestRef.current.signal
    ) {
      const existing = handleRef.current;
      return () => {
        if (handleRef.current === existing) {
          existing.dispose();
          handleRef.current = null;
          attachedElRef.current = null;
          attachedSignalRef.current = undefined;
        }
      };
    }

    handleRef.current?.dispose();
    const handle = attach(el, latestRef.current);
    handleRef.current = handle;
    attachedElRef.current = el;
    attachedSignalRef.current = latestRef.current.signal;

    return () => {
      if (handleRef.current === handle) {
        handle.dispose();
        handleRef.current = null;
        attachedElRef.current = null;
        attachedSignalRef.current = undefined;
      }
    };
  }, []);
}
