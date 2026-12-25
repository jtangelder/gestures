import type { AbortSignalLike, IndirectPinchFrame, InputFrame, Sensor } from '@gestures/core';
import {
  acquireKeyModifiers,
  bindPageVisibilityCancel,
  claimedIndirectOwner,
  docNow,
  getDocumentTouchCount,
  getElementState,
  readModifiers,
} from '../sensor-state.js';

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
 * Safari macOS/iPadOS trackpad GestureEvent sensor with lazy `{ passive: false }` binding (avoids
 * iOS WebKit synchronous touch IPC on non-pinch surfaces), document-wide touchscreen exclusion, key-tracked
 * modifiers, blur cleanup, and paired wheel double-zoom suppression.
 */
export function webkitGestureSensor(): Sensor<Element> {
  return {
    id: 'webkit-gesture',
    connect(target: Element, sink: (frame: InputFrame) => void, signal: AbortSignalLike): void {
      if (signal.aborted) return;
      const doc = target.ownerDocument;
      const win = doc.defaultView;
      // Check 'GestureEvent' in owner window rather than 'ongesturestart' in win (WebKit DOMWindow.idl gates
      // ongesturestart behind Conditional=IOS_GESTURE_EVENTS, which is false on macOS Safari).
      if (!win || !('GestureEvent' in win)) return;

      const elState = getElementState(target);
      const ownerSession = elState.connectingSession ?? null;
      let listenerAc: AbortController | null = null;
      let keyMods: ReturnType<typeof acquireKeyModifiers> | null = null;
      let active = false;
      let prevScale = 1;
      let prevRotationDeg = 0;
      let lastX = 0;
      let lastY = 0;
      let sessionTrusted = true;

      const wantsSafariGesture = (): boolean =>
        ownerSession
          ? !!(ownerSession.policy.requireSafariGesture && !ownerSession.policy.preservePinchZoom)
          : !elState.sessions?.size ||
            [...elState.sessions].some((s) => !!(s.policy.requireSafariGesture && !s.policy.preservePinchZoom));

      // Exclude touchscreen gestures document-wide: iOS WKTouchEventsGestureRecognizer synthesizes GestureEvent from
      // an unordered NSSet (swapping 3+ finger pairs), so multi-touch screens always use PointerEvent geometry instead.
      const hasActiveTouch = (): boolean => (elState.activeTouchCount ?? 0) > 0 || getDocumentTouchCount(doc) > 0;

      const emitPinch = (p: {
        readonly phase: IndirectPinchFrame['phase'];
        readonly timeStamp: number;
        readonly deltaScale: number;
        readonly scale: number;
        readonly deltaRotationRad: number;
        readonly modifiers: number;
        readonly nativeEvent?: Event;
      }) =>
        sink({
          kind: 'indirect',
          modality: 'pinch',
          phase: p.phase,
          timeStamp: p.timeStamp,
          x: lastX,
          y: lastY,
          deltaScale: p.deltaScale,
          scale: p.scale,
          deltaRotationRad: p.deltaRotationRad,
          isDiscrete: false,
          isTrusted: sessionTrusted,
          modifiers: p.modifiers,
          ...(p.nativeEvent ? { nativeEvent: p.nativeEvent } : {}),
        });

      let activeAc: AbortController | null = null;
      const endActive = (timeStamp: number) => {
        activeAc?.abort();
        activeAc = null;
        if (active) {
          active = false;
          elState.safariGestureCount = Math.max(0, (elState.safariGestureCount ?? 1) - 1);
          elState.safariGestureActive = elState.safariGestureCount > 0;
        }
        elState.lastSafariGestureEndTime = timeStamp;
      };

      const cancelActive = (timeStamp: number) => {
        if (active) {
          endActive(timeStamp);
          emitPinch({ phase: 'cancel', timeStamp, deltaScale: 1, scale: prevScale, deltaRotationRad: 0, modifiers: 0 });
        }
      };

      const onGesture = (raw: Event) => {
        const event = raw as SafariGestureEvent;
        const claimedBy = claimedIndirectOwner.get(event);
        if (claimedBy && claimedBy !== target) return;
        const isStart = event.type === 'gesturestart';
        const isEnd = event.type === 'gestureend';

        if (isStart) {
          if ((active && sessionTrusted && !event.isTrusted) || hasActiveTouch() || !wantsSafariGesture()) return;
          elState.projector?.sync?.();
        } else {
          // Enforce isTrusted lock-in during active trusted Safari GestureEvent sessions
          if (!active || (sessionTrusted && !event.isTrusted)) return;
          if (!isEnd && hasActiveTouch()) {
            cancelActive(event.timeStamp);
            return;
          }
        }

        // Reject out-of-content-rect starts before claiming/preventing native GestureEvent
        const clientX = event.clientX || 0;
        const clientY = event.clientY || 0;
        const projected = elState.projector?.projectPoint(clientX, clientY, !isStart);
        if (isStart && projected === null) return;
        if (isStart && active) {
          cancelActive(event.timeStamp);
          if (signal.aborted || !listenerAc) return;
        }
        if (projected) ({ x: lastX, y: lastY } = projected);
        else if (!elState.projector) {
          lastX = clientX;
          lastY = clientY;
        }

        claimedIndirectOwner.set(event, target);
        if (event.cancelable) event.preventDefault();

        if (isStart) {
          active = true;
          activeAc?.abort();
          activeAc = new AbortController();
          bindPageVisibilityCancel(doc, (ev) => cancelActive(ev.timeStamp), activeAc.signal);
          elState.safariGestureCount = (elState.safariGestureCount ?? 0) + 1;
          elState.safariGestureActive = true;
          prevScale = 1;
          prevRotationDeg = 0;
          sessionTrusted = event.isTrusted;
        } else {
          sessionTrusted = sessionTrusted && event.isTrusted;
          if (isEnd) endActive(event.timeStamp);
        }

        const fallbackScale = isStart ? 1 : prevScale;
        const scale = event.scale > 0 ? event.scale : fallbackScale;
        const fallbackRotation = isStart ? 0 : prevRotationDeg;
        const rotationDeg = Number.isFinite(event.rotation) ? event.rotation : fallbackRotation;
        const deltaScale = isStart ? 1 : scale / prevScale;
        const deltaRotationRad = isStart ? 0 : (rotationDeg - prevRotationDeg) * DEG_TO_RAD;
        prevScale = scale;
        prevRotationDeg = rotationDeg;

        let phase: IndirectPinchFrame['phase'] = 'move';
        if (isStart) phase = 'start';
        else if (isEnd) phase = 'end';

        emitPinch({
          phase,
          timeStamp: event.timeStamp,
          deltaScale,
          scale,
          deltaRotationRad,
          modifiers: readModifiers(event) | (keyMods?.[0]() ?? 0),
          nativeEvent: event,
        });
      };

      const unbind = () => {
        activeAc?.abort();
        activeAc = null;
        listenerAc?.abort();
        listenerAc = null;
        keyMods?.[1]();
        keyMods = null;
      };

      // Only bind { passive: false } gesturestart/change/end when a session actually needs Safari GestureEvent;
      // binding unconditionally on iOS/iPadOS adds target to WebKit's synchronous touch dispatch regions.
      const syncBinding = () => {
        if (signal.aborted) return;
        const want = wantsSafariGesture();
        if (want && !listenerAc) {
          listenerAc = new AbortController();
          keyMods = acquireKeyModifiers(doc);
          const opts: AddEventListenerOptions = { passive: false, signal: listenerAc.signal };
          WEBKIT_GESTURE_EVENTS.forEach((eventType) => target.addEventListener(eventType, onGesture, opts));
        } else if (!want && listenerAc) {
          unbind();
          cancelActive(docNow(doc));
        }
      };

      (elState.sync ??= new Set()).add(syncBinding);
      syncBinding();

      signal.addEventListener(
        'abort',
        () => {
          elState.sync?.delete(syncBinding);
          unbind();
          if (active) {
            active = false;
            elState.safariGestureCount = Math.max(0, (elState.safariGestureCount ?? 1) - 1);
            elState.safariGestureActive = elState.safariGestureCount > 0;
          }
        },
        { once: true },
      );
    },
  };
}
