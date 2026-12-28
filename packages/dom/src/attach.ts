import {
  GestureSession,
  type CancelReason,
  type CoordinateProjector,
  type GestureNode,
  type GestureSnapshot,
  type InputFrame,
  type SemanticActionFrame,
  type Sensor,
} from '@gestures/core';
import {
  docNow,
  eventOrigin,
  getElementState,
  isEditableElement,
  setSessionFrameRecorder,
} from './sensor-state.js';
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
  | { readonly action: 'cancel'; readonly reason?: CancelReason };

export type ProjectorInput = CoordinateProjector | ((target: Element) => CoordinateProjector);

export interface AttachOptions {
  readonly gestures: GestureNode | readonly GestureNode[];
  /** Defaults to `[pointerSensor()]`. Pass `[]` for headless/trigger-only surfaces. */
  readonly sensors?: readonly Sensor<Element>[];
  readonly plugins?: readonly AttachPlugin[];
  /** Coordinate projector or factory `(target) => CoordinateProjector` invoked lazily on attach (skipped if signal is pre-aborted). */
  readonly projector?: ProjectorInput | undefined;
  /** CSS `touch-action` policy mode (`'auto'`, `'pan-y'`, `'pan-x'`, or `'manual'`; default `'auto'`). */
  readonly touchActionMode?: TouchActionMode;
  readonly signal?: AbortSignal;
  readonly onEmit?: ((snapshot: GestureSnapshot) => void) | undefined;
  readonly onFrame?: ((frame: InputFrame) => void) | undefined;
}

export interface UpdateAttachOptions {
  readonly gestures?: GestureNode | readonly GestureNode[];
  readonly touchActionMode?: TouchActionMode;
  readonly projector?: ProjectorInput | undefined;
  readonly onEmit?: ((snapshot: GestureSnapshot) => void) | undefined;
  readonly onFrame?: ((frame: InputFrame) => void) | undefined;
}

