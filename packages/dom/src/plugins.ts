import type { ContactEpoch, RecognizerId, TextDirection, WritingMode } from '@gestures/core';
import { projectLogicalAxes } from '@gestures/core/geometry';
import type { AttachPlugin } from './attach.js';
import { getDocumentCoordinator } from './coordinator.js';
import { getDocumentDispatcher } from './dispatcher.js';
import { observeReducedMotion } from './motion.js';
import { applySurfacePolicy, type StyleableElement } from './policy.js';
import { getElementState } from './sensor-state.js';

const IME_POST_GUARD_MS = 100;

/**
 * Pluggable per-Document transferable ownership coordinator (zero stopPropagation()):
 * arbitrates nested/overlapping gesture surfaces, 1F->2F subtree escalation, and voluntary boundary yields.
 */
export function coordinatorPlugin(): AttachPlugin {
  return (ctx) => {
    const coordinator = getDocumentCoordinator(ctx.target.ownerDocument);
    let currentEpoch: ContactEpoch | null = null;

    ctx.session.updateOptions({
      onYieldBoundary: (dx, dy) =>
        currentEpoch !== null ? coordinator.yieldBoundary(currentEpoch, ctx.target, dx, dy) : false,
    });

    const surfaceId = ctx.session.surfaceId;
    const unsubCoordinator = coordinator.registerSurface(ctx.target, surfaceId, {
      onDeny: () => ctx.session.cancelAll('arbitration-denied'),
      onPreempt: () => ctx.session.cancelAll('escalated'),
      onYieldReceive: (dx, dy) => {
        ctx.session.dispatch({
          kind: 'semantic',
          action: 'nudge',
          deltaX: dx,
          deltaY: dy,
          timeStamp: Date.now(),
          isTrusted: true,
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
        coordinator.endEpoch(currentEpoch);
        currentEpoch = null;
      }
    };

    const nextEmit = ctx.emit;
    ctx.emit = (event) => {
      // Claim ownership on continuous 'began' and discrete 'ended' (e.g. nested tap/swipe) using the winning recognizer's minContacts
      if ((event.state === 'began' || event.state === 'ended') && currentEpoch !== null) {
        const minContacts = ctx.session.getRecognizer(event.recognizerId)?.policy.minContacts ?? 1;
        if (coordinator.claim(currentEpoch, surfaceId, { minContacts }) === 'denied') {
          ctx.session.cancelAll('arbitration-denied');
          return;
        }
      }
      nextEmit(event);
    };
  };
}

/**
 * Coalesces continuous onMove callbacks into a single requestAnimationFrame tick while keeping
 * onStart, onEnd, onCancel, onRecognize, and onSync strictly synchronous.
 */
export function rafSchedulePlugin(): AttachPlugin {
  return (ctx) => {
    const win = ctx.target.ownerDocument.defaultView;
    const pendingMoves = new Map<RecognizerId, readonly [payload: unknown, invoke: (p: unknown) => void]>();
    let rafId: number | null = null;
    let disposed = false;

    const flush = () => {
      rafId = null;
      if (disposed || pendingMoves.size === 0) return;
      for (const [payload, invoke] of pendingMoves.values()) invoke(payload);
      pendingMoves.clear();
    };

    const schedule = () => {
      if (rafId !== null) return;
      const requestFrame = win?.requestAnimationFrame ?? globalThis.requestAnimationFrame;
      if (typeof requestFrame === 'function') rafId = requestFrame(flush);
      else flush();
    };

    ctx.session.updateOptions({
      deferMove(id, payload, invoke) {
        pendingMoves.set(id, [payload, invoke]);
        schedule();
        return true;
      },
    });

    const nextEmit = ctx.emit;
    ctx.emit = (event) => {
      if (event.state === 'ended' || event.state === 'cancelled') pendingMoves.delete(event.recognizerId);
      nextEmit(event);
    };

    ctx.signal.addEventListener(
      'abort',
      () => {
        disposed = true;
        if (rafId !== null) {
          (win?.cancelAnimationFrame ?? globalThis.cancelAnimationFrame)?.(rafId);
          rafId = null;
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
 * and enables full 10-combo logical axis projection (vertical-rl, vertical-lr, sideways-*).
 */
export function viewportMetricsPlugin(): AttachPlugin {
  return (ctx) => {
    const win = ctx.target.ownerDocument.defaultView;
    const elState = getElementState(ctx.target);
    let writingMode: WritingMode = 'horizontal-tb';
    let direction: TextDirection = 'ltr';
    if (win && typeof win.getComputedStyle === 'function') {
      const computed = win.getComputedStyle(ctx.target);
      writingMode = (computed.writingMode || 'horizontal-tb') as WritingMode;
      direction = computed.direction === 'rtl' ? 'rtl' : 'ltr';
    }
    ctx.session.updateMetrics({
      visualScale: win?.visualViewport?.scale ?? 1,
      writingMode,
      direction,
    });
    // Upgrade GestureSession from horizontal LTR/RTL default to full 10-combo CSS writing-mode projection
    ctx.session.updateOptions({ projectLogical: projectLogicalAxes });

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver((entries) => {
        const rect = entries[0]?.contentRect;
        if (rect) ctx.session.updateMetrics({ width: rect.width, height: rect.height });
        elState.projector?.invalidate();
      });
      resizeObserver.observe(ctx.target);
    }

    const onViewportResize = () => {
      ctx.session.updateMetrics({ visualScale: win?.visualViewport?.scale ?? 1 });
      elState.projector?.invalidate();
    };
    win?.visualViewport?.addEventListener?.('resize', onViewportResize, { passive: true, signal: ctx.signal });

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

/**
 * Binds IME composition blocking (+ 100ms post-guard), top-layer dialog:modal blocking,
 * and environment-change / unprevented dragstart global cancel listeners on a DocumentDispatcher.
 */
export function bindInputGuards(doc: Document, signal: AbortSignal): () => void {
  const dispatcher = getDocumentDispatcher(doc);
  const win = doc.defaultView ?? globalThis;
  const controller = new AbortController();
  const captureOpts: AddEventListenerOptions = { capture: true, passive: true, signal: controller.signal };
  const passiveOpts: AddEventListenerOptions = { passive: true, signal: controller.signal };

  let composing = false;
  let lastCompositionEnd = -Infinity;

  doc.addEventListener(
    'compositionstart',
    () => {
      composing = true;
      dispatcher.broadcastCancel('ime-composition', Date.now());
    },
    captureOpts,
  );
  doc.addEventListener(
    'compositionend',
    (event) => {
      composing = false;
      lastCompositionEnd = event.timeStamp;
    },
    captureOpts,
  );

  const onEnvironmentChange = (event: Event) => dispatcher.broadcastCancel('environment-change', event.timeStamp);
  win.addEventListener('orientationchange', onEnvironmentChange, passiveOpts);
  doc.addEventListener('fullscreenchange', onEnvironmentChange, passiveOpts);
  doc.addEventListener('pointerlockchange', onEnvironmentChange, passiveOpts);

  // Bubble-phase dragstart fail-safe: cancels only when native drag was NOT prevented by surface policy
  win.addEventListener(
    'dragstart',
    (event) => {
      if (!event.defaultPrevented) dispatcher.broadcastCancel('drag-start', event.timeStamp);
    },
    { capture: false, passive: true, signal: controller.signal },
  );

  const unregisterGuard = dispatcher.registerGuard((event, target) => {
    if (composing || event.timeStamp - lastCompositionEnd < IME_POST_GUARD_MS) return true;
    try {
      const modal = doc.querySelector('dialog:modal');
      if (!modal) return false;
      // Read composedPath()[0] only on down (never move) to respect Shadow DOM modal boundaries
      const originNode = event.composedPath?.()[0] ?? event.target;
      return !modal.contains(target) || (originNode instanceof Element && !modal.contains(originNode));
    } catch {
      return false;
    }
  });

  const cleanup = () => {
    controller.abort();
    unregisterGuard();
  };
  signal.addEventListener('abort', cleanup, { once: true });
  return cleanup;
}

/**
 * Full multi-property ref-counted SurfacePolicy plugin (touch-action, user-select, -webkit-user-select,
 * -webkit-touch-callout, editable-element exclusions, dragstart, and touch-only contextmenu suppression).
 */
export function surfacePolicyPlugin(): AttachPlugin {
  return (ctx) => {
    const target = ctx.target;
    if (!('style' in target)) return;
    const initialMode = ctx.touchActionMode;
    // Claim touch-action ownership so base attach() does not clobber the ref-counted lease
    ctx.touchActionMode = 'manual';
    const lease = applySurfacePolicy(target as StyleableElement, ctx.session.policy, { touchActionMode: initialMode });
    ctx.signal.addEventListener('abort', () => lease.release(), { once: true });

    const nextDispatch = ctx.dispatch;
    ctx.dispatch = (frame) => {
      nextDispatch(frame);
      lease.setActive(ctx.session.isActive);
    };

    const nextEmit = ctx.emit;
    ctx.emit = (event) => {
      nextEmit(event);
      lease.setActive(ctx.session.isActive);
    };

    const nextUpdate = ctx.update;
    ctx.update = (patch) => {
      nextUpdate(patch);
      ctx.touchActionMode = 'manual';
      lease.update(ctx.session.policy, patch.touchActionMode ? { touchActionMode: patch.touchActionMode } : undefined);
    };
  };
}

/** Attaches IME, top-layer dialog:modal, and environment/dragstart input guards as an AttachPlugin. */
export function inputGuardsPlugin(): AttachPlugin {
  return (ctx) => {
    bindInputGuards(ctx.target.ownerDocument, ctx.signal);
  };
}

/** Standard full-featured browser plugin preset (coordinator + surface policy + reduced motion + viewport/writing-mode + input guards). */
export function standardPlugins(): readonly AttachPlugin[] {
  return [
    coordinatorPlugin(),
    surfacePolicyPlugin(),
    reducedMotionPlugin(),
    viewportMetricsPlugin(),
    inputGuardsPlugin(),
  ];
}
