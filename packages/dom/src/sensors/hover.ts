import { asContactEpoch, readModifiers, type AbortSignalLike, type DeviceKind, type InputFrame, type Sensor } from '@gestures/core';
import { getElementState } from '../sensor-state.js';

export interface HoverSensorOptions {
  readonly allowedDeviceKinds?: readonly DeviceKind[];
}

const DEFAULT_HOVER_KINDS: readonly DeviceKind[] = ['mouse', 'pen'];
const W16_POST_TOUCH_MS = 500;
const BUTTONS_ERASER_MASK = 32;
const BUTTON_ERASER = 5;

/** Opt-in hover pointer sensor emitting `phase: 'hover'` frames for non-pressed mouse/pen pointers. */
export function hoverSensor(options: HoverSensorOptions = {}): Sensor<Element> {
  return {
    id: 'hover',
    connect(target: Element, sink: (frame: InputFrame) => void, signal: AbortSignalLike): void {
      if (signal.aborted) return;
      const doc = target.ownerDocument;
      const elState = getElementState(target);
      const allowedKinds = options.allowedDeviceKinds ?? DEFAULT_HOVER_KINDS;
      const ac = new AbortController();

      target.addEventListener(
        'pointermove',
        (raw) => {
          const event = raw as PointerEvent & {
            readonly altitudeAngle?: number;
            readonly azimuthAngle?: number;
            readonly sourceCapabilities?: { readonly firesTouchEvents?: boolean };
          };
          if (event.buttons !== 0 || doc.pointerLockElement) return;
          const deviceKind = (event.pointerType || 'unknown') as DeviceKind;
          if (!allowedKinds.includes(deviceKind)) return;
          if (deviceKind === 'mouse') {
            if (event.sourceCapabilities?.firesTouchEvents) return;
            // W16: Drop synthetic mouse hover fired within 500ms of a touch interaction
            const lastTouch = Math.max(elState.lastPointerDownTime ?? -Infinity, elState.lastPointerUpTime ?? -Infinity);
            if (elState.lastPointerType === 'touch' && event.timeStamp - lastTouch < W16_POST_TOUCH_MS) return;
          }
          const projected = elState.projector ? elState.projector.projectPoint(event.clientX, event.clientY) : undefined;
          if (projected === null) return;
          const rawAltitude = event.altitudeAngle ?? -1;
          const contact = {
            epoch: asContactEpoch(0),
            pointerId: event.pointerId,
            deviceKind,
            isPrimary: event.isPrimary,
            x: projected ? projected.x : event.clientX,
            y: projected ? projected.y : event.clientY,
            width: event.width > 0 ? event.width : 1,
            height: event.height > 0 ? event.height : 1,
            pressure: event.pressure || 0,
            hasPressure: false,
            altitudeAngle: rawAltitude > 0 || (deviceKind === 'pen' && rawAltitude === 0) ? rawAltitude : Math.PI / 2,
            azimuthAngle: event.azimuthAngle || 0,
            tiltX: event.tiltX || 0,
            tiltY: event.tiltY || 0,
            twist: event.twist || 0,
            tangentialPressure: event.tangentialPressure || 0,
            button: event.button,
            buttons: 0,
            isEraser: (event.buttons & BUTTONS_ERASER_MASK) !== 0 || event.button === BUTTON_ERASER,
            timeStamp: event.timeStamp,
            isTrusted: event.isTrusted,
          };
          sink({
            kind: 'direct',
            phase: 'hover',
            timeStamp: event.timeStamp,
            changed: [contact],
            active: [],
            coalesced: [contact],
            predicted: [],
            isTrusted: event.isTrusted,
            modifiers: readModifiers(event),
            nativeEvent: event,
          });
        },
        { passive: true, signal: ac.signal },
      );

      signal.addEventListener('abort', () => ac.abort(), { once: true });
    },
  };
}
