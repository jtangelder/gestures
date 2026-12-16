export * from './attach.js';
export * from './coordinator.js';
export * from './dispatcher.js';
export * from './motion.js';
export * from './plugins.js';
export * from './policy.js';
export * from './sensors/hover.js';
export * from './sensors/pointer.js';
export * from './sensors/trackpad.js';
export * from './sensors/webkit-gesture.js';
export * from './sensors/force-touch.js';
export * from './sensors/pointer-lock.js';
export * from './sensors/a11y.js';
export * from './projectors/viewport.js';
export * from './projectors/homography.js';
export * from './projectors/writing-mode.js';
export * from './projectors/content-rect.js';
export * from './selection.js';
export * from './viewport-stabilizer.js';
export * from './ink.js';

import type { Sensor } from '@gestures/core';
import { a11ySensor } from './sensors/a11y.js';
import { pointerSensor } from './sensors/pointer.js';
import { trackpadSensor } from './sensors/trackpad.js';
import { webkitGestureSensor } from './sensors/webkit-gesture.js';

/** Standard multi-device + WCAG 2.2 sensor bundle (pointer + trackpad + Safari GestureEvent + A11y). */
export function standardSensors(): readonly Sensor<Element>[] {
  return [pointerSensor(), trackpadSensor(), webkitGestureSensor(), a11ySensor()];
}
