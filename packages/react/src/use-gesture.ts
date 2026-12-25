import { useCallback, useEffect, useRef, type RefCallback } from 'react';
import {
  asRecognizerId,
  type CancelReason,
  type DeviceKind,
  type GestureNode,
  type InputFrame,
  type ModifierMask,
  type Recognizer,
  type RecognizerContext,
  type RecognizerResult,
  type TimerId,
} from '@gestures/core';
import { attachSurface, simultaneous, type GestureHandle, type StandardSensorsOptions } from '@gestures/dom';
import {
  edge,
  hold,
  pan,
  pinch,
  quickScale,
  rotate,
  swipe,
  tap,
  transform,
  type PanOptions,
  type PanPayload,
  type PinchPayload,
} from '@gestures/recognizers';
import {
  clamp,
  clampVector,
  decodeModifiers,
  resolveFrom,
  sign,
  type BaseHookConfig,
  type DragConfig,
  type DragState,
  type GestureHandler,
  type HoverConfig,
  type HoverState,
  type MoveConfig,
  type MoveState,
  type PinchConfig,
  type PinchState,
  type ReactBindProps,
  type ReactGestureBind,
  type ScrollConfig,
  type ScrollState,
  type UseGestureConfig,
  type UseGestureHandlers,
  type Vector2,
  type WheelConfig,
  type WheelState,
} from './gesture-state.js';
import type { SurfaceTarget } from './surface.js';

const DEFAULT_IDLE_MS = 180;
const EMPTY_ARGS: readonly unknown[] = [];

interface WheelRecognizerPayload {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly totalX: number;
  readonly totalY: number;
  readonly vx: number;
  readonly vy: number;
  readonly momentum: boolean;
  readonly modifiers: ModifierMask;
  readonly timeStamp: number;
}

interface MoveRecognizerPayload {
  readonly x: number;
  readonly y: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly totalX: number;
  readonly totalY: number;
  readonly vx: number;
  readonly vy: number;
  readonly deviceKind: DeviceKind;
  readonly modifiers: ModifierMask;
  readonly timeStamp: number;
}

/** Lightweight recognizer consuming IndirectScrollFrames emitted by trackpadSensor(). */
function createWheelRecognizer(opts: {
  readonly acceptMomentum?: boolean;
  readonly idleMs?: number;
  readonly onStart?: (p: WheelRecognizerPayload) => void;
  readonly onChange?: (p: WheelRecognizerPayload) => void;
  readonly onEnd?: (p: WheelRecognizerPayload) => void;
  readonly onCancel?: (reason: CancelReason) => void;
}): Recognizer<WheelRecognizerPayload> {
  let active = false;
  let totalX = 0;
  let totalY = 0;
  let lastTime = 0;
  let lastModifiers = 0;
  let lastMomentum = false;
  let idleTimer: TimerId | undefined;
  let cfg = opts;

  const clearTimer = (ctx: RecognizerContext) => {
    if (idleTimer !== undefined) {
      ctx.cancelTimer(idleTimer);
      idleTimer = undefined;
    }
  };

  const reset = () => {
    active = false;
    totalX = 0;
    totalY = 0;
    lastTime = 0;
    lastModifiers = 0;
    lastMomentum = false;
    idleTimer = undefined;
  };

  const makePayload = (
    dx: number,
    dy: number,
    vx: number,
    vy: number,
    momentum: boolean,
    modifiers: ModifierMask,
    timeStamp: number,
  ): WheelRecognizerPayload => ({
    deltaX: dx,
    deltaY: dy,
    totalX,
    totalY,
    vx,
    vy,
    momentum,
    modifiers,
    timeStamp,
  });

  return {
    id: asRecognizerId('react-wheel'),
    explicitId: true,
    kind: 'wheel',
    policy: { requireTick1Wheel: true },
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    shouldInterceptWheel(frame) {
      if (frame.modality !== 'scroll') return 'passthrough';
      if (frame.isMomentum && cfg.acceptMomentum === false) return 'passthrough';
      return 'intercept';
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<WheelRecognizerPayload> {
      if (frame.kind !== 'indirect' || frame.modality !== 'scroll') {
        return { state: active ? 'unchanged' : 'idle' };
      }
      if (frame.isMomentum && cfg.acceptMomentum === false) {
        return { state: active ? 'unchanged' : 'idle' };
      }

      if (frame.phase === 'end' || frame.phase === 'cancel') {
        if (!active) return { state: 'idle' };
        clearTimer(ctx);
        const payload = makePayload(0, 0, 0, 0, frame.isMomentum, frame.modifiers, frame.timeStamp);
        reset();
        return { state: 'ended', payload };
      }

      const dt = lastTime > 0 ? Math.max(1, frame.timeStamp - lastTime) : 16;
      const vx = (frame.deltaX / dt) * 1000;
      const vy = (frame.deltaY / dt) * 1000;
      const wasActive = active;
      active = true;
      totalX += frame.deltaX;
      totalY += frame.deltaY;
      lastTime = frame.timeStamp;
      lastModifiers = frame.modifiers;
      lastMomentum = frame.isMomentum;

      clearTimer(ctx);
      const idleMs = cfg.idleMs ?? DEFAULT_IDLE_MS;
      idleTimer = ctx.scheduleTimer(idleMs);

      const payload = makePayload(frame.deltaX, frame.deltaY, vx, vy, frame.isMomentum, frame.modifiers, frame.timeStamp);
      return { state: wasActive ? 'changed' : 'began', payload };
    },
    onTimer(timerId: TimerId, now: number): RecognizerResult<WheelRecognizerPayload> {
      if (!active || timerId !== idleTimer) return { state: active ? 'unchanged' : 'idle' };
      const payload = makePayload(0, 0, 0, 0, lastMomentum, lastModifiers, now);
      reset();
      return { state: 'ended', payload };
    },
    reset,
    onCancel() {
      reset();
    },
    updateOptions(next: unknown) {
      if (next && typeof next === 'object') cfg = next as typeof opts;
    },
    handlers: {
      onStart: (p) => cfg.onStart?.(p),
      onChange: (p) => cfg.onChange?.(p),
      onEnd: (p) => cfg.onEnd?.(p),
      onCancel: (p) => cfg.onCancel?.(p.reason),
    },
  };
}

/** Lightweight recognizer consuming DirectContactFrames with `phase: 'hover'` from hoverSensor(). */
function createMoveRecognizer(opts: {
  readonly idleMs?: number;
  readonly onStart?: (p: MoveRecognizerPayload) => void;
  readonly onChange?: (p: MoveRecognizerPayload) => void;
  readonly onEnd?: (p: MoveRecognizerPayload) => void;
  readonly onCancel?: (reason: CancelReason) => void;
}): Recognizer<MoveRecognizerPayload> {
  let active = false;
  let lastX = 0;
  let lastY = 0;
  let totalX = 0;
  let totalY = 0;
  let lastTime = 0;
  let lastModifiers = 0;
  let lastDeviceKind: DeviceKind = 'mouse';
  let idleTimer: TimerId | undefined;
  let cfg = opts;

  const clearTimer = (ctx: RecognizerContext) => {
    if (idleTimer !== undefined) {
      ctx.cancelTimer(idleTimer);
      idleTimer = undefined;
    }
  };

  const reset = () => {
    active = false;
    totalX = 0;
    totalY = 0;
    lastTime = 0;
    lastModifiers = 0;
    idleTimer = undefined;
  };

  return {
    id: asRecognizerId('react-move'),
    explicitId: true,
    kind: 'move',
    policy: { requireHoverFrames: true },
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<MoveRecognizerPayload> {
      if (frame.kind !== 'direct' || frame.phase !== 'hover') {
        return { state: active ? 'unchanged' : 'idle' };
      }
      const contact = frame.changed[0];
      if (!contact) return { state: active ? 'unchanged' : 'idle' };

      const wasActive = active;
      const dx = wasActive ? contact.x - lastX : 0;
      const dy = wasActive ? contact.y - lastY : 0;
      const dt = wasActive && lastTime > 0 ? Math.max(1, frame.timeStamp - lastTime) : 16;
      const vx = wasActive ? (dx / dt) * 1000 : 0;
      const vy = wasActive ? (dy / dt) * 1000 : 0;

      active = true;
      lastX = contact.x;
      lastY = contact.y;
      totalX += dx;
      totalY += dy;
      lastTime = frame.timeStamp;
      lastModifiers = frame.modifiers;
      lastDeviceKind = contact.deviceKind;

      clearTimer(ctx);
      const idleMs = cfg.idleMs ?? DEFAULT_IDLE_MS;
      idleTimer = ctx.scheduleTimer(idleMs);

      return {
        state: wasActive ? 'changed' : 'began',
        payload: {
          x: contact.x,
          y: contact.y,
          deltaX: dx,
          deltaY: dy,
          totalX,
          totalY,
          vx,
          vy,
          deviceKind: contact.deviceKind,
          modifiers: frame.modifiers,
          timeStamp: frame.timeStamp,
        },
      };
    },
    onTimer(timerId: TimerId, now: number): RecognizerResult<MoveRecognizerPayload> {
      if (!active || timerId !== idleTimer) return { state: active ? 'unchanged' : 'idle' };
      const payload: MoveRecognizerPayload = {
        x: lastX,
        y: lastY,
        deltaX: 0,
        deltaY: 0,
        totalX,
        totalY,
        vx: 0,
        vy: 0,
        deviceKind: lastDeviceKind,
        modifiers: lastModifiers,
        timeStamp: now,
      };
      reset();
      return { state: 'ended', payload };
    },
    reset,
    onCancel() {
      reset();
    },
    updateOptions(next: unknown) {
      if (next && typeof next === 'object') cfg = next as typeof opts;
    },
    handlers: {
      onStart: (p) => cfg.onStart?.(p),
      onChange: (p) => cfg.onChange?.(p),
      onEnd: (p) => cfg.onEnd?.(p),
      onCancel: (p) => cfg.onCancel?.(p.reason),
    },
  };
}

interface BindingSnapshot {
  readonly handlers: UseGestureHandlers;
  readonly config: UseGestureConfig;
}

const MAX_SHALLOW_EQUAL_DEPTH = 4;

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function shallowEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }
  // Never walk non-plain objects (DOM nodes, class instances, Refs' DOM targets) or unbounded/cyclic graphs
  if (depth >= MAX_SHALLOW_EQUAL_DEPTH || !isPlainObject(a) || !isPlainObject(b)) return false;
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA);
  const keysB = Object.keys(recB);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i] as string;
    if (!Object.prototype.hasOwnProperty.call(recB, key)) return false;
    if (!shallowEqual(recA[key], recB[key], depth + 1)) return false;
  }
  return true;
}

