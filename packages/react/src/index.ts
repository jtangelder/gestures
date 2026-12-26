export {
  useSurface,
  type SurfaceTarget,
  type UseSurfaceOptions,
  type UseSurfaceResult,
} from './surface.js';
export { GestureSurface, type GestureSurfaceProps, type SurfaceTagName } from './component.js';
export {
  elementProjector,
  exclusive,
  race,
  sequence,
  simultaneous,
  viewportProjector,
  type AttachPlugin,
  type CoordinateProjector,
  type GestureHandle,
  type GestureNode,
  type GestureSnapshot,
  type InputFrame,
  type ProjectorInput,
  type SemanticActionInput,
  type Sensor,
  type StandardPluginsOptions,
  type StandardSensorsOptions,
  type SurfacePolicyOptions,
  type TouchActionMode,
} from '@gestures/dom';
export {
  withPhysics,
  type MotionController,
  type MotionOptions,
  type MotionState,
  type WithPhysicsOptions,
} from '@gestures/physics';
export { useMotion } from './motion.js';
