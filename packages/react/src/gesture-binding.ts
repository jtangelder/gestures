import type { DeviceKind, GestureNode, ModifierMask } from '@gestures/core';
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
  surfaceConfigEqual,
  surfaceHandlerMask,
  type BindingSnapshot,
} from './config-equal.js';
import {
  clamp,
  clampVector,
  decodeModifiers,
  resolveFrom,
  sign,
  type CommonGestureState,
  type DragState,
  type GestureHandler,
  type HoverState,
  type MoveState,
  type PinchState,
  type ScrollState,
  type UseGestureConfig,
  type Vector2,
  type WheelState,
} from './gesture-state.js';
import {
  createMoveRecognizer,
  createWheelRecognizer,
  DEFAULT_IDLE_MS,
  type MoveRecognizerPayload,
  type WheelRecognizerPayload,
} from './react-recognizers.js';

type StreamPhase = 'start' | 'change' | 'end';

interface StreamTracker<TPayload> {
  offset: Vector2;
  base: Vector2;
  initial: Vector2;
  startTime: number;
  memo: unknown;
  firstPending: boolean;
  lastPayload: TPayload | null;
}

interface StreamHandlers<TState extends CommonGestureState> {
  readonly onStart?: GestureHandler<TState> | undefined;
  readonly onChange?: GestureHandler<TState> | undefined;
  readonly onEnd?: GestureHandler<TState> | undefined;
}

interface HoverTracker {
  abort: AbortController | null;
  active: boolean;
  startTime: number;
  memo: unknown;
}

interface ScrollTracker {
  abort: AbortController | null;
  active: boolean;
  startTime: number;
  startPos: Vector2;
  lastPos: Vector2;
  lastTime: number;
  memo: unknown;
  timer: ReturnType<typeof setTimeout> | undefined;
}

function createTracker<TPayload>(initialOffset: Vector2 = [0, 0]): StreamTracker<TPayload> {
  return {
    offset: initialOffset,
    base: [...initialOffset],
    initial: [0, 0],
    startTime: 0,
    memo: undefined,
    firstPending: false,
    lastPayload: null,
  };
}

/** Per-element live gesture binding encapsulating attachSurface() + hover/scroll listeners and offset/memo state. */
export class ElementGestureBinding {
  readonly element: Element;
  args: readonly unknown[];
  #snapshot: BindingSnapshot;
  #handle: GestureHandle | null = null;
  #hasHoverSensor = false;
  #lastWheelIdleMs: number | undefined = undefined;
  #lastSurfaceMask = 0;
  #lastSurfaceConfig: UseGestureConfig;

