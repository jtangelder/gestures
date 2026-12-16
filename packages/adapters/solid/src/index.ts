import { createEffect, createSignal, onCleanup, untrack } from 'solid-js';
import {
  attach,
  type AttachOptions,
  type GestureHandle,
  type UpdateAttachOptions,
} from '@gestures/dom';

export type { AttachOptions, GestureHandle, UpdateAttachOptions } from '@gestures/dom';

function toUpdatePatch(opts: AttachOptions): UpdateAttachOptions {
  return {
    gestures: opts.gestures,
    ...(opts.touchActionMode !== undefined ? { touchActionMode: opts.touchActionMode } : {}),
    projector: opts.projector,
    onEmit: opts.onEmit,
    onFrame: opts.onFrame,
  };
}

/** SolidJS primitive attaching gestures reactively via createSignal + untrack with in-place handle.update(). */
export function createGestures(
  target: () => Element | null | undefined,
  options: () => AttachOptions,
): () => GestureHandle | null {
  const [getHandle, setHandle] = createSignal<GestureHandle | null>(null);
  let handle: GestureHandle | null = null;
  let currentEl: Element | null = null;
  let currentSignal: AbortSignal | undefined;

  createEffect(() => {
    const el = target() ?? null;
    const opts = options();
    // Run DOM attach/update inside untrack() so user callbacks/plugins cannot accidentally subscribe the effect
    untrack(() => {
      if (el !== currentEl || opts.signal !== currentSignal) {
        handle?.dispose();
        handle = el ? attach(el, opts) : null;
        currentEl = el;
        currentSignal = opts.signal;
        setHandle(() => handle);
      } else if (handle && !handle.isDisposed) {
        handle.update(toUpdatePatch(opts));
      }
    });
  });

  onCleanup(() => {
    handle?.dispose();
    handle = null;
    currentEl = null;
    currentSignal = undefined;
    setHandle(null);
  });

  return getHandle;
}

/** SolidJS `use:gestureDirective={options}` custom directive. */
export function gestureDirective(el: Element, accessor: () => AttachOptions): void {
  createGestures(() => el, accessor);
}