function surfaceHandlerMask(h: UseGestureHandlers): number {
  let mask = 0;
  if (h.onDrag || h.onDragStart || h.onDragEnd) mask |= 1 << 0;
  if (h.onPinch || h.onPinchStart || h.onPinchEnd) mask |= 1 << 1;
  if (h.onWheel || h.onWheelStart || h.onWheelEnd) mask |= 1 << 2;
  if (h.onMove || h.onMoveStart || h.onMoveEnd) mask |= 1 << 3;
  if (h.onRotate || h.onRotateStart || h.onRotateEnd) mask |= 1 << 4;
  if (h.onTap) mask |= 1 << 5;
  if (h.onHold || h.onHoldStart || h.onHoldEnd) mask |= 1 << 6;
  if (h.onSwipe) mask |= 1 << 7;
  if (h.onTransform || h.onTransformStart || h.onTransformEnd) mask |= 1 << 8;
  if (h.onQuickScale || h.onQuickScaleStart || h.onQuickScaleEnd) mask |= 1 << 9;
  if (h.onEdge || h.onEdgeStart || h.onEdgeEnd) mask |= 1 << 10;
  return mask;
}

function surfaceConfigEqual(a: UseGestureConfig, b: UseGestureConfig): boolean {
  return (
    a.touchActionMode === b.touchActionMode &&
    a.projector === b.projector &&
    shallowEqual(a.drag, b.drag) &&
    shallowEqual(a.pinch, b.pinch) &&
    shallowEqual(a.wheel, b.wheel) &&
    shallowEqual(a.move, b.move) &&
    shallowEqual(a.rotate, b.rotate) &&
    shallowEqual(a.tap, b.tap) &&
    shallowEqual(a.hold, b.hold) &&
    shallowEqual(a.swipe, b.swipe) &&
    shallowEqual(a.transform, b.transform) &&
    shallowEqual(a.quickScale, b.quickScale) &&
    shallowEqual(a.edge, b.edge)
  );
}

/** Per-element live gesture binding encapsulating attachSurface() + hover/scroll listeners and offset/memo state. */
class ElementGestureBinding {
  readonly element: Element;
  args: readonly unknown[];
  #snapshot: BindingSnapshot;
  #handle: GestureHandle | null = null;
  #hoverAbort: AbortController | null = null;
  #scrollAbort: AbortController | null = null;
  #hasHoverSensor = false;
  #lastSurfaceMask = 0;
  #lastSurfaceConfig: UseGestureConfig;

