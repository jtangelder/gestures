import { afterNextRender, DestroyRef, inject, type ElementRef } from '@angular/core';
import { attach, type AttachOptions, type GestureHandle, type UpdateAttachOptions } from '@gestures/dom';

export interface AngularGestureRef {
  readonly getHandle: () => GestureHandle | null;
  update(patch: UpdateAttachOptions): void;
  dispose(): void;
}

/**
 * Angular 19+ Zoneless- & SSR-safe injection helper using afterNextRender + DestroyRef.
 * Must be called inside an Angular injection context (constructor / field initializer).
 */
export function injectGestures(
  target: ElementRef<Element> | (() => Element | null | undefined),
  options: AttachOptions,
): AngularGestureRef {
  const destroyRef = inject(DestroyRef);
  let handle: GestureHandle | null = null;
  let pendingPatch: UpdateAttachOptions | null = null;
  let disposed = false;

  const resolveEl = (): Element | null => {
    if (typeof target === 'function') return target() ?? null;
    return target.nativeElement ?? null;
  };

  afterNextRender(() => {
    if (disposed) return;
    const el = resolveEl();
    if (!el) return;
    handle = attach(el, options);
    if (pendingPatch) {
      handle.update(pendingPatch);
      pendingPatch = null;
    }
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    handle?.dispose();
    handle = null;
  };

  destroyRef.onDestroy(dispose);

  return {
    getHandle: () => handle,
    update(patch) {
      if (disposed) return;
      if (handle && !handle.isDisposed) handle.update(patch);
      else pendingPatch = patch;
    },
    dispose,
  };
}