export interface GestureHandle<T extends Element = Element> {
  readonly element: T;
  readonly session: GestureSession;
  readonly isDisposed: boolean;
  update(patch: UpdateAttachOptions): void;
  trigger(
    action: SemanticActionInput,
    sourceEvent?: { readonly isTrusted?: boolean; readonly timeStamp?: number },
  ): boolean;
  /** Rebinds sensors and plugins after cross-document adoption (iframe / Document PiP). */
  adopt(): void;
  dispose(): void;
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
export function attach<T extends Element = Element>(target: T, options: AttachOptions): GestureHandle<T> {
  let disposed = !!options.signal?.aborted;
  let userOnEmit = options.onEmit;
  let userOnFrame = options.onFrame;
  let projectorInput = options.projector;
  let activeProjector: CoordinateProjector | undefined;
  let activeDirect = false;
  let hasPendingProjector = false;
  const resolveProjector = (input?: ProjectorInput): CoordinateProjector | undefined =>
    typeof input === 'function' ? input(target) : input;
  let userTouchActionMode: TouchActionMode = options.touchActionMode ?? 'auto';
  let touchActionOwnedByPlugin = false;

  const plugins = dedupeById(options.plugins ?? []);
  const sensors = dedupeById(options.sensors ?? [pointerSensor()]);

  const elState = getElementState(target);
  const sessions = (elState.sessions ??= new Set());
  // Per-realm controller created in bindRealm() and aborted/recreated on adopt() without AbortSignal.any() (baseline Chrome/Firefox 90)
  let bindingController: AbortController | undefined;
  let adoptGen = 0;
  // Works across HTMLElement, SVGElement, MathMLElement, and cross-iframe realms
  const style = 'style' in target ? (target as Element & { readonly style: CSSStyleDeclaration }).style : null;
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

  const isStrokeBusy = () => activeDirect || session.isActive;

  const setProjector = (next?: CoordinateProjector) => {
    const map = elState.projectors;
    if (next) {
      (elState.projectors ??= new Map()).set(session, next);
      activeProjector = next;
      elState.projector = next;
      if (!isStrokeBusy()) next.sync?.();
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

  let projectorRafId: number | null = null;
  let projectorRafWin: Window | null = null;
  const cancelProjectorFlush = () => {
    if (projectorRafId !== null) {
      projectorRafWin?.cancelAnimationFrame?.(projectorRafId);
      projectorRafId = null;
      projectorRafWin = null;
    }
  };

  const flushPendingProjector = (): boolean => {
    cancelProjectorFlush();
    if (disposed || !hasPendingProjector || isStrokeBusy()) return false;
    hasPendingProjector = false;
    const wasFactory = typeof projectorInput === 'function';
    setProjector(resolveProjector(projectorInput));
    return wasFactory;
  };

  const scheduleProjectorFlush = () => {
    if (disposed || !hasPendingProjector || isStrokeBusy() || projectorRafId !== null) return;
    // Defer factory invocation off pointerup so elementProjector(target) never forces synchronous layout in INP/LoAF;
    // cold-boundary refreshSessionProjector() also flushes synchronously before contact #1 if the next stroke beats rAF.
    const win = target.ownerDocument?.defaultView;
    if (win && typeof win.requestAnimationFrame === 'function') {
      projectorRafWin = win;
      projectorRafId = win.requestAnimationFrame(() => {
        projectorRafId = null;
        projectorRafWin = null;
        flushPendingProjector();
      });
    }
  };

  const baseDispatch = (frame: InputFrame): boolean => {
    if (disposed) return false;
    const ctrl = bindingController;
    if (frame.kind === 'direct' && frame.phase !== 'hover') {
      activeDirect = frame.active.length > 0;
    }
    try {
      userOnFrame?.(frame);
      if (disposed || bindingController !== ctrl) return false;
      const committed = session.dispatch(frame);
      elState.lastFrameCommitted = committed;
      if (holdsTouchGuard && !session.policy.deferTouch && !session.isActive) {
        syncAutoTouchAction(!touchActionOwnedByPlugin && userTouchActionMode !== 'manual');
      }
      return committed;
    } finally {
      scheduleProjectorFlush();
    }
  };

  const baseEmit = (snapshot: GestureSnapshot): void => {
    try {
      userOnEmit?.(snapshot);
    } finally {
      if (snapshot.state === 'ended' || snapshot.state === 'cancelled') scheduleProjectorFlush();
    }
  };

  const baseUpdate = (patch: UpdateAttachOptions) => {
    if (disposed) return;
    if ('onEmit' in patch) userOnEmit = patch.onEmit;
    if ('onFrame' in patch) userOnFrame = patch.onFrame;
    if ('projector' in patch && patch.projector !== projectorInput) {
      projectorInput = patch.projector;
      hasPendingProjector = true;
      if (!isStrokeBusy()) flushPendingProjector();
    }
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
      return (bindingController as AbortController).signal;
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
    setProjector(activeProjector ?? resolveProjector(projectorInput));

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

  if (disposed || options.signal?.aborted) {
    disposed = true;
    // Pre-aborted AbortSignal returns an already-disposed handle with zero DOM writes or listeners
    session.dispose();
  } else {
    // Register session in per-element Set so trackpadSensor supports order-independent Tick-#1 wheel checks
    sessions.add(session);
    (elState.projectorFlushers ??= new Map()).set(session, flushPendingProjector);
    setSessionFrameRecorder(session, (frame) => {
      if (!disposed) userOnFrame?.(frame);
    });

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

  function update(patch: UpdateAttachOptions): void {
    if (!disposed) ctx.update(patch);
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
            ...action,
            ...(action.action === 'nudge' ? { deltaX: action.deltaX ?? 0, deltaY: action.deltaY ?? 0 } : undefined),
            timeStamp: sourceEvent?.timeStamp ?? docNow(target.ownerDocument),
            isTrusted: sourceEvent?.isTrusted ?? false,
          } as SemanticActionFrame),
    );
  }

  function adopt(): void {
    if (disposed) return;
    const gen = ++adoptGen;
    session.cancelAll('environment-change');
    if (disposed || gen !== adoptGen) return;
    bindingController?.abort();
    if (disposed || gen !== adoptGen) return;
    activeDirect = false;
    cancelProjectorFlush();
    syncAutoTouchAction(false);
    if (hasPendingProjector) {
      hasPendingProjector = false;
      setProjector();
    } else {
      activeProjector?.invalidate();
    }
    try {
      bindRealm();
    } catch (err) {
      dispose();
      throw err;
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    hasPendingProjector = false;
    activeDirect = false;
    cancelProjectorFlush();
    elState.projectorFlushers?.delete(session);
    setSessionFrameRecorder(session, null);
    options.signal?.removeEventListener('abort', dispose);
    bindingController?.abort();
    ctx.dispatch = baseDispatch;
    ctx.emit = baseEmit;
    ctx.update = baseUpdate;
    sessions.delete(session);
    syncAutoTouchAction(false);
    notifySensors();
    setProjector();
    session.dispose();
  }

  return {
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
}
