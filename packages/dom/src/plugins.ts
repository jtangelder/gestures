import type { ContactEpoch, RecognizerId, TextDirection, WritingMode } from '@gestures/core';
import { projectLogicalAxes } from '@gestures/core/geometry';
import type { AttachPlugin } from './attach.js';
import { getDocumentCoordinator } from './coordinator.js';
import { getDocumentDispatcher } from './dispatcher.js';
import { observeDevicePixelRatio, observeReducedMotion } from './motion.js';
import { applySurfacePolicy, type StyleableElement, type SurfacePolicyOptions } from './policy.js';
import { flatParent, getElementState, isEditableElement, normalizeWritingMode } from './sensor-state.js';

const IME_POST_GUARD_MS = 100;

function flatContains(container: Element, node: Node | null): boolean {
  if (!node) return false;
  if (container === node || container.contains(node)) return true;
  let cur: Element | null = node.nodeType === 1 ? (node as Element) : node.parentElement;
  while (cur) {
    if (cur === container) return true;
    cur = flatParent(cur);
  }
  return false;
}

/**
 * Pluggable per-Document transferable ownership coordinator (zero stopPropagation()):
 * arbitrates nested/overlapping gesture surfaces, 1F->2F subtree escalation, and voluntary boundary yields.
 */
export function coordinatorPlugin(): AttachPlugin {
  return (ctx) => {
    const coordinator = getDocumentCoordinator(ctx.target.ownerDocument);
    let currentEpoch: ContactEpoch | null = null;

    ctx.session.updateOptions({
      onYieldBoundary: (dx, dy, timeStamp, isTrusted) =>
        currentEpoch !== null
          ? coordinator.yieldBoundary(currentEpoch, ctx.target, dx, dy, timeStamp, isTrusted)
          : false,
    });

    const surfaceId = ctx.session.surfaceId;
    const unsubCoordinator = coordinator.registerSurface(ctx.target, surfaceId, {
      onDeny: () => ctx.session.cancelAll('arbitration-denied'),
      onPreempt: () => ctx.session.cancelAll('escalated'),
      onYieldReceive: (dx, dy, timeStamp, isTrusted) => {
        ctx.session.dispatch({
          kind: 'semantic',
          action: 'nudge',
          deltaX: dx,
          deltaY: dy,
          timeStamp: timeStamp ?? (ctx.target.ownerDocument.defaultView?.performance ?? globalThis.performance)?.now() ?? 0,
          isTrusted: isTrusted ?? true,
        });
      },
    });
    ctx.signal.addEventListener('abort', unsubCoordinator, { once: true });

    const nextDispatch = ctx.dispatch;
    ctx.dispatch = (frame) => {
      if (frame.kind === 'direct') {
        const epoch = frame.active[0]?.epoch ?? frame.changed[0]?.epoch ?? null;
        if (frame.phase === 'down' && epoch !== null) {
          currentEpoch = epoch;
          coordinator.observe(epoch, surfaceId);
        }
      }
      nextDispatch(frame);
      if (
        frame.kind === 'direct' &&
        (frame.phase === 'up' || frame.phase === 'cancel') &&
        frame.active.length === 0 &&
        currentEpoch !== null
      ) {
        coordinator.leaveEpoch(currentEpoch, surfaceId);
        currentEpoch = null;
      }
    };

    const nextEmit = ctx.emit;
    ctx.emit = (event) => {
      // Claim ownership on continuous 'began' and discrete 'ended' (e.g. nested tap/swipe) using the winning recognizer's minContacts
      if ((event.state === 'began' || event.state === 'ended') && currentEpoch !== null) {
        const minContacts = ctx.session.getRecognizer(event.recognizerId)?.policy.minContacts ?? 1;
        const outcome = coordinator.claim(currentEpoch, surfaceId, { minContacts });
        if (outcome === 'denied') {
          ctx.session.cancelAll('arbitration-denied');
          return;
        }
        if (outcome === 'waiting-barrier') return;
      }
      nextEmit(event);
    };
  };
}

