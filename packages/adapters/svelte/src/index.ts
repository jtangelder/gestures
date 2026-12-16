import { fromAction, type Attachment } from 'svelte/attachments';
import {
  attach,
  type AttachOptions,
  type GestureHandle,
  type UpdateAttachOptions,
} from '@gestures/dom';

export type { AttachOptions, GestureHandle, UpdateAttachOptions } from '@gestures/dom';

export interface SvelteGestureActionReturn {
  update(next: AttachOptions): void;
  destroy(): void;
}

function toUpdatePatch(next: AttachOptions): UpdateAttachOptions {
  return {
    gestures: next.gestures,
    ...(next.touchActionMode !== undefined ? { touchActionMode: next.touchActionMode } : {}),
    projector: next.projector,
    onEmit: next.onEmit,
    onFrame: next.onFrame,
  };
}

/** Svelte 4/5 `use:gestures={options}` action updating gestures in place without teardown (re-attaching cleanly if `signal` changes). */
export function gestures(node: Element, options: AttachOptions): SvelteGestureActionReturn {
  let handle: GestureHandle = attach(node, options);
  let currentSignal = options.signal;
  return {
    update(next: AttachOptions) {
      if (next.signal !== currentSignal || handle.isDisposed) {
        handle.dispose();
        handle = attach(node, next);
        currentSignal = next.signal;
        return;
      }
      handle.update(toUpdatePatch(next));
    },
    destroy() {
      handle.dispose();
    },
  };
}

/**
 * Svelte 5 `{@attach createGestureAttachment(options)}` attachment factory.
 * Pass a reactive getter `() => options` to use `fromAction` for in-place updates without tearing down active drags.
 */
export function createGestureAttachment(
  options: AttachOptions | (() => AttachOptions),
): Attachment<Element> {
  if (typeof options === 'function') {
    return fromAction(gestures, options);
  }
  return (node: Element) => {
    const handle = attach(node, options);
    return () => handle.dispose();
  };
}
