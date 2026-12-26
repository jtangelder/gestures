import {
  createElement,
  forwardRef,
  useCallback,
  useRef,
  type ComponentPropsWithoutRef,
  type ElementType,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefCallback,
} from 'react';
import type { GestureHandle } from '@gestures/dom';
import { useIsomorphicLayoutEffect, useSurfaceCore, type UseSurfaceOptions } from './surface.js';

type SurfaceTagMap = HTMLElementTagNameMap & Omit<SVGElementTagNameMap, keyof HTMLElementTagNameMap>;
export type SurfaceTagName = Extract<keyof SurfaceTagMap, ElementType>;

type HandleRefProp<T extends SurfaceTagName> =
  | RefCallback<GestureHandle<SurfaceTagMap[T]>>
  | { current: GestureHandle<SurfaceTagMap[T]> | null }
  | { current: GestureHandle<Element> | null }
  | null;

type SurfaceOnlyProps<T extends SurfaceTagName = 'div'> = Omit<UseSurfaceOptions<Element>, 'target'> & {
  /** Underlying DOM element tag to render (default: `'div'`). */
  readonly as?: T;
  /** Optional ref receiving the live `GestureHandle` (or `null` when detached). */
  readonly handleRef?: HandleRefProp<T>;
  readonly children?: ReactNode;
  readonly [key: `data-${string}`]: unknown;
};

/** Props for `<GestureSurface>`, combining gesture surface options with standard HTML/SVG element attributes. */
export type GestureSurfaceProps<T extends SurfaceTagName = 'div'> = SurfaceOnlyProps<T> &
  Omit<ComponentPropsWithoutRef<T>, keyof SurfaceOnlyProps<T>> & {
    readonly as?: T;
  };

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): (() => void) | undefined {
  if (!ref) return undefined;
  if (typeof ref === 'function') {
    const cleanup = ref(value);
    if (typeof cleanup === 'function') return cleanup;
    return undefined;
  }
  (ref as { current: T | null }).current = value;
  return undefined;
}

interface RefSlot<T> {
  ref: Ref<T> | undefined;
  value: T | null;
  cleanup: (() => void) | null;
}

function emptySlot<T>(): RefSlot<T> {
  return { ref: undefined, value: null, cleanup: null };
}

function detachSlot<T>(slotRef: { current: RefSlot<T> }): void {
  const prev = slotRef.current;
  slotRef.current = emptySlot();
  if (prev.cleanup) {
    prev.cleanup();
  } else if (prev.value !== null && prev.ref) {
    assignRef(prev.ref, null);
  }
}

function attachSlot<T>(slotRef: { current: RefSlot<T> }, ref: Ref<T>, value: T): void {
  const cleanup = assignRef(ref, value);
  slotRef.current = {
    ref,
    value,
    cleanup: typeof cleanup === 'function' ? cleanup : null,
  };
}

function syncSlot<T>(
  slotRef: { current: RefSlot<T> },
  nextRef: Ref<T> | undefined,
  nextValue: T | null,
  stabilizeCallback: boolean,
): void {
  const prev = slotRef.current;
  if (!nextRef) {
    detachSlot(slotRef);
    return;
  }
  const bothFunctions = typeof prev.ref === 'function' && typeof nextRef === 'function';
  if (prev.value !== nextValue) {
    detachSlot(slotRef);
    if (nextValue !== null) attachSlot(slotRef, nextRef, nextValue);
  } else if (prev.ref !== nextRef) {
    // Keep the previously attached handleRef callback intact so inline arrows don't churn
    // and unmount always cleans up the exact callback that received the handle.
    if (stabilizeCallback && bothFunctions) return;
    detachSlot(slotRef);
    if (nextValue !== null) attachSlot(slotRef, nextRef, nextValue);
  }
}

const GestureSurfaceImpl = forwardRef<Element, GestureSurfaceProps<SurfaceTagName>>(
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

    const syncedHandleRef = useRef<RefSlot<GestureHandle>>(emptySlot());

    const { ref: surfaceRef, handleRef } = useSurfaceCore<Element>(
      {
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
      },
      () => detachSlot(syncedHandleRef),
    );

    const normalizedHandleRef = externalHandleRef as Ref<GestureHandle> | undefined;

    // Sync external handleRef (supporting React 19 cleanup callbacks) when the live handle or ref changes
    useIsomorphicLayoutEffect(() => {
      syncSlot(syncedHandleRef, normalizedHandleRef, handleRef.current, true);
    });

    // Clear external handleRef on unmount
    useIsomorphicLayoutEffect(() => () => detachSlot(syncedHandleRef), []);

    const mountedNodeRef = useRef<Element | null>(null);
    const syncedForwardedRef = useRef<RefSlot<Element>>(emptySlot());
    const externalHandleRefRef = useRef(normalizedHandleRef);
    externalHandleRefRef.current = normalizedHandleRef;
    const forwardedRefRef = useRef(forwardedRef);
    forwardedRefRef.current = forwardedRef;

    // Sync swapped or conditionally attached forwardedRef without re-triggering surfaceRef
    useIsomorphicLayoutEffect(() => {
      const node = mountedNodeRef.current;
      if (!node) return;
      syncSlot(syncedForwardedRef, forwardedRef ?? undefined, node, false);
    });

    const mergedRef = useCallback(
      (node: Element | null) => {
        mountedNodeRef.current = node;
        if (node === null) {
          surfaceRef(null);
          detachSlot(syncedHandleRef);
          detachSlot(syncedForwardedRef);
          return;
        }
        surfaceRef(node);
        syncSlot(syncedHandleRef, externalHandleRefRef.current, handleRef.current, true);
        syncSlot(syncedForwardedRef, forwardedRefRef.current ?? undefined, node, false);
      },
      [surfaceRef, handleRef],
    );

    return createElement(as as ElementType, { ...restProps, ref: mergedRef }, children);
  },
);

/**
 * Declarative React wrapper component that renders a DOM element (default `'div'`) and attaches a `@gestures/dom` surface.
 * Forwards both the DOM element `ref` and an optional `handleRef` for imperative `trigger()` / inspection.
 * `sensors`, `plugins`, `sensorOptions`, and `pluginOptions` are read at mount/attach time.
 */
export const GestureSurface = GestureSurfaceImpl as <T extends SurfaceTagName = 'div'>(
  props: GestureSurfaceProps<T> & { readonly ref?: Ref<SurfaceTagMap[T]> },
) => ReactElement;
