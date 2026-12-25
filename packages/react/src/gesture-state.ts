import type { RefCallback } from 'react';
import {
  MOD_ALT,
  MOD_CTRL,
  MOD_META,
  MOD_SHIFT,
  type CancelReason,
  type CoordinateProjector,
  type DeviceKind,
  type ModifierMask,
} from '@gestures/core';
import type { StandardPluginsOptions, StandardSensorsOptions, TouchActionMode } from '@gestures/dom';
import type {
  EdgeOptions,
  EdgePayload,
  EdgeSide,
  HoldOptions,
  HoldPayload,
  PanAxis,
  PanPayload,
  PinchPayload,
  QuickScaleOptions,
  QuickScalePayload,
  RotateOptions,
  RotatePayload,
  SwipeOptions,
  SwipePayload,
  TapOptions,
  TapPayload,
  TransformOptions,
  TransformPayload,
} from '@gestures/recognizers';
import type { SurfaceTarget } from './surface.js';

/** 2D numeric tuple matching `@use-gesture`'s vector convention. */
export type Vector2 = readonly [number, number];

/** 2D axis-aligned offset bounds matching `@use-gesture`'s `bounds` option. */
export interface GestureBounds {
  readonly left?: number;
  readonly right?: number;
  readonly top?: number;
  readonly bottom?: number;
}

/** Props returned by `bind(...args)` for spreading onto a JSX element (`<div {...bind()} />`). */
export interface ReactBindProps {
  readonly ref: RefCallback<Element>;
}

/** Function returned by `useDrag`, `usePinch`, `useWheel`, `useMove`, `useHover`, `useScroll`, and `useGesture`. */
export type ReactGestureBind = (...args: readonly unknown[]) => ReactBindProps;

/** Shared configuration options accepted by every `@use-gesture`-compatible hook. */
export interface BaseHookConfig {
  /** Optional external DOM element or RefObject. Omit to bind via `<div {...bind()} />`. */
  readonly target?: SurfaceTarget<Element>;
  /** Enables or disables the hook (default: `true`). */
  readonly enabled?: boolean;
  /** Override `@gestures/dom` `touch-action` policy synthesis (`'auto'`, `'pan-y'`, `'pan-x'`, `'manual'`). */
  readonly touchActionMode?: TouchActionMode;
  /** Custom coordinate projector (e.g. `elementProjector`, `contentRectProjector`). */
  readonly projector?: CoordinateProjector;
  /** Overrides for `@gestures/dom`'s `standardSensors()` preset (applied at mount/attach time). */
  readonly sensorOptions?: StandardSensorsOptions;
  /** Overrides for `@gestures/dom`'s `standardPlugins()` preset (applied at mount/attach time). */
  readonly pluginOptions?: StandardPluginsOptions;
}

/** Common fields shared across all `@use-gesture`-compatible state snapshots. */
export interface CommonGestureState {
  readonly active: boolean;
  readonly first: boolean;
  readonly last: boolean;
  readonly canceled: boolean;
  /** Imperatively cancels the active gesture session on this surface. */
  readonly cancel: () => void;
  readonly target: Element | null;
  readonly timeStamp: number;
  readonly elapsedTime: number;
  readonly args: readonly unknown[];
  readonly memo: unknown;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
}

export interface DragState extends CommonGestureState {
  readonly xy: Vector2;
  readonly initial: Vector2;
  readonly delta: Vector2;
  readonly movement: Vector2;
  readonly offset: Vector2;
  readonly velocity: Vector2;
  readonly direction: Vector2;
  readonly distance: Vector2;
  readonly down: boolean;
  readonly pointers: number;
  readonly payload: PanPayload;
}

export interface PinchState extends CommonGestureState {
  readonly scale: number;
  readonly deltaScale: number;
  readonly span: number;
  readonly origin: Vector2;
  readonly da: Vector2;
  readonly delta: Vector2;
  readonly movement: Vector2;
  readonly offset: Vector2;
  readonly pinching: boolean;
  readonly pointers: number;
  readonly payload: PinchPayload;
}

