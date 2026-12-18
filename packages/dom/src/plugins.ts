import type { ContactEpoch, DirectContactFrame, LogicalDeltas, RecognizerId, TextDirection, WritingMode } from '@gestures/core';
import { projectLogicalAxes } from '@gestures/core/geometry';
import type { AttachPlugin } from './attach.js';
import { getDocumentCoordinator } from './coordinator.js';
import { getDocumentDispatcher } from './dispatcher.js';
import { observeDevicePixelRatio, observeReducedMotion } from './motion.js';
import { applySurfacePolicy, type StyleableElement, type SurfacePolicyOptions } from './policy.js';
import { selectionArbiterPlugin, type SelectionArbiterOptions } from './selection.js';
import { flatParent, getElementState, isEditableElement, normalizeWritingMode } from './sensor-state.js';
import { viewportStabilizerPlugin, type ViewportStabilizerOptions } from './viewport-stabilizer.js';

const IME_POST_GUARD_MS = 100;

function tagPlugin(id: string, fn: AttachPlugin): AttachPlugin {
  return Object.assign(fn, { id });
}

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
  return tagPlugin('coordinator', (ctx) => {
    const coordinator = getDocumentCoordinator(ctx.target.ownerDocument);
    let currentEpoch: ContactEpoch | null = null;
    let lastDirectFrame: DirectContactFrame | null = null;
    let reanchorEpoch: ContactEpoch | null = null;
    let suppressDiscreteEpoch: ContactEpoch | null = null;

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
        const ts =
          timeStamp ?? (ctx.target.ownerDocument.defaultView?.performance ?? globalThis.performance)?.now() ?? 0;
        ctx.session.dispatch({
          kind: 'semantic',
          action: 'nudge',
          deltaX: dx,
          deltaY: dy,
          timeStamp: ts,
          isTrusted: isTrusted ?? true,
        });
        // Re-anchor ancestor recognizers on the live contact so subsequent direct pointermove frames flow seamlessly
        // without double-counting the yielding frame or firing a stray discrete tap on immediate lift.
        if (currentEpoch !== null && lastDirectFrame && lastDirectFrame.active.length > 0) {
          suppressDiscreteEpoch = currentEpoch;
          if (timeStamp !== undefined && lastDirectFrame.timeStamp < timeStamp) {
            reanchorEpoch = currentEpoch;
          } else {
            ctx.session.dispatch({
              ...lastDirectFrame,
              phase: 'down',
              changed: lastDirectFrame.active,
              coalesced: lastDirectFrame.active,
            });
          }
        }
      },
    });
    ctx.signal.addEventListener('abort', unsubCoordinator, { once: true });

    const nextDispatch = ctx.dispatch;
    ctx.dispatch = (frame) => {
      let outbound = frame;
      if (frame.kind === 'direct') {
        lastDirectFrame = frame.phase === 'hover' ? lastDirectFrame : frame;
        const epoch = frame.active[0]?.epoch ?? frame.changed[0]?.epoch ?? null;
        if (frame.phase === 'down' && epoch !== null) {
          currentEpoch = epoch;
          coordinator.observe(epoch, surfaceId);
        } else if (reanchorEpoch !== null && currentEpoch === reanchorEpoch && frame.phase === 'move' && frame.active.length > 0) {
          reanchorEpoch = null;
          outbound = { ...frame, phase: 'down', changed: frame.active, coalesced: frame.active };
        }
      }
      const committed = nextDispatch(outbound);
      if (
        frame.kind === 'direct' &&
        (frame.phase === 'up' || frame.phase === 'cancel') &&
        frame.active.length === 0 &&
        currentEpoch !== null
      ) {
        coordinator.leaveEpoch(currentEpoch, surfaceId);
        currentEpoch = null;
        lastDirectFrame = null;
        reanchorEpoch = null;
        suppressDiscreteEpoch = null;
      }
      return committed;
    };

    const nextEmit = ctx.emit;
    ctx.emit = (snapshot) => {
      if (suppressDiscreteEpoch !== null && currentEpoch === suppressDiscreteEpoch) {
        if (snapshot.state === 'began') {
          suppressDiscreteEpoch = null;
        } else if (snapshot.state === 'ended' && !ctx.session.isActive) {
          ctx.session.cancelAll('arbitration-denied');
          return;
        }
      }
      // Claim ownership on continuous 'began' and discrete 'ended' (e.g. nested tap/swipe) using the winning recognizer's minContacts
      if ((snapshot.state === 'began' || snapshot.state === 'ended') && currentEpoch !== null) {
        const minContacts = ctx.session.getRecognizer(snapshot.recognizerId)?.policy.minContacts ?? 1;
        const outcome = coordinator.claim(currentEpoch, surfaceId, { minContacts });
        if (outcome === 'denied') {
          ctx.session.cancelAll('arbitration-denied');
          return;
        }
        if (outcome === 'waiting-barrier') return;
      }
      nextEmit(snapshot);
    };
  });
}

