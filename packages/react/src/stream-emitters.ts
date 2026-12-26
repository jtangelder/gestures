import type { ModifierMask } from '@gestures/core';
import type { PanPayload, PinchPayload } from '@gestures/recognizers';
import type { BindingSnapshot } from './config-equal.js';
import {
  clamp,
  clampVector,
  decodeModifiers,
  resolveFrom,
  sign,
  type CommonGestureState,
  type DragState,
  type GestureHandler,
  type MoveState,
  type PinchState,
  type Vector2,
  type WheelState,
} from './gesture-state.js';
import type { MoveRecognizerPayload, WheelRecognizerPayload } from './react-recognizers.js';

export type StreamPhase = 'start' | 'change' | 'end';

export interface StreamTracker<TPayload> {
  offset: Vector2;
  base: Vector2;
  initial: Vector2;
  startTime: number;
  memo: unknown;
  firstPending: boolean;
  lastPayload: TPayload | null;
}

export interface StreamHandlers<TState extends CommonGestureState> {
  readonly onStart?: GestureHandler<TState> | undefined;
  readonly onChange?: GestureHandler<TState> | undefined;
  readonly onEnd?: GestureHandler<TState> | undefined;
}

export interface EmitterContext {
  readonly element: Element;
  readonly getArgs: () => readonly unknown[];
  readonly getSnapshot: () => BindingSnapshot;
  readonly cancel: () => void;
}

