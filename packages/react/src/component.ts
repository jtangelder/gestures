import {
  createElement,
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  type ComponentPropsWithoutRef,
  type ElementType,
  type ForwardedRef,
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
  readonly handleRef?: Ref<GestureHandle>;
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

const GestureSurfaceImpl = forwardRef<Element, GestureSurfaceProps<keyof HTMLElementTagNameMap>>(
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
      cleanup: (() => void) | null;
    }>({ ref: undefined, handle: null, cleanup: null });

    const detachHandle = (fallbackRef?: SurfaceOnlyProps['handleRef']) => {
      const prev = syncedHandleRef.current;
      if (prev.cleanup) {
        const fn = prev.cleanup;
        syncedHandleRef.current = { ref: undefined, handle: null, cleanup: null };
        fn();
      } else if (prev.handle !== null) {
        const targetRef = fallbackRef ?? prev.ref;
        syncedHandleRef.current = { ref: undefined, handle: null, cleanup: null };
        if (targetRef) assignRef(targetRef, null);
      } else {
        syncedHandleRef.current = { ref: undefined, handle: null, cleanup: null };
      }
    };

    const attachHandle = (ref: NonNullable<SurfaceOnlyProps['handleRef']>, handle: GestureHandle) => {
      const cleanup = assignRef(ref, handle);
      syncedHandleRef.current = {
        ref,
        handle,
        cleanup: typeof cleanup === 'function' ? cleanup : null,
      };
    };

    // Sync external handleRef (supporting React 19 cleanup callbacks) when the live handle or ref changes
    useEffect(() => {
      const currentHandle = handleRef.current;
      const prev = syncedHandleRef.current;
      if (!externalHandleRef) {
        detachHandle();
        return;
      }
      const bothFunctions = typeof prev.ref === 'function' && typeof externalHandleRef === 'function';
      if (prev.handle !== currentHandle) {
        detachHandle(bothFunctions && !prev.cleanup ? externalHandleRef : undefined);
        if (currentHandle !== null) attachHandle(externalHandleRef, currentHandle);
      } else if (prev.ref !== externalHandleRef) {
        if (bothFunctions) {
          syncedHandleRef.current = { ...prev, ref: externalHandleRef };
        } else {
          detachHandle();
          if (currentHandle !== null) attachHandle(externalHandleRef, currentHandle);
        }
      }
    });

    // Clear external handleRef on unmount
    useEffect(() => () => detachHandle(), []);

    const mountedNodeRef = useRef<Element | null>(null);
    const syncedForwardedRef = useRef<{
      ref: ForwardedRef<Element>;
      node: Element | null;
      cleanup: (() => void) | null;
    }>({ ref: null, node: null, cleanup: null });
    const forwardedRefRef = useRef(forwardedRef);
    forwardedRefRef.current = forwardedRef;

    const detachForwarded = () => {
      const prev = syncedForwardedRef.current;
      if (prev.cleanup) {
        const fn = prev.cleanup;
        syncedForwardedRef.current = { ref: null, node: null, cleanup: null };
        fn();
      } else if (prev.ref && prev.node !== null) {
        const prevRef = prev.ref;
        syncedForwardedRef.current = { ref: null, node: null, cleanup: null };
        assignRef(prevRef, null);
      }
    };

    const attachForwarded = (ref: ForwardedRef<Element>, node: Element) => {
      const cleanup = assignRef(ref, node);
      syncedForwardedRef.current = {
        ref,
        node,
        cleanup: typeof cleanup === 'function' ? cleanup : null,
      };
    };

    // Sync swapped or conditionally attached forwardedRef without re-triggering surfaceRef
    useEffect(() => {
      const node = mountedNodeRef.current;
      if (!node) return;
      const prev = syncedForwardedRef.current;
      if (prev.ref === forwardedRef) return;
      // Preserve inline callback-ref stability when both previous and next refs are functions
      if (typeof prev.ref === 'function' && typeof forwardedRef === 'function') {
        syncedForwardedRef.current = { ...prev, ref: forwardedRef };
        return;
      }
      detachForwarded();
      if (forwardedRef) attachForwarded(forwardedRef, node);
    });

    const mergedRef = useCallback(
      (node: Element | null) => {
        mountedNodeRef.current = node;
        if (node === null) {
          surfaceRef(null);
          detachForwarded();
          return;
        }
        surfaceRef(node);
        const curForwarded = forwardedRefRef.current;
        if (curForwarded) attachForwarded(curForwarded, node);
        if (syncedForwardedRef.current.cleanup) {
          return () => {
            mountedNodeRef.current = null;
            surfaceRef(null);
            detachForwarded();
          };
        }
        return undefined;
      },
      [surfaceRef],
    );

    return createElement(as as ElementType, { ...restProps, ref: mergedRef }, children);
  },
);

/**
 * Declarative React wrapper component that renders a DOM element (default `'div'`) and attaches a `@gestures/dom` surface.
 * Forwards both the DOM element `ref` and an optional `handleRef` for imperative `trigger()` / inspection.
 */
export const GestureSurface = GestureSurfaceImpl as <T extends keyof HTMLElementTagNameMap = 'div'>(
  props: GestureSurfaceProps<T> & { readonly ref?: Ref<HTMLElementTagNameMap[T]> },
) => ReactElement;