/** Accumulates incremental deltas when coalescing multiple continuous move payloads into one rAF tick. */
function mergeMovePayload(prev: unknown, next: unknown): unknown {
  if (!prev || !next || typeof prev !== 'object' || typeof next !== 'object') return next;
  const p = prev as Record<string, unknown>;
  const n = next as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...n };
  if (typeof p['deltaX'] === 'number' && typeof n['deltaX'] === 'number') {
    merged['deltaX'] = p['deltaX'] + n['deltaX'];
  }
  if (typeof p['deltaY'] === 'number' && typeof n['deltaY'] === 'number') {
    merged['deltaY'] = p['deltaY'] + n['deltaY'];
  }
  if (typeof p['deltaScale'] === 'number' && typeof n['deltaScale'] === 'number') {
    merged['deltaScale'] = p['deltaScale'] * n['deltaScale'];
  }
  if (typeof p['deltaRotationRad'] === 'number' && typeof n['deltaRotationRad'] === 'number') {
    merged['deltaRotationRad'] = p['deltaRotationRad'] + n['deltaRotationRad'];
  }
  return merged;
}

/**
 * Coalesces continuous onMove callbacks into a single requestAnimationFrame tick (accumulating incremental
 * deltas and flushing before onEnd) while binding rAF/cAF dynamically to the active owner window (W119).
 */
export function rafSchedulePlugin(): AttachPlugin {
  return (ctx) => {
    const pendingMoves = new Map<RecognizerId, readonly [payload: unknown, invoke: (p: unknown) => void]>();
    let rafId: number | null = null;
    let rafWin: Window | null = null;
    let disposed = false;

    const flush = () => {
      rafId = null;
      rafWin = null;
      if (disposed || pendingMoves.size === 0) return;
      // Snapshot and clear before invoking so re-entrant moves scheduled inside onMove are preserved
      const batch = [...pendingMoves.values()];
      pendingMoves.clear();
      for (const [payload, invoke] of batch) {
        if (!disposed) invoke(payload);
      }
    };

    const schedule = () => {
      if (rafId !== null) return;
      const win = ctx.target.ownerDocument.defaultView;
      if (win && typeof win.requestAnimationFrame === 'function') {
        rafWin = win;
        // Invoke as method on owner window to avoid cross-realm Illegal invocation (W119)
        rafId = win.requestAnimationFrame(flush);
      } else if (typeof globalThis.requestAnimationFrame === 'function') {
        rafWin = null;
        rafId = globalThis.requestAnimationFrame(flush);
      } else {
        flush();
      }
    };

    ctx.session.updateOptions({
      deferMove(id, payload, invoke) {
        const existing = pendingMoves.get(id);
        pendingMoves.set(id, [existing ? mergeMovePayload(existing[0], payload) : payload, invoke]);
        schedule();
        return true;
      },
    });

    const nextEmit = ctx.emit;
    ctx.emit = (event) => {
      if (event.state === 'ended') {
        // Flush any buffered move for this recognizer synchronously BEFORE onEnd runs
        const queued = pendingMoves.get(event.recognizerId);
        if (queued) {
          pendingMoves.delete(event.recognizerId);
          queued[1](queued[0]);
        }
      } else if (event.state === 'cancelled') {
        pendingMoves.delete(event.recognizerId);
      }
      nextEmit(event);
    };

    ctx.signal.addEventListener(
      'abort',
      () => {
        disposed = true;
        if (rafId !== null) {
          if (rafWin && typeof rafWin.cancelAnimationFrame === 'function') {
            rafWin.cancelAnimationFrame(rafId);
          } else {
            globalThis.cancelAnimationFrame?.(rafId);
          }
          rafId = null;
          rafWin = null;
        }
        pendingMoves.clear();
      },
      { once: true },
    );
  };
}

/** Observes prefers-reduced-motion: reduce and keeps GestureSession surface metrics synced. */
export function reducedMotionPlugin(): AttachPlugin {
  return (ctx) => {
    const unsub = observeReducedMotion(ctx.target.ownerDocument.defaultView, (reducedMotion) => {
      ctx.session.updateMetrics({ reducedMotion });
    });
    ctx.signal.addEventListener('abort', unsub, { once: true });
  };
}

/**
 * Tracks ResizeObserver bounds, visualViewport.scale, initial writing-mode/direction,
 * DPR transitions (W119), `<video>` intrinsic resizes (T82), and mid-gesture deferred
 * projector invalidation (W113 / T73) with zero pointermove reflows.
 */
