import {
  GestureSession,
  mergePolicies,
  type CoordinateProjector,
  type GestureNode,
  type GestureSnapshot,
  type InputFrame,
  type SemanticActionFrame,
  type Sensor,
} from '@gestures/core';
import type { TouchActionMode } from './policy.js';
import { docNow, getElementState, isEditableElement } from './sensor-state.js';
import { pointerSensor } from './sensors/pointer.js';
import { computeTouchAction } from './touch-action.js';

/**
 * Middleware context passed to opt-in AttachPlugins.
 * Plugins can wrap `dispatch`, `emit`, or `update`, claim `touch-action` ownership,
 * and register teardown cleanup on `signal` (`abort`).
 */
export interface AttachPluginContext {
  readonly target: Element;
  readonly session: GestureSession;
  readonly signal: AbortSignal;
  readonly touchActionMode: TouchActionMode;
  /** Claims exclusive `touch-action` management for this realm binding so base `attach()` does not touch inline styles. */
  claimTouchActionOwnership(): void;
  dispatch: (frame: InputFrame) => boolean;
  emit: (snapshot: GestureSnapshot) => void;
  update: (patch: UpdateAttachOptions) => void;
}

export interface AttachPlugin {
  (context: AttachPluginContext): void;
  readonly id?: string;
}

/** Full SemanticActionFrame or ergonomic shorthand accepted by `handle.trigger()`. */
export type SemanticActionInput =
  | SemanticActionFrame
  | { readonly action: 'nudge'; readonly deltaX?: number; readonly deltaY?: number; readonly boundary?: 'min' | 'max' }
  | { readonly action: 'zoom'; readonly scaleFactor: number; readonly x?: number; readonly y?: number }
  | { readonly action: 'rotate'; readonly deltaRotationRad: number; readonly x?: number; readonly y?: number }
  | { readonly action: 'tap'; readonly x?: number; readonly y?: number }
  | { readonly action: 'cancel' };

export interface AttachOptions {
  readonly gestures: GestureNode | readonly GestureNode[];
  /** Defaults to `[pointerSensor()]`. Pass `[]` for headless/trigger-only surfaces. */
  readonly sensors?: readonly Sensor<Element>[];
  readonly plugins?: readonly AttachPlugin[];
  readonly projector?: CoordinateProjector | undefined;
  readonly touchActionMode?: TouchActionMode;
  readonly signal?: AbortSignal;
  readonly onEmit?: ((snapshot: GestureSnapshot) => void) | undefined;
  readonly onFrame?: ((frame: InputFrame) => void) | undefined;
}

export interface UpdateAttachOptions {
  readonly gestures?: GestureNode | readonly GestureNode[];
  readonly touchActionMode?: TouchActionMode;
  readonly projector?: CoordinateProjector | undefined;
  readonly onEmit?: ((snapshot: GestureSnapshot) => void) | undefined;
  readonly onFrame?: ((frame: InputFrame) => void) | undefined;
}

export interface GestureHandle {
  readonly element: Element;
  readonly session: GestureSession;
  readonly isDisposed: boolean;
  update(patch: UpdateAttachOptions): void;
  trigger(
    action: SemanticActionInput,
    sourceEvent?: { readonly isTrusted?: boolean; readonly timeStamp?: number },
  ): boolean;
  /** Rebinds sensors and plugins after cross-document adoption (iframe / Document PiP, W119 / T78). */
  adopt(): void;
  dispose(): void;
}

/** Deduplicates sensors or plugins by optional `.id` (last-wins, preserving first-seen slot order). */
function dedupeById<T extends { readonly id?: string }>(items: readonly T[]): T[] {
  const out: T[] = [];
  for (const item of items) {
    const idx = item.id !== undefined ? out.findIndex((existing) => existing.id === item.id) : -1;
    if (idx >= 0) out[idx] = item;
    else out.push(item);
  }
  return out;
}

/**
 * Attaches composable gestures, pluggable sensors, and opt-in middleware AttachPlugins to a DOM element.
 * Defaults to `[pointerSensor()]` and manages inline `touch-action` (including `!important`);
 * use `attachSurface()` or `standardPlugins()` for full ref-counted CSS/drag/contextmenu policy and cross-tree arbitration.
 */
