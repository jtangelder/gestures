export {
  decayHitBoundary,
  IOS_DECEL_FAST,
  IOS_DECEL_NORMAL,
  projectDecay,
  sampleDecay,
  type DecayBoundaryHit,
  type DecaySample,
} from './decay.js';
export { rubberBand, rubberBandInverse } from './rubber-band.js';
export {
  applyFocalTransform,
  type CameraState,
  type FocalBounds,
  type FocalDelta,
} from './camera.js';
export {
  Spring,
  SPRING_BOUNCY,
  SPRING_SMOOTH,
  SPRING_SNAPPY,
  type SpringOptions,
  type SpringPreset,
  type SpringSample,
} from './spring.js';
export {
  createMotion,
  type AxisBounds,
  type MotionAbortSignal,
  type MotionBounds,
  type MotionBoundsOption,
  type MotionController,
  type MotionDecayOption,
  type MotionDelta,
  type MotionOptions,
  type MotionPhase,
  type MotionPose,
  type MotionSnap,
  type MotionSpringConfig,
  type MotionSpringOption,
  type MotionState,
  type MotionTicker,
  type MotionVelocity,
  type RubberBandConfig,
  type SnapAxis,
} from './motion-controller.js';
export {
  withPhysics,
  type PhysicsCombinatorLike,
  type PhysicsGestureNodeLike,
  type PhysicsRecognizerLike,
  type WithPhysicsOptions,
} from './with-physics.js';