export function viewportMetricsPlugin(): AttachPlugin {
  return (ctx) => {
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
    const initRect = typeof ctx.target.getBoundingClientRect === 'function' ? ctx.target.getBoundingClientRect() : null;
    ctx.session.updateMetrics({
      ...(initRect && (initRect.width > 0 || initRect.height > 0)
        ? { width: initRect.width, height: initRect.height }
        : {}),
      visualScale: win?.visualViewport?.scale ?? 1,
      writingMode,
      direction,
    });
    // Upgrade GestureSession from horizontal LTR/RTL default to full 10-combo CSS writing-mode projection
    ctx.session.updateOptions({ projectLogical: projectLogicalAxes });

    // W113 / T73: Defer projector invalidation while a gesture is actively dragging; flush on idle/pointerdown/scrollend
    let pendingInvalidate = false;
    const flushInvalidate = () => {
      pendingInvalidate = false;
      elState.projector?.invalidate();
    };
    const invalidateWhenIdle = () => {
      if (ctx.session.isActive) pendingInvalidate = true;
      else flushInvalidate();
    };

    const nextDispatch = ctx.dispatch;
    ctx.dispatch = (frame) => {
      nextDispatch(frame);
      if (pendingInvalidate && !ctx.session.isActive) flushInvalidate();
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
        invalidateWhenIdle();
      });
      resizeObserver.observe(ctx.target);
    }

    const onViewportChange = () => {
      ctx.session.updateMetrics({ visualScale: win?.visualViewport?.scale ?? 1 });
      invalidateWhenIdle();
    };
    win?.visualViewport?.addEventListener?.('resize', onViewportChange, { passive: true, signal: ctx.signal });
    win?.visualViewport?.addEventListener?.('scroll', invalidateWhenIdle, { passive: true, signal: ctx.signal });
    win?.addEventListener?.('resize', onViewportChange, { passive: true, signal: ctx.signal });
    win?.addEventListener?.('orientationchange', onViewportChange, { passive: true, signal: ctx.signal });
    doc.addEventListener('scroll', invalidateWhenIdle, { capture: true, passive: true, signal: ctx.signal });
    doc.addEventListener('scrollend', flushInvalidate, { capture: true, passive: true, signal: ctx.signal });
    doc.addEventListener('fullscreenchange', invalidateWhenIdle, { passive: true, signal: ctx.signal });

    // T82: Invalidate content-rect projectors when `<video>` intrinsic stream dimensions arrive or change
    if (ctx.target.tagName === 'VIDEO') {
      ctx.target.addEventListener('resize', invalidateWhenIdle, { passive: true, signal: ctx.signal });
      ctx.target.addEventListener('loadedmetadata', invalidateWhenIdle, { passive: true, signal: ctx.signal });
    }

    // W119 / TCR04: Re-invalidate cached metrics when moving windows across HiDPI displays or zooming
    let firstDpr = true;
    observeDevicePixelRatio(
      win,
      () => {
        if (firstDpr) {
          firstDpr = false;
          return;
        }
        invalidateWhenIdle();
      },
      ctx.signal,
    );

    // Re-sync cached projector once on stroke start (pointerdown) — zero layout reads during pointermove
    ctx.target.addEventListener('pointerdown', flushInvalidate, { capture: true, passive: true, signal: ctx.signal });

    ctx.signal.addEventListener(
      'abort',
      () => {
        resizeObserver?.disconnect();
        resizeObserver = null;
      },
      { once: true },
    );
  };
}

interface SharedInputGuards {
  refs: number;
  teardown: () => void;
}

const DOC_INPUT_GUARDS = /* @__PURE__ */ new WeakMap<Document, SharedInputGuards>();

/**
 * Ref-counted per-Document IME composition blocking (+ detached-target recovery & 100ms post-guard),
 * editable-descendant yield (W108), stacked top-layer dialog:modal blocking (Shadow DOM safe),
 * and environment/dragstart/popover cancel guards (W119).
 */
