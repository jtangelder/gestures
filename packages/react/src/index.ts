export {
  useSurface,
  type SurfaceTarget,
  type UseSurfaceOptions,
  type UseSurfaceResult,
} from './surface.js';
export { GestureSurface, type GestureSurfaceProps } from './component.js';
export { useMotion } from './motion.js';
export {
  useDrag,
  useGesture,
  useHover,
  useMove,
  usePinch,
  useScroll,
  useWheel,
} from './use-gesture.js';
export type {
  BaseHookConfig,
  CommonGestureState,
  DragConfig,
  DragState,
  GestureBounds,
  GestureHandler,
  HoverConfig,
  HoverState,
  MoveConfig,
  MoveState,
  PinchConfig,
  PinchState,
  ReactBindProps,
  ReactGestureBind,
  ScrollConfig,
  ScrollState,
  UseGestureConfig,
  UseGestureHandlers,
  Vector2,
  WheelConfig,
  WheelState,
} from './gesture-state.js';