export function attach(target: Element, options: AttachOptions): GestureHandle {
  let disposed = Boolean(options.signal?.aborted);
  let userOnEmit = options.onEmit;
  let userOnFrame = options.onFrame;
  let activeProjector = options.projector;
  let userTouchActionMode: TouchActionMode = options.touchActionMode ?? 'auto';
  let touchActionOwnedByPlugin = false;

  const plugins = dedupeById(options.plugins ?? []);
  const sensors = dedupeById(options.sensors ?? [pointerSensor()]);

  const elState = getElementState(target);
  // Per-realm controller aborted & recreated on adopt() without AbortSignal.any() (baseline 114 / W120)
  let bindingController = new AbortController();
  // Works across HTMLElement, SVGElement, MathMLElement, and cross-iframe realms
  const style = 'style' in target ? (target as HTMLElement).style : null;
  let holdsAutoTouchAction = false;

  const session = new GestureSession({
    gestures: options.gestures,
    invokeHandlers: !disposed,
    onRequestCapture: (epoch) => elState.captureCallbacks?.forEach((cb) => cb(epoch)),
    onEmit: (snapshot) => ctx.emit(snapshot),
  });

  const setProjector = (next?: CoordinateProjector) => {
    if (activeProjector && elState.projector === activeProjector) elState.projector = null;
    activeProjector = next;
    if (next) (elState.projector = next).sync?.();
  };

  /** Manages ref-counted inline `touch-action` (including `!important` restoration) when no policy plugin owns it. */
  const syncAutoTouchAction = (enabled: boolean) => {
    if (!style || (!enabled && !holdsAutoTouchAction)) return;
    const prop = 'touch-action';
    let count = elState.autoTouchActionCount ?? 0;
    if (enabled) {
      if (!holdsAutoTouchAction) {
        holdsAutoTouchAction = true;
        if (!count) elState.savedTouchAction = [style.getPropertyValue(prop), style.getPropertyPriority(prop)];
        elState.autoTouchActionCount = ++count;
      }
    } else {
      holdsAutoTouchAction = false;
      elState.autoTouchActionCount = count = Math.max(0, count - 1);
    }
    const saved = elState.savedTouchAction;
    if (!saved) return;
    const computed =
      count && elState.sessions && !isEditableElement(target)
        ? computeTouchAction(mergePolicies([...elState.sessions].map((s) => s.policy)))
        : '';
    const [nextValue, nextPrio] = computed ? [computed, ''] : saved;
    if (style.getPropertyValue(prop) !== nextValue || style.getPropertyPriority(prop) !== nextPrio) {
      if (nextValue) style.setProperty(prop, nextValue, nextPrio);
      else style.removeProperty(prop);
    }
    if (!count) elState.savedTouchAction = null;
  };

  const baseDispatch = (frame: InputFrame): boolean => {
    if (disposed) return false;
    userOnFrame?.(frame);
    return session.dispatch(frame);
  };

  const baseEmit = (snapshot: GestureSnapshot) => {
    userOnEmit?.(snapshot);
  };

  const baseUpdate = (patch: UpdateAttachOptions) => {
    if (disposed) return;
    if ('onEmit' in patch) userOnEmit = patch.onEmit;
    if ('onFrame' in patch) userOnFrame = patch.onFrame;
    if ('projector' in patch) setProjector(patch.projector);
    if (patch.gestures !== undefined) session.updateOptions({ gestures: patch.gestures });
    if (patch.touchActionMode) userTouchActionMode = patch.touchActionMode;
    syncAutoTouchAction(!touchActionOwnedByPlugin && userTouchActionMode === 'auto');
  };

  // Middleware pipeline object: plugins wrap dispatch / emit / update cleanly in place
  const ctx: AttachPluginContext = {
    target,
    session,
    get signal() {
      return bindingController.signal;
    },
    get touchActionMode() {
      return userTouchActionMode;
    },
    claimTouchActionOwnership() {
      touchActionOwnedByPlugin = true;
    },
    dispatch: baseDispatch,
    emit: baseEmit,
    update: baseUpdate,
  };

  const bindRealm = () => {
    bindingController = new AbortController();
    touchActionOwnedByPlugin = false;
    ctx.dispatch = baseDispatch;
    ctx.emit = baseEmit;
    ctx.update = baseUpdate;
    if (activeProjector) setProjector(activeProjector);

    // Run opt-in plugins before base touch-action and sensors so plugins see untouched styles and frame #1
    for (const plugin of plugins) plugin(ctx);

    syncAutoTouchAction(!touchActionOwnedByPlugin && userTouchActionMode === 'auto');

    for (const sensor of sensors) {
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

  function trigger(
    action: SemanticActionInput,
    sourceEvent?: { readonly isTrusted?: boolean; readonly timeStamp?: number },
  ): boolean {
    if (disposed) return false;
    if ('kind' in action) return ctx.dispatch(action);
    return ctx.dispatch({
      kind: 'semantic',
      ...(action.action === 'nudge' ? { deltaX: 0, deltaY: 0 } : undefined),
      ...action,
      timeStamp: sourceEvent?.timeStamp ?? docNow(target.ownerDocument),
      isTrusted: sourceEvent?.isTrusted ?? false,
    } as SemanticActionFrame);
  }

  function adopt(): void {
    if (disposed) return;
    session.cancelAll('environment-change');
    if (!disposed) bindingController.abort();
    if (disposed) return;
    syncAutoTouchAction(false);
    activeProjector?.invalidate();
    bindRealm();
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    options.signal?.removeEventListener('abort', dispose);
    bindingController.abort();
    elState.sessions?.delete(session);
    syncAutoTouchAction(false);
    setProjector(undefined);
    session.dispose();
  }

  return {
    element: target,
    session,
    get isDisposed() {
      return disposed;
    },
    update: (patch) => ctx.update(patch),
    trigger,
    adopt,
    dispose,
  };
}
