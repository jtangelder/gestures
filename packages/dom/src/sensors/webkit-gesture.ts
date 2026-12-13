import type { AbortSignalLike, IndirectPinchFrame, InputFrame, Sensor } from '@gestures/core';
import { getElementState } from '../sensor-state.js';

interface SafariGestureEvent extends UIEvent {
  readonly scale: number;
  readonly rotation: number;
  readonly clientX: number;
  readonly clientY: number;
}

const DEG_TO_RAD = Math.PI / 180;
const WEBKIT_GESTURE_EVENTS = ['gesturestart', 'gesturechange', 'gestureend'] as const;

/**
 * Safari macOS/iPadOS trackpad GestureEvent sensor with W46 feature check (`'GestureEvent' in win`),
 * touchscreen exclusion, and wheel double-zoom suppression latch.
 */
export function webkitGestureSensor(): Sensor<Element> {
  return {
    id: 'webkit-gesture',
    connect(target: Element, sink: (frame: InputFrame) => void, signal: AbortSignalLike): void {
      if (signal.aborted) return;
      const win = target.ownerDocument.defaultView ?? globalThis;
      // W46: Check 'GestureEvent' in window (NOT 'ongesturestart' in window)
      if (!('GestureEvent' in win)) return;

      const elState = getElementState(target);
      const controller = new AbortController();
      let active = false;
      let prevScale = 1;
      let prevRotationDeg = 0;

      const onGesture = (raw: Event) => {
        const event = raw as SafariGestureEvent;
        const isStart = event.type === 'gesturestart';
        const isEnd = event.type === 'gestureend';

        // Exclude direct touchscreen contacts and ignore change/end before a tracked start
        if (isStart ? (elState.activeTouchCount ?? 0) > 0 : !active) return;
        if (event.cancelable) event.preventDefault();

        if (isStart) {
          active = true;
          elState.safariGestureActive = true;
          prevScale = 1;
          prevRotationDeg = 0;
        } else if (isEnd) {
          active = false;
          elState.safariGestureActive = false;
        }

        const scale = typeof event.scale === 'number' && event.scale > 0 ? event.scale : 1;
        const rotationDeg = typeof event.rotation === 'number' && Number.isFinite(event.rotation) ? event.rotation : 0;
        const deltaScale = isStart ? 1 : prevScale > 0 ? scale / prevScale : 1;
        const deltaRotationRad = isStart ? 0 : (rotationDeg - prevRotationDeg) * DEG_TO_RAD;
        prevScale = scale;
        prevRotationDeg = rotationDeg;

        const clientX = event.clientX ?? 0;
        const clientY = event.clientY ?? 0;
        const projected = elState.projector?.projectPoint(clientX, clientY);
        const frame: IndirectPinchFrame = {
          kind: 'indirect',
          modality: 'pinch',
          phase: isStart ? 'start' : isEnd ? 'end' : 'move',
          timeStamp: event.timeStamp,
          x: projected?.x ?? clientX,
          y: projected?.y ?? clientY,
          deltaScale,
          scale,
          deltaRotationRad,
          isDiscrete: false,
          isTrusted: event.isTrusted,
          modifiers: 0,
          nativeEvent: event,
        };
        sink(frame);
      };

      const opts: AddEventListenerOptions = { passive: false, signal: controller.signal };
      for (const eventType of WEBKIT_GESTURE_EVENTS) {
        target.addEventListener(eventType, onGesture, opts);
      }

      signal.addEventListener(
        'abort',
        () => {
          controller.abort();
          if (active) elState.safariGestureActive = false;
          active = false;
        },
        { once: true },
      );
    },
  };
}