/** Accumulates incremental deltas (including logical axes) when coalescing multiple continuous change payloads into one rAF tick. */
function mergeChangePayload(prev: unknown, next: unknown): unknown {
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
  const pLog = p['logical'] as LogicalDeltas | undefined;
  const nLog = n['logical'] as LogicalDeltas | undefined;
  if (pLog && nLog && typeof pLog === 'object' && typeof nLog === 'object') {
    merged['logical'] = {
      ...nLog,
      inlineHandle: pLog.inlineHandle + nLog.inlineHandle,
      blockHandle: pLog.blockHandle + nLog.blockHandle,
      inlineAdvance: pLog.inlineAdvance + nLog.inlineAdvance,
      blockAdvance: pLog.blockAdvance + nLog.blockAdvance,
    };
  }
  return merged;
}

/**
 * Coalesces continuous `onChange` callbacks (on `'changed'` frames) into a single requestAnimationFrame tick
 * while keeping `'began'` and semantic frames synchronous, accumulating incremental & logical deltas,
 * and flushing before `onEnd` only after coordinator arbitration succeeds.
 */
export function rafSchedulePlugin(): AttachPlugin {
  return tagPlugin('raf-schedule', (ctx) => {
    const pendingChanges = new Map<RecognizerId, readonly [payload: unknown, invoke: (p: unknown) => void]>();
    let rafId: number | null = null;
    let rafWin: Window | null = null;
    let disposed = false;

    const flush = () => {
      rafId = null;
      rafWin = null;
      if (disposed || pendingChanges.size === 0) return;
      // Snapshot and clear before invoking so re-entrant changes scheduled inside onChange are preserved
      const batch = [...pendingChanges.values()];
      pendingChanges.clear();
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
      deferChange(id, payload, invoke) {
        const existing = pendingChanges.get(id);
        pendingChanges.set(id, [existing ? mergeChangePayload(existing[0], payload) : payload, invoke]);
        schedule();
        return true;
      },
    });

    const flushRecognizer = (id: RecognizerId) => {
      const queued = pendingChanges.get(id);
      if (queued) {
        pendingChanges.delete(id);
        queued[1](queued[0]);
      }
    };

    const nextDispatch = ctx.dispatch;
    ctx.dispatch = (frame) => {
      if (frame.kind === 'semantic' && frame.action !== 'cancel') flush();
      return nextDispatch(frame);
    };

    const nextEmit = ctx.emit;
    ctx.emit = (snapshot) => {
      if (snapshot.state === 'cancelled') {
        pendingChanges.delete(snapshot.recognizerId);
        nextEmit(snapshot);
        return;
      }
      // Run inner emit wrappers (e.g. coordinatorPlugin) BEFORE flushing queued onChange
      // so denied arbitration clears pendingChanges before any callback fires, while accepted ends
      // and synchronous semantic changes flush queued direct changes in strict chronological order.
      nextEmit(snapshot);
      if (disposed) return;
      const payload = snapshot.payload as { readonly modality?: string; readonly deviceKind?: string } | undefined;
      const isSemanticChange =
        snapshot.state === 'changed' && (payload?.modality === 'semantic' || payload?.deviceKind === 'semantic');
      if (snapshot.state === 'ended' || isSemanticChange) {
        flushRecognizer(snapshot.recognizerId);
      }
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
        pendingChanges.clear();
      },
      { once: true },
    );
  });
}

/** Observes prefers-reduced-motion: reduce and keeps GestureSession surface metrics synced. */
export function reducedMotionPlugin(): AttachPlugin {
  return tagPlugin('reduced-motion', (ctx) => {
    const unsub = observeReducedMotion(ctx.target.ownerDocument.defaultView, (reducedMotion) => {
      ctx.session.updateMetrics({ reducedMotion });
    });
    ctx.signal.addEventListener('abort', unsub, { once: true });
  });
}

/**
 * Tracks ResizeObserver bounds, visualViewport.scale, initial writing-mode/direction,
 * DPR transitions (W119), `<video>` intrinsic resizes (T82), and cold-boundary projector
 * syncing (W113 / T73) with zero pointermove, wheel, or scroll-tick reflows.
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

    // W113 / T73: Defer projector invalidation & sync while a gesture or touch/pen contact is active; scroll ticks only mark dirty (zero layout reads)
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

    // T82: Re-sync content-rect projectors when `<video>` intrinsic stream dimensions arrive or change
    if (ctx.target.tagName === 'VIDEO') {
      ctx.target.addEventListener('resize', syncWhenIdle, { passive: true, signal: ctx.signal });
      ctx.target.addEventListener('loadedmetadata', syncWhenIdle, { passive: true, signal: ctx.signal });
    }

    // W119 / TCR04: Re-sync cached metrics when moving windows across HiDPI displays or zooming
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

interface SharedInputGuards {
  refs: number;
  teardown: () => void;
}

const DOC_INPUT_GUARDS = /* @__PURE__ */ new WeakMap<Document, SharedInputGuards>();