export function bindInputGuards(doc: Document, signal: AbortSignal): () => void {
  if (signal.aborted) return () => {};

  let shared = DOC_INPUT_GUARDS.get(doc);
  if (!shared) {
    const dispatcher = getDocumentDispatcher(doc);
    // W119: never fall back to opener globalThis on detached documents
    const win = doc.defaultView;
    const controller = new AbortController();
    const captureOpts: AddEventListenerOptions = { capture: true, passive: true, signal: controller.signal };
    const passiveOpts: AddEventListenerOptions = { passive: true, signal: controller.signal };

    let composing = false;
    let composingTarget: Node | null = null;
    let lastCompositionEnd = -Infinity;

    doc.addEventListener(
      'compositionstart',
      (event) => {
        composing = true;
        composingTarget = (event.composedPath?.()[0] ?? event.target) as Node | null;
        dispatcher.broadcastCancel('ime-composition', event.timeStamp);
      },
      captureOpts,
    );
    doc.addEventListener(
      'compositionend',
      (event) => {
        composing = false;
        composingTarget = null;
        lastCompositionEnd = event.timeStamp;
      },
      captureOpts,
    );

    const resetComposing = () => {
      composing = false;
      composingTarget = null;
    };
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('blur', resetComposing, passiveOpts);
      win.addEventListener('pagehide', resetComposing, passiveOpts);
      win.addEventListener('orientationchange', (ev) => dispatcher.broadcastCancel('environment-change', ev.timeStamp), passiveOpts);
      // Bubble-phase dragstart fail-safe: cancels only when native drag was NOT prevented by surface policy
      win.addEventListener(
        'dragstart',
        (event) => {
          if (!event.defaultPrevented) dispatcher.broadcastCancel('drag-start', event.timeStamp);
        },
        { capture: false, passive: true, signal: controller.signal },
      );
    }
    doc.addEventListener(
      'visibilitychange',
      () => {
        if (doc.visibilityState === 'hidden') resetComposing();
      },
      passiveOpts,
    );

    const onEnvironmentChange = (event: Event) => dispatcher.broadcastCancel('environment-change', event.timeStamp);
    doc.addEventListener('fullscreenchange', onEnvironmentChange, passiveOpts);
    doc.addEventListener('pointerlockchange', onEnvironmentChange, passiveOpts);
    doc.addEventListener('toggle', onEnvironmentChange, captureOpts);
    const screenOrient = (win as (Window & { screen?: { orientation?: EventTarget } }) | null)?.screen?.orientation;
    screenOrient?.addEventListener?.('change', onEnvironmentChange, passiveOpts);

    const unregisterGuard = dispatcher.registerGuard((event, target) => {
      // Auto-recover if the composing input unmounted without firing compositionend
      if (composing && composingTarget && !composingTarget.isConnected) {
        composing = false;
        composingTarget = null;
      }
      const postImeDt = event.timeStamp - lastCompositionEnd;
      if (composing || (postImeDt >= 0 && postImeDt < IME_POST_GUARD_MS)) return true;

      const originNode = (event.composedPath?.()[0] ?? event.target) as Node | null;
      // W108 / W110: Yield when pointerdown originates inside a nested editable control inside a non-editable gesture surface
      if (originNode && originNode !== target && !isEditableElement(target) && isEditableElement(originNode)) {
        return true;
      }

      try {
        const modals = doc.querySelectorAll('dialog:modal');
        if (!modals.length) return false;
        // Check the topmost stacked modal dialog across flat DOM / Shadow DOM boundaries
        const topModal = modals[modals.length - 1] as Element;
        return !flatContains(topModal, target) || (originNode !== null && !flatContains(topModal, originNode));
      } catch {
        return false;
      }
    });

    shared = {
      refs: 0,
      teardown() {
        controller.abort();
        unregisterGuard();
        DOC_INPUT_GUARDS.delete(doc);
      },
    };
    DOC_INPUT_GUARDS.set(doc, shared);
  }

  shared.refs++;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    signal.removeEventListener('abort', cleanup);
    if (shared && --shared.refs <= 0) shared.teardown();
  };
  signal.addEventListener('abort', cleanup, { once: true });
  return cleanup;
}

/**
 * Full multi-property ref-counted SurfacePolicy plugin (touch-action, user-select, -webkit-user-select,
 * root drag selection lock, -webkit-touch-callout, -webkit-user-drag, editable exclusions, dragstart,
 * touch/pen contextmenu suppression, TS04 micro-selection cleanup, and W96 post-drag mouse click suppression).
 */
