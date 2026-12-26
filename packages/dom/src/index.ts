export {
  exclusive,
  race,
  sequence,
  simultaneous,
  type CoordinateProjector,
  type GestureNode,
  type GestureSession,
  type GestureSnapshot,
  type InputFrame,
  type Sensor,
  type SurfacePolicyRequirements,
} from '@gestures/core';
export {
  attach,
  type AttachOptions,
  type AttachPlugin,
  type AttachPluginContext,
  type GestureHandle,
  type ProjectorInput,
  type SemanticActionInput,
  type UpdateAttachOptions,
} from './attach.js';
export {
  attachSurface,
  standardSensors,
  type AttachSurfaceOptions,
  type StandardSensorsOptions,
} from './presets.js';
export {
  coordinatorPlugin,
  inputGuardsPlugin,
  reducedMotionPlugin,
  standardPlugins,
  surfacePolicyPlugin,
  viewportMetricsPlugin,
  type StandardPluginsOptions,
} from './plugins.js';
export type { SurfacePolicyOptions } from './policy.js';
export { elementProjector } from './projectors/element.js';
export { viewportProjector } from './projectors/viewport.js';
export { computeTouchAction, type TouchActionMode } from './touch-action.js';
export { a11ySensor, type A11ySensorOptions } from './sensors/a11y.js';
export { hoverSensor, type HoverSensorOptions } from './sensors/hover.js';
export { pointerSensor, type PointerSensorOptions } from './sensors/pointer.js';
export { trackpadSensor, type TrackpadSensorOptions } from './sensors/trackpad.js';
export { webkitGestureSensor } from './sensors/webkit-gesture.js';