/**
 * Internal ref-counted per-Document IME composition blocking (+ detached-target recovery & 100ms post-guard),
 * editable-descendant yield (W108), stacked top-layer dialog:modal blocking (Shadow DOM safe),
 * and environment/dragstart/top-layer-toggle cancel guards (W119).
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
    // Only cancel on top-layer popover/dialog toggles, never unrelated <details> accordions
    doc.addEventListener(
      'toggle',
      (event) => {
        const el = event.target as Element | null;
        if (el && (el.tagName === 'DIALOG' || el.hasAttribute?.('popover'))) onEnvironmentChange(event);
      },
      captureOpts,
    );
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
  return tagPlugin('surface-policy', (ctx) => {
    const target = ctx.target;
    if (!('style' in target)) return;
    const elState = getElementState(target);
    let activeMode = options.touchActionMode ?? ctx.touchActionMode;
    // Claim exclusive touch-action ownership so base attach() never writes inline touch-action alongside this lease
    ctx.claimTouchActionOwnership();
    const lease = applySurfacePolicy(target as StyleableElement, ctx.session.policy, {
      ...options,
      touchActionMode: activeMode,
    });
    ctx.session.updateOptions({
      onPolicyChange: (policy) => lease.update(policy, { touchActionMode: activeMode }),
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

        const committed = nextDispatch(frame);
        syncActiveState();

        if (frame.phase === 'up' && frame.active.length === 0 && wasActiveNonTouch && first?.button === 0) {
          wasActiveNonTouch = false;
          armClickSuppress();
        } else if (frame.phase === 'cancel' && frame.active.length === 0) {
          wasActiveNonTouch = false;
        }
        return committed;
      }
      const committed = nextDispatch(frame);
      syncActiveState();
      return committed;
    };

    const nextEmit = ctx.emit;
    ctx.emit = (snapshot) => {
      nextEmit(snapshot);
      syncActiveState();
    };

    const nextUpdate = ctx.update;
    ctx.update = (patch) => {
      if (patch.touchActionMode) activeMode = patch.touchActionMode;
      nextUpdate(patch);
      lease.update(ctx.session.policy, { touchActionMode: activeMode });
      syncActiveState();
    };
  });
}

/** Attaches IME, editable-descendant, top-layer dialog:modal, and environment/dragstart input guards as an AttachPlugin. */
export function inputGuardsPlugin(): AttachPlugin {
  return tagPlugin('input-guards', (ctx) => {
    bindInputGuards(ctx.target.ownerDocument, ctx.signal);
  });
}

export interface StandardPluginsOptions {
  readonly coordinator?: boolean;
  readonly viewportMetrics?: boolean;
  readonly surfacePolicy?: boolean | SurfacePolicyOptions;
  readonly reducedMotion?: boolean;
  readonly inputGuards?: boolean;
  readonly selectionArbiter?: boolean | SelectionArbiterOptions;
  readonly viewportStabilizer?: boolean | Omit<ViewportStabilizerOptions, 'signal'>;
  readonly rafSchedule?: boolean;
}

/**
 * Standard full-featured browser plugin preset (reads computed styles via viewportMetrics before surfacePolicy writes inline styles).
 * Pass options to customize or toggle individual plugins without manual spreading.
 */
export function standardPlugins(options: StandardPluginsOptions = {}): readonly AttachPlugin[] {
  const list: AttachPlugin[] = [];
  if (options.coordinator !== false) list.push(coordinatorPlugin());
  if (options.viewportMetrics !== false) list.push(viewportMetricsPlugin());
  if (options.surfacePolicy !== false) {
    list.push(surfacePolicyPlugin(typeof options.surfacePolicy === 'object' ? options.surfacePolicy : undefined));
  }
  if (options.reducedMotion !== false) list.push(reducedMotionPlugin());
  if (options.inputGuards !== false) list.push(inputGuardsPlugin());
  if (options.selectionArbiter) {
    list.push(selectionArbiterPlugin(typeof options.selectionArbiter === 'object' ? options.selectionArbiter : undefined));
  }
  if (options.viewportStabilizer) {
    list.push(viewportStabilizerPlugin(typeof options.viewportStabilizer === 'object' ? options.viewportStabilizer : undefined));
  }
  if (options.rafSchedule) list.push(rafSchedulePlugin());
  return list;
}
