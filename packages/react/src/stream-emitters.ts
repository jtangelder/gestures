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

function emitSemanticOneShot<TPayload extends { readonly timeStamp: number; readonly modifiers: ModifierMask }, TState extends CommonGestureState>(
  ctx: EmitterContext,
  tracker: StreamTracker<TPayload>,
  p: TPayload,
  offset: Vector2,
  buildFields: (common: CommonGestureState, offset: Vector2) => TState,
  handler: GestureHandler<TState> | undefined,
  initial?: Vector2,
): void {
  tracker.base = offset;
  tracker.offset = offset;
  if (initial) tracker.initial = initial;
  tracker.startTime = p.timeStamp;
  tracker.memo = undefined;
  tracker.firstPending = false;
  tracker.lastPayload = null;
  const common = buildCommonState(ctx, p.timeStamp, p.timeStamp, p.modifiers, undefined, {
    active: false,
    first: true,
    last: true,
    canceled: false,
  });
  handler?.(buildFields(common, offset));
}

function emitTrackedStream<TPayload extends { readonly timeStamp: number; readonly modifiers: ModifierMask }, TState extends CommonGestureState>(
  ctx: EmitterContext,
  tracker: StreamTracker<TPayload>,
  p: TPayload,
  phase: StreamPhase,
  from: Vector2 | (() => Vector2) | undefined,
  computeOffset: (base: Vector2) => Vector2,
  buildState: (common: CommonGestureState, offset: Vector2, active: boolean) => TState,
  handlers: StreamHandlers<TState>,
  initOnStart?: (tracker: StreamTracker<TPayload>, payload: TPayload) => void,
): void {
  const isStart = phase === 'start';
  const isEnd = phase === 'end';
  if (isStart) {
    tracker.base = resolveFrom(from, tracker.offset);
    initOnStart?.(tracker, p);
    tracker.startTime = p.timeStamp;
    tracker.memo = undefined;
    tracker.firstPending = true;
  }
  const offset = computeOffset(tracker.base);
  tracker.offset = offset;
  const active = !isEnd;
  const common = buildCommonState(ctx, p.timeStamp, tracker.startTime, p.modifiers, tracker.memo, {
    active,
    first: isStart || tracker.firstPending,
    last: isEnd,
    canceled: false,
  });
  dispatchStream(tracker, p, phase, buildState(common, offset, active), handlers);
}

function emitTrackedCancel<TPayload extends { readonly timeStamp: number; readonly modifiers: ModifierMask }, TState extends CommonGestureState>(
  ctx: EmitterContext,
  tracker: StreamTracker<TPayload>,
  buildState: (common: CommonGestureState, payload: TPayload) => TState,
  handlers: StreamHandlers<TState>,
): void {
  const p = tracker.lastPayload;
  if (!p) return;
  const common = buildCommonState(ctx, p.timeStamp, tracker.startTime, p.modifiers, tracker.memo, {
    active: false,
    first: false,
    last: true,
    canceled: true,
  });
  const state = buildState(common, p);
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
    emitSemanticOneShot<PanPayload, DragState>(
      ctx,
      tracker,
      p,
      offset,
      (common, nextOffset) => ({
        ...common,
        xy: [p.x, p.y],
        initial: [p.x, p.y],
        delta: [p.deltaX, p.deltaY],
        movement: [p.deltaX, p.deltaY],
        offset: nextOffset,
        velocity: [0, 0],
        direction: [sign(p.deltaX), sign(p.deltaY)],
        distance: [Math.abs(p.deltaX), Math.abs(p.deltaY)],
        down: false,
        pointers: p.pointers,
        payload: p,
      }),
      h.onDrag,
      [p.x, p.y],
    );
    return;
  }

  emitTrackedStream<PanPayload, DragState>(
    ctx,
    tracker,
    p,
    phase,
    dragCfg?.from,
    (base) => clampVector(base[0] + p.totalX, base[1] + p.totalY, dragCfg?.bounds),
    (common, offset, active) => ({
      ...common,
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
    }),
    { onStart: h.onDragStart, onChange: h.onDrag, onEnd: h.onDragEnd },
    (tr, payload) => {
      tr.initial = [payload.x - payload.totalX, payload.y - payload.totalY];
    },
  );
}

