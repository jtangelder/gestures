import type { AttachPlugin } from '../attach.js';
import { observeDevicePixelRatio } from '../motion.js';
import { tagPlugin } from '../plugin-util.js';
import { getElementState, readTextDirection } from '../sensor-state.js';

interface ResizeHub {
  readonly ro: ResizeObserver;
  readonly targets: Map<Element, Set<(entry: ResizeObserverEntry) => void>>;
}

const RESIZE_HUBS = /* @__PURE__ */ new WeakMap<Document, ResizeHub>();

function forEachSafe<T>(set: ReadonlySet<T>, invoke: (item: T) => void): void {
  let firstErr: unknown;
  let hasErr = false;
  for (const item of [...set]) {
    if (!set.has(item)) continue;
    try {
      invoke(item);
    } catch (err) {
      if (!hasErr) {
        firstErr = err;
        hasErr = true;
      }
    }
  }
  if (hasErr) throw firstErr;
}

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
        if (set) forEachSafe(set, (cb) => cb(entry));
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
      forEachSafe(subs, (s) => s.onScrollEnd());
    };
    const handleScroll = (needsFallback: boolean) => {
      if (needsFallback) {
        clearTimer();
        fallbackTimer = setTimeout(fireScrollEnd, SCROLL_END_FALLBACK_MS);
      }
      forEachSafe(subs, (s) => s.onScrollDirty());
    };
    const onDocScroll = () => handleScroll(!(win && ('onscrollend' in win || 'onscrollend' in doc)));
    const onVvScroll = () => handleScroll(!(vv && 'onscrollend' in vv));
    const onViewportChange = () => {
      const scale = vv?.scale ?? 1;
      forEachSafe(subs, (s) => s.onViewportChange(scale));
    };
    const onEnvironmentSync = () => {
      forEachSafe(subs, (s) => s.onEnvironmentSync());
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
 * Tracks ResizeObserver bounds, visualViewport.scale, direction,
 * DPR transitions, and cold-boundary projector syncing via shared
 * per-Document hubs with zero pointermove, pointerup, wheel, or scroll-tick reflows.
 */
export function viewportMetricsPlugin(): AttachPlugin {
  return tagPlugin('viewport-metrics', (ctx) => {
    const doc = ctx.target.ownerDocument;
    const win = doc.defaultView;
    const elState = getElementState(ctx.target);

    const getProjector = () => elState.projectors?.get(ctx.session);
    const usesViewportCoords = () => {
      const p = getProjector();
      return !p || p.id === 'viewport';
    };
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

    const readIsVertical = (): boolean => {
      const wm = win?.getComputedStyle?.(ctx.target)?.writingMode;
      return Boolean(wm && (wm.startsWith('vertical') || wm.startsWith('sideways')));
    };
    let isVertical = readIsVertical();

    const refreshDirectionMetric = () => {
      isVertical = readIsVertical();
      ctx.session.updateMetrics({ direction: readTextDirection(ctx.target) });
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
      direction: readTextDirection(ctx.target),
    });

    // Defer projector invalidation & sync while a gesture or pointer contact is active; scroll ticks only mark dirty (zero layout reads)
    let pendingSync = false;
    let pendingDirection = false;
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

    const syncNow = (skipDirection = false) => {
      cancelDeferredSync();
      const refreshDir = !skipDirection || pendingDirection;
      pendingSync = false;
      pendingDirection = false;
      const p = getProjector();
      p?.invalidate();
      p?.sync?.();
      if (refreshDir) refreshDirectionMetric();
      syncBoundsOrigin();
    };
    const syncWhenIdle = (skipDirection = false) => {
      if (isStrokeBusy()) {
        pendingSync = true;
        if (!skipDirection) pendingDirection = true;
      } else {
        syncNow(skipDirection);
      }
    };
    const schedulePostStrokeSync = () => {
      // Invalidate projector synchronously on stroke end, but defer `getBoundingClientRect()` / `getComputedStyle()`
      // to `requestAnimationFrame` so `pointerup` (counted directly toward W3C INP / LoAF `forcedStyleAndLayoutDuration`)
      // never forces synchronous style+layout recalculation right after `surfacePolicyPlugin` restores `user-select`.
      getProjector()?.invalidate();
      if (syncRafId !== null) return;
      if (win && typeof win.requestAnimationFrame === 'function') {
        syncRafId = win.requestAnimationFrame(() => {
          syncRafId = null;
          if (!ctx.signal.aborted && pendingSync && !isStrokeBusy()) syncNow(!pendingDirection);
        });
      }
    };

    const nextDispatch = ctx.dispatch;
    ctx.dispatch = (frame) => {
      const wasBusy = isStrokeBusy();
      if (frame.kind === 'direct' && frame.phase !== 'hover') {
        activeDirect = frame.active.length > 0;
      }
      try {
        return nextDispatch(frame);
      } finally {
        if (wasBusy && !isStrokeBusy()) {
          pendingSync = true;
          schedulePostStrokeSync();
        }
      }
    };
    const nextUpdate = ctx.update;
    ctx.update = (patch) => {
      const prevProjector = getProjector();
      nextUpdate(patch);
      if (!ctx.signal.aborted && getProjector() !== prevProjector) {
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
        if (!isStrokeBusy()) isVertical = readIsVertical();
        const width = border ? (isVertical ? border.blockSize : border.inlineSize) : rect?.width;
        const height = border ? (isVertical ? border.inlineSize : border.blockSize) : rect?.height;
        if (height !== undefined && height > 0) elState.cachedPageHeight = height;
        if (!isStrokeBusy()) {
          cancelDeferredSync();
          pendingSync = false;
          pendingDirection = false;
          const p = getProjector();
          p?.invalidate();
          p?.sync?.();
          const r =
            usesViewportCoords() && typeof ctx.target.getBoundingClientRect === 'function'
              ? ctx.target.getBoundingClientRect()
              : null;
          ctx.session.updateMetrics({
            ...(width !== undefined && height !== undefined ? { width, height } : {}),
            ...(r && (r.width > 0 || r.height > 0) ? { width: r.width, height: r.height } : {}),
            originX: r ? r.left : 0,
            originY: r ? r.top : 0,
            direction: readTextDirection(ctx.target),
          });
        } else {
          if (width !== undefined && height !== undefined) ctx.session.updateMetrics({ width, height });
          pendingSync = true;
          pendingDirection = true;
        }
      },
      ctx.signal,
    );

    const onScrollDirty = () => {
      pendingSync = true;
      if (!isStrokeBusy()) getProjector()?.invalidate();
    };
    const onScrollEnd = () => {
      // Scrolling changes viewport offsets/projector rects, never direction (avoid N getComputedStyle calls)
      syncWhenIdle(true);
    };

    subscribeViewportHub(
      doc,
      {
        onScrollDirty,
        onScrollEnd,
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

    // Non-composed scroll/scrollend inside enclosing ShadowRoots never reach document capture
    const shadowOpts: AddEventListenerOptions = { capture: true, passive: true, signal: ctx.signal };
    let shadowTimer: ReturnType<typeof setTimeout> | null = null;
    const clearShadowTimer = () => {
      if (shadowTimer !== null) {
        clearTimeout(shadowTimer);
        shadowTimer = null;
      }
    };
    const onShadowScrollEnd = () => {
      clearShadowTimer();
      onScrollEnd();
    };
    const onShadowScroll = () => {
      clearShadowTimer();
      if (!(win && ('onscrollend' in win || 'onscrollend' in doc))) {
        shadowTimer = setTimeout(onShadowScrollEnd, SCROLL_END_FALLBACK_MS);
      }
      onScrollDirty();
    };
    for (let root = ctx.target.getRootNode?.() as Partial<ShadowRoot> | undefined; root?.nodeType === 11; ) {
      root.addEventListener?.('scroll', onShadowScroll, shadowOpts);
      root.addEventListener?.('scrollend', onShadowScrollEnd, shadowOpts);
      root = root.host?.getRootNode?.() as Partial<ShadowRoot> | undefined;
    }

    const onMotionEnd = (ev: Event) => {
      if (ev.target === ctx.target) syncWhenIdle(true);
    };
    ctx.target.addEventListener('transitionend', onMotionEnd, { passive: true, signal: ctx.signal });
    ctx.target.addEventListener('animationend', onMotionEnd, { passive: true, signal: ctx.signal });

    // Re-sync cached viewport origin/direction on cold stroke start when an earlier scroll/resize marked metrics dirty
    // (`pendingSync === true`) before the deferred rAF flush ran (sensors separately refresh cached projectors on idle press).
    ctx.target.addEventListener(
      'pointerdown',
      () => {
        if (!isStrokeBusy() && pendingSync) syncNow(!pendingDirection);
      },
      { capture: true, passive: true, signal: ctx.signal },
    );

    ctx.signal.addEventListener(
      'abort',
      () => {
        clearShadowTimer();
        cancelDeferredSync();
      },
      { once: true },
    );
  });
}
