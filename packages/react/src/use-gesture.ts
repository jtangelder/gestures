import { useCallback, useEffect, useRef, type RefCallback } from 'react';
import {
  asRecognizerId,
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
      cfg = next as typeof opts;
    },
    handlers: {
      onStart: (p) => cfg.onStart?.(p),
      onChange: (p) => cfg.onChange?.(p),
      onEnd: (p) => cfg.onEnd?.(p),
    },
  };
}

/** Lightweight recognizer consuming DirectContactFrames with `phase: 'hover'` from hoverSensor(). */
function createMoveRecognizer(opts: {
  readonly idleMs?: number;
  readonly onStart?: (p: MoveRecognizerPayload) => void;
  readonly onChange?: (p: MoveRecognizerPayload) => void;
  readonly onEnd?: (p: MoveRecognizerPayload) => void;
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
      cfg = next as typeof opts;
    },
    handlers: {
      onStart: (p) => cfg.onStart?.(p),
      onChange: (p) => cfg.onChange?.(p),
      onEnd: (p) => cfg.onEnd?.(p),
    },
  };
}

interface BindingSnapshot {
  readonly handlers: UseGestureHandlers;
  readonly config: UseGestureConfig;
}

/** Per-element live gesture binding encapsulating attachSurface() + hover/scroll listeners and offset/memo state. */
class ElementGestureBinding {
  readonly element: Element;
  args: readonly unknown[];
  #snapshot: BindingSnapshot;
  #handle: GestureHandle | null = null;
  #abort: AbortController;

  // Persistent per-gesture accumulators preserved across gesture sessions and React re-renders
  #dragOffset: Vector2 = [0, 0];
  #dragBase: Vector2 = [0, 0];
  #dragInitial: Vector2 = [0, 0];
  #dragStartTime = 0;
  #dragMemo: unknown = undefined;
  #dragLastPayload: PanPayload | null = null;

  #pinchOffset: Vector2 = [1, 0];
  #pinchBaseScale = 1;
  #pinchStartTime = 0;
  #pinchMemo: unknown = undefined;
  #pinchLastPayload: PinchPayload | null = null;

  #wheelOffset: Vector2 = [0, 0];
  #wheelBase: Vector2 = [0, 0];
  #wheelStartTime = 0;
  #wheelMemo: unknown = undefined;

  #moveOffset: Vector2 = [0, 0];
  #moveBase: Vector2 = [0, 0];
  #moveStartTime = 0;
  #moveMemo: unknown = undefined;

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
    this.args = args;
    this.#abort = new AbortController();

