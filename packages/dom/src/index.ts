export { exclusive, race, sequence, simultaneous } from '@gestures/core';
export {
  attach,
  type AttachOptions,
  type AttachPlugin,
  type AttachPluginContext,
  type GestureHandle,
  type GestureHandleApi,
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
  rafSchedulePlugin,
  reducedMotionPlugin,
  standardPlugins,
  surfacePolicyPlugin,
  viewportMetricsPlugin,
  type StandardPluginsOptions,
} from './plugins.js';
export type { SurfacePolicyOptions } from './policy.js';
export { computeTouchAction, type TouchActionMode } from './touch-action.js';
export { selectionArbiterPlugin, type SelectionArbiterOptions } from './selection.js';
export { a11ySensor, type A11ySensorOptions } from './sensors/a11y.js';
export { forceTouchSensor } from './sensors/force-touch.js';
export { hoverSensor, type HoverSensorOptions } from './sensors/hover.js';
export { pointerLockSensor } from './sensors/pointer-lock.js';
export { pointerSensor, type PointerSensorOptions } from './sensors/pointer.js';
export { trackpadSensor, type TrackpadSensorOptions } from './sensors/trackpad.js';
export { webkitGestureSensor } from './sensors/webkit-gesture.js';
export {
  viewportStabilizerPlugin,
  type ViewportKeyboardState,
  type ViewportStabilizerOptions,
} from './viewport-stabilizer.js';
