import type { GestureNode, Sensor } from '@gestures/core';
import { attach, normalizeAttachInput, type AttachOptions, type GestureHandle } from './attach.js';
import { standardPlugins, type StandardPluginsOptions } from './plugins.js';
import { a11ySensor, type A11ySensorOptions } from './sensors/a11y.js';
import { forceTouchSensor } from './sensors/force-touch.js';
import { hoverSensor, type HoverSensorOptions } from './sensors/hover.js';
import { pointerLockSensor } from './sensors/pointer-lock.js';
import { pointerSensor, type PointerSensorOptions } from './sensors/pointer.js';
import { trackpadSensor, type TrackpadSensorOptions } from './sensors/trackpad.js';
import { webkitGestureSensor } from './sensors/webkit-gesture.js';

export interface StandardSensorsOptions {
  readonly pointer?: boolean | PointerSensorOptions;
  readonly trackpad?: boolean | TrackpadSensorOptions;
  readonly webkitGesture?: boolean;
  readonly a11y?: boolean | A11ySensorOptions;
  readonly hover?: boolean | HoverSensorOptions;
  readonly pointerLock?: boolean;
  readonly forceTouch?: boolean;
}

/**
 * Standard multi-device + WCAG 2.2 sensor bundle (pointer + trackpad + Safari GestureEvent + A11y + lazy hover).
 * Pass options to configure or disable default sensors (e.g. `hover: false`, or `hover: true` for eager hover)
 * or enable opt-in sensors (`pointerLock`, `forceTouch`).
 */
export function standardSensors(options: StandardSensorsOptions = {}): readonly Sensor<Element>[] {
  const list: Sensor<Element>[] = [];
  if (options.pointer !== false) {
    list.push(pointerSensor(typeof options.pointer === 'object' ? options.pointer : undefined));
  }
  if (options.trackpad !== false) {
    list.push(trackpadSensor(typeof options.trackpad === 'object' ? options.trackpad : undefined));
  }
  if (options.webkitGesture !== false) list.push(webkitGestureSensor());
  if (options.a11y !== false) {
    list.push(a11ySensor(typeof options.a11y === 'object' ? options.a11y : undefined));
  }
  if (options.hover !== false) {
    list.push(
      hoverSensor(
        typeof options.hover === 'object'
          ? options.hover
          : options.hover === true
            ? undefined
            : { lazy: true },
      ),
    );
  }
  if (options.pointerLock) list.push(pointerLockSensor());
  if (options.forceTouch) list.push(forceTouchSensor());
  return list;
}

export interface AttachSurfaceOptions extends AttachOptions {
  /** Configuration overrides for the default `standardSensors()` preset. */
  readonly sensorOptions?: StandardSensorsOptions;
  /** Configuration overrides for the default `standardPlugins()` preset. */
  readonly pluginOptions?: StandardPluginsOptions;
}

/**
 * Batteries-included DOM gesture surface attaching `standardSensors()` and `standardPlugins()` by default.
 * Any additional `sensors` or `plugins` passed in `options` merge additively (same-ID entries override defaults).
 */
export function attachSurface(target: Element, options: AttachSurfaceOptions): GestureHandle;
export function attachSurface(
  target: Element,
  gestures: GestureNode | readonly GestureNode[],
  options?: Omit<AttachSurfaceOptions, 'gestures'>,
): GestureHandle;
export function attachSurface(
  target: Element,
  optionsOrGestures: AttachSurfaceOptions | GestureNode | readonly GestureNode[],
  extraOptions?: Omit<AttachSurfaceOptions, 'gestures'>,
): GestureHandle {
  const options = normalizeAttachInput(optionsOrGestures, extraOptions);
  return attach(target, {
    ...options,
    sensors: [...standardSensors(options.sensorOptions), ...(options.sensors ?? [])],
    plugins: [...standardPlugins(options.pluginOptions), ...(options.plugins ?? [])],
  });
}
