import type { TextDirection, WritingMode } from '@gestures/core';
import { projectLogicalAxes } from '@gestures/core/geometry';
import type { AttachPlugin } from '../attach.js';
import { observeDevicePixelRatio } from '../motion.js';
import { tagPlugin } from '../plugin-util.js';
import {
  getElementState,
  normalizeWritingMode,
  readTextDirection,
} from '../sensor-state.js';

interface ResizeHub {
  readonly ro: ResizeObserver;
  readonly targets: Map<Element, Set<(entry: ResizeObserverEntry) => void>>;
}

const RESIZE_HUBS = /* @__PURE__ */ new WeakMap<Document, ResizeHub>();

function observeElementResize(
  target: Element,
  onResize: (entry: ResizeObserverEntry) => void,
  signal: AbortSignal,
): void {
  if (signal.aborted) return;
  const doc = target.ownerDocument;
  const win = doc.defaultView;
  const RO = (win as (Window & { ResizeObserver?: typeof ResizeObserver }) | null)?.ResizeObserver ?? globalThis.ResizeObserver;
  if (typeof RO !== 'function') return;

  let hub = RESIZE_HUBS.get(doc);
  let createdHub = false;
  if (!hub) {
    const targets = new Map<Element, Set<(entry: ResizeObserverEntry) => void>>();
    const ro = new RO((entries) => {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i] as ResizeObserverEntry;
        const set = entry.target
          ? targets.get(entry.target)
          : targets.size === 1
            ? targets.values().next().value
            : undefined;
        if (set) {
          for (const cb of [...set]) {
            if (set.has(cb)) cb(entry);
          }
        }
      }
    });
    hub = { ro, targets };
    createdHub = true;
  }

  let set = hub.targets.get(target);
  if (!set) {
    try {
      hub.ro.observe(target);
    } catch (err) {
      if (createdHub) hub.ro.disconnect();
      throw err;
    }
    if (createdHub) RESIZE_HUBS.set(doc, hub);
    hub.targets.set(target, (set = new Set()));
  }
  set.add(onResize);

  signal.addEventListener(
    'abort',
    () => {
      const cur = hub.targets.get(target);
      if (cur) {
        cur.delete(onResize);
        if (cur.size === 0) {
          hub.targets.delete(target);
          hub.ro.unobserve(target);
        }
      }
      if (hub.targets.size === 0 && RESIZE_HUBS.get(doc) === hub) {
        hub.ro.disconnect();
        RESIZE_HUBS.delete(doc);
      }
    },
    { once: true },
  );
}

const SCROLL_END_FALLBACK_MS = 120;

interface ViewportSubscriber {
  onScrollDirty(): void;
  onScrollEnd(): void;
  onViewportChange(visualScale: number): void;
  onEnvironmentSync(): void;
}

interface ViewportHub {
  readonly subs: Set<ViewportSubscriber>;
  readonly ac: AbortController;
  clearTimer(): void;
}

const VIEWPORT_HUBS = /* @__PURE__ */ new WeakMap<Document, ViewportHub>();

