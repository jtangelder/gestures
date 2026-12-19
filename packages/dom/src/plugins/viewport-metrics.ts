import type { TextDirection, WritingMode } from '@gestures/core';
import { projectLogicalAxes } from '@gestures/core/geometry';
import type { AttachPlugin } from '../attach.js';
import { observeDevicePixelRatio } from '../motion.js';
import { tagPlugin } from '../plugin-util.js';
import { getElementState, normalizeWritingMode } from '../sensor-state.js';

/**
 * Tracks ResizeObserver bounds, visualViewport.scale, initial writing-mode/direction,
 * DPR transitions, `<video>` intrinsic resizes, and cold-boundary projector
 * syncing with zero pointermove, wheel, or scroll-tick reflows.
 */
export function viewportMetricsPlugin(): AttachPlugin {
  return tagPlugin('viewport-metrics', (ctx) => {
    const doc = ctx.target.ownerDocument;
    const win = doc.defaultView;
    const elState = getElementState(ctx.target);
    let writingMode: WritingMode = 'horizontal-tb';
    let direction: TextDirection = 'ltr';
    if (win && typeof win.getComputedStyle === 'function') {
      const computed = win.getComputedStyle(ctx.target);
      writingMode = normalizeWritingMode(computed.writingMode);
      direction = computed.direction === 'rtl' ? 'rtl' : 'ltr';
    }
    const usesViewportCoords = () => !elState.projector || elState.projector.id === 'viewport';
    const syncBoundsOrigin = () => {
      if (usesViewportCoords()) {
        const r = typeof ctx.target.getBoundingClientRect === 'function' ? ctx.target.getBoundingClientRect() : null;
        if (r) {
          ctx.session.updateMetrics({
            ...(r.width > 0 || r.height > 0 ? { width: r.width, height: r.height } : {}),
            originX: r.left,
            originY: r.top,
          });
        }
      } else {
        ctx.session.updateMetrics({ originX: 0, originY: 0 });
      }
    };

    const initRect = typeof ctx.target.getBoundingClientRect === 'function' ? ctx.target.getBoundingClientRect() : null;
    ctx.session.updateMetrics({
      ...(initRect && (initRect.width > 0 || initRect.height > 0)
        ? { width: initRect.width, height: initRect.height }
        : {}),
      originX: usesViewportCoords() ? (initRect?.left ?? 0) : 0,
      originY: usesViewportCoords() ? (initRect?.top ?? 0) : 0,
      visualScale: win?.visualViewport?.scale ?? 1,
      writingMode,
      direction,
    });
    // Upgrade GestureSession from horizontal LTR/RTL default to full 10-combo CSS writing-mode projection
    ctx.session.updateOptions({ projectLogical: projectLogicalAxes });

    // Defer projector invalidation & sync while a gesture or touch/pen contact is active; scroll ticks only mark dirty (zero layout reads)
    let pendingSync = false;
    const isStrokeBusy = () =>
      ctx.session.isActive || (elState.activeTouchCount ?? 0) > 0 || (elState.activePenCount ?? 0) > 0;
    const markScrollDirty = () => {
      pendingSync = true;
      if (!isStrokeBusy()) elState.projector?.invalidate();
    };
    const syncNow = () => {
      pendingSync = false;
      elState.projector?.invalidate();
      elState.projector?.sync?.();
      syncBoundsOrigin();
    };
    const syncWhenIdle = () => {
      if (isStrokeBusy()) pendingSync = true;
      else syncNow();
    };

    const nextDispatch = ctx.dispatch;
    ctx.dispatch = (frame) => {
      const committed = nextDispatch(frame);
      if (pendingSync && !isStrokeBusy()) syncNow();
      return committed;
    };
    const nextUpdate = ctx.update;
    ctx.update = (patch) => {
      nextUpdate(patch);
      if ('projector' in patch) syncBoundsOrigin();
    };

    let resizeObserver: ResizeObserver | null = null;
    const RO = (win as (Window & { ResizeObserver?: typeof ResizeObserver }) | null)?.ResizeObserver ?? globalThis.ResizeObserver;
    if (typeof RO === 'function') {
      resizeObserver = new RO((entries) => {
        const entry = entries[0];
        const border = entry?.borderBoxSize?.[0];
        const rect = entry?.contentRect;
        const width = border ? border.inlineSize : rect?.width;
        const height = border ? border.blockSize : rect?.height;
        if (width !== undefined && height !== undefined) ctx.session.updateMetrics({ width, height });
        syncWhenIdle();
      });
      resizeObserver.observe(ctx.target);
    }

    const onViewportChange = () => {
      ctx.session.updateMetrics({ visualScale: win?.visualViewport?.scale ?? 1 });
      syncWhenIdle();
    };
    win?.visualViewport?.addEventListener?.('resize', onViewportChange, { passive: true, signal: ctx.signal });
    win?.visualViewport?.addEventListener?.('scroll', markScrollDirty, { passive: true, signal: ctx.signal });
    win?.addEventListener?.('resize', onViewportChange, { passive: true, signal: ctx.signal });
    win?.addEventListener?.('orientationchange', onViewportChange, { passive: true, signal: ctx.signal });
    // Scroll ticks only mark dirty (zero layout thrash); scrollend syncs once idle
    doc.addEventListener('scroll', markScrollDirty, { capture: true, passive: true, signal: ctx.signal });
    doc.addEventListener('scrollend', syncWhenIdle, { capture: true, passive: true, signal: ctx.signal });
    doc.addEventListener('fullscreenchange', syncWhenIdle, { passive: true, signal: ctx.signal });

    // Re-sync content-rect projectors when `<video>` intrinsic stream dimensions arrive or change
    if (ctx.target.tagName === 'VIDEO') {
      ctx.target.addEventListener('resize', syncWhenIdle, { passive: true, signal: ctx.signal });
      ctx.target.addEventListener('loadedmetadata', syncWhenIdle, { passive: true, signal: ctx.signal });
    }

    // Re-sync cached metrics when moving windows across HiDPI displays or zooming
    let firstDpr = true;
    observeDevicePixelRatio(
      win,
      () => {
        if (firstDpr) {
          firstDpr = false;
          return;
        }
        syncWhenIdle();
      },
      { signal: ctx.signal },
    );

    // Re-sync cached projector once on fresh stroke start (pointerdown when idle) — zero mid-stroke jumps or pointermove reflows
    ctx.target.addEventListener('pointerdown', syncWhenIdle, { capture: true, passive: true, signal: ctx.signal });

    ctx.signal.addEventListener(
      'abort',
      () => {
        resizeObserver?.disconnect();
        resizeObserver = null;
      },
      { once: true },
    );
  });
}