export interface WheelState extends CommonGestureState {
  readonly delta: Vector2;
  readonly movement: Vector2;
  readonly offset: Vector2;
  readonly direction: Vector2;
  readonly velocity: Vector2;
  readonly wheeling: boolean;
  readonly momentum: boolean;
}

export interface MoveState extends CommonGestureState {
  readonly xy: Vector2;
  readonly delta: Vector2;
  readonly movement: Vector2;
  readonly offset: Vector2;
  readonly direction: Vector2;
  readonly velocity: Vector2;
  readonly moving: boolean;
  readonly deviceKind: DeviceKind;
}

export interface HoverState extends CommonGestureState {
  readonly hovering: boolean;
  readonly xy: Vector2;
  readonly deviceKind: DeviceKind;
}

export interface ScrollState extends CommonGestureState {
  readonly xy: Vector2;
  readonly delta: Vector2;
  readonly movement: Vector2;
  readonly offset: Vector2;
  readonly direction: Vector2;
  readonly velocity: Vector2;
  readonly scrolling: boolean;
}

export type GestureHandler<S> = (state: S) => unknown;

export interface DragConfig extends BaseHookConfig {
  readonly axis?: PanAxis;
  /** Alias for `slopPx` matching `@use-gesture`'s `threshold` option. */
  readonly threshold?: number;
  readonly slopPx?: number;
  readonly pointers?: number;
  readonly maxPointers?: number;
  readonly buttons?: readonly number[];
  readonly allowCtrlPrimary?: boolean;
  readonly acceptWheel?: boolean;
  readonly acceptMomentum?: boolean;
  readonly acceptDelta?: boolean;
  readonly acceptSemantic?: boolean;
  readonly from?: Vector2 | (() => Vector2);
  readonly bounds?: GestureBounds;
}

export interface PinchConfig extends BaseHookConfig {
  readonly scaleSlop?: number;
  readonly minSpanPx?: number;
  readonly slopPx?: number;
  readonly acceptIndirect?: boolean;
  readonly acceptSemantic?: boolean;
  readonly from?: Vector2 | (() => Vector2);
  readonly scaleBounds?: { readonly min?: number; readonly max?: number };
}

export interface WheelConfig extends BaseHookConfig {
  readonly acceptMomentum?: boolean;
  readonly idleMs?: number;
  readonly from?: Vector2 | (() => Vector2);
  readonly bounds?: GestureBounds;
}

export interface MoveConfig extends BaseHookConfig {
  readonly idleMs?: number;
  readonly from?: Vector2 | (() => Vector2);
  readonly bounds?: GestureBounds;
}

export interface HoverConfig extends BaseHookConfig {
  /** Ignore touch `pointerenter` / `pointerleave` events (default: `true`). */
  readonly mouseOnly?: boolean;
}

export interface ScrollConfig extends BaseHookConfig {
  readonly idleMs?: number;
}