export function createTracker<TPayload>(initialOffset: Vector2 = [0, 0]): StreamTracker<TPayload> {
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

export function buildCommonState(
  ctx: EmitterContext,
  timeStamp: number,
  startTime: number,
  modifiers: ModifierMask,
  memo: unknown,
  flags: { readonly active: boolean; readonly first: boolean; readonly last: boolean; readonly canceled: boolean },
  cancelOverride?: () => void,
): CommonGestureState {
  return {
    ...flags,
    cancel: cancelOverride ?? ctx.cancel,
    target: ctx.element,
    timeStamp,
    elapsedTime: Math.max(0, timeStamp - startTime),
    args: ctx.getArgs(),
    memo,
    ...decodeModifiers(modifiers),
  };
}

function dispatchStream<TPayload, TState extends CommonGestureState>(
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
  if (phase === 'end' && tracker.lastPayload !== null) {
    handlers.onEnd?.({ ...state, memo: tracker.memo });
    tracker.lastPayload = null;
    tracker.firstPending = false;
  }
}

function dispatchCancel<TPayload, TState extends CommonGestureState>(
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

export function emitDrag(
  ctx: EmitterContext,
  tracker: StreamTracker<PanPayload>,
  p: PanPayload,
  phase: StreamPhase,
): void {
  const snapshot = ctx.getSnapshot();
  const dragCfg = snapshot.config.drag;
  const h = snapshot.handlers;
  if (p.modality === 'semantic' && tracker.lastPayload === null) {
    const base = resolveFrom(dragCfg?.from, tracker.offset);
    const offset = clampVector(base[0] + p.deltaX, base[1] + p.deltaY, dragCfg?.bounds);
    tracker.base = offset;
    tracker.offset = offset;
    tracker.initial = [p.x, p.y];
    tracker.startTime = p.timeStamp;
    tracker.memo = undefined;
    tracker.firstPending = false;
    tracker.lastPayload = null;
    const state: DragState = {
      ...buildCommonState(ctx, p.timeStamp, p.timeStamp, p.modifiers, undefined, {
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
    tracker.base = resolveFrom(dragCfg?.from, tracker.offset);
    tracker.initial = [p.x - p.totalX, p.y - p.totalY];
    tracker.startTime = p.timeStamp;
    tracker.memo = undefined;
    tracker.firstPending = true;
  }

  const offset = clampVector(tracker.base[0] + p.totalX, tracker.base[1] + p.totalY, dragCfg?.bounds);
  tracker.offset = offset;

  const active = !isEnd;
  const state: DragState = {
    ...buildCommonState(ctx, p.timeStamp, tracker.startTime, p.modifiers, tracker.memo, {
      active,
      first: isStart || tracker.firstPending,
      last: isEnd,
      canceled: false,
    }),
    xy: [p.x, p.y],
    initial: tracker.initial,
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

  dispatchStream(tracker, p, phase, state, {
    onStart: h.onDragStart,
    onChange: h.onDrag,
    onEnd: h.onDragEnd,
  });
}

export function emitDragCancel(ctx: EmitterContext, tracker: StreamTracker<PanPayload>): void {
  const p = tracker.lastPayload;
  if (!p) return;
  const state: DragState = {
    ...buildCommonState(ctx, p.timeStamp, tracker.startTime, p.modifiers, tracker.memo, {
      active: false,
      first: false,
      last: true,
      canceled: true,
    }),
    xy: [p.x, p.y],
    initial: tracker.initial,
    delta: [0, 0],
    movement: [p.totalX, p.totalY],
    offset: tracker.offset,
    velocity: [0, 0],
    direction: [0, 0],
    distance: [Math.abs(p.totalX), Math.abs(p.totalY)],
    down: false,
    pointers: 0,
    payload: p,
  };
  const h = ctx.getSnapshot().handlers;
  dispatchCancel(tracker, state, { onChange: h.onDrag, onEnd: h.onDragEnd });
}

export function emitPinch(
  ctx: EmitterContext,
  tracker: StreamTracker<PinchPayload>,
  p: PinchPayload,
  phase: StreamPhase,
): void {
  const snapshot = ctx.getSnapshot();
  const pinchCfg = snapshot.config.pinch;
  const h = snapshot.handlers;
  if (p.modality === 'semantic' && tracker.lastPayload === null) {
    const base = resolveFrom(pinchCfg?.from, tracker.offset);
    const nextScale = clamp(base[0] * p.deltaScale, pinchCfg?.scaleBounds?.min, pinchCfg?.scaleBounds?.max);
    const offset: Vector2 = [nextScale, 0];
    tracker.base = offset;
    tracker.offset = offset;
    tracker.startTime = p.timeStamp;
    tracker.memo = undefined;
    tracker.firstPending = false;
    tracker.lastPayload = null;
    const state: PinchState = {
      ...buildCommonState(ctx, p.timeStamp, p.timeStamp, p.modifiers, undefined, {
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
    tracker.base = resolveFrom(pinchCfg?.from, tracker.offset);
    tracker.startTime = p.timeStamp;
    tracker.memo = undefined;
    tracker.firstPending = true;
  }

  const nextScale = clamp(tracker.base[0] * p.scale, pinchCfg?.scaleBounds?.min, pinchCfg?.scaleBounds?.max);
  const offset: Vector2 = [nextScale, 0];
  tracker.offset = offset;

  const active = !isEnd;
  const state: PinchState = {
    ...buildCommonState(ctx, p.timeStamp, tracker.startTime, p.modifiers, tracker.memo, {
      active,
      first: isStart || tracker.firstPending,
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

  dispatchStream(tracker, p, phase, state, {
    onStart: h.onPinchStart,
    onChange: h.onPinch,
    onEnd: h.onPinchEnd,
  });
}

export function emitPinchCancel(ctx: EmitterContext, tracker: StreamTracker<PinchPayload>): void {
  const p = tracker.lastPayload;
  if (!p) return;
  const state: PinchState = {
    ...buildCommonState(ctx, p.timeStamp, tracker.startTime, p.modifiers, tracker.memo, {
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
    offset: tracker.offset,
    pinching: false,
    pointers: 0,
    payload: p,
  };
  const h = ctx.getSnapshot().handlers;
  dispatchCancel(tracker, state, { onChange: h.onPinch, onEnd: h.onPinchEnd });
}

export function emitWheel(
  ctx: EmitterContext,
  tracker: StreamTracker<WheelRecognizerPayload>,
  p: WheelRecognizerPayload,
  phase: StreamPhase,
): void {
  const snapshot = ctx.getSnapshot();
  const wheelCfg = snapshot.config.wheel;
  const isStart = phase === 'start';
  const isEnd = phase === 'end';

  if (isStart) {
    tracker.base = resolveFrom(wheelCfg?.from, tracker.offset);
    tracker.startTime = p.timeStamp;
    tracker.memo = undefined;
    tracker.firstPending = true;
  }

  const offset = clampVector(tracker.base[0] + p.totalX, tracker.base[1] + p.totalY, wheelCfg?.bounds);
  tracker.offset = offset;

  const active = !isEnd;
  const state: WheelState = {
    ...buildCommonState(ctx, p.timeStamp, tracker.startTime, p.modifiers, tracker.memo, {
      active,
      first: isStart || tracker.firstPending,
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

  const h = snapshot.handlers;
  dispatchStream(tracker, p, phase, state, {
    onStart: h.onWheelStart,
    onChange: h.onWheel,
    onEnd: h.onWheelEnd,
  });
}

export function emitWheelCancel(ctx: EmitterContext, tracker: StreamTracker<WheelRecognizerPayload>): void {
  const p = tracker.lastPayload;
  if (!p) return;
  const state: WheelState = {
    ...buildCommonState(ctx, p.timeStamp, tracker.startTime, p.modifiers, tracker.memo, {
      active: false,
      first: false,
      last: true,
      canceled: true,
    }),
    delta: [0, 0],
    movement: [p.totalX, p.totalY],
    offset: tracker.offset,
    direction: [0, 0],
    velocity: [0, 0],
    wheeling: false,
    momentum: p.momentum,
  };
  const h = ctx.getSnapshot().handlers;
  dispatchCancel(tracker, state, { onChange: h.onWheel, onEnd: h.onWheelEnd });
}

export function emitMove(
  ctx: EmitterContext,
  tracker: StreamTracker<MoveRecognizerPayload>,
  p: MoveRecognizerPayload,
  phase: StreamPhase,
): void {
  const snapshot = ctx.getSnapshot();
  const moveCfg = snapshot.config.move;
  const isStart = phase === 'start';
  const isEnd = phase === 'end';

  if (isStart) {
    tracker.base = resolveFrom(moveCfg?.from, tracker.offset);
    tracker.startTime = p.timeStamp;
    tracker.memo = undefined;
    tracker.firstPending = true;
  }

  const offset = clampVector(tracker.base[0] + p.totalX, tracker.base[1] + p.totalY, moveCfg?.bounds);
  tracker.offset = offset;

  const active = !isEnd;
  const state: MoveState = {
    ...buildCommonState(ctx, p.timeStamp, tracker.startTime, p.modifiers, tracker.memo, {
      active,
      first: isStart || tracker.firstPending,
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

  const h = snapshot.handlers;
  dispatchStream(tracker, p, phase, state, {
    onStart: h.onMoveStart,
    onChange: h.onMove,
    onEnd: h.onMoveEnd,
  });
}

export function emitMoveCancel(ctx: EmitterContext, tracker: StreamTracker<MoveRecognizerPayload>): void {
  const p = tracker.lastPayload;
  if (!p) return;
  const state: MoveState = {
    ...buildCommonState(ctx, p.timeStamp, tracker.startTime, p.modifiers, tracker.memo, {
      active: false,
      first: false,
      last: true,
      canceled: true,
    }),
    xy: [p.x, p.y],
    delta: [0, 0],
    movement: [p.totalX, p.totalY],
    offset: tracker.offset,
    direction: [0, 0],
    velocity: [0, 0],
    moving: false,
    deviceKind: p.deviceKind,
  };
  const h = ctx.getSnapshot().handlers;
  dispatchCancel(tracker, state, { onChange: h.onMove, onEnd: h.onMoveEnd });
}
