import { getCurrentScope, onScopeDispose, toValue, watchEffect, type Directive, type MaybeRefOrGetter, type Ref } from 'vue';
import { attach, type AttachOptions, type GestureHandle } from '@gestures/dom';

const DIRECTIVE_HANDLES = new WeakMap<Element, GestureHandle>();

/** Vue 3 composable updating gestures in place without tearing down active drags. */
export function useGestures(
  target: Ref<Element | null | undefined>,
  options: MaybeRefOrGetter<AttachOptions>,
): { readonly getHandle: () => GestureHandle | null; readonly dispose: () => void } {
  let handle: GestureHandle | null = null;
  let currentEl: Element | null = null;

  const stop = watchEffect(() => {
    const el = target.value ?? null;
    const opts = toValue(options);
    if (el !== currentEl) {
      handle?.dispose();
      handle = el ? attach(el, opts) : null;
      currentEl = el;
    } else if (handle && !handle.isDisposed) {
      handle.update({
        gestures: opts.gestures,
        ...(opts.touchActionMode !== undefined ? { touchActionMode: opts.touchActionMode } : {}),
        ...(opts.onEmit !== undefined ? { onEmit: opts.onEmit } : {}),
      });
    }
  });

  const dispose = () => {
    stop();
    handle?.dispose();
    handle = null;
    currentEl = null;
  };

  if (getCurrentScope()) onScopeDispose(dispose);

  return { getHandle: () => handle, dispose };
}

/** Vue 3 v-gesture directive storing handles in a WeakMap and cleaning up in beforeUnmount (T53). */
export const vGesture: Directive<Element, AttachOptions> = {
  mounted(el, binding) {
    DIRECTIVE_HANDLES.get(el)?.dispose();
    DIRECTIVE_HANDLES.set(el, attach(el, binding.value));
  },
  updated(el, binding) {
    const h = DIRECTIVE_HANDLES.get(el);
    if (!h || h.isDisposed) {
      DIRECTIVE_HANDLES.set(el, attach(el, binding.value));
      return;
    }
    const v = binding.value;
    h.update({
      gestures: v.gestures,
      ...(v.touchActionMode !== undefined ? { touchActionMode: v.touchActionMode } : {}),
      ...(v.onEmit !== undefined ? { onEmit: v.onEmit } : {}),
    });
  },
  beforeUnmount(el) {
    DIRECTIVE_HANDLES.get(el)?.dispose();
    DIRECTIVE_HANDLES.delete(el);
  },
};
