import { asContactEpoch, readModifiers, type AbortSignalLike, type DeviceKind, type InputFrame, type Sensor } from '@gestures/core';
import { getElementState } from '../sensor-state.js';

export interface HoverSensorOptions {
  readonly allowedDeviceKinds?: readonly DeviceKind[];
}

/** Opt-in hover pointer sensor emitting `phase: 'hover'` frames when non-pressed pointers move over a surface. */
export function hoverSensor(options: HoverSensorOptions = {}): Sensor<Element> {
  return {
    id: 'hover',
    connect(target: Element, sink: (frame: InputFrame) => void, signal: AbortSignalLike): void {
      if (signal.aborted) return;
      const elState = getElementState(target);
      const allowedKinds = options.allowedDeviceKinds;

      target.addEventListener(
        'pointermove',
        (raw) => {
          const event = raw as PointerEvent;
          if (event.buttons !== 0) return;
          const deviceKind = (event.pointerType || 'mouse') as DeviceKind;
          if (allowedKinds && !allowedKinds.includes(deviceKind)) return;
          const projected = elState.projector?.projectPoint(event.clientX, event.clientY);
          const contact = {
            epoch: asContactEpoch(0),
            pointerId: event.pointerId,
            deviceKind,
            isPrimary: event.isPrimary,
            x: projected?.x ?? event.clientX,
            y: projected?.y ?? event.clientY,
            width: event.width > 0 ? event.width : 1,
            height: event.height > 0 ? event.height : 1,
            pressure: event.pressure || 0,
            hasPressure: false,
            altitudeAngle: Math.PI / 2,
            azimuthAngle: 0,
            tiltX: event.tiltX || 0,
            tiltY: event.tiltY || 0,
            twist: event.twist || 0,
            tangentialPressure: event.tangentialPressure || 0,
            button: event.button,
            buttons: 0,
            isEraser: false,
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
        { passive: true, signal: signal as AbortSignal },
      );
    },
  };
}
