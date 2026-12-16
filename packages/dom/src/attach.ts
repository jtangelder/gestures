import {
  GestureSession,
  mergePolicies,
  type CoordinateProjector,
  type GestureEmitEvent,
  type GestureNode,
  type InputFrame,
  type SemanticActionFrame,
  type Sensor,
  type TextDirection,
  type WritingMode,
} from '@gestures/core';
import type { TouchActionMode } from './policy.js';
import { getElementState, isEditableElement } from './sensor-state.js';
import { computeTouchAction } from './touch-action.js';

/**
 * Middleware context passed to opt-in AttachPlugins.
 * Plugins can wrap `dispatch`, `emit`, or `update`, adjust `touchActionMode`,
 * and register teardown cleanup on `signal` (`abort`).
 */
export interface AttachPluginContext {
  readonly target: Element;
  readonly session: GestureSession;
  readonly signal: AbortSignal;
  touchActionMode: TouchActionMode;
  dispatch: (frame: InputFrame) => void;
  emit: (event: GestureEmitEvent) => void;
  update: (patch: UpdateAttachOptions) => void;
}

export type AttachPlugin = (context: AttachPluginContext) => void;

export interface AttachOptions {
  readonly gestures: GestureNode | readonly GestureNode[];
  readonly sensors?: readonly Sensor<Element>[];
  readonly plugins?: readonly AttachPlugin[];
  readonly projector?: CoordinateProjector | undefined;
  readonly touchActionMode?: TouchActionMode;
  readonly signal?: AbortSignal;
  readonly onEmit?: ((event: GestureEmitEvent) => void) | undefined;
  readonly onFrame?: ((frame: InputFrame) => void) | undefined;
}

export interface UpdateAttachOptions {
  readonly gestures?: GestureNode | readonly GestureNode[];
  readonly touchActionMode?: TouchActionMode;
  readonly projector?: CoordinateProjector | undefined;
  readonly onEmit?: ((event: GestureEmitEvent) => void) | undefined;
  readonly onFrame?: ((frame: InputFrame) => void) | undefined;
}

export interface GestureHandle {
  readonly element: Element;
  readonly session: GestureSession;
  readonly isDisposed: boolean;
  update(patch: UpdateAttachOptions): void;
  trigger(action: SemanticActionFrame): void;
  /** Rebinds sensors and plugins after cross-document adoption (iframe / Document PiP, W119 / T78). */
  adopt(): void;
  dispose(): void;
}

/**
 * Attaches composable gestures, pluggable sensors, and opt-in middleware AttachPlugins to a DOM element.
 * Base attach() derives and restores inline `touch-action` (including `!important`);
 * attach `surfacePolicyPlugin()` (or `standardPlugins()`) for full ref-counted CSS/drag/contextmenu policy.
 */
