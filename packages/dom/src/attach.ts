import {
  GestureSession,
  type CoordinateProjector,
  type GestureEmitEvent,
  type GestureNode,
  type InputFrame,
  type SemanticActionFrame,
  type Sensor,
} from '@gestures/core';
import type { TouchActionMode } from './policy.js';
import { getElementState } from './sensor-state.js';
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
  readonly projector?: CoordinateProjector;
  readonly touchActionMode?: TouchActionMode;
  readonly signal?: AbortSignal;
  readonly onEmit?: (event: GestureEmitEvent) => void;
  readonly onFrame?: (frame: InputFrame) => void;
}

export interface UpdateAttachOptions {
  readonly gestures?: GestureNode | readonly GestureNode[];
  readonly touchActionMode?: TouchActionMode;
  readonly onEmit?: (event: GestureEmitEvent) => void;
}

export interface GestureHandle {
  readonly element: Element;
  readonly session: GestureSession;
  readonly isDisposed: boolean;
  update(patch: UpdateAttachOptions): void;
  trigger(action: SemanticActionFrame): void;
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

  const elState = getElementState(target);
  const controller = new AbortController();
  // Works across HTMLElement, SVGElement, MathMLElement, and cross-iframe realms
  const style = 'style' in target ? (target as HTMLElement).style : null;
  let savedTouchAction: readonly [string, string] | null = null;

  const session = new GestureSession({
    gestures: options.gestures,
    invokeHandlers: !disposed,
    onRequestCapture: (epoch) => elState.captureEpoch?.(epoch),
    onEmit: (event) => ctx.emit(event),
  });

  /** Writes a computed touch-action value or restores the exact original inline value and !important priority. */
  const syncTouchAction = (value: string) => {
    if (!style || !savedTouchAction) return;
    const nextValue = value || savedTouchAction[0];
    if (nextValue) style.setProperty('touch-action', nextValue, value ? '' : savedTouchAction[1]);
    else style.removeProperty('touch-action');
  };

  // Middleware pipeline object: plugins wrap dispatch / emit / update cleanly in place
  const ctx: AttachPluginContext = {
    target,
    session,
    signal: controller.signal,
    touchActionMode: options.touchActionMode ?? 'auto',
    dispatch(frame) {
      if (disposed) return;
      options.onFrame?.(frame);
      session.dispatch(frame);
    },
    emit(event) {
      userOnEmit?.(event);
    },
    update(patch) {
      if (disposed) return;
      if (patch.onEmit !== undefined) userOnEmit = patch.onEmit;
      if (patch.gestures !== undefined) session.updateOptions({ gestures: patch.gestures });
      if (patch.touchActionMode) ctx.touchActionMode = patch.touchActionMode;
      if (ctx.touchActionMode === 'auto') syncTouchAction(computeTouchAction(session.policy));
    },
  };

  if (disposed) {
    // Pre-aborted AbortSignal returns an already-disposed handle with zero DOM writes or listeners
    session.dispose();
  } else {
    if (options.projector) elState.projector = options.projector;
    // Register session in per-element Set so trackpadSensor supports order-independent Tick-#1 wheel checks
    (elState.sessions ??= new Set()).add(session);

    // Run opt-in plugins before base touch-action and sensors so plugins see untouched styles and frame #1
    for (const plugin of options.plugins ?? []) plugin(ctx);

    if (style && ctx.touchActionMode === 'auto') {
      savedTouchAction = [style.getPropertyValue('touch-action'), style.getPropertyPriority('touch-action')];
      syncTouchAction(computeTouchAction(session.policy));
    }

    for (const sensor of options.sensors ?? []) {
      sensor.connect(target, (frame) => ctx.dispatch(frame), controller.signal);
    }

    options.signal?.addEventListener('abort', dispose, { once: true });
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    controller.abort();
    syncTouchAction('');
    elState.sessions?.delete(session);
    if (options.projector && elState.projector === options.projector) elState.projector = null;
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
    dispose,
  };
}
