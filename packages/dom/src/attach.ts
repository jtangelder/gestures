import {
  GestureSession,
  type CoordinateProjector,
  type GestureNode,
  type GestureSnapshot,
  type InputFrame,
  type MaybeDisposable,
  type SemanticActionFrame,
  type Sensor,
} from '@gestures/core';
import { docNow, eventOrigin, getElementState, isEditableElement } from './sensor-state.js';
import { pointerSensor } from './sensors/pointer.js';
import { syncElementTouchAction, type TouchActionMode } from './touch-action.js';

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

export interface GestureHandleApi {
  readonly element: Element;
  readonly session: GestureSession;
  readonly isDisposed: boolean;
  update(patch: UpdateAttachOptions): void;
  update(
    gestures: GestureNode | readonly GestureNode[],
    patch?: Omit<UpdateAttachOptions, 'gestures'>,
  ): void;
  trigger(
    action: SemanticActionInput,
    sourceEvent?: { readonly isTrusted?: boolean; readonly timeStamp?: number },
  ): boolean;
  /** Rebinds sensors and plugins after cross-document adoption (iframe / Document PiP). */
  adopt(): void;
  dispose(): void;
}

export type GestureHandle = GestureHandleApi & MaybeDisposable;

function isGestureInput(input: object): input is GestureNode | readonly GestureNode[] {
  return (
    Array.isArray(input) ||
    ('combinator' in input && Array.isArray((input as { readonly children?: unknown }).children)) ||
    ('kind' in input && typeof (input as { readonly reset?: unknown }).reset === 'function')
  );
}

/** Distinguishes options objects (`{ gestures, ... }`) from bare gesture node/array shorthands. */
export function normalizeAttachInput<T extends AttachOptions>(
  input: T | GestureNode | readonly GestureNode[],
  extra?: Omit<T, 'gestures'>,
): T {
  // Check 'gestures' rather than 'onFrame' because AttachOptions also defines an optional onFrame callback
  return !Array.isArray(input) && 'gestures' in input ? input : ({ ...extra, gestures: input } as T);
}

/** Deduplicates sensors or plugins by optional `.id` (last-wins, preserving first-seen slot order). */
function dedupeById<T extends { readonly id?: string }>(items: readonly T[]): T[] {
  const out: T[] = [];
  items.forEach((item) => {
    const idx = item.id != null ? out.findIndex((x) => x.id === item.id) : -1;
    out[idx < 0 ? out.length : idx] = item;
  });
  return out;
}

/**
 * Attaches composable gestures, pluggable sensors, and opt-in middleware AttachPlugins to a DOM element.
 * Defaults to `[pointerSensor()]` and manages inline `touch-action` (including `!important`);
 * use `attachSurface()` or `standardPlugins()` for full ref-counted CSS/drag/contextmenu policy and cross-tree arbitration.
 */
