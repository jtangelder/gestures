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

type TimedPayload = { readonly timeStamp: number; readonly modifiers: ModifierMask };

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

function emitSemanticOneShot<TPayload extends TimedPayload, TState extends CommonGestureState>(
  ctx: EmitterContext,
  tracker: StreamTracker<TPayload>,
  p: TPayload,
  offset: Vector2,
  buildState: (common: CommonGestureState, offset: Vector2) => TState,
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
  handler?.(buildState(common, offset));
}

function emitTrackedStream<TPayload extends TimedPayload, TState extends CommonGestureState>(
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

function emitTrackedCancel<TPayload extends TimedPayload, TState extends CommonGestureState>(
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

const buildDragState = (
  common: CommonGestureState,
  p: PanPayload,
  offset: Vector2,
  initial: Vector2,
  active: boolean,
  canceled: boolean,
  semantic: boolean,
): DragState => {
  const dx = canceled ? 0 : p.deltaX;
  const dy = canceled ? 0 : p.deltaY;
  const mx = semantic ? p.deltaX : p.totalX;
  const my = semantic ? p.deltaY : p.totalY;
  return {
    ...common,
    xy: [p.x, p.y],
    initial,
    delta: [dx, dy],
    movement: [mx, my],
    offset,
    velocity: canceled || semantic ? [0, 0] : [p.vx, p.vy],
    direction: [sign(dx), sign(dy)],
    distance: [Math.abs(mx), Math.abs(my)],
    down: active,
    pointers: canceled ? 0 : p.pointers,
    payload: p,
  };
};

const buildPinchState = (
  common: CommonGestureState,
  p: PinchPayload,
  offset: Vector2,
  active: boolean,
  canceled: boolean,
  semantic: boolean,
): PinchState => {
  const dScale = canceled ? 1 : p.deltaScale;
  return {
    ...common,
    scale: p.scale,
    deltaScale: dScale,
    span: p.span,
    origin: [p.focalX, p.focalY],
    da: [p.span, 0],
    delta: [dScale, 0],
    movement: [semantic ? p.deltaScale : p.scale, 0],
    offset,
    pinching: active,
    pointers: canceled ? 0 : p.pointers,
    payload: p,
  };
};

const buildWheelState = (
  common: CommonGestureState,
  p: WheelRecognizerPayload,
  offset: Vector2,
  active: boolean,
  canceled: boolean,
): WheelState => {
  const dx = canceled ? 0 : p.deltaX;
  const dy = canceled ? 0 : p.deltaY;
  return {
    ...common,
    delta: [dx, dy],
    movement: [p.totalX, p.totalY],
    offset,
    direction: [sign(dx), sign(dy)],
    velocity: canceled ? [0, 0] : [p.vx, p.vy],
    wheeling: active,
    momentum: p.momentum,
  };
};

const buildMoveState = (
  common: CommonGestureState,
  p: MoveRecognizerPayload,
  offset: Vector2,
  active: boolean,
  canceled: boolean,
): MoveState => {
  const dx = canceled ? 0 : p.deltaX;
  const dy = canceled ? 0 : p.deltaY;
  return {
    ...common,
    xy: [p.x, p.y],
    delta: [dx, dy],
    movement: [p.totalX, p.totalY],
    offset,
    direction: [sign(dx), sign(dy)],
    velocity: canceled ? [0, 0] : [p.vx, p.vy],
    moving: active,
    deviceKind: p.deviceKind,
  };
};

export function emitDrag(ctx: EmitterContext, tracker: StreamTracker<PanPayload>, p: PanPayload, phase: StreamPhase): void {
  const { config, handlers: h } = ctx.getSnapshot();
  const dragCfg = config.drag;
  if (p.modality === 'semantic' && tracker.lastPayload === null) {
    const base = resolveFrom(dragCfg?.from, tracker.offset);
    const offset = clampVector(base[0] + p.deltaX, base[1] + p.deltaY, dragCfg?.bounds);
    emitSemanticOneShot(ctx, tracker, p, offset, (c, o) => buildDragState(c, p, o, [p.x, p.y], false, false, true), h.onDrag, [p.x, p.y]);
    return;
  }
  emitTrackedStream(
    ctx,
    tracker,
    p,
    phase,
    dragCfg?.from,
    (base) => clampVector(base[0] + p.totalX, base[1] + p.totalY, dragCfg?.bounds),
    (c, o, active) => buildDragState(c, p, o, tracker.initial, active, false, false),
    { onStart: h.onDragStart, onChange: h.onDrag, onEnd: h.onDragEnd },
    (tr, payload) => {
      tr.initial = [payload.x - payload.totalX, payload.y - payload.totalY];
    },
  );
}

export function emitDragCancel(ctx: EmitterContext, tracker: StreamTracker<PanPayload>): void {
  const h = ctx.getSnapshot().handlers;
  emitTrackedCancel(
    ctx,
    tracker,
    (c, p) => buildDragState(c, p, tracker.offset, tracker.initial, false, true, false),
    { onChange: h.onDrag, onEnd: h.onDragEnd },
  );
}

export function emitPinch(ctx: EmitterContext, tracker: StreamTracker<PinchPayload>, p: PinchPayload, phase: StreamPhase): void {
  const { config, handlers: h } = ctx.getSnapshot();
  const pinchCfg = config.pinch;
  if (p.modality === 'semantic' && tracker.lastPayload === null) {
    const base = resolveFrom(pinchCfg?.from, tracker.offset);
    const nextScale = clamp(base[0] * p.deltaScale, pinchCfg?.scaleBounds?.min, pinchCfg?.scaleBounds?.max);
    emitSemanticOneShot(ctx, tracker, p, [nextScale, 0], (c, o) => buildPinchState(c, p, o, false, false, true), h.onPinch);
    return;
  }
  emitTrackedStream(
    ctx,
    tracker,
    p,
    phase,
    pinchCfg?.from,
    (base) => [clamp(base[0] * p.scale, pinchCfg?.scaleBounds?.min, pinchCfg?.scaleBounds?.max), 0],
    (c, o, active) => buildPinchState(c, p, o, active, false, false),
    { onStart: h.onPinchStart, onChange: h.onPinch, onEnd: h.onPinchEnd },
  );
}

export function emitPinchCancel(ctx: EmitterContext, tracker: StreamTracker<PinchPayload>): void {
  const h = ctx.getSnapshot().handlers;
  emitTrackedCancel(
    ctx,
    tracker,
    (c, p) => buildPinchState(c, p, tracker.offset, false, true, false),
    { onChange: h.onPinch, onEnd: h.onPinchEnd },
  );
}

export function emitWheel(
  ctx: EmitterContext,
  tracker: StreamTracker<WheelRecognizerPayload>,
  p: WheelRecognizerPayload,
  phase: StreamPhase,
): void {
  const { config, handlers: h } = ctx.getSnapshot();
  const wheelCfg = config.wheel;
  emitTrackedStream(
    ctx,
    tracker,
    p,
    phase,
    wheelCfg?.from,
    (base) => clampVector(base[0] + p.totalX, base[1] + p.totalY, wheelCfg?.bounds),
    (c, o, active) => buildWheelState(c, p, o, active, false),
    { onStart: h.onWheelStart, onChange: h.onWheel, onEnd: h.onWheelEnd },
  );
}

export function emitWheelCancel(ctx: EmitterContext, tracker: StreamTracker<WheelRecognizerPayload>): void {
  const h = ctx.getSnapshot().handlers;
  emitTrackedCancel(
    ctx,
    tracker,
    (c, p) => buildWheelState(c, p, tracker.offset, false, true),
    { onChange: h.onWheel, onEnd: h.onWheelEnd },
  );
}

export function emitMove(
  ctx: EmitterContext,
  tracker: StreamTracker<MoveRecognizerPayload>,
  p: MoveRecognizerPayload,
  phase: StreamPhase,
): void {
  const { config, handlers: h } = ctx.getSnapshot();
  const moveCfg = config.move;
  emitTrackedStream(
    ctx,
    tracker,
    p,
    phase,
    moveCfg?.from,
    (base) => clampVector(base[0] + p.totalX, base[1] + p.totalY, moveCfg?.bounds),
    (c, o, active) => buildMoveState(c, p, o, active, false),
    { onStart: h.onMoveStart, onChange: h.onMove, onEnd: h.onMoveEnd },
  );
}

export function emitMoveCancel(ctx: EmitterContext, tracker: StreamTracker<MoveRecognizerPayload>): void {
  const h = ctx.getSnapshot().handlers;
  emitTrackedCancel(
    ctx,
    tracker,
    (c, p) => buildMoveState(c, p, tracker.offset, false, true),
    { onChange: h.onMove, onEnd: h.onMoveEnd },
  );
}
