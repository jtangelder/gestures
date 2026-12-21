import {
  createElement,
  forwardRef,
  useCallback,
  useEffect,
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

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === 'function') {
    ref(value);
  } else {
    (ref as MutableRefObject<T | null>).current = value;
  }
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

    // Sync external handleRef after mount/updates and clear on unmount
    useEffect(() => {
      if (!externalHandleRef) return;
      assignRef(externalHandleRef, handleRef.current);
      return () => {
        assignRef(externalHandleRef, null);
      };
    });

    const mergedRef = useCallback(
      (node: Element | null) => {
        surfaceRef(node);
        assignRef(forwardedRef, node);
      },
      [surfaceRef, forwardedRef],
    );

    return createElement(as as ElementType, { ...restProps, ref: mergedRef }, children);
  },
);
