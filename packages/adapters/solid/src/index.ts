import { createEffect, onCleanup } from 'solid-js';
import { attach, type AttachOptions, type GestureHandle } from '@gestures/dom';

/** SolidJS primitive attaching gestures reactively with in-place handle.update(). */
export function createGestures(
  target: () => Element | null | undefined,
  options: () => AttachOptions,
): () => GestureHandle | null {
  let handle: GestureHandle | null = null;
  let currentEl: Element | null = null;

  createEffect(() => {
    const el = target() ?? null;
    const opts = options();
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

  onCleanup(() => {
    handle?.dispose();
    handle = null;
    currentEl = null;
  });

  return () => handle;
}

/** SolidJS `use:gestureDirective={options}` custom directive. */
export function gestureDirective(el: Element, accessor: () => AttachOptions): void {
  createGestures(() => el, accessor);
}