/** Handler map accepted by `useGesture()`, supporting both `@use-gesture` handlers and native `@gestures` recognizers. */
export interface UseGestureHandlers {
  readonly onDrag?: GestureHandler<DragState>;
  readonly onDragStart?: GestureHandler<DragState>;
  readonly onDragEnd?: GestureHandler<DragState>;
  readonly onPinch?: GestureHandler<PinchState>;
  readonly onPinchStart?: GestureHandler<PinchState>;
  readonly onPinchEnd?: GestureHandler<PinchState>;
  readonly onWheel?: GestureHandler<WheelState>;
  readonly onWheelStart?: GestureHandler<WheelState>;
  readonly onWheelEnd?: GestureHandler<WheelState>;
  readonly onMove?: GestureHandler<MoveState>;
  readonly onMoveStart?: GestureHandler<MoveState>;
  readonly onMoveEnd?: GestureHandler<MoveState>;
  readonly onHover?: GestureHandler<HoverState>;
  readonly onScroll?: GestureHandler<ScrollState>;
  readonly onScrollStart?: GestureHandler<ScrollState>;
  readonly onScrollEnd?: GestureHandler<ScrollState>;
  readonly onRotate?: (payload: RotatePayload) => void;
  readonly onRotateStart?: (payload: RotatePayload) => void;
  readonly onRotateEnd?: (payload: RotatePayload) => void;
  readonly onRotateCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onTap?: (payload: TapPayload) => void;
  readonly onHold?: (payload: HoldPayload) => void;
  readonly onHoldStart?: (payload: HoldPayload) => void;
  readonly onHoldEnd?: (payload: HoldPayload) => void;
  readonly onHoldCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSwipe?: (payload: SwipePayload) => void;
  readonly onTransform?: (payload: TransformPayload) => void;
  readonly onTransformStart?: (payload: TransformPayload) => void;
  readonly onTransformEnd?: (payload: TransformPayload) => void;
  readonly onTransformCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onQuickScale?: (payload: QuickScalePayload) => void;
  readonly onQuickScaleStart?: (payload: QuickScalePayload) => void;
  readonly onQuickScaleEnd?: (payload: QuickScalePayload) => void;
  readonly onQuickScaleCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onEdge?: (payload: EdgePayload) => void;
  readonly onEdgeStart?: (payload: EdgePayload) => void;
  readonly onEdgeEnd?: (payload: EdgePayload) => void;
  readonly onEdgeCancel?: (payload: { readonly reason: CancelReason }) => void;
}

type StrippedOptions<T> = Omit<T, 'id' | 'onStart' | 'onChange' | 'onEnd' | 'onCancel' | 'onRecognize' | 'onSync'>;
type SubGestureConfig<T> = Omit<T, Exclude<keyof BaseHookConfig, 'enabled'>>;

/** Combined config accepted by `useGesture()`. */
export interface UseGestureConfig extends BaseHookConfig {
  readonly drag?: SubGestureConfig<DragConfig>;
  readonly pinch?: SubGestureConfig<PinchConfig>;
  readonly wheel?: SubGestureConfig<WheelConfig>;
  readonly move?: SubGestureConfig<MoveConfig>;
  readonly hover?: SubGestureConfig<HoverConfig>;
  readonly scroll?: SubGestureConfig<ScrollConfig>;
  readonly rotate?: StrippedOptions<RotateOptions>;
  readonly tap?: StrippedOptions<TapOptions>;
  readonly hold?: StrippedOptions<HoldOptions>;
  readonly swipe?: StrippedOptions<SwipeOptions>;
  readonly transform?: StrippedOptions<TransformOptions>;
  readonly quickScale?: StrippedOptions<QuickScaleOptions>;
  readonly edge?: Omit<StrippedOptions<EdgeOptions>, 'edge'> & { readonly edge?: EdgeSide };
}

/** Decodes a `@gestures/core` `ModifierMask` bitmask into individual boolean flags. */
export function decodeModifiers(mask: ModifierMask): {
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
} {
  return {
    shiftKey: (mask & MOD_SHIFT) !== 0,
    ctrlKey: (mask & MOD_CTRL) !== 0,
    altKey: (mask & MOD_ALT) !== 0,
    metaKey: (mask & MOD_META) !== 0,
  };
}

export function clamp(value: number, min?: number, max?: number): number {
  let out = value;
  if (min !== undefined && out < min) out = min;
  if (max !== undefined && out > max) out = max;
  return out;
}

export function clampVector(x: number, y: number, bounds?: GestureBounds): Vector2 {
  if (!bounds) return [x, y];
  return [clamp(x, bounds.left, bounds.right), clamp(y, bounds.top, bounds.bottom)];
}

export function sign(n: number): number {
  return n > 0 ? 1 : n < 0 ? -1 : 0;
}

export function resolveFrom(from: Vector2 | (() => Vector2) | undefined, fallback: Vector2): Vector2 {
  if (!from) return fallback;
  return typeof from === 'function' ? from() : from;
}
