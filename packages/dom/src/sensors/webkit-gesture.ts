import { readModifiers, type AbortSignalLike, type IndirectPinchFrame, type InputFrame, type Sensor } from '@gestures/core';
import { claimedIndirect, getDocumentTouchCount, getElementState } from '../sensor-state.js';

interface SafariGestureEvent extends UIEvent {
  readonly scale: number;
  readonly rotation: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
}

const DEG_TO_RAD = Math.PI / 180;
const WEBKIT_GESTURE_EVENTS = ['gesturestart', 'gesturechange', 'gestureend'] as const;

/**
 * Safari macOS/iPadOS trackpad GestureEvent sensor with W46 feature check (`'GestureEvent' in win`),
 * document-wide touchscreen exclusion, blur cleanup, and paired wheel double-zoom suppression.
 */
export function webkitGestureSensor(): Sensor<Element> {
  return {
    id: 'webkit-gesture',
    connect(target: Element, sink: (frame: InputFrame) => void, signal: AbortSignalLike): void {
      if (signal.aborted) return;
      const doc = target.ownerDocument;
      const win = doc.defaultView;
      // W46 / W119: Check 'GestureEvent' in owner window (NOT 'ongesturestart' and never opener globalThis)
      if (!win || !('GestureEvent' in win)) return;

      const elState = getElementState(target);
      const controller = new AbortController();
      let activeCleanup: AbortController | null = null;
      let active = false;
      let prevScale = 1;
      let prevRotationDeg = 0;
      let lastX = 0;
      let lastY = 0;
      let sessionTrusted = true;

      const wantsSafariGesture = (): boolean => {
        if (!elState.sessions?.size) return true;
        for (const s of elState.sessions) {
          if (s.policy.requireSafariGesture && !s.policy.preservePinchZoom) return true;
        }
        return false;
      };

      const hasActiveTouch = (): boolean => (elState.activeTouchCount ?? 0) > 0 || getDocumentTouchCount(doc) > 0;

      const disarmCleanup = () => {
        activeCleanup?.abort();
        activeCleanup = null;
      };

      const cancelActive = (timeStamp: number) => {
        if (!active) return;
        active = false;
        elState.safariGestureActive = false;
        elState.lastSafariGestureEndTime = timeStamp;
        disarmCleanup();
        sink({
          kind: 'indirect',
          modality: 'pinch',
          phase: 'cancel',
          timeStamp,
          x: lastX,
          y: lastY,
          deltaScale: 1,
          scale: prevScale,
          deltaRotationRad: 0,
          isDiscrete: false,
          isTrusted: sessionTrusted,
          modifiers: 0,
        });
      };

      const armCleanup = () => {
        disarmCleanup();
        activeCleanup = new AbortController();
        const sig = activeCleanup.signal;
        const onDrop = (ev: Event) => cancelActive(ev.timeStamp);
        if (typeof win.addEventListener === 'function') {
          win.addEventListener('blur', onDrop, { passive: true, signal: sig });
          win.addEventListener('pagehide', onDrop, { passive: true, signal: sig });
        }
        doc.addEventListener(
          'visibilitychange',
          (ev) => {
            if (doc.visibilityState === 'hidden') onDrop(ev);
          },
          { passive: true, signal: sig },
        );
      };

      const onGesture = (raw: Event) => {
        const event = raw as SafariGestureEvent;
        if (claimedIndirect.has(event)) return;
        const isStart = event.type === 'gesturestart';
        const isEnd = event.type === 'gestureend';

        if (isStart) {
          if (hasActiveTouch() || !wantsSafariGesture()) return;
        } else {
          if (!active) return;
          if (!isEnd && hasActiveTouch()) {
            cancelActive(event.timeStamp);
            return;
          }
        }

        const clientX = event.clientX ?? 0;
        const clientY = event.clientY ?? 0;
        // T82: Reject out-of-content-rect starts before claiming/preventing native GestureEvent
        const projected = elState.projector?.projectPoint(clientX, clientY, !isStart);
        if (isStart && projected === null) return;

        claimedIndirect.add(event);
        if (event.cancelable) event.preventDefault();

        if (isStart) {
          active = true;
          elState.safariGestureActive = true;
          prevScale = 1;
          prevRotationDeg = 0;
          sessionTrusted = event.isTrusted;
          armCleanup();
        } else {
          sessionTrusted = sessionTrusted && event.isTrusted;
          if (isEnd) {
            active = false;
            elState.safariGestureActive = false;
            elState.lastSafariGestureEndTime = event.timeStamp;
            disarmCleanup();
          }
        }

        const scale = typeof event.scale === 'number' && event.scale > 0 ? event.scale : 1;
        const rotationDeg = typeof event.rotation === 'number' && Number.isFinite(event.rotation) ? event.rotation : 0;
        const deltaScale = isStart ? 1 : prevScale > 0 ? scale / prevScale : 1;
        const deltaRotationRad = isStart ? 0 : (rotationDeg - prevRotationDeg) * DEG_TO_RAD;
        prevScale = scale;
        prevRotationDeg = rotationDeg;

        lastX = projected ? projected.x : projected === null ? lastX : clientX;
        lastY = projected ? projected.y : projected === null ? lastY : clientY;

        const frame: IndirectPinchFrame = {
          kind: 'indirect',
          modality: 'pinch',
          phase: isStart ? 'start' : isEnd ? 'end' : 'move',
          timeStamp: event.timeStamp,
          x: lastX,
          y: lastY,
          deltaScale,
          scale,
          deltaRotationRad,
          isDiscrete: false,
          isTrusted: sessionTrusted,
          modifiers: readModifiers(event),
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
          disarmCleanup();
          controller.abort();
          if (active) elState.safariGestureActive = false;
          active = false;
        },
        { once: true },
      );
    },
  };
}
