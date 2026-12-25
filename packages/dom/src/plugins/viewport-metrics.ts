import type { TextDirection, WritingMode } from '@gestures/core';
import { projectLogicalAxes } from '@gestures/core/geometry';
import type { AttachPlugin } from '../attach.js';
import { observeDevicePixelRatio } from '../motion.js';
import { tagPlugin } from '../plugin-util.js';
import { getElementState, normalizeWritingMode, readTextDirection } from '../sensor-state.js';

/**
 * Tracks ResizeObserver bounds, visualViewport.scale, writing-mode/direction,
 * DPR transitions, `<video>` intrinsic resizes, and cold-boundary projector
 * syncing with zero pointermove, pointerup, wheel, or scroll-tick reflows.
 */
export function viewportMetricsPlugin(): AttachPlugin {
  return tagPlugin('viewport-metrics', (ctx) => {
    const doc = ctx.target.ownerDocument;
    const win = doc.defaultView;
    const elState = getElementState(ctx.target);
    const readWritingMode = (): WritingMode =>
      win && typeof win.getComputedStyle === 'function'
        ? normalizeWritingMode(win.getComputedStyle(ctx.target).writingMode)
        : 'horizontal-tb';
    let writingMode: WritingMode = readWritingMode();
    let direction: TextDirection = readTextDirection(ctx.target);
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

    const refreshTypographyMetrics = () => {
      writingMode = readWritingMode();
      direction = readTextDirection(ctx.target);
      ctx.session.updateMetrics({ writingMode, direction });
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

    // Defer projector invalidation & sync while a gesture or pointer contact is active; scroll ticks only mark dirty (zero layout reads)
    const SCROLL_END_FALLBACK_MS = 120;
    const vv = win?.visualViewport;
    const hasScrollEnd = Boolean(win && ('onscrollend' in win || 'onscrollend' in doc));
    const hasVvScrollEnd = Boolean(vv && 'onscrollend' in vv);
    let pendingSync = false;
    let activeDirect = false;
    let syncRafId: number | null = null;
    let scrollFallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const clearScrollFallback = () => {
      if (scrollFallbackTimer !== null) {
        clearTimeout(scrollFallbackTimer);
        scrollFallbackTimer = null;
      }
    };
    const cancelDeferredSync = () => {
      if (syncRafId !== null && win && typeof win.cancelAnimationFrame === 'function') {
        win.cancelAnimationFrame(syncRafId);
      }
      syncRafId = null;
      clearScrollFallback();
    };
    const isStrokeBusy = () =>
      ctx.session.isActive ||
      activeDirect ||
      (elState.activeTouchCount ?? 0) > 0 ||
      (elState.activePenCount ?? 0) > 0;
    const markScrollDirty = (needsFallback: boolean) => {
      pendingSync = true;
      if (!isStrokeBusy()) elState.projector?.invalidate();
      if (needsFallback) {
        clearScrollFallback();
        scrollFallbackTimer = setTimeout(() => {
          scrollFallbackTimer = null;
          if (pendingSync) syncWhenIdle();
        }, SCROLL_END_FALLBACK_MS);
      }
    };
    const onDocScroll = () => markScrollDirty(!hasScrollEnd);
    const onVvScroll = () => markScrollDirty(!hasVvScrollEnd);
    const syncNow = (skipTypography?: unknown) => {
      cancelDeferredSync();
      pendingSync = false;
      elState.projector?.invalidate();
      elState.projector?.sync?.();
      if (skipTypography !== true) refreshTypographyMetrics();
      syncBoundsOrigin();
    };
    const syncWhenIdle = (skipTypography?: unknown) => {
      if (isStrokeBusy()) pendingSync = true;
      else syncNow(skipTypography);
    };
    const schedulePostStrokeSync = () => {
      // Invalidate projector synchronously on stroke end, but defer `getBoundingClientRect()` / `getComputedStyle()`
      // to `requestAnimationFrame` so `pointerup` (counted directly toward W3C INP / LoAF `forcedStyleAndLayoutDuration`)
      // never forces synchronous style+layout recalculation right after `surfacePolicyPlugin` restores `user-select`.
      elState.projector?.invalidate();
      if (syncRafId !== null) return;
      if (win && typeof win.requestAnimationFrame === 'function') {
        syncRafId = win.requestAnimationFrame(() => {
          syncRafId = null;
          if (pendingSync && !isStrokeBusy()) syncNow();
        });
      }
    };

    const nextDispatch = ctx.dispatch;
    ctx.dispatch = (frame) => {
      if (frame.kind === 'direct' && frame.phase !== 'hover') {
        activeDirect = frame.active.length > 0;
      }
      const committed = nextDispatch(frame);
      if (pendingSync && !isStrokeBusy()) schedulePostStrokeSync();
      return committed;
    };
    const nextUpdate = ctx.update;
    ctx.update = (patch) => {
      nextUpdate(patch);
      if (!ctx.signal.aborted && 'projector' in patch) syncBoundsOrigin();
    };

    let resizeObserver: ResizeObserver | null = null;
    const RO = (win as (Window & { ResizeObserver?: typeof ResizeObserver }) | null)?.ResizeObserver ?? globalThis.ResizeObserver;
    if (typeof RO === 'function') {
      resizeObserver = new RO((entries) => {
        const entry = entries[0];
        const border = entry?.borderBoxSize?.[0];
        const rect = entry?.contentRect;
        const refreshed = !isStrokeBusy();
        if (refreshed) refreshTypographyMetrics();
        // Per CSS Box Sizing / ResizeObserver L1, `inlineSize` is physical HEIGHT and `blockSize` is physical WIDTH
        // in vertical/sideways writing modes (`vertical-rl`, `vertical-lr`, `sideways-rl`, `sideways-lr`).
        const isVertical = writingMode !== 'horizontal-tb';
        const width = border ? (isVertical ? border.blockSize : border.inlineSize) : rect?.width;
        const height = border ? (isVertical ? border.inlineSize : border.blockSize) : rect?.height;
        if (width !== undefined && height !== undefined) ctx.session.updateMetrics({ width, height });
        syncWhenIdle(refreshed);
      });
      resizeObserver.observe(ctx.target);
    }

    const onViewportChange = () => {
      ctx.session.updateMetrics({ visualScale: vv?.scale ?? 1 });
      syncWhenIdle();
    };
    vv?.addEventListener?.('resize', onViewportChange, { passive: true, signal: ctx.signal });
    vv?.addEventListener?.('scroll', onVvScroll, { passive: true, signal: ctx.signal });
    if (hasVvScrollEnd) vv?.addEventListener?.('scrollend', syncWhenIdle, { passive: true, signal: ctx.signal });
    win?.addEventListener?.('resize', onViewportChange, { passive: true, signal: ctx.signal });
    win?.addEventListener?.('orientationchange', onViewportChange, { passive: true, signal: ctx.signal });
    // Scroll ticks only mark dirty (zero layout thrash); scrollend syncs once idle
    doc.addEventListener('scroll', onDocScroll, { capture: true, passive: true, signal: ctx.signal });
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

    // Re-sync cached projector & origin ONLY on cold stroke start when an earlier scroll/resize marked metrics dirty
    // (`pendingSync === true`) before the deferred rAF flush ran; clean pointerdowns incur zero style/layout reads.
    ctx.target.addEventListener(
      'pointerdown',
      () => {
        if (!isStrokeBusy() && pendingSync) syncNow();
      },
      { capture: true, passive: true, signal: ctx.signal },
    );

    ctx.signal.addEventListener(
      'abort',
      () => {
        cancelDeferredSync();
        resizeObserver?.disconnect();
        resizeObserver = null;
      },
      { once: true },
    );
  });
}