  // Persistent per-gesture accumulators preserved across gesture sessions and React re-renders
  #dragOffset: Vector2 = [0, 0];
  #dragBase: Vector2 = [0, 0];
  #dragInitial: Vector2 = [0, 0];
  #dragStartTime = 0;
  #dragMemo: unknown = undefined;
  #dragFirstPending = false;
  #dragLastPayload: PanPayload | null = null;

  #pinchOffset: Vector2 = [1, 0];
  #pinchBaseScale = 1;
  #pinchStartTime = 0;
  #pinchMemo: unknown = undefined;
  #pinchFirstPending = false;
  #pinchLastPayload: PinchPayload | null = null;

  #wheelOffset: Vector2 = [0, 0];
  #wheelBase: Vector2 = [0, 0];
  #wheelStartTime = 0;
  #wheelMemo: unknown = undefined;
  #wheelFirstPending = false;
  #wheelLastPayload: WheelRecognizerPayload | null = null;

  #moveOffset: Vector2 = [0, 0];
  #moveBase: Vector2 = [0, 0];
  #moveStartTime = 0;
  #moveMemo: unknown = undefined;
  #moveFirstPending = false;
  #moveLastPayload: MoveRecognizerPayload | null = null;

  #hoverMemo: unknown = undefined;
  #hoverStartTime = 0;
  #hoverActive = false;

  #scrollActive = false;
  #scrollStartTime = 0;
  #scrollStartPos: Vector2 = [0, 0];
  #scrollLastPos: Vector2 = [0, 0];
  #scrollLastTime = 0;
  #scrollMemo: unknown = undefined;
  #scrollTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(element: Element, snapshot: BindingSnapshot, args: readonly unknown[]) {
    this.element = element;
    this.#snapshot = snapshot;
    this.#lastSurfaceConfig = snapshot.config;
    this.args = args;