export function emitDragCancel(ctx: EmitterContext, tracker: StreamTracker<PanPayload>): void {
  const h = ctx.getSnapshot().handlers;
  emitTrackedCancel<PanPayload, DragState>(
    ctx,
    tracker,
    (common, p) => ({
      ...common,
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
    }),
    { onChange: h.onDrag, onEnd: h.onDragEnd },
  );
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
    emitSemanticOneShot<PinchPayload, PinchState>(
      ctx,
      tracker,
      p,
      [nextScale, 0],
      (common, offset) => ({
        ...common,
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
      }),
      h.onPinch,
    );
    return;
  }

  emitTrackedStream<PinchPayload, PinchState>(
    ctx,
    tracker,
    p,
    phase,
    pinchCfg?.from,
    (base) => [clamp(base[0] * p.scale, pinchCfg?.scaleBounds?.min, pinchCfg?.scaleBounds?.max), 0],
    (common, offset, active) => ({
      ...common,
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
    }),
    { onStart: h.onPinchStart, onChange: h.onPinch, onEnd: h.onPinchEnd },
  );
}

export function emitPinchCancel(ctx: EmitterContext, tracker: StreamTracker<PinchPayload>): void {
  const h = ctx.getSnapshot().handlers;
  emitTrackedCancel<PinchPayload, PinchState>(
    ctx,
    tracker,
    (common, p) => ({
      ...common,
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
    }),
    { onChange: h.onPinch, onEnd: h.onPinchEnd },
  );
}

export function emitWheel(
  ctx: EmitterContext,
  tracker: StreamTracker<WheelRecognizerPayload>,
  p: WheelRecognizerPayload,
  phase: StreamPhase,
): void {
  const snapshot = ctx.getSnapshot();
  const wheelCfg = snapshot.config.wheel;
  const h = snapshot.handlers;
  emitTrackedStream<WheelRecognizerPayload, WheelState>(
    ctx,
    tracker,
    p,
    phase,
    wheelCfg?.from,
    (base) => clampVector(base[0] + p.totalX, base[1] + p.totalY, wheelCfg?.bounds),
    (common, offset, active) => ({
      ...common,
      delta: [p.deltaX, p.deltaY],
      movement: [p.totalX, p.totalY],
      offset,
      direction: [sign(p.deltaX), sign(p.deltaY)],
      velocity: [p.vx, p.vy],
      wheeling: active,
      momentum: p.momentum,
    }),
    { onStart: h.onWheelStart, onChange: h.onWheel, onEnd: h.onWheelEnd },
  );
}

export function emitWheelCancel(ctx: EmitterContext, tracker: StreamTracker<WheelRecognizerPayload>): void {
  const h = ctx.getSnapshot().handlers;
  emitTrackedCancel<WheelRecognizerPayload, WheelState>(
    ctx,
    tracker,
    (common, p) => ({
      ...common,
      delta: [0, 0],
      movement: [p.totalX, p.totalY],
      offset: tracker.offset,
      direction: [0, 0],
      velocity: [0, 0],
      wheeling: false,
      momentum: p.momentum,
    }),
    { onChange: h.onWheel, onEnd: h.onWheelEnd },
  );
}

export function emitMove(
  ctx: EmitterContext,
  tracker: StreamTracker<MoveRecognizerPayload>,
  p: MoveRecognizerPayload,
  phase: StreamPhase,
): void {
  const snapshot = ctx.getSnapshot();
  const moveCfg = snapshot.config.move;
  const h = snapshot.handlers;
  emitTrackedStream<MoveRecognizerPayload, MoveState>(
    ctx,
    tracker,
    p,
    phase,
    moveCfg?.from,
    (base) => clampVector(base[0] + p.totalX, base[1] + p.totalY, moveCfg?.bounds),
    (common, offset, active) => ({
      ...common,
      xy: [p.x, p.y],
      delta: [p.deltaX, p.deltaY],
      movement: [p.totalX, p.totalY],
      offset,
      direction: [sign(p.deltaX), sign(p.deltaY)],
      velocity: [p.vx, p.vy],
      moving: active,
      deviceKind: p.deviceKind,
    }),
    { onStart: h.onMoveStart, onChange: h.onMove, onEnd: h.onMoveEnd },
  );
}

export function emitMoveCancel(ctx: EmitterContext, tracker: StreamTracker<MoveRecognizerPayload>): void {
  const h = ctx.getSnapshot().handlers;
  emitTrackedCancel<MoveRecognizerPayload, MoveState>(
    ctx,
    tracker,
    (common, p) => ({
      ...common,
      xy: [p.x, p.y],
      delta: [0, 0],
      movement: [p.totalX, p.totalY],
      offset: tracker.offset,
      direction: [0, 0],
      velocity: [0, 0],
      moving: false,
      deviceKind: p.deviceKind,
    }),
    { onChange: h.onMove, onEnd: h.onMoveEnd },
  );
}
