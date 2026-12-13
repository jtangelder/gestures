import { attach, type AttachOptions, type GestureHandle } from '@gestures/dom';

export interface SvelteGestureActionReturn {
  update(next: AttachOptions): void;
  destroy(): void;
}

/** Svelte 4/5 `use:gestures={options}` action updating gestures in place without teardown. */
export function gestures(node: Element, options: AttachOptions): SvelteGestureActionReturn {
  const handle: GestureHandle = attach(node, options);
  return {
    update(next: AttachOptions) {
      handle.update({
        gestures: next.gestures,
        ...(next.touchActionMode !== undefined ? { touchActionMode: next.touchActionMode } : {}),
        ...(next.onEmit !== undefined ? { onEmit: next.onEmit } : {}),
      });
    },
    destroy() {
      handle.dispose();
    },
  };
}

/** Svelte 5 `{@attach createGestureAttachment(options)}` attachment factory. */
export function createGestureAttachment(options: AttachOptions): (node: Element) => () => void {
  return (node: Element) => {
    const handle = attach(node, options);
    return () => handle.dispose();
  };
}