export function attach(target: Element, options: AttachOptions): GestureHandle {
  let disposed = Boolean(options.signal?.aborted);
  let userOnEmit = options.onEmit;
  let userOnFrame = options.onFrame;
  let activeProjector = options.projector;
  let userTouchActionMode: TouchActionMode = options.touchActionMode ?? 'auto';

  const elState = getElementState(target);
  // Per-realm controller aborted & recreated on adopt() without AbortSignal.any() (baseline 114 / W120)
  let bindingController = new AbortController();
  // Works across HTMLElement, SVGElement, MathMLElement, and cross-iframe realms
  const style = 'style' in target ? (target as HTMLElement).style : null;
  let holdsAutoTouchAction = false;

  const session = new GestureSession({
    gestures: options.gestures,
    invokeHandlers: !disposed,
    onRequestCapture: (epoch) => {
      if (elState.captureCallbacks?.size) {
        for (const cb of elState.captureCallbacks) cb(epoch);
      } else {
        elState.captureEpoch?.(epoch);
      }
    },
    onEmit: (event) => ctx.emit(event),
  });

  /** Writes a computed touch-action value (skipping redundant writes) or restores the original inline value/priority. */
  const applyBaseTouchAction = (value: string) => {
    const saved = elState.savedTouchAction;
    if (!style || !saved) return;
    const nextValue = value || saved[0];
    const nextPrio = value ? '' : saved[1];
    if (style.getPropertyValue('touch-action') === nextValue && style.getPropertyPriority('touch-action') === nextPrio) {
      return;
    }
    if (nextValue) style.setProperty('touch-action', nextValue, nextPrio);
    else style.removeProperty('touch-action');
  };

  const computeElementTouchAction = (): string => {
    if (isEditableElement(target)) return '';
    const policies = elState.sessions ? [...elState.sessions].map((s) => s.policy) : [session.policy];
    return computeTouchAction(mergePolicies(policies));
  };

  const syncAutoTouchAction = (enabled: boolean) => {
    if (!style) return;
    if (enabled) {
      if (!holdsAutoTouchAction) {
        holdsAutoTouchAction = true;
        if ((elState.autoTouchActionCount ?? 0) === 0) {
          elState.savedTouchAction = [style.getPropertyValue('touch-action'), style.getPropertyPriority('touch-action')];
        }
        elState.autoTouchActionCount = (elState.autoTouchActionCount ?? 0) + 1;
      }
      applyBaseTouchAction(computeElementTouchAction());
    } else if (holdsAutoTouchAction) {
      holdsAutoTouchAction = false;
      const nextCount = Math.max(0, (elState.autoTouchActionCount ?? 1) - 1);
      elState.autoTouchActionCount = nextCount;
      if (nextCount === 0) {
        applyBaseTouchAction('');
        elState.savedTouchAction = null;
      } else {
        applyBaseTouchAction(computeElementTouchAction());
      }
    }
  };

  const syncProjectorMetrics = (proj: CoordinateProjector | undefined) => {
    if (proj && 'writingMode' in proj && 'direction' in proj) {
      const wm = proj as CoordinateProjector & { readonly writingMode: WritingMode; readonly direction: TextDirection };
      session.updateMetrics({ writingMode: wm.writingMode, direction: wm.direction });
    }
  };

  const baseDispatch = (frame: InputFrame) => {
    if (disposed) return;
    userOnFrame?.(frame);
    session.dispatch(frame);
  };

  const baseEmit = (event: GestureEmitEvent) => {
    userOnEmit?.(event);
  };

  const baseUpdate = (patch: UpdateAttachOptions) => {
    if (disposed) return;
    if ('onEmit' in patch) userOnEmit = patch.onEmit;
    if ('onFrame' in patch) userOnFrame = patch.onFrame;
    if ('projector' in patch) {
      if (activeProjector && elState.projector === activeProjector) elState.projector = null;
      activeProjector = patch.projector;
      if (activeProjector) {
        elState.projector = activeProjector;
        syncProjectorMetrics(activeProjector);
      }
    }
    if (patch.gestures !== undefined) session.updateOptions({ gestures: patch.gestures });
    if (patch.touchActionMode) {
      userTouchActionMode = patch.touchActionMode;
      ctx.touchActionMode = patch.touchActionMode;
    }
    syncAutoTouchAction(ctx.touchActionMode === 'auto');
  };

  // Middleware pipeline object: plugins wrap dispatch / emit / update cleanly in place
  const ctx: AttachPluginContext = {
    target,
    session,
    get signal() {
      return bindingController.signal;
    },
    touchActionMode: userTouchActionMode,
    dispatch: baseDispatch,
    emit: baseEmit,
    update: baseUpdate,
  };

  const bindRealm = () => {
    bindingController = new AbortController();
    ctx.touchActionMode = userTouchActionMode;
    ctx.dispatch = baseDispatch;
    ctx.emit = baseEmit;
    ctx.update = baseUpdate;
    if (activeProjector) {
      elState.projector = activeProjector;
      syncProjectorMetrics(activeProjector);
    }

    // Run opt-in plugins before base touch-action and sensors so plugins see untouched styles and frame #1
    for (const plugin of options.plugins ?? []) plugin(ctx);

    syncAutoTouchAction(ctx.touchActionMode === 'auto');

    for (const sensor of options.sensors ?? []) {
      sensor.connect(target, (frame) => ctx.dispatch(frame), bindingController.signal);
    }
  };

  if (disposed) {
    // Pre-aborted AbortSignal returns an already-disposed handle with zero DOM writes or listeners
    session.dispose();
  } else {
    // Register session in per-element Set so trackpadSensor supports order-independent Tick-#1 wheel checks
    (elState.sessions ??= new Set()).add(session);

    bindRealm();
    options.signal?.addEventListener('abort', dispose, { once: true });
  }

  function adopt(): void {
    if (disposed) return;
    session.cancelAll('environment-change');
    bindingController.abort();
    syncAutoTouchAction(false);
    activeProjector?.invalidate?.();
    bindRealm();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    options.signal?.removeEventListener('abort', dispose);
    bindingController.abort();
    elState.sessions?.delete(session);
    syncAutoTouchAction(false);
    if (activeProjector && elState.projector === activeProjector) elState.projector = null;
    session.dispose();
  }

  return {
    element: target,
    session,
    get isDisposed() {
      return disposed;
    },
    update: (patch) => ctx.update(patch),
    trigger: (action) => ctx.dispatch(action),
    adopt,
    dispose,
  };
}
