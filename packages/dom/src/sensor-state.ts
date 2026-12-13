import type {
  ContactEpoch,
  CoordinateProjector,
  DeviceKind,
  GestureSession,
  IndirectPinchFrame,
  IndirectScrollFrame,
} from '@gestures/core';

/** Internal cross-sensor state shared per DOM Element (never exported from @gestures/dom public barrel). */
export interface ElementSensorState {
  projector?: CoordinateProjector | null;
  activeTouchCount?: number;
  safariGestureActive?: boolean;
  lastPointerType?: DeviceKind | '';
  lastPointerDownTime?: number;
  captureEpoch?: ((epoch: ContactEpoch) => void) | null;
  sessions?: Set<GestureSession>;
  shouldInterceptWheel?: ((frame: IndirectScrollFrame | IndirectPinchFrame) => 'intercept' | 'passthrough') | null;
}

const ELEMENT_STATES = new WeakMap<Element, ElementSensorState>();

/** Returns (or lazily initializes) the per-element shared sensor coordination state. */
export function getElementState(el: Element): ElementSensorState {
  let state = ELEMENT_STATES.get(el);
  if (!state) ELEMENT_STATES.set(el, (state = {}));
  return state;
}