function subscribeViewportHub(doc: Document, sub: ViewportSubscriber, signal: AbortSignal): void {
  if (signal.aborted) return;
  let hub = VIEWPORT_HUBS.get(doc);
  if (!hub) {
    const win = doc.defaultView;
    const vv = win?.visualViewport;
    const ac = new AbortController();
    const subs = new Set<ViewportSubscriber>();
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const clearTimer = () => {
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
    };
    const fireScrollEnd = () => {
      clearTimer();
      for (const s of [...subs]) {
        if (subs.has(s)) s.onScrollEnd();
      }
    };
    const handleScroll = (needsFallback: boolean) => {
      for (const s of [...subs]) {
        if (subs.has(s)) s.onScrollDirty();
      }
      if (needsFallback) {
        clearTimer();
        fallbackTimer = setTimeout(fireScrollEnd, SCROLL_END_FALLBACK_MS);
      }
    };
    const onDocScroll = () => handleScroll(!(win && ('onscrollend' in win || 'onscrollend' in doc)));
    const onVvScroll = () => handleScroll(!(vv && 'onscrollend' in vv));
    const onViewportChange = () => {
      const scale = vv?.scale ?? 1;
      for (const s of [...subs]) {
        if (subs.has(s)) s.onViewportChange(scale);
      }
    };
    const onEnvironmentSync = () => {
      for (const s of [...subs]) {
        if (subs.has(s)) s.onEnvironmentSync();
      }
    };

    const passive: AddEventListenerOptions = { passive: true, signal: ac.signal };
    const capturePassive: AddEventListenerOptions = { capture: true, passive: true, signal: ac.signal };
    vv?.addEventListener?.('resize', onViewportChange, passive);
    vv?.addEventListener?.('scroll', onVvScroll, passive);
    if (vv && 'onscrollend' in vv) vv.addEventListener('scrollend', fireScrollEnd, passive);
    win?.addEventListener?.('resize', onViewportChange, passive);
    win?.addEventListener?.('orientationchange', onViewportChange, passive);
    // Scroll ticks only mark dirty (zero layout thrash); scrollend syncs once idle
    doc.addEventListener('scroll', onDocScroll, capturePassive);
    doc.addEventListener('scrollend', fireScrollEnd, capturePassive);
    doc.addEventListener('fullscreenchange', onEnvironmentSync, passive);

    // Re-sync cached metrics when moving windows across HiDPI displays or zooming
    let firstDpr = true;
    observeDevicePixelRatio(
      win,
      () => {
        if (firstDpr) {
          firstDpr = false;
          return;
        }
        onEnvironmentSync();
      },
      { signal: ac.signal },
    );

    VIEWPORT_HUBS.set(doc, (hub = { subs, ac, clearTimer }));
  }

  hub.subs.add(sub);
  signal.addEventListener(
    'abort',
    () => {
      hub.subs.delete(sub);
      if (hub.subs.size === 0 && VIEWPORT_HUBS.get(doc) === hub) {
        hub.clearTimer();
        hub.ac.abort();
        VIEWPORT_HUBS.delete(doc);
      }
    },
    { once: true },
  );
}

/**
 * Tracks ResizeObserver bounds, visualViewport.scale, writing-mode/direction,
 * DPR transitions, `<video>` intrinsic resizes, and cold-boundary projector
 * syncing via shared per-Document hubs with zero pointermove, pointerup, wheel, or scroll-tick reflows.
 */