  // Persistent per-gesture accumulators preserved across gesture sessions and React re-renders
  readonly #drag = createTracker<PanPayload>([0, 0]);
  readonly #pinch = createTracker<PinchPayload>([1, 0]);
  readonly #wheel = createTracker<WheelRecognizerPayload>([0, 0]);
  readonly #move = createTracker<MoveRecognizerPayload>([0, 0]);
  readonly #hover: HoverTracker = { abort: null, active: false, startTime: 0, memo: undefined };
  readonly #scroll: ScrollTracker = {
    abort: null,
    active: false,
    startTime: 0,
    startPos: [0, 0],
    lastPos: [0, 0],
    lastTime: 0,
    memo: undefined,
    timer: undefined,
  };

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
    this.#lastWheelIdleMs = undefined;
    this.#lastSurfaceMask = 0;
  }

  #cancel = (): void => {
    this.#handle?.trigger({ action: 'cancel' });
  };

  #commonState(
    timeStamp: number,
    startTime: number,
    modifiers: ModifierMask,
    memo: unknown,
    flags: { readonly active: boolean; readonly first: boolean; readonly last: boolean; readonly canceled: boolean },
  ): CommonGestureState {
    return {
      ...flags,
      cancel: this.#cancel,
      target: this.element,
      timeStamp,
      elapsedTime: Math.max(0, timeStamp - startTime),
      args: this.args,
      memo,
      ...decodeModifiers(modifiers),
    };
  }

  #dispatchStream<TPayload, TState extends CommonGestureState>(
    tracker: StreamTracker<TPayload>,
    payload: TPayload,
    phase: StreamPhase,
    state: TState,
    handlers: StreamHandlers<TState>,
  ): void {
    // Store start payload immediately so cancel() called inside on*Start still emits canceled state
    tracker.lastPayload = payload;
    if (phase === 'start') {
      const ret = handlers.onStart?.(state);
      if (ret !== undefined) tracker.memo = ret;
      return;
    }

    tracker.firstPending = false;
    const ret = handlers.onChange?.(state);
    if (ret !== undefined) tracker.memo = ret;
    if (phase === 'end') {
      handlers.onEnd?.({ ...state, memo: tracker.memo });
      tracker.lastPayload = null;
      tracker.firstPending = false;
    }
  }

  #dispatchCancel<TPayload, TState extends CommonGestureState>(
    tracker: StreamTracker<TPayload>,
    state: TState,
    handlers: StreamHandlers<TState>,
  ): void {
    tracker.lastPayload = null;
    tracker.firstPending = false;
    const ret = handlers.onChange?.(state);
    if (ret !== undefined) tracker.memo = ret;
    handlers.onEnd?.({ ...state, memo: tracker.memo });
  }

  #buildGestureTree(): GestureNode | undefined {
    const gestures = [...this.#buildTrackedGestures(), ...this.#buildPassthroughGestures()];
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
    const userTrackpad = config.sensorOptions?.trackpad;
    const effectiveWheelIdleMs =
      userTrackpad !== false && !(typeof userTrackpad === 'object' && userTrackpad.idleTimeoutMs !== undefined)
        ? config.wheel?.idleMs
        : undefined;
    const wheelIdleChanged = this.#handle !== null && effectiveWheelIdleMs !== this.#lastWheelIdleMs;

    if (nextMask === 0) {
      if (this.#handle) {
        this.#handle.dispose();
        this.#handle = null;
        this.#hasHoverSensor = false;
        this.#lastWheelIdleMs = undefined;
      }
      this.#lastSurfaceMask = 0;
      this.#lastSurfaceConfig = config;
    } else if (
      !this.#handle ||
      this.#handle.isDisposed ||
      (needsHoverSensor && !this.#hasHoverSensor) ||
      wheelIdleChanged
    ) {
      if (this.#handle) {
        this.#handle.dispose();
        this.#handle = null;
      }
      const gestureTree = this.#buildGestureTree();
      if (gestureTree) {
        const mergedTrackpad =
          effectiveWheelIdleMs !== undefined
            ? { idleTimeoutMs: effectiveWheelIdleMs, ...(typeof userTrackpad === 'object' ? userTrackpad : {}) }
            : userTrackpad;
        const sensorOptions: StandardSensorsOptions = {
          ...config.sensorOptions,
          ...(mergedTrackpad !== undefined ? { trackpad: mergedTrackpad } : {}),
          ...(hasMove ? { hover: config.sensorOptions?.hover ?? true } : {}),
        };
        this.#hasHoverSensor = Boolean(sensorOptions.hover);
        this.#lastWheelIdleMs = effectiveWheelIdleMs;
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
        const pluginTouchMode =
          typeof config.pluginOptions?.surfacePolicy === 'object' ? config.pluginOptions.surfacePolicy.touchActionMode : undefined;
        this.#handle.update({
          gestures: gestureTree,
          touchActionMode: pluginTouchMode ?? config.touchActionMode ?? 'auto',
          projector: config.projector,
        });
      }
      this.#lastSurfaceMask = nextMask;
      this.#lastSurfaceConfig = config;
    }

    const wantsHover = Boolean(handlers.onHover);
    if (wantsHover && !this.#hover.abort) this.#bindHover();
    else if (!wantsHover && this.#hover.abort) this.#unbindHover();

    const wantsScroll = Boolean(handlers.onScroll || handlers.onScrollStart || handlers.onScrollEnd);
    if (wantsScroll && !this.#scroll.abort) this.#bindScroll();
    else if (!wantsScroll && this.#scroll.abort) this.#unbindScroll();
  }

  #unbindHover(): void {
    if (this.#hover.abort) {
      this.#hover.abort.abort();
      this.#hover.abort = null;
    }
    this.#hover.active = false;
  }

  #unbindScroll(): void {
    if (this.#scroll.timer !== undefined) {
      clearTimeout(this.#scroll.timer);
      this.#scroll.timer = undefined;
    }
    if (this.#scroll.abort) {
      this.#scroll.abort.abort();
      this.#scroll.abort = null;
    }
    this.#scroll.active = false;
  }

  #buildTrackedGestures(): GestureNode[] {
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
        acceptWheel: dragCfg.acceptWheel ?? false,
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

    return nodes;
  }

  #buildPassthroughGestures(): GestureNode[] {
    const { handlers, config } = this.#snapshot;
    const nodes: GestureNode[] = [];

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

  #emitDrag(p: PanPayload, phase: StreamPhase): void {
    const dragCfg = this.#snapshot.config.drag;
    const h = this.#snapshot.handlers;
    if (p.modality === 'semantic' && this.#drag.lastPayload === null) {
      const base = resolveFrom(dragCfg?.from, this.#drag.offset);
      const offset = clampVector(base[0] + p.deltaX, base[1] + p.deltaY, dragCfg?.bounds);
      this.#drag.base = offset;
      this.#drag.offset = offset;
      this.#drag.initial = [p.x, p.y];
      this.#drag.startTime = p.timeStamp;
      this.#drag.memo = undefined;
      this.#drag.firstPending = false;
      this.#drag.lastPayload = null;
      const state: DragState = {
        ...this.#commonState(p.timeStamp, p.timeStamp, p.modifiers, undefined, {
          active: false,
          first: true,
          last: true,
          canceled: false,
        }),
        xy: [p.x, p.y],
        initial: [p.x, p.y],
        delta: [p.deltaX, p.deltaY],
        movement: [p.deltaX, p.deltaY],
        offset,
        velocity: [0, 0],
        direction: [sign(p.deltaX), sign(p.deltaY)],
        distance: [Math.abs(p.deltaX), Math.abs(p.deltaY)],
        down: false,
        pointers: p.pointers,
        payload: p,
      };
      h.onDrag?.(state);
      return;
    }

    const isStart = phase === 'start';
    const isEnd = phase === 'end';

    if (isStart) {
      this.#drag.base = resolveFrom(dragCfg?.from, this.#drag.offset);
      this.#drag.initial = [p.x - p.totalX, p.y - p.totalY];
      this.#drag.startTime = p.timeStamp;
      this.#drag.memo = undefined;
      this.#drag.firstPending = true;
    }

    const offset = clampVector(this.#drag.base[0] + p.totalX, this.#drag.base[1] + p.totalY, dragCfg?.bounds);
    this.#drag.offset = offset;

    const active = !isEnd;
    const state: DragState = {
      ...this.#commonState(p.timeStamp, this.#drag.startTime, p.modifiers, this.#drag.memo, {
        active,
        first: isStart || this.#drag.firstPending,
        last: isEnd,
        canceled: false,
      }),
      xy: [p.x, p.y],
      initial: this.#drag.initial,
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

    this.#dispatchStream(this.#drag, p, phase, state, {
      onStart: h.onDragStart,
      onChange: h.onDrag,
      onEnd: h.onDragEnd,
    });
  }

  #emitDragCancel(): void {
    const p = this.#drag.lastPayload;
    if (!p) return;
    const state: DragState = {
      ...this.#commonState(p.timeStamp, this.#drag.startTime, p.modifiers, this.#drag.memo, {
        active: false,
        first: false,
        last: true,
        canceled: true,
      }),
      xy: [p.x, p.y],
      initial: this.#drag.initial,
      delta: [0, 0],
      movement: [p.totalX, p.totalY],
      offset: this.#drag.offset,
      velocity: [0, 0],
      direction: [0, 0],
      distance: [Math.abs(p.totalX), Math.abs(p.totalY)],
      down: false,
      pointers: 0,
      payload: p,
    };
    const h = this.#snapshot.handlers;
    this.#dispatchCancel(this.#drag, state, { onChange: h.onDrag, onEnd: h.onDragEnd });
  }

  #emitPinch(p: PinchPayload, phase: StreamPhase): void {
    const pinchCfg = this.#snapshot.config.pinch;
    const h = this.#snapshot.handlers;
    if (p.modality === 'semantic' && this.#pinch.lastPayload === null) {
      const base = resolveFrom(pinchCfg?.from, this.#pinch.offset);
      const nextScale = clamp(base[0] * p.deltaScale, pinchCfg?.scaleBounds?.min, pinchCfg?.scaleBounds?.max);
      const offset: Vector2 = [nextScale, 0];
      this.#pinch.base = offset;
      this.#pinch.offset = offset;
      this.#pinch.startTime = p.timeStamp;
      this.#pinch.memo = undefined;
      this.#pinch.firstPending = false;
      this.#pinch.lastPayload = null;
      const state: PinchState = {
        ...this.#commonState(p.timeStamp, p.timeStamp, p.modifiers, undefined, {
          active: false,
          first: true,
          last: true,
          canceled: false,
        }),
        scale: p.scale,
        deltaScale: p.deltaScale,
        span: p.span,
        origin: [p.focalX, p.focalY],
        da: [p.span, 0],
        delta: [p.deltaScale, 0],
        movement: [p.deltaScale, 0],
        offset,
        pinching: false,
        pointers: p.pointers,
        payload: p,
      };
      h.onPinch?.(state);
      return;
    }

    const isStart = phase === 'start';
    const isEnd = phase === 'end';

    if (isStart) {
      this.#pinch.base = resolveFrom(pinchCfg?.from, this.#pinch.offset);
      this.#pinch.startTime = p.timeStamp;
      this.#pinch.memo = undefined;
      this.#pinch.firstPending = true;
    }

    const nextScale = clamp(this.#pinch.base[0] * p.scale, pinchCfg?.scaleBounds?.min, pinchCfg?.scaleBounds?.max);
    const offset: Vector2 = [nextScale, 0];
    this.#pinch.offset = offset;

    const active = !isEnd;
    const state: PinchState = {
      ...this.#commonState(p.timeStamp, this.#pinch.startTime, p.modifiers, this.#pinch.memo, {
        active,
        first: isStart || this.#pinch.firstPending,
        last: isEnd,
        canceled: false,
      }),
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

    this.#dispatchStream(this.#pinch, p, phase, state, {
      onStart: h.onPinchStart,
      onChange: h.onPinch,
      onEnd: h.onPinchEnd,
    });
  }

  #emitPinchCancel(): void {
    const p = this.#pinch.lastPayload;
    if (!p) return;
    const state: PinchState = {
      ...this.#commonState(p.timeStamp, this.#pinch.startTime, p.modifiers, this.#pinch.memo, {
        active: false,
        first: false,
        last: true,
        canceled: true,
      }),
      scale: p.scale,
      deltaScale: 1,
      span: p.span,
      origin: [p.focalX, p.focalY],
      da: [p.span, 0],
      delta: [1, 0],
      movement: [p.scale, 0],
      offset: this.#pinch.offset,
      pinching: false,
      pointers: 0,
      payload: p,
    };
    const h = this.#snapshot.handlers;
    this.#dispatchCancel(this.#pinch, state, { onChange: h.onPinch, onEnd: h.onPinchEnd });
  }

  #emitWheel(p: WheelRecognizerPayload, phase: StreamPhase): void {
    const wheelCfg = this.#snapshot.config.wheel;
    const isStart = phase === 'start';
    const isEnd = phase === 'end';

    if (isStart) {
      this.#wheel.base = resolveFrom(wheelCfg?.from, this.#wheel.offset);
      this.#wheel.startTime = p.timeStamp;
      this.#wheel.memo = undefined;
      this.#wheel.firstPending = true;
    }

    const offset = clampVector(this.#wheel.base[0] + p.totalX, this.#wheel.base[1] + p.totalY, wheelCfg?.bounds);
    this.#wheel.offset = offset;

    const active = !isEnd;
    const state: WheelState = {
      ...this.#commonState(p.timeStamp, this.#wheel.startTime, p.modifiers, this.#wheel.memo, {
        active,
        first: isStart || this.#wheel.firstPending,
        last: isEnd,
        canceled: false,
      }),
      delta: [p.deltaX, p.deltaY],
      movement: [p.totalX, p.totalY],
      offset,
      direction: [sign(p.deltaX), sign(p.deltaY)],
      velocity: [p.vx, p.vy],
      wheeling: active,
      momentum: p.momentum,
    };

    const h = this.#snapshot.handlers;
    this.#dispatchStream(this.#wheel, p, phase, state, {
      onStart: h.onWheelStart,
      onChange: h.onWheel,
      onEnd: h.onWheelEnd,
    });
  }

  #emitWheelCancel(): void {
    const p = this.#wheel.lastPayload;
    if (!p) return;
    const state: WheelState = {
      ...this.#commonState(p.timeStamp, this.#wheel.startTime, p.modifiers, this.#wheel.memo, {
        active: false,
        first: false,
        last: true,
        canceled: true,
      }),
      delta: [0, 0],
      movement: [p.totalX, p.totalY],
      offset: this.#wheel.offset,
      direction: [0, 0],
      velocity: [0, 0],
      wheeling: false,
      momentum: p.momentum,
    };
    const h = this.#snapshot.handlers;
    this.#dispatchCancel(this.#wheel, state, { onChange: h.onWheel, onEnd: h.onWheelEnd });
  }

  #emitMove(p: MoveRecognizerPayload, phase: StreamPhase): void {
    const moveCfg = this.#snapshot.config.move;
    const isStart = phase === 'start';
    const isEnd = phase === 'end';

    if (isStart) {
      this.#move.base = resolveFrom(moveCfg?.from, this.#move.offset);
      this.#move.startTime = p.timeStamp;
      this.#move.memo = undefined;
      this.#move.firstPending = true;
    }

    const offset = clampVector(this.#move.base[0] + p.totalX, this.#move.base[1] + p.totalY, moveCfg?.bounds);
    this.#move.offset = offset;

    const active = !isEnd;
    const state: MoveState = {
      ...this.#commonState(p.timeStamp, this.#move.startTime, p.modifiers, this.#move.memo, {
        active,
        first: isStart || this.#move.firstPending,
        last: isEnd,
        canceled: false,
      }),
      xy: [p.x, p.y],
      delta: [p.deltaX, p.deltaY],
      movement: [p.totalX, p.totalY],
      offset,
      direction: [sign(p.deltaX), sign(p.deltaY)],
      velocity: [p.vx, p.vy],
      moving: active,
      deviceKind: p.deviceKind,
    };

    const h = this.#snapshot.handlers;
    this.#dispatchStream(this.#move, p, phase, state, {
      onStart: h.onMoveStart,
      onChange: h.onMove,
      onEnd: h.onMoveEnd,
    });
  }

  #emitMoveCancel(): void {
    const p = this.#move.lastPayload;
    if (!p) return;
    const state: MoveState = {
      ...this.#commonState(p.timeStamp, this.#move.startTime, p.modifiers, this.#move.memo, {
        active: false,
        first: false,
        last: true,
        canceled: true,
      }),
      xy: [p.x, p.y],
      delta: [0, 0],
      movement: [p.totalX, p.totalY],
      offset: this.#move.offset,
      direction: [0, 0],
      velocity: [0, 0],
      moving: false,
      deviceKind: p.deviceKind,
    };
    const h = this.#snapshot.handlers;
    this.#dispatchCancel(this.#move, state, { onChange: h.onMove, onEnd: h.onMoveEnd });
  }

  #bindHover(): void {
    this.#hover.abort = new AbortController();
    const signal = this.#hover.abort.signal;
    const handlePointer = (entering: boolean) => (raw: Event) => {
      const ev = raw as PointerEvent;
      const mouseOnly = this.#snapshot.config.hover?.mouseOnly !== false;
      const deviceKind = (ev.pointerType || 'mouse') as DeviceKind;
      if (mouseOnly && deviceKind === 'touch') return;
      if (entering === this.#hover.active) return;

      this.#hover.active = entering;
      if (entering) {
        this.#hover.startTime = ev.timeStamp;
        this.#hover.memo = undefined;
      }

      const state: HoverState = {
        active: entering,
        first: entering,
        last: !entering,
        canceled: false,
        cancel: this.#cancel,
        target: this.element,
        timeStamp: ev.timeStamp,
        elapsedTime: entering ? 0 : Math.max(0, ev.timeStamp - this.#hover.startTime),
        args: this.args,
        memo: this.#hover.memo,
        shiftKey: !!ev.shiftKey,
        altKey: !!ev.altKey,
        ctrlKey: !!ev.ctrlKey,
        metaKey: !!ev.metaKey,
        hovering: entering,
        xy: [ev.clientX, ev.clientY],
        deviceKind,
      };
      const ret = this.#snapshot.handlers.onHover?.(state);
      if (ret !== undefined) this.#hover.memo = ret;
    };

    this.element.addEventListener('pointerenter', handlePointer(true), { passive: true, signal });
    this.element.addEventListener('pointerleave', handlePointer(false), { passive: true, signal });
  }

  #bindScroll(): void {
    this.#scroll.abort = new AbortController();
    const signal = this.#scroll.abort.signal;
    const endScroll = (timeStamp: number) => {
      if (!this.#scroll.active) return;
      this.#scroll.active = false;
      if (this.#scroll.timer !== undefined) {
        clearTimeout(this.#scroll.timer);
        this.#scroll.timer = undefined;
      }
      const [sx, sy] = this.#scroll.lastPos;
      const state: ScrollState = {
        ...this.#commonState(timeStamp, this.#scroll.startTime, 0, this.#scroll.memo, {
          active: false,
          first: false,
          last: true,
          canceled: false,
        }),
        xy: [sx, sy],
        delta: [0, 0],
        movement: [sx - this.#scroll.startPos[0], sy - this.#scroll.startPos[1]],
        offset: [sx, sy],
        direction: [0, 0],
        velocity: [0, 0],
        scrolling: false,
      };
      const ret = this.#snapshot.handlers.onScroll?.(state);
      if (ret !== undefined) this.#scroll.memo = ret;
      this.#snapshot.handlers.onScrollEnd?.({ ...state, memo: this.#scroll.memo });
    };

    this.element.addEventListener(
      'scroll',
      (ev) => {
        const sx = this.element.scrollLeft;
        const sy = this.element.scrollTop;
        const now = ev.timeStamp;
        const isFirst = !this.#scroll.active;

        if (isFirst) {
          this.#scroll.active = true;
          this.#scroll.startTime = now;
          this.#scroll.startPos = [sx, sy];
          this.#scroll.lastPos = [sx, sy];
          this.#scroll.lastTime = now;
          this.#scroll.memo = undefined;
        }

        const dx = isFirst ? 0 : sx - this.#scroll.lastPos[0];
        const dy = isFirst ? 0 : sy - this.#scroll.lastPos[1];
        const dt = isFirst ? 16 : Math.max(1, now - this.#scroll.lastTime);
        const vx = isFirst ? 0 : (dx / dt) * 1000;
        const vy = isFirst ? 0 : (dy / dt) * 1000;
        this.#scroll.lastPos = [sx, sy];
        this.#scroll.lastTime = now;

        const state: ScrollState = {
          ...this.#commonState(now, this.#scroll.startTime, 0, this.#scroll.memo, {
            active: true,
            first: isFirst,
            last: false,
            canceled: false,
          }),
          xy: [sx, sy],
          delta: [dx, dy],
          movement: [sx - this.#scroll.startPos[0], sy - this.#scroll.startPos[1]],
          offset: [sx, sy],
          direction: [sign(dx), sign(dy)],
          velocity: [vx, vy],
          scrolling: true,
        };

        if (isFirst) {
          const startRet = this.#snapshot.handlers.onScrollStart?.(state);
          if (startRet !== undefined) this.#scroll.memo = startRet;
        }
        const ret = this.#snapshot.handlers.onScroll?.({ ...state, memo: this.#scroll.memo });
        if (ret !== undefined) this.#scroll.memo = ret;

        if (this.#scroll.timer !== undefined) clearTimeout(this.#scroll.timer);
        const idleMs = this.#snapshot.config.scroll?.idleMs ?? DEFAULT_IDLE_MS;
        this.#scroll.timer = setTimeout(() => endScroll(now + idleMs), idleMs);
      },
      { passive: true, signal },
    );

    // Progressive enhancement: end immediately on native `scrollend` where supported (Chrome 114+, Firefox 109+, Safari 26+)
    if ('onscrollend' in this.element) {
      this.element.addEventListener('scrollend', (ev) => endScroll(ev.timeStamp), { passive: true, signal });
    }
  }
}