    this.#reconcile(true);
  }

  update(snapshot: BindingSnapshot, args: readonly unknown[]): void {
    this.#snapshot = snapshot;
    this.args = args;
    this.#reconcile(false);
  }

  dispose(): void {
    this.#unbindScroll();
    this.#unbindHover();
    if (this.#handle) {
      this.#handle.dispose();
      this.#handle = null;
    }
    this.#hasHoverSensor = false;
    this.#lastSurfaceMask = 0;
  }

  #cancel = (): void => {
    this.#handle?.trigger({ action: 'cancel' });
  };

  #buildGestureTree(): GestureNode | undefined {
    const gestures = this.#buildGestures();
    const firstNode = gestures[0];
    if (!firstNode) return undefined;
    const secondNode = gestures[1];
    return secondNode ? simultaneous(firstNode, secondNode, ...gestures.slice(2)) : firstNode;
  }

  #reconcile(initial: boolean): void {
    const { config, handlers } = this.#snapshot;
    const nextMask = surfaceHandlerMask(handlers);
    const hasMove = !!(handlers.onMove || handlers.onMoveStart || handlers.onMoveEnd);
    const needsHoverSensor = hasMove && config.sensorOptions?.hover !== false;

    if (nextMask === 0) {
      if (this.#handle) {
        this.#handle.dispose();
        this.#handle = null;
        this.#hasHoverSensor = false;
      }
      this.#lastSurfaceMask = 0;
      this.#lastSurfaceConfig = config;
    } else if (!this.#handle || this.#handle.isDisposed || (needsHoverSensor && !this.#hasHoverSensor)) {
      if (this.#handle) {
        this.#handle.dispose();
        this.#handle = null;
      }
      const gestureTree = this.#buildGestureTree();
      if (gestureTree) {
        const sensorOptions: StandardSensorsOptions = {
          ...config.sensorOptions,
          ...(hasMove ? { hover: config.sensorOptions?.hover ?? true } : {}),
        };
        this.#hasHoverSensor = Boolean(sensorOptions.hover);
        this.#handle = attachSurface(this.element, {
          gestures: gestureTree,
          sensorOptions,
          ...(config.pluginOptions !== undefined ? { pluginOptions: config.pluginOptions } : {}),
          ...(config.projector !== undefined ? { projector: config.projector } : {}),
          ...(config.touchActionMode !== undefined ? { touchActionMode: config.touchActionMode } : {}),
        });
      }
      this.#lastSurfaceMask = nextMask;
      this.#lastSurfaceConfig = config;
    } else if (!initial && (nextMask !== this.#lastSurfaceMask || !surfaceConfigEqual(this.#lastSurfaceConfig, config))) {
      const gestureTree = this.#buildGestureTree();
      if (gestureTree) {
        this.#handle.update({
          gestures: gestureTree,
          ...(config.touchActionMode !== undefined ? { touchActionMode: config.touchActionMode } : {}),
          projector: config.projector,
        });
      }
      this.#lastSurfaceMask = nextMask;
      this.#lastSurfaceConfig = config;
    }

    const wantsHover = Boolean(handlers.onHover);
    if (wantsHover && !this.#hoverAbort) {
      this.#bindHover();
    } else if (!wantsHover && this.#hoverAbort) {
      this.#unbindHover();
    }

    const wantsScroll = Boolean(handlers.onScroll || handlers.onScrollStart || handlers.onScrollEnd);
    if (wantsScroll && !this.#scrollAbort) {
      this.#bindScroll();
    } else if (!wantsScroll && this.#scrollAbort) {
      this.#unbindScroll();
    }
  }

  #unbindHover(): void {
    if (this.#hoverAbort) {
      this.#hoverAbort.abort();
      this.#hoverAbort = null;
    }
    this.#hoverActive = false;
  }

  #unbindScroll(): void {
    if (this.#scrollTimer !== undefined) {
      clearTimeout(this.#scrollTimer);
      this.#scrollTimer = undefined;
    }
    if (this.#scrollAbort) {
      this.#scrollAbort.abort();
      this.#scrollAbort = null;
    }
    this.#scrollActive = false;
  }

  #buildGestures(): GestureNode[] {
    const { handlers, config } = this.#snapshot;
    const nodes: GestureNode[] = [];

    if (handlers.onDrag || handlers.onDragStart || handlers.onDragEnd) {
      const dragCfg = config.drag ?? {};
      const slopPx = dragCfg.slopPx ?? dragCfg.threshold;
      const panOpts: PanOptions = {
        id: 'react-drag',
        ...(dragCfg.axis !== undefined ? { axis: dragCfg.axis } : {}),
        ...(slopPx !== undefined ? { slopPx } : {}),
        ...(dragCfg.pointers !== undefined ? { pointers: dragCfg.pointers } : {}),
        ...(dragCfg.maxPointers !== undefined ? { maxPointers: dragCfg.maxPointers } : {}),
        ...(dragCfg.buttons !== undefined ? { buttons: dragCfg.buttons } : {}),
        ...(dragCfg.allowCtrlPrimary !== undefined ? { allowCtrlPrimary: dragCfg.allowCtrlPrimary } : {}),
        ...(dragCfg.acceptWheel !== undefined ? { acceptWheel: dragCfg.acceptWheel } : {}),
        ...(dragCfg.acceptMomentum !== undefined ? { acceptMomentum: dragCfg.acceptMomentum } : {}),
        ...(dragCfg.acceptDelta !== undefined ? { acceptDelta: dragCfg.acceptDelta } : {}),
        ...(dragCfg.acceptSemantic !== undefined ? { acceptSemantic: dragCfg.acceptSemantic } : {}),
        onStart: (p) => this.#emitDrag(p, 'start'),
        onChange: (p) => this.#emitDrag(p, 'change'),
        onEnd: (p) => this.#emitDrag(p, 'end'),
        onCancel: () => this.#emitDragCancel(),
      };
      nodes.push(pan(panOpts));
    }

    if (handlers.onPinch || handlers.onPinchStart || handlers.onPinchEnd) {
      const pinchCfg = config.pinch ?? {};
      nodes.push(
        pinch({
          id: 'react-pinch',
          ...(pinchCfg.scaleSlop !== undefined ? { scaleSlop: pinchCfg.scaleSlop } : {}),
          ...(pinchCfg.minSpanPx !== undefined ? { minSpanPx: pinchCfg.minSpanPx } : {}),
          ...(pinchCfg.slopPx !== undefined ? { slopPx: pinchCfg.slopPx } : {}),
          ...(pinchCfg.acceptIndirect !== undefined ? { acceptIndirect: pinchCfg.acceptIndirect } : {}),
          ...(pinchCfg.acceptSemantic !== undefined ? { acceptSemantic: pinchCfg.acceptSemantic } : {}),
          onStart: (p) => this.#emitPinch(p, 'start'),
          onChange: (p) => this.#emitPinch(p, 'change'),
          onEnd: (p) => this.#emitPinch(p, 'end'),
          onCancel: () => this.#emitPinchCancel(),
        }),
      );
    }

    if (handlers.onWheel || handlers.onWheelStart || handlers.onWheelEnd) {
      const wheelCfg = config.wheel ?? {};
      nodes.push(
        createWheelRecognizer({
          ...(wheelCfg.acceptMomentum !== undefined ? { acceptMomentum: wheelCfg.acceptMomentum } : {}),
          ...(wheelCfg.idleMs !== undefined ? { idleMs: wheelCfg.idleMs } : {}),
          onStart: (p) => this.#emitWheel(p, 'start'),
          onChange: (p) => this.#emitWheel(p, 'change'),
          onEnd: (p) => this.#emitWheel(p, 'end'),
          onCancel: () => this.#emitWheelCancel(),
        }),
      );
    }

    if (handlers.onMove || handlers.onMoveStart || handlers.onMoveEnd) {
      const moveCfg = config.move ?? {};
      nodes.push(
        createMoveRecognizer({
          ...(moveCfg.idleMs !== undefined ? { idleMs: moveCfg.idleMs } : {}),
          onStart: (p) => this.#emitMove(p, 'start'),
          onChange: (p) => this.#emitMove(p, 'change'),
          onEnd: (p) => this.#emitMove(p, 'end'),
          onCancel: () => this.#emitMoveCancel(),
        }),
      );
    }

    if (handlers.onRotate || handlers.onRotateStart || handlers.onRotateEnd) {
      nodes.push(
        rotate({
          id: 'react-rotate',
          ...config.rotate,
          onStart: (p) => this.#snapshot.handlers.onRotateStart?.(p),
          onChange: (p) => this.#snapshot.handlers.onRotate?.(p),
          onEnd: (p) => this.#snapshot.handlers.onRotateEnd?.(p),
        }),
      );
    }

    if (handlers.onTap) {
      nodes.push(
        tap({
          id: 'react-tap',
          ...config.tap,
          onRecognize: (p) => this.#snapshot.handlers.onTap?.(p),
        }),
      );
    }

    if (handlers.onHold || handlers.onHoldStart || handlers.onHoldEnd) {
      nodes.push(
        hold({
          id: 'react-hold',
          ...config.hold,
          onStart: (p) => this.#snapshot.handlers.onHoldStart?.(p),
          onChange: (p) => this.#snapshot.handlers.onHold?.(p),
          onEnd: (p) => this.#snapshot.handlers.onHoldEnd?.(p),
        }),
      );
    }

    if (handlers.onSwipe) {
      nodes.push(
        swipe({
          id: 'react-swipe',
          ...config.swipe,
          onRecognize: (p) => this.#snapshot.handlers.onSwipe?.(p),
        }),
      );
    }

    if (handlers.onTransform || handlers.onTransformStart || handlers.onTransformEnd) {
      nodes.push(
        transform({
          id: 'react-transform',
          ...config.transform,
          onStart: (p) => this.#snapshot.handlers.onTransformStart?.(p),
          onChange: (p) => this.#snapshot.handlers.onTransform?.(p),
          onEnd: (p) => this.#snapshot.handlers.onTransformEnd?.(p),
        }),
      );
    }

    if (handlers.onQuickScale || handlers.onQuickScaleStart || handlers.onQuickScaleEnd) {
      nodes.push(
        quickScale({
          id: 'react-quick-scale',
          ...config.quickScale,
          onStart: (p) => this.#snapshot.handlers.onQuickScaleStart?.(p),
          onChange: (p) => this.#snapshot.handlers.onQuickScale?.(p),
          onEnd: (p) => this.#snapshot.handlers.onQuickScaleEnd?.(p),
        }),
      );
    }

    if (handlers.onEdge || handlers.onEdgeStart || handlers.onEdgeEnd) {
      nodes.push(
        edge({
          id: 'react-edge',
          edge: config.edge?.edge ?? 'left',
          ...config.edge,
          onStart: (p) => this.#snapshot.handlers.onEdgeStart?.(p),
          onChange: (p) => this.#snapshot.handlers.onEdge?.(p),
          onEnd: (p) => this.#snapshot.handlers.onEdgeEnd?.(p),
        }),
      );
    }

    return nodes;
  }

  #emitDrag(p: PanPayload, phase: 'start' | 'change' | 'end'): void {
    const dragCfg = this.#snapshot.config.drag;
    const isStart = phase === 'start';
    const isEnd = phase === 'end';

    if (isStart) {
      this.#dragBase = resolveFrom(dragCfg?.from, this.#dragOffset);
      this.#dragInitial = [p.x - p.totalX, p.y - p.totalY];
      this.#dragStartTime = p.timeStamp;
      this.#dragMemo = undefined;
      this.#dragFirstPending = true;
    }

    const rawOffsetX = this.#dragBase[0] + p.totalX;
    const rawOffsetY = this.#dragBase[1] + p.totalY;
    const offset = clampVector(rawOffsetX, rawOffsetY, dragCfg?.bounds);
    this.#dragOffset = offset;

    const first = isStart || this.#dragFirstPending;
    const active = !isEnd;
    const state: DragState = {
      active,
      first,
      last: isEnd,
      canceled: false,
      cancel: this.#cancel,
      target: this.element,
      timeStamp: p.timeStamp,
      elapsedTime: Math.max(0, p.timeStamp - this.#dragStartTime),
      args: this.args,
      memo: this.#dragMemo,
      ...decodeModifiers(p.modifiers),
      xy: [p.x, p.y],
      initial: this.#dragInitial,
      delta: [p.deltaX, p.deltaY],
      movement: [p.totalX, p.totalY],
      offset,
      velocity: [p.vx, p.vy],
      direction: [sign(p.deltaX), sign(p.deltaY)],
      distance: [Math.abs(p.totalX), Math.abs(p.totalY)],
      down: active,
      pointers: p.pointers,
      payload: p,
    };

    // Store start payload immediately so cancel() called inside onDragStart still emits canceled state
    this.#dragLastPayload = p;
    if (isStart) {
      const ret = this.#snapshot.handlers.onDragStart?.(state);
      if (ret !== undefined) this.#dragMemo = ret;
      return;
    }

    this.#dragFirstPending = false;
    const ret = this.#snapshot.handlers.onDrag?.(state);
    if (ret !== undefined) this.#dragMemo = ret;
    if (isEnd) {
      this.#snapshot.handlers.onDragEnd?.({ ...state, memo: this.#dragMemo });
      this.#dragLastPayload = null;
      this.#dragFirstPending = false;
    }
  }

  #emitDragCancel(): void {
    const p = this.#dragLastPayload;
    if (!p) return;
    const state: DragState = {
      active: false,
      first: false,
      last: true,
      canceled: true,
      cancel: this.#cancel,
      target: this.element,
      timeStamp: p.timeStamp,
      elapsedTime: Math.max(0, p.timeStamp - this.#dragStartTime),
      args: this.args,
      memo: this.#dragMemo,
      ...decodeModifiers(p.modifiers),
      xy: [p.x, p.y],
      initial: this.#dragInitial,
      delta: [0, 0],
      movement: [p.totalX, p.totalY],
      offset: this.#dragOffset,
      velocity: [0, 0],
      direction: [0, 0],
      distance: [Math.abs(p.totalX), Math.abs(p.totalY)],
      down: false,
      pointers: 0,
      payload: p,
    };
    this.#dragLastPayload = null;
    this.#dragFirstPending = false;
    const ret = this.#snapshot.handlers.onDrag?.(state);
    if (ret !== undefined) this.#dragMemo = ret;
    this.#snapshot.handlers.onDragEnd?.({ ...state, memo: this.#dragMemo });
  }

  #emitPinch(p: PinchPayload, phase: 'start' | 'change' | 'end'): void {
    const pinchCfg = this.#snapshot.config.pinch;
    const isStart = phase === 'start';
    const isEnd = phase === 'end';

    if (isStart) {
      const from = resolveFrom(pinchCfg?.from, this.#pinchOffset);
      this.#pinchBaseScale = from[0];
      this.#pinchStartTime = p.timeStamp;
      this.#pinchMemo = undefined;
      this.#pinchFirstPending = true;
    }

    const nextScale = clamp(this.#pinchBaseScale * p.scale, pinchCfg?.scaleBounds?.min, pinchCfg?.scaleBounds?.max);
    const offset: Vector2 = [nextScale, 0];
    this.#pinchOffset = offset;

    const first = isStart || this.#pinchFirstPending;
    const active = !isEnd;
    const state: PinchState = {
      active,
      first,
      last: isEnd,
      canceled: false,
      cancel: this.#cancel,
      target: this.element,
      timeStamp: p.timeStamp,
      elapsedTime: Math.max(0, p.timeStamp - this.#pinchStartTime),
      args: this.args,
      memo: this.#pinchMemo,
      ...decodeModifiers(p.modifiers),
      scale: p.scale,
      deltaScale: p.deltaScale,
      span: p.span,
      origin: [p.focalX, p.focalY],
      da: [p.span, 0],
      delta: [p.deltaScale, 0],
      movement: [p.scale, 0],
      offset,
      pinching: active,
      pointers: p.pointers,
      payload: p,
    };

    this.#pinchLastPayload = p;
    if (isStart) {
      const ret = this.#snapshot.handlers.onPinchStart?.(state);
      if (ret !== undefined) this.#pinchMemo = ret;
      return;
    }

    this.#pinchFirstPending = false;
    const ret = this.#snapshot.handlers.onPinch?.(state);
    if (ret !== undefined) this.#pinchMemo = ret;
    if (isEnd) {
      this.#snapshot.handlers.onPinchEnd?.({ ...state, memo: this.#pinchMemo });
      this.#pinchLastPayload = null;
      this.#pinchFirstPending = false;
    }
  }

  #emitPinchCancel(): void {
    const p = this.#pinchLastPayload;
    if (!p) return;
    const state: PinchState = {
      active: false,
      first: false,
      last: true,
      canceled: true,
      cancel: this.#cancel,
      target: this.element,
      timeStamp: p.timeStamp,
      elapsedTime: Math.max(0, p.timeStamp - this.#pinchStartTime),
      args: this.args,
      memo: this.#pinchMemo,
      ...decodeModifiers(p.modifiers),
      scale: p.scale,
      deltaScale: 1,
      span: p.span,
      origin: [p.focalX, p.focalY],
      da: [p.span, 0],
      delta: [1, 0],
      movement: [p.scale, 0],
      offset: this.#pinchOffset,
      pinching: false,
      pointers: 0,
      payload: p,
    };
    this.#pinchLastPayload = null;
    this.#pinchFirstPending = false;
    const ret = this.#snapshot.handlers.onPinch?.(state);
    if (ret !== undefined) this.#pinchMemo = ret;
    this.#snapshot.handlers.onPinchEnd?.({ ...state, memo: this.#pinchMemo });
  }

  #emitWheel(p: WheelRecognizerPayload, phase: 'start' | 'change' | 'end'): void {
    const wheelCfg = this.#snapshot.config.wheel;
    const isStart = phase === 'start';
    const isEnd = phase === 'end';

    if (isStart) {
      this.#wheelBase = resolveFrom(wheelCfg?.from, this.#wheelOffset);
      this.#wheelStartTime = p.timeStamp;
      this.#wheelMemo = undefined;
      this.#wheelFirstPending = true;
    }

    const offset = clampVector(this.#wheelBase[0] + p.totalX, this.#wheelBase[1] + p.totalY, wheelCfg?.bounds);
    this.#wheelOffset = offset;
    const first = isStart || this.#wheelFirstPending;
    const active = !isEnd;
    const state: WheelState = {
      active,
      first,
      last: isEnd,
      canceled: false,
      cancel: this.#cancel,
      target: this.element,
      timeStamp: p.timeStamp,
      elapsedTime: Math.max(0, p.timeStamp - this.#wheelStartTime),
      args: this.args,
      memo: this.#wheelMemo,
      ...decodeModifiers(p.modifiers),
      delta: [p.deltaX, p.deltaY],
      movement: [p.totalX, p.totalY],
      offset,
      direction: [sign(p.deltaX), sign(p.deltaY)],
      velocity: [p.vx, p.vy],
      wheeling: active,
      momentum: p.momentum,
    };

    this.#wheelLastPayload = p;
    if (isStart) {
      const ret = this.#snapshot.handlers.onWheelStart?.(state);
      if (ret !== undefined) this.#wheelMemo = ret;
      return;
    }

    this.#wheelFirstPending = false;
    const ret = this.#snapshot.handlers.onWheel?.(state);
    if (ret !== undefined) this.#wheelMemo = ret;
    if (isEnd) {
      this.#snapshot.handlers.onWheelEnd?.({ ...state, memo: this.#wheelMemo });
      this.#wheelLastPayload = null;
      this.#wheelFirstPending = false;
    }
  }

  #emitWheelCancel(): void {
    const p = this.#wheelLastPayload;
    if (!p) return;
    const state: WheelState = {
      active: false,
      first: false,
      last: true,
      canceled: true,
      cancel: this.#cancel,
      target: this.element,
      timeStamp: p.timeStamp,
      elapsedTime: Math.max(0, p.timeStamp - this.#wheelStartTime),
      args: this.args,
      memo: this.#wheelMemo,
      ...decodeModifiers(p.modifiers),
      delta: [0, 0],
      movement: [p.totalX, p.totalY],
      offset: this.#wheelOffset,
      direction: [0, 0],
      velocity: [0, 0],
      wheeling: false,
      momentum: p.momentum,
    };
    this.#wheelLastPayload = null;
    this.#wheelFirstPending = false;
    const ret = this.#snapshot.handlers.onWheel?.(state);
    if (ret !== undefined) this.#wheelMemo = ret;
    this.#snapshot.handlers.onWheelEnd?.({ ...state, memo: this.#wheelMemo });
  }

  #emitMove(p: MoveRecognizerPayload, phase: 'start' | 'change' | 'end'): void {
    const moveCfg = this.#snapshot.config.move;
    const isStart = phase === 'start';
    const isEnd = phase === 'end';

    if (isStart) {
      this.#moveBase = resolveFrom(moveCfg?.from, this.#moveOffset);
      this.#moveStartTime = p.timeStamp;
      this.#moveMemo = undefined;
      this.#moveFirstPending = true;
    }

    const offset = clampVector(this.#moveBase[0] + p.totalX, this.#moveBase[1] + p.totalY, moveCfg?.bounds);
    this.#moveOffset = offset;
    const first = isStart || this.#moveFirstPending;
    const active = !isEnd;
    const state: MoveState = {
      active,
      first,
      last: isEnd,
      canceled: false,
      cancel: this.#cancel,
      target: this.element,
      timeStamp: p.timeStamp,
      elapsedTime: Math.max(0, p.timeStamp - this.#moveStartTime),
      args: this.args,
      memo: this.#moveMemo,
      ...decodeModifiers(p.modifiers),
      xy: [p.x, p.y],
      delta: [p.deltaX, p.deltaY],
      movement: [p.totalX, p.totalY],
      offset,
      direction: [sign(p.deltaX), sign(p.deltaY)],
      velocity: [p.vx, p.vy],
      moving: active,
      deviceKind: p.deviceKind,
    };

    this.#moveLastPayload = p;
    if (isStart) {
      const ret = this.#snapshot.handlers.onMoveStart?.(state);
      if (ret !== undefined) this.#moveMemo = ret;
      return;
    }

    this.#moveFirstPending = false;
    const ret = this.#snapshot.handlers.onMove?.(state);
    if (ret !== undefined) this.#moveMemo = ret;
    if (isEnd) {
      this.#snapshot.handlers.onMoveEnd?.({ ...state, memo: this.#moveMemo });
      this.#moveLastPayload = null;
      this.#moveFirstPending = false;
    }
  }

  #emitMoveCancel(): void {
    const p = this.#moveLastPayload;
    if (!p) return;
    const state: MoveState = {
      active: false,
      first: false,
      last: true,
      canceled: true,
      cancel: this.#cancel,
      target: this.element,
      timeStamp: p.timeStamp,
      elapsedTime: Math.max(0, p.timeStamp - this.#moveStartTime),
      args: this.args,
      memo: this.#moveMemo,
      ...decodeModifiers(p.modifiers),
      xy: [p.x, p.y],
      delta: [0, 0],
      movement: [p.totalX, p.totalY],
      offset: this.#moveOffset,
      direction: [0, 0],
      velocity: [0, 0],
      moving: false,
      deviceKind: p.deviceKind,
    };
    this.#moveLastPayload = null;
    this.#moveFirstPending = false;
    const ret = this.#snapshot.handlers.onMove?.(state);
    if (ret !== undefined) this.#moveMemo = ret;
    this.#snapshot.handlers.onMoveEnd?.({ ...state, memo: this.#moveMemo });
  }

  #bindHover(): void {
    this.#hoverAbort = new AbortController();
    const signal = this.#hoverAbort.signal;
    const handlePointer = (entering: boolean) => (raw: Event) => {
      const ev = raw as PointerEvent;
      const mouseOnly = this.#snapshot.config.hover?.mouseOnly !== false;
      const deviceKind = (ev.pointerType || 'mouse') as DeviceKind;
      if (mouseOnly && deviceKind === 'touch') return;
      if (entering && this.#hoverActive) return;
      if (!entering && !this.#hoverActive) return;

      this.#hoverActive = entering;
      if (entering) {
        this.#hoverStartTime = ev.timeStamp;
        this.#hoverMemo = undefined;
      }

      const state: HoverState = {
        active: entering,
        first: entering,
        last: !entering,
        canceled: false,
        cancel: this.#cancel,
        target: this.element,
        timeStamp: ev.timeStamp,
        elapsedTime: entering ? 0 : Math.max(0, ev.timeStamp - this.#hoverStartTime),
        args: this.args,
        memo: this.#hoverMemo,
        shiftKey: !!ev.shiftKey,
        altKey: !!ev.altKey,
        ctrlKey: !!ev.ctrlKey,
        metaKey: !!ev.metaKey,
        hovering: entering,
        xy: [ev.clientX, ev.clientY],
        deviceKind,
      };
      const ret = this.#snapshot.handlers.onHover?.(state);
      if (ret !== undefined) this.#hoverMemo = ret;
    };

    this.element.addEventListener('pointerenter', handlePointer(true), { passive: true, signal });
    this.element.addEventListener('pointerleave', handlePointer(false), { passive: true, signal });
  }

  #bindScroll(): void {
    this.#scrollAbort = new AbortController();
    const signal = this.#scrollAbort.signal;
    const endScroll = (timeStamp: number) => {
      if (!this.#scrollActive) return;
      this.#scrollActive = false;
      if (this.#scrollTimer !== undefined) {
        clearTimeout(this.#scrollTimer);
        this.#scrollTimer = undefined;
      }
      const [sx, sy] = this.#scrollLastPos;
      const mx = sx - this.#scrollStartPos[0];
      const my = sy - this.#scrollStartPos[1];
      const state: ScrollState = {
        active: false,
        first: false,
        last: true,
        canceled: false,
        cancel: this.#cancel,
        target: this.element,
        timeStamp,
        elapsedTime: Math.max(0, timeStamp - this.#scrollStartTime),
        args: this.args,
        memo: this.#scrollMemo,
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        xy: [sx, sy],
        delta: [0, 0],
        movement: [mx, my],
        offset: [sx, sy],
        direction: [0, 0],
        velocity: [0, 0],
        scrolling: false,
      };
      const ret = this.#snapshot.handlers.onScroll?.(state);
      if (ret !== undefined) this.#scrollMemo = ret;
      this.#snapshot.handlers.onScrollEnd?.({ ...state, memo: this.#scrollMemo });
    };

    this.element.addEventListener(
      'scroll',
      (ev) => {
        const sx = this.element.scrollLeft;
        const sy = this.element.scrollTop;
        const now = ev.timeStamp;
        const isFirst = !this.#scrollActive;

        if (isFirst) {
          this.#scrollActive = true;
          this.#scrollStartTime = now;
          this.#scrollStartPos = [sx, sy];
          this.#scrollLastPos = [sx, sy];
          this.#scrollLastTime = now;
          this.#scrollMemo = undefined;
        }

        const dx = isFirst ? 0 : sx - this.#scrollLastPos[0];
        const dy = isFirst ? 0 : sy - this.#scrollLastPos[1];
        const dt = isFirst ? 16 : Math.max(1, now - this.#scrollLastTime);
        const vx = isFirst ? 0 : (dx / dt) * 1000;
        const vy = isFirst ? 0 : (dy / dt) * 1000;
        this.#scrollLastPos = [sx, sy];
        this.#scrollLastTime = now;

        const state: ScrollState = {
          active: true,
          first: isFirst,
          last: false,
          canceled: false,
          cancel: this.#cancel,
          target: this.element,
          timeStamp: now,
          elapsedTime: Math.max(0, now - this.#scrollStartTime),
          args: this.args,
          memo: this.#scrollMemo,
          shiftKey: false,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          xy: [sx, sy],
          delta: [dx, dy],
          movement: [sx - this.#scrollStartPos[0], sy - this.#scrollStartPos[1]],
          offset: [sx, sy],
          direction: [sign(dx), sign(dy)],
          velocity: [vx, vy],
          scrolling: true,
        };

        if (isFirst) {
          const startRet = this.#snapshot.handlers.onScrollStart?.(state);
          if (startRet !== undefined) this.#scrollMemo = startRet;
        }
        const ret = this.#snapshot.handlers.onScroll?.({ ...state, memo: this.#scrollMemo });
        if (ret !== undefined) this.#scrollMemo = ret;

        if (this.#scrollTimer !== undefined) clearTimeout(this.#scrollTimer);
        const idleMs = this.#snapshot.config.scroll?.idleMs ?? DEFAULT_IDLE_MS;
        this.#scrollTimer = setTimeout(() => endScroll(now + idleMs), idleMs);
      },
      { passive: true, signal },
    );

    // Progressive enhancement: end immediately on native `scrollend` where supported (Chrome 114+, Firefox 109+, Safari 26+)
    if ('onscrollend' in this.element) {
      this.element.addEventListener('scrollend', (ev) => endScroll(ev.timeStamp), { passive: true, signal });
    }
  }
}

interface BindSlot {
  readonly ref: RefCallback<Element>;
  args: readonly unknown[];
  element: Element | null;
}

function resolveExternalTarget(target: SurfaceTarget<Element>): Element | null {
  if (!target) return null;
  if ('current' in target) return target.current;
  return target;
}

/**
 * Multi-gesture React hook matching `@use-gesture/react`'s `useGesture(handlers, config)` API,
 * powered by `@gestures/dom`'s `attachSurface()` and `@gestures/recognizers`.
 */
export function useGesture(handlers: UseGestureHandlers, config: UseGestureConfig = {}): ReactGestureBind {
  const snapshotRef = useRef<BindingSnapshot>({ handlers, config });
  snapshotRef.current = { handlers, config };

  const slotsRef = useRef<BindSlot[]>([]);
  const renderSlotIdxRef = useRef(0);
  renderSlotIdxRef.current = 0;

  // Key live bindings by DOM Element identity so keyed list reorders preserve offsets & active gestures
  const bindingsByElRef = useRef<Map<Element, ElementGestureBinding>>(new Map());
  const pendingDetachRef = useRef<Set<Element>>(new Set());
  const targetBindingRef = useRef<ElementGestureBinding | null>(null);

  const attachElement = useCallback((el: Element, args: readonly unknown[]) => {
    pendingDetachRef.current.delete(el);
    const snap = snapshotRef.current;
    const existing = bindingsByElRef.current.get(el);
    if (snap.config.enabled === false) {
      if (existing) {
        existing.dispose();
        bindingsByElRef.current.delete(el);
      }
      return;
    }
    if (existing) {
      existing.update(snap, args);
      return;
    }
    bindingsByElRef.current.set(el, new ElementGestureBinding(el, snap, args));
  }, []);

  const disposeRefBindings = useCallback(() => {
    for (const binding of bindingsByElRef.current.values()) {
      binding.dispose();
    }
    bindingsByElRef.current.clear();
    pendingDetachRef.current.clear();
  }, []);

  const disposeAll = useCallback(() => {
    disposeRefBindings();
    if (targetBindingRef.current) {
      targetBindingRef.current.dispose();
      targetBindingRef.current = null;
    }
  }, [disposeRefBindings]);

  // Sync updated handlers/config/args on every commit without detaching live listeners or losing offsets.
  useEffect(() => {
    const snap = snapshotRef.current;
    if (snap.config.target !== undefined) {
      // Entering target mode: dispose any ref-mode bindings so no stale listeners leak
      disposeRefBindings();
      const el = resolveExternalTarget(snap.config.target);
      if (!el || snap.config.enabled === false) {
        if (targetBindingRef.current) {
          targetBindingRef.current.dispose();
          targetBindingRef.current = null;
        }
      } else if (targetBindingRef.current && targetBindingRef.current.element === el) {
        targetBindingRef.current.update(snap, EMPTY_ARGS);
      } else {
        targetBindingRef.current?.dispose();
        targetBindingRef.current = new ElementGestureBinding(el, snap, EMPTY_ARGS);
      }
      return;
    }

    // Entering/staying in ref mode: dispose any external target binding
    if (targetBindingRef.current) {
      targetBindingRef.current.dispose();
      targetBindingRef.current = null;
    }

    // Dispose elements whose refs detached and did NOT re-attach to another slot during this commit
    for (const detachedEl of pendingDetachRef.current) {
      const binding = bindingsByElRef.current.get(detachedEl);
      if (binding) {
        binding.dispose();
        bindingsByElRef.current.delete(detachedEl);
      }
    }
    pendingDetachRef.current.clear();

    for (const slot of slotsRef.current) {
      if (slot.element) attachElement(slot.element, slot.args);
    }
  });

  // Dispose all active surface bindings on unmount (StrictMode safe).
  useEffect(() => () => disposeAll(), [disposeAll]);

  const bind = useCallback<ReactGestureBind>(
    (...args: readonly unknown[]): ReactBindProps => {
      const idx = renderSlotIdxRef.current++;
      let slot = slotsRef.current[idx];
      if (!slot) {
        const created: BindSlot = {
          args,
          element: null,
          ref: (node: Element | null): void => {
            const prevEl = created.element;
            created.element = node;
            if (prevEl && prevEl !== node) {
              pendingDetachRef.current.add(prevEl);
            }
            if (node && snapshotRef.current.config.target === undefined) {
              attachElement(node, created.args);
            }
          },
        };
        slotsRef.current[idx] = created;
        slot = created;
      } else {
        slot.args = args;
        if (slot.element) {
          const existing = bindingsByElRef.current.get(slot.element);
          if (existing) existing.args = args;
        }
      }
      return { ref: slot.ref };
    },
    [attachElement],
  );

  return bind;
}

function splitBaseConfig<T extends BaseHookConfig>(config: T): {
  readonly base: BaseHookConfig;
  readonly rest: Omit<T, keyof BaseHookConfig>;
} {
  const { target, enabled, touchActionMode, projector, sensorOptions, pluginOptions, ...rest } = config;
  const base: BaseHookConfig = {
    ...(target !== undefined ? { target } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(touchActionMode !== undefined ? { touchActionMode } : {}),
    ...(projector !== undefined ? { projector } : {}),
    ...(sensorOptions !== undefined ? { sensorOptions } : {}),
    ...(pluginOptions !== undefined ? { pluginOptions } : {}),
  };
  return { base, rest };
}

/** Drag gesture hook matching `@use-gesture/react`'s `useDrag()`, backed by `@gestures/recognizers`' `pan()`. */
export function useDrag(handler: GestureHandler<DragState>, config: DragConfig = {}): ReactGestureBind {
  const { base, rest } = splitBaseConfig(config);
  return useGesture({ onDrag: handler }, { ...base, drag: rest });
}

/** Pinch gesture hook matching `@use-gesture/react`'s `usePinch()`, backed by `@gestures/recognizers`' `pinch()`. */
export function usePinch(handler: GestureHandler<PinchState>, config: PinchConfig = {}): ReactGestureBind {
  const { base, rest } = splitBaseConfig(config);
  return useGesture({ onPinch: handler }, { ...base, pinch: rest });
}

/** Wheel/trackpad scroll hook matching `@use-gesture/react`'s `useWheel()`, backed by `@gestures/dom`'s `trackpadSensor()`. */
export function useWheel(handler: GestureHandler<WheelState>, config: WheelConfig = {}): ReactGestureBind {
  const { base, rest } = splitBaseConfig(config);
  return useGesture({ onWheel: handler }, { ...base, wheel: rest });
}

/** Pointer move hook matching `@use-gesture/react`'s `useMove()`, backed by `@gestures/dom`'s `hoverSensor()`. */
export function useMove(handler: GestureHandler<MoveState>, config: MoveConfig = {}): ReactGestureBind {
  const { base, rest } = splitBaseConfig(config);
  return useGesture({ onMove: handler }, { ...base, move: rest });
}

/** Hover enter/leave hook matching `@use-gesture/react`'s `useHover()`. */
export function useHover(handler: GestureHandler<HoverState>, config: HoverConfig = {}): ReactGestureBind {
  const { base, rest } = splitBaseConfig(config);
  return useGesture({ onHover: handler }, { ...base, hover: rest });
}

/** Native scroll hook matching `@use-gesture/react`'s `useScroll()` with progressive `scrollend` support. */
export function useScroll(handler: GestureHandler<ScrollState>, config: ScrollConfig = {}): ReactGestureBind {
  const { base, rest } = splitBaseConfig(config);
  return useGesture({ onScroll: handler }, { ...base, scroll: rest });
}
