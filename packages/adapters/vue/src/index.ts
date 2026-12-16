import {
  getCurrentScope,
  onScopeDispose,
  toValue,
  watchEffect,
  type Directive,
  type MaybeRefOrGetter,
  type Ref,
} from 'vue';
import {
  attach,
  type AttachOptions,
  type GestureHandle,
  type UpdateAttachOptions,
} from '@gestures/dom';

export type { AttachOptions, GestureHandle, UpdateAttachOptions } from '@gestures/dom';

export interface VueGestureReturn {
  readonly getHandle: () => GestureHandle | null;
  readonly dispose: () => void;
}

interface DirectiveEntry {
  readonly handle: GestureHandle;
  readonly signal: AbortSignal | undefined;
}

const DIRECTIVE_HANDLES = new WeakMap<Element, DirectiveEntry>();

function toUpdatePatch(opts: AttachOptions): UpdateAttachOptions {
  return {
    gestures: opts.gestures,
    ...(opts.touchActionMode !== undefined ? { touchActionMode: opts.touchActionMode } : {}),
    projector: opts.projector,
    onEmit: opts.onEmit,
    onFrame: opts.onFrame,
  };
}

/** Vue 3 composable updating gestures in place after DOM flush (`flush: 'post'`) without tearing down active drags. */
export function useGestures(
  target: Ref<Element | null | undefined>,
  options: MaybeRefOrGetter<AttachOptions>,
): VueGestureReturn {
  let handle: GestureHandle | null = null;
  let currentEl: Element | null = null;
  let currentSignal: AbortSignal | undefined;

  const stop = watchEffect(
    () => {
      const el = target.value ?? null;
      const opts = toValue(options);
      if (el !== currentEl || opts.signal !== currentSignal) {
        handle?.dispose();
        handle = el ? attach(el, opts) : null;
        currentEl = el;
        currentSignal = opts.signal;
      } else if (handle && !handle.isDisposed) {
        handle.update(toUpdatePatch(opts));
      }
    },
    { flush: 'post' },
  );

  const dispose = () => {
    stop();
    handle?.dispose();
    handle = null;
    currentEl = null;
    currentSignal = undefined;
  };

  if (getCurrentScope()) onScopeDispose(dispose);

  return { getHandle: () => handle, dispose };
}

/** Vue 3 v-gesture directive supporting nullable options, WeakMap storage, oldValue bailout, AbortSignal re-attach, and beforeUnmount cleanup (T53). */
export const vGesture: Directive<Element, AttachOptions | null | undefined> = {
  mounted(el, binding) {
    DIRECTIVE_HANDLES.get(el)?.handle.dispose();
    DIRECTIVE_HANDLES.delete(el);
    if (binding.value) {
      DIRECTIVE_HANDLES.set(el, { handle: attach(el, binding.value), signal: binding.value.signal });
    }
  },
  updated(el, binding) {
    if (binding.value === binding.oldValue) return;
    const entry = DIRECTIVE_HANDLES.get(el);
    if (!binding.value) {
      entry?.handle.dispose();
      DIRECTIVE_HANDLES.delete(el);
      return;
    }
    if (!entry || entry.handle.isDisposed || entry.signal !== binding.value.signal) {
      entry?.handle.dispose();
      DIRECTIVE_HANDLES.set(el, { handle: attach(el, binding.value), signal: binding.value.signal });
      return;
    }
    entry.handle.update(toUpdatePatch(binding.value));
  },
  beforeUnmount(el) {
    DIRECTIVE_HANDLES.get(el)?.handle.dispose();
    DIRECTIVE_HANDLES.delete(el);
  },
};