export function viewportMetricsPlugin(): AttachPlugin {
  return tagPlugin('viewport-metrics', (ctx) => {
    const doc = ctx.target.ownerDocument;
    const win = doc.defaultView;
    const elState = getElementState(ctx.target);

    const readTypography = (): readonly [WritingMode, TextDirection] => {
      const cs = win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle(ctx.target) : null;
      return [normalizeWritingMode(cs?.writingMode), readTextDirection(ctx.target, cs)];
    };
    let [writingMode, direction] = readTypography();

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
      [writingMode, direction] = readTypography();
      ctx.session.updateMetrics({ writingMode, direction });
    };

    const initRect = typeof ctx.target.getBoundingClientRect === 'function' ? ctx.target.getBoundingClientRect() : null;
    if (initRect && initRect.height > 0) elState.cachedPageHeight = initRect.height;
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
    let pendingSync = false;
    let pendingTypography = false;
    let activeDirect = false;
    let syncRafId: number | null = null;
    const cancelDeferredSync = () => {
      if (syncRafId !== null && win && typeof win.cancelAnimationFrame === 'function') {
        win.cancelAnimationFrame(syncRafId);
      }
      syncRafId = null;
    };
    const isStrokeBusy = () =>
      ctx.session.isActive ||
      activeDirect ||
      (elState.activeTouchCount ?? 0) > 0 ||
      (elState.activePenCount ?? 0) > 0;

    const syncNow = (skipTypography = false) => {
      cancelDeferredSync();
      const refreshTypo = !skipTypography || pendingTypography;
      pendingSync = false;
      pendingTypography = false;
      elState.projector?.invalidate();
      elState.projector?.sync?.();
      if (refreshTypo) refreshTypographyMetrics();
      syncBoundsOrigin();
    };
    const syncWhenIdle = (skipTypography = false) => {
      if (isStrokeBusy()) {
        pendingSync = true;
        if (!skipTypography) pendingTypography = true;
      } else {
        syncNow(skipTypography);
      }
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
          if (!ctx.signal.aborted && pendingSync && !isStrokeBusy()) syncNow(!pendingTypography);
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
      const prevProjector = elState.projector;
      nextUpdate(patch);
      if (!ctx.signal.aborted && elState.projector !== prevProjector) {
        if (isStrokeBusy()) pendingSync = true;
        else syncBoundsOrigin();
      }
    };

    observeElementResize(
      ctx.target,
      (entry) => {
        // Firefox 90-91 exposed entry.borderBoxSize as a single ResizeObserverSize object rather than an array
        const rawBorder = entry.borderBoxSize as ResizeObserverSize | readonly ResizeObserverSize[] | undefined;
        const border = Array.isArray(rawBorder) ? rawBorder[0] : rawBorder;
        const rect = entry.contentRect;
        const refreshed = !isStrokeBusy();
        if (refreshed) refreshTypographyMetrics();
        // Per CSS Box Sizing / ResizeObserver L1, `inlineSize` is physical HEIGHT and `blockSize` is physical WIDTH
        // in vertical/sideways writing modes (`vertical-rl`, `vertical-lr`, `sideways-rl`, `sideways-lr`).
        const isVertical = writingMode !== 'horizontal-tb';
        const width = border ? (isVertical ? border.blockSize : border.inlineSize) : rect?.width;
        const height = border ? (isVertical ? border.inlineSize : border.blockSize) : rect?.height;
        if (height !== undefined && height > 0) elState.cachedPageHeight = height;
        if (width !== undefined && height !== undefined) ctx.session.updateMetrics({ width, height });
        syncWhenIdle(refreshed);
      },
      ctx.signal,
    );

    subscribeViewportHub(
      doc,
      {
        onScrollDirty() {
          pendingSync = true;
          if (!isStrokeBusy()) elState.projector?.invalidate();
        },
        onScrollEnd() {
          // Scrolling changes viewport offsets/projector rects, never writingMode/direction (avoid N getComputedStyle calls)
          syncWhenIdle(true);
        },
        onViewportChange(visualScale) {
          ctx.session.updateMetrics({ visualScale });
          syncWhenIdle(false);
        },
        onEnvironmentSync() {
          syncWhenIdle(false);
        },
      },
      ctx.signal,
    );

    // Re-sync content-rect projectors when `<video>` or `<img>` intrinsic dimensions arrive or change
    if (ctx.target.tagName === 'VIDEO') {
      const onVideoSync = () => syncWhenIdle(true);
      ctx.target.addEventListener('resize', onVideoSync, { passive: true, signal: ctx.signal });
      ctx.target.addEventListener('loadedmetadata', onVideoSync, { passive: true, signal: ctx.signal });
    } else if (ctx.target.tagName === 'IMG') {
      ctx.target.addEventListener('load', () => syncWhenIdle(true), { passive: true, signal: ctx.signal });
    }

    // Re-sync cached projector & origin ONLY on cold stroke start when an earlier scroll/resize marked metrics dirty
    // (`pendingSync === true`) before the deferred rAF flush ran; clean pointerdowns incur zero style/layout reads.
    ctx.target.addEventListener(
      'pointerdown',
      () => {
        if (!isStrokeBusy() && pendingSync) syncNow(!pendingTypography);
      },
      { capture: true, passive: true, signal: ctx.signal },
    );

    ctx.signal.addEventListener('abort', cancelDeferredSync, { once: true });
  });
}
