import {
  createElement,
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  type ComponentPropsWithoutRef,
  type ElementType,
  type MutableRefObject,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react';
import type { GestureHandle } from '@gestures/dom';
import { useSurface, type UseSurfaceOptions } from './surface.js';

type SurfaceOnlyProps = Omit<UseSurfaceOptions<Element>, 'target'> & {
  /** Underlying DOM element tag to render (default: `'div'`). */
  readonly as?: keyof HTMLElementTagNameMap;
  /** Optional ref receiving the live `GestureHandle` (or `null` when detached). */
  readonly handleRef?: MutableRefObject<GestureHandle | null> | ((handle: GestureHandle | null) => void);
  readonly children?: ReactNode;
};

/** Props for `<GestureSurface>`, combining gesture surface options with standard HTML element attributes. */
export type GestureSurfaceProps<T extends keyof HTMLElementTagNameMap = 'div'> = SurfaceOnlyProps &
  Omit<ComponentPropsWithoutRef<T>, keyof SurfaceOnlyProps> & {
    readonly as?: T;
  };

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): (() => void) | undefined {
  if (!ref) return undefined;
  if (typeof ref === 'function') {
    const cleanup = ref(value);
    if (typeof cleanup === 'function') return cleanup;
    return undefined;
  }
  (ref as MutableRefObject<T | null>).current = value;
  return undefined;
}

/**
 * Declarative React wrapper component that renders a DOM element (default `'div'`) and attaches a `@gestures/dom` surface.
 * Forwards both the DOM element `ref` and an optional `handleRef` for imperative `trigger()` / inspection.
 */
export const GestureSurface = forwardRef<Element, GestureSurfaceProps<keyof HTMLElementTagNameMap>>(
  function GestureSurface(props, forwardedRef): ReactElement {
    const {
      as = 'div',
      handleRef: externalHandleRef,
      gestures,
      sensors,
      plugins,
      sensorOptions,
      pluginOptions,
      projector,
      touchActionMode,
      signal,
      onEmit,
      onFrame,
      enabled,
      children,
      ...restProps
    } = props;

    const { ref: surfaceRef, handleRef } = useSurface<Element>({
      gestures,
      ...(sensors !== undefined ? { sensors } : {}),
      ...(plugins !== undefined ? { plugins } : {}),
      ...(sensorOptions !== undefined ? { sensorOptions } : {}),
      ...(pluginOptions !== undefined ? { pluginOptions } : {}),
      ...(projector !== undefined ? { projector } : {}),
      ...(touchActionMode !== undefined ? { touchActionMode } : {}),
      ...(signal !== undefined ? { signal } : {}),
      ...(onEmit !== undefined ? { onEmit } : {}),
      ...(onFrame !== undefined ? { onFrame } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
    });

    const syncedHandleRef = useRef<{
      ref: SurfaceOnlyProps['handleRef'];
      handle: GestureHandle | null;
    }>({ ref: undefined, handle: null });

    // Sync external handleRef only when the live GestureHandle changes or a non-function ref object is swapped
    useEffect(() => {
      const currentHandle = handleRef.current;
      const prev = syncedHandleRef.current;
      if (!externalHandleRef) {
        if (prev.ref && prev.handle !== null) assignRef(prev.ref, null);
        syncedHandleRef.current = { ref: undefined, handle: null };
        return;
      }
      if (prev.handle !== currentHandle) {
        if (prev.ref && prev.ref !== externalHandleRef && prev.handle !== null && typeof prev.ref !== 'function') {
          assignRef(prev.ref, null);
        }
        syncedHandleRef.current = { ref: externalHandleRef, handle: currentHandle };
        assignRef(externalHandleRef, currentHandle);
      } else if (prev.ref !== externalHandleRef) {
        if (typeof prev.ref !== 'function' && prev.ref && prev.handle !== null) assignRef(prev.ref, null);
        if (typeof externalHandleRef !== 'function' && currentHandle !== null) assignRef(externalHandleRef, currentHandle);
        syncedHandleRef.current = { ref: externalHandleRef, handle: currentHandle };
      }
    });

    // Clear external handleRef on unmount
    useEffect(
      () => () => {
        const prev = syncedHandleRef.current;
        if (prev.ref && prev.handle !== null) {
          assignRef(prev.ref, null);
        }
        syncedHandleRef.current = { ref: undefined, handle: null };
      },
      [],
    );

    const forwardedRefRef = useRef(forwardedRef);
    forwardedRefRef.current = forwardedRef;
    const forwardedCleanupRef = useRef<(() => void) | null>(null);

    const mergedRef = useCallback(
      (node: Element | null) => {
        const curForwarded = forwardedRefRef.current;
        if (node === null) {
          surfaceRef(null);
          const cleanup = forwardedCleanupRef.current;
          forwardedCleanupRef.current = null;
          if (cleanup) cleanup();
          else assignRef(curForwarded, null);
          return;
        }
        surfaceRef(node);
        const cleanup = assignRef(curForwarded, node);
        if (typeof cleanup === 'function') {
          forwardedCleanupRef.current = cleanup;
          return () => {
            surfaceRef(null);
            const fn = forwardedCleanupRef.current;
            forwardedCleanupRef.current = null;
            fn?.();
          };
        }
        return undefined;
      },
      [surfaceRef],
    );

    return createElement(as as ElementType, { ...restProps, ref: mergedRef }, children);
  },
);