export function attach(target: Element, options: AttachOptions): GestureHandle;
export function attach(
  target: Element,
  gestures: GestureNode | readonly GestureNode[],
  options?: Omit<AttachOptions, 'gestures'>,
): GestureHandle;
export function attach(
  target: Element,
  optionsOrGestures: AttachOptions | GestureNode | readonly GestureNode[],
  extraOptions?: Omit<AttachOptions, 'gestures'>,
): GestureHandle {
  const options = normalizeAttachInput(optionsOrGestures, extraOptions);
  let disposed = !!options.signal?.aborted;
  let userOnEmit = options.onEmit;
  let userOnFrame = options.onFrame;
  let activeProjector = options.projector;
  let userTouchActionMode: TouchActionMode = options.touchActionMode ?? 'auto';
  let touchActionOwnedByPlugin = false;

  const plugins = dedupeById(options.plugins ?? []);
  const sensors = dedupeById(options.sensors ?? [pointerSensor()]);

  const elState = getElementState(target);
  const sessions = (elState.sessions ??= new Set());
  // Per-realm controller created in bindRealm() and aborted/recreated on adopt() without AbortSignal.any() (baseline Chrome/Firefox 90)
  let bindingController!: AbortController;
  // Works across HTMLElement, SVGElement, MathMLElement, and cross-iframe realms
  const style = 'style' in target ? (target as HTMLElement).style : null;
  let holdsTouchGuard = false;
  const onTouchMove = (ev: Event) => {
    if (session.isActive && ev.cancelable && !isEditableElement(eventOrigin(ev))) ev.preventDefault();
  };

  /** Manages ref-counted inline `touch-action` (including `!important` restoration) when no policy plugin owns it. */
  const syncAutoTouchAction = (enabled: boolean) => {
    const editable = isEditableElement(target);
    const wantGuard = enabled && !editable && (!!session.policy.deferTouch || (holdsTouchGuard && session.isActive));
    if (wantGuard !== holdsTouchGuard) {
      holdsTouchGuard = wantGuard;
      if (wantGuard) target.addEventListener('touchmove', onTouchMove, { passive: false });
      else target.removeEventListener('touchmove', onTouchMove);
    }
    if (!style) return;
    const entry =
      enabled && !editable && userTouchActionMode !== 'manual'
        ? { policy: session.policy, mode: userTouchActionMode }
        : null;
    syncElementTouchAction(style, elState, session, entry, editable);
  };

  const notifySensors = () => elState.sync?.forEach((fn) => fn());

  const syncTouch = () => {
    if (disposed) return;
    syncAutoTouchAction(!touchActionOwnedByPlugin && userTouchActionMode !== 'manual');
    notifySensors();
  };

  const session = new GestureSession({
    gestures: options.gestures,
    invokeHandlers: !disposed,
    onRequestCapture: (epoch) => {
      elState.captureCallbacks?.forEach((cb) => {
        if (!cb.owner || cb.owner === session) cb(epoch);
      });
    },
    onEmit: (snapshot) => ctx.emit(snapshot),
    onPolicyChange: syncTouch,
  });

  const setProjector = (next?: CoordinateProjector) => {
    const map = elState.projectors;
    if (next) {
      (elState.projectors ??= new Map()).set(session, next);
      activeProjector = next;
      elState.projector = next;
      const busy = session.isActive || (elState.activeTouchCount ?? 0) > 0 || (elState.activePenCount ?? 0) > 0;
      if (!busy) next.sync?.();
    } else {
      map?.delete(session);
      if (activeProjector && elState.projector === activeProjector) {
        let fallback: CoordinateProjector | null = null;
        map?.forEach((p) => { fallback = p; });
        elState.projector = fallback;
      }
      activeProjector = undefined;
    }
  };

  const baseDispatch = (frame: InputFrame): boolean => {
    if (disposed) return false;
    userOnFrame?.(frame);
    const committed = session.dispatch(frame);
    elState.lastFrameCommitted = committed;
    if (holdsTouchGuard && !session.policy.deferTouch && !session.isActive) {
      syncAutoTouchAction(!touchActionOwnedByPlugin && userTouchActionMode !== 'manual');
    }
    return committed;
  };

  const baseEmit = (snapshot: GestureSnapshot): void => {
    userOnEmit?.(snapshot);
  };

  const baseUpdate = (patch: UpdateAttachOptions) => {
    if (disposed) return;
    if ('onEmit' in patch) userOnEmit = patch.onEmit;
    if ('onFrame' in patch) userOnFrame = patch.onFrame;
    if ('projector' in patch && patch.projector !== activeProjector) setProjector(patch.projector);
    if (patch.touchActionMode) userTouchActionMode = patch.touchActionMode;
    if (patch.gestures) session.updateOptions({ gestures: patch.gestures });
    if (disposed) return;
    syncTouch();
  };

  // Middleware pipeline object: plugins wrap dispatch / emit / update in place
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
    if (disposed || options.signal?.aborted) return;
    bindingController = new AbortController();
    touchActionOwnedByPlugin = false;
    ctx.dispatch = baseDispatch;
    ctx.emit = baseEmit;
    ctx.update = baseUpdate;
    setProjector(activeProjector);

    // Run opt-in plugins before base touch-action and sensors so plugins see untouched styles and frame #1
    for (const plugin of plugins) {
      if (disposed || options.signal?.aborted) return;
      plugin(ctx);
    }
    if (disposed || options.signal?.aborted) return;

    syncTouch();

    for (const sensor of sensors) {
      if (disposed || options.signal?.aborted) return;
      elState.connectingSession = session;
      try {
        sensor.connect(target, (frame) => ctx.dispatch(frame), bindingController.signal);
      } finally {
        elState.connectingSession = null;
      }
    }
  };

  if (disposed) {
    // Pre-aborted AbortSignal returns an already-disposed handle with zero DOM writes or listeners
    session.dispose();
  } else {
    // Register session in per-element Set so trackpadSensor supports order-independent Tick-#1 wheel checks
    sessions.add(session);

    try {
      bindRealm();
    } catch (err) {
      dispose();
      throw err;
    }
    if (options.signal?.aborted) {
      dispose();
    } else if (!disposed) {
      options.signal?.addEventListener('abort', dispose, { once: true });
    }
  }

  function update(patch: UpdateAttachOptions): void;
  function update(
    gestures: GestureNode | readonly GestureNode[],
    patch?: Omit<UpdateAttachOptions, 'gestures'>,
  ): void;
  function update(
    patchOrGestures: UpdateAttachOptions | GestureNode | readonly GestureNode[],
    extraPatch?: Omit<UpdateAttachOptions, 'gestures'>,
  ): void {
    if (disposed) return;
    const patch: UpdateAttachOptions = isGestureInput(patchOrGestures)
      ? { ...extraPatch, gestures: patchOrGestures }
      : patchOrGestures;
    ctx.update(patch);
  }

  function trigger(
    action: SemanticActionInput,
    sourceEvent?: { readonly isTrusted?: boolean; readonly timeStamp?: number },
  ): boolean {
    if (disposed) return false;
    return ctx.dispatch(
      'kind' in action
        ? action
        : ({
            kind: 'semantic',
            ...(action.action === 'nudge' ? { deltaX: 0, deltaY: 0 } : undefined),
            ...action,
            timeStamp: sourceEvent?.timeStamp ?? docNow(target.ownerDocument),
            isTrusted: sourceEvent?.isTrusted ?? false,
          } as SemanticActionFrame),
    );
  }

  function adopt(): void {
    if (disposed) return;
    session.cancelAll('environment-change');
    if (!disposed) bindingController.abort();
    if (!disposed) {
      syncAutoTouchAction(false);
      activeProjector?.invalidate();
      try {
        bindRealm();
      } catch (err) {
        dispose();
        throw err;
      }
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    options.signal?.removeEventListener('abort', dispose);
    bindingController.abort();
    ctx.dispatch = baseDispatch;
    ctx.emit = baseEmit;
    ctx.update = baseUpdate;
    sessions.delete(session);
    syncAutoTouchAction(false);
    notifySensors();
    setProjector();
    session.dispose();
  }

  const handleBase: GestureHandleApi = {
    element: target,
    session,
    get isDisposed() {
      return disposed;
    },
    update,
    trigger,
    adopt,
    dispose,
  };
  const handle = handleBase as GestureHandle;
  const symDispose = (Symbol as { readonly dispose?: symbol }).dispose;
  if (symDispose) {
    (handle as unknown as Record<symbol, () => void>)[symDispose] = dispose;
  }
  return handle;
}