    this.#attachDom();
  }

  update(snapshot: BindingSnapshot, args: readonly unknown[]): void {
    this.#snapshot = snapshot;
    this.args = args;
    if (this.#handle && !this.#handle.isDisposed) {
      const gestures = this.#buildGestures();
      this.#handle.update({
        gestures,
        ...(snapshot.config.touchActionMode !== undefined
          ? { touchActionMode: snapshot.config.touchActionMode }
          : {}),
        projector: snapshot.config.projector,
      });
    }
  }

  dispose(): void {
    if (this.#scrollTimer !== undefined) {
      clearTimeout(this.#scrollTimer);
      this.#scrollTimer = undefined;
    }
    this.#abort.abort();
    if (this.#handle) {
      this.#handle.dispose();
      this.#handle = null;
    }
  }

  #cancel = (): void => {
    this.#handle?.trigger({ action: 'cancel' });
  };

  #attachDom(): void {
    const gestures = this.#buildGestures();
    const { config, handlers } = this.#snapshot;
    const hasMove = !!(handlers.onMove || handlers.onMoveStart || handlers.onMoveEnd);

    const firstNode = gestures[0];
    if (firstNode) {
      const sensorOptions: StandardSensorsOptions = {
        ...config.sensorOptions,
        ...(hasMove ? { hover: config.sensorOptions?.hover ?? true } : {}),
      };
      const secondNode = gestures[1];
      const gestureTree = secondNode ? simultaneous(firstNode, secondNode, ...gestures.slice(2)) : firstNode;
      this.#handle = attachSurface(this.element, {
        gestures: gestureTree,
        sensorOptions,
        ...(config.pluginOptions !== undefined ? { pluginOptions: config.pluginOptions } : {}),
        ...(config.projector !== undefined ? { projector: config.projector } : {}),
        ...(config.touchActionMode !== undefined ? { touchActionMode: config.touchActionMode } : {}),
      });
    }

    if (handlers.onHover) {
      this.#bindHover();
    }
    if (handlers.onScroll || handlers.onScrollStart || handlers.onScrollEnd) {
      this.#bindScroll();
    }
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
    }

    // GestureSession dispatches onStart followed by onChange on 'began'; avoid emitting duplicate first=true to onDrag.
    if (phase === 'change' && this.#dragLastPayload === null && this.#dragStartTime === p.timeStamp) {
      // Fall through only for the initial onChange right after onStart: emit with first=true
    }

    const rawOffsetX = this.#dragBase[0] + p.totalX;
    const rawOffsetY = this.#dragBase[1] + p.totalY;
    const offset = clampVector(rawOffsetX, rawOffsetY, dragCfg?.bounds);
    this.#dragOffset = offset;

    const first = isStart || (phase === 'change' && this.#dragLastPayload === null);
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

    if (isStart) {
      this.#dragLastPayload = null;
      const ret = this.#snapshot.handlers.onDragStart?.(state);
      if (ret !== undefined) this.#dragMemo = ret;
      return;
    }

    this.#dragLastPayload = p;
    const ret = this.#snapshot.handlers.onDrag?.(state);
    if (ret !== undefined) this.#dragMemo = ret;
    if (isEnd) {
      this.#snapshot.handlers.onDragEnd?.({ ...state, memo: this.#dragMemo });
      this.#dragLastPayload = null;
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
      this.#pinchLastPayload = null;
    }

    const nextScale = clamp(this.#pinchBaseScale * p.scale, pinchCfg?.scaleBounds?.min, pinchCfg?.scaleBounds?.max);
    const offset: Vector2 = [nextScale, 0];
    this.#pinchOffset = offset;

    const first = isStart || (phase === 'change' && this.#pinchLastPayload === null);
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

    if (isStart) {
      const ret = this.#snapshot.handlers.onPinchStart?.(state);
      if (ret !== undefined) this.#pinchMemo = ret;
      return;
    }

    this.#pinchLastPayload = p;
    const ret = this.#snapshot.handlers.onPinch?.(state);
    if (ret !== undefined) this.#pinchMemo = ret;
    if (isEnd) {
      this.#snapshot.handlers.onPinchEnd?.({ ...state, memo: this.#pinchMemo });
      this.#pinchLastPayload = null;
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
    }

    const offset = clampVector(this.#wheelBase[0] + p.totalX, this.#wheelBase[1] + p.totalY, wheelCfg?.bounds);
    this.#wheelOffset = offset;
    const first = isStart || (phase === 'change' && this.#wheelStartTime === p.timeStamp && p.totalX === p.deltaX && p.totalY === p.deltaY);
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

    if (isStart) {
      const ret = this.#snapshot.handlers.onWheelStart?.(state);
      if (ret !== undefined) this.#wheelMemo = ret;
      return;
    }

    const ret = this.#snapshot.handlers.onWheel?.(state);
    if (ret !== undefined) this.#wheelMemo = ret;
    if (isEnd) {
      this.#snapshot.handlers.onWheelEnd?.({ ...state, memo: this.#wheelMemo });
    }
  }

  #emitMove(p: MoveRecognizerPayload, phase: 'start' | 'change' | 'end'): void {
    const moveCfg = this.#snapshot.config.move;
    const isStart = phase === 'start';
    const isEnd = phase === 'end';

    if (isStart) {
      this.#moveBase = resolveFrom(moveCfg?.from, this.#moveOffset);
      this.#moveStartTime = p.timeStamp;
      this.#moveMemo = undefined;
    }

    const offset = clampVector(this.#moveBase[0] + p.totalX, this.#moveBase[1] + p.totalY, moveCfg?.bounds);
    this.#moveOffset = offset;
    const first = isStart || (phase === 'change' && this.#moveStartTime === p.timeStamp && p.totalX === 0 && p.totalY === 0);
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

    if (isStart) {
      const ret = this.#snapshot.handlers.onMoveStart?.(state);
      if (ret !== undefined) this.#moveMemo = ret;
      return;
    }

    const ret = this.#snapshot.handlers.onMove?.(state);
    if (ret !== undefined) this.#moveMemo = ret;
    if (isEnd) {
      this.#snapshot.handlers.onMoveEnd?.({ ...state, memo: this.#moveMemo });
    }
  }

  #bindHover(): void {
    const signal = this.#abort.signal;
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
    const signal = this.#abort.signal;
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
  binding: ElementGestureBinding | null;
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

  const targetBindingRef = useRef<ElementGestureBinding | null>(null);

  const syncSlot = useCallback((slot: BindSlot, el: Element | null) => {
    slot.element = el;
    const snap = snapshotRef.current;
    if (!el || snap.config.enabled === false) {
      if (slot.binding) {
        slot.binding.dispose();
        slot.binding = null;
      }
      return;
    }
    if (slot.binding && slot.binding.element === el) {
      slot.binding.update(snap, slot.args);
      return;
    }
    if (slot.binding) slot.binding.dispose();
    slot.binding = new ElementGestureBinding(el, snap, slot.args);
  }, []);

  const disposeAll = useCallback(() => {
    for (const slot of slotsRef.current) {
      if (slot.binding) {
        slot.binding.dispose();
        slot.binding = null;
      }
    }
    if (targetBindingRef.current) {
      targetBindingRef.current.dispose();
      targetBindingRef.current = null;
    }
  }, []);

  // Sync updated handlers/config/args on every commit without detaching live listeners or losing offsets.
  useEffect(() => {
    const snap = snapshotRef.current;
    if (snap.config.target !== undefined) {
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

    for (const slot of slotsRef.current) {
      if (slot.element) syncSlot(slot, slot.element);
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
          binding: null,
          ref: (node: Element | null): void => {
            if (snapshotRef.current.config.target === undefined) {
              syncSlot(created, node);
            }
          },
        };
        slotsRef.current[idx] = created;
        slot = created;
      } else {
        slot.args = args;
        if (slot.binding) slot.binding.args = args;
      }
      return { ref: slot.ref };
    },
    [syncSlot],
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