export function surfacePolicyPlugin(options: SurfacePolicyOptions = {}): AttachPlugin {
  return (ctx) => {
    const target = ctx.target;
    if (!('style' in target)) return;
    const elState = getElementState(target);
    const initialMode = options.touchActionMode ?? ctx.touchActionMode;
    // Claim touch-action ownership so base attach() does not clobber the ref-counted lease
    ctx.touchActionMode = 'manual';
    const lease = applySurfacePolicy(target as StyleableElement, ctx.session.policy, {
      ...options,
      touchActionMode: initialMode,
    });

    // W96 / T62: One-shot post-drag desktop mouse click suppressor (preserves keyboard & AT clicks, auto-disarms next macrotask)
    let armedClickSuppress = false;
    let disarmTimer: ReturnType<typeof setTimeout> | null = null;
    let wasActiveNonTouch = false;
    let wasActive = false;
    let hadSelectionAtDown = false;

    const disarmClickSuppress = () => {
      armedClickSuppress = false;
      if (disarmTimer !== null) {
        clearTimeout(disarmTimer);
        disarmTimer = null;
      }
    };

    const armClickSuppress = () => {
      disarmClickSuppress();
      armedClickSuppress = true;
      disarmTimer = setTimeout(disarmClickSuppress, 0);
    };

    target.addEventListener(
      'click',
      (raw) => {
        if (!armedClickSuppress) return;
        const ev = raw as MouseEvent & { readonly pointerId?: number; readonly pointerType?: string };
        // Never suppress keyboard Enter/Space or AT synthetic clicks (W96 / W104)
        const isVirtualOrAT =
          ev.detail === 0 || ev.pointerId === -1 || ev.pointerType === '' || ev.buttons === 1;
        if (isVirtualOrAT) return;
        disarmClickSuppress();
        if (ev.cancelable) ev.preventDefault();
        // W96: Isolated one-shot post-drag click suppression (NOT cross-tree pointer arbitration)
        ev.stopImmediatePropagation();
      },
      { capture: true, signal: ctx.signal },
    );

    ctx.signal.addEventListener(
      'abort',
      () => {
        disarmClickSuppress();
        lease.release();
      },
      { once: true },
    );

    const syncActiveState = () => {
      const active = ctx.session.isActive;
      // TS04: Clear accidental slop-window micro-selection upon gesture commit if no selection existed before down
      if (active && !wasActive && !hadSelectionAtDown && !elState.selectionYielded) {
        const doc = target.ownerDocument;
        const sel = doc.defaultView?.getSelection?.() ?? doc.getSelection?.();
        if (sel && !sel.isCollapsed && !isEditableElement(doc.activeElement)) {
          sel.removeAllRanges();
        }
      }
      wasActive = active;
      lease.setActive(active);
    };

    const nextDispatch = ctx.dispatch;
    ctx.dispatch = (frame) => {
      if (frame.kind === 'direct') {
        if (frame.phase === 'down' && frame.active.length === frame.changed.length) {
          const doc = target.ownerDocument;
          const sel = doc.defaultView?.getSelection?.() ?? doc.getSelection?.();
          hadSelectionAtDown = Boolean(sel && !sel.isCollapsed);
          wasActiveNonTouch = false;
        }
        const activeBefore = ctx.session.isActive;
        const first = frame.changed[0] ?? frame.active[0];
        if (activeBefore && first && first.deviceKind !== 'touch') wasActiveNonTouch = true;

        nextDispatch(frame);
        syncActiveState();

        if (frame.phase === 'up' && frame.active.length === 0 && wasActiveNonTouch && first?.button === 0) {
          wasActiveNonTouch = false;
          armClickSuppress();
        } else if (frame.phase === 'cancel' && frame.active.length === 0) {
          wasActiveNonTouch = false;
        }
        return;
      }
      nextDispatch(frame);
      syncActiveState();
    };

    const nextEmit = ctx.emit;
    ctx.emit = (event) => {
      nextEmit(event);
      syncActiveState();
    };

    const nextUpdate = ctx.update;
    ctx.update = (patch) => {
      nextUpdate(patch);
      ctx.touchActionMode = 'manual';
      lease.update(ctx.session.policy, patch.touchActionMode ? { touchActionMode: patch.touchActionMode } : undefined);
      syncActiveState();
    };
  };
}

/** Attaches IME, editable-descendant, top-layer dialog:modal, and environment/dragstart input guards as an AttachPlugin. */
export function inputGuardsPlugin(): AttachPlugin {
  return (ctx) => {
    bindInputGuards(ctx.target.ownerDocument, ctx.signal);
  };
}

/** Standard full-featured browser plugin preset (reads computed styles via viewportMetrics before surfacePolicy writes inline styles). */
export function standardPlugins(): readonly AttachPlugin[] {
  return [
    coordinatorPlugin(),
    viewportMetricsPlugin(),
    surfacePolicyPlugin(),
    reducedMotionPlugin(),
    inputGuardsPlugin(),
  ];
}
