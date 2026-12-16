import {
  afterNextRender,
  DestroyRef,
  inject,
  NgZone,
  type AfterRenderRef,
  type ElementRef,
} from '@angular/core';
import {
  attach,
  type AttachOptions,
  type GestureHandle,
  type UpdateAttachOptions,
} from '@gestures/dom';

export type { AttachOptions, GestureHandle, UpdateAttachOptions } from '@gestures/dom';

export interface AngularGestureRef {
  readonly getHandle: () => GestureHandle | null;
  update(patch: UpdateAttachOptions): void;
  dispose(): void;
}

/**
 * Angular 19+ Zoneless-, Zone.js-, and SSR-safe injection helper using afterNextRender + DestroyRef.
 * Automatically runs DOM listener attachment outside NgZone when Zone.js is present.
 * Must be called inside an Angular injection context (constructor / field initializer).
 */
export function injectGestures(
  target: ElementRef<Element> | (() => Element | null | undefined),
  options: AttachOptions,
): AngularGestureRef {
  const destroyRef = inject(DestroyRef);
  const ngZone = inject(NgZone, { optional: true });
  let handle: GestureHandle | null = null;
  let pendingPatch: UpdateAttachOptions | null = null;
  let disposed = false;

  const resolveEl = (): Element | null => {
    if (typeof target === 'function') return target() ?? null;
    return target.nativeElement ?? null;
  };

  const renderRef: AfterRenderRef = afterNextRender(() => {
    if (disposed) return;
    const el = resolveEl();
    if (!el) return;
    handle = ngZone ? ngZone.runOutsideAngular(() => attach(el, options)) : attach(el, options);
    if (pendingPatch) {
      handle.update(pendingPatch);
      pendingPatch = null;
    }
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    renderRef.destroy();
    handle?.dispose();
    handle = null;
    pendingPatch = null;
  };

  destroyRef.onDestroy(dispose);

  return {
    getHandle: () => handle,
    update(patch) {
      if (disposed) return;
      if (handle && !handle.isDisposed) handle.update(patch);
      else pendingPatch = pendingPatch ? { ...pendingPatch, ...patch } : patch;
    },
    dispose,
  };
}
