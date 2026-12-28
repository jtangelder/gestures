import { asContactEpoch, type AbortSignalLike, type DeviceKind, type DirectContact, type InputFrame, type Sensor } from '@gestures/core';
import {
  acquireDocumentTouchTracker,
  bindLazyPolicy,
  getDocumentPenCount,
  getElementState,
  getLastDocumentTouchTime,
  getSessionProjector,
  matchesSurfacePolicy,
  readModifiers,
} from '../sensor-state.js';
import { normalizeAltitudeAngle } from './pointer.js';

export interface HoverSensorOptions {
  readonly allowedDeviceKinds?: readonly DeviceKind[];
  /** When true, binds `pointermove` lazily only while an attached session declares `policy.requireHoverFrames`. */
  readonly lazy?: boolean;
}

const DEFAULT_HOVER_KINDS: readonly DeviceKind[] = ['mouse', 'pen'];
const POST_TOUCH_HOVER_SUPPRESS_MS = 500;
const EMPTY_CONTACTS: readonly DirectContact[] = [];

/** Hover pointer sensor emitting `phase: 'hover'` frames for non-pressed mouse/pen pointers. */
export function hoverSensor(options: HoverSensorOptions = {}): Sensor<Element> {
  return {
    id: 'hover',
    connect(target: Element, sink: (frame: InputFrame) => void, signal: AbortSignalLike): void {
      if (signal.aborted) return;
      const elState = getElementState(target);
      const ownerSession = elState.connectingSession ?? null;
      const allowedKinds = options.allowedDeviceKinds ?? DEFAULT_HOVER_KINDS;
      const lazy = Boolean(options.lazy);

      const isPostTouch = (event: PointerEvent, doc: Document | null | undefined): boolean => {
        const localTouch =
          elState.lastPointerType === 'touch'
            ? Math.max(elState.lastPointerDownTime ?? -Infinity, elState.lastPointerUpTime ?? -Infinity)
            : -Infinity;
        const lastTouch = Math.max(getLastDocumentTouchTime(doc), localTouch);
        const dt = event.timeStamp - lastTouch;
        return dt >= 0 && dt < POST_TOUCH_HOVER_SUPPRESS_MS;
      };

      const hasActiveSession = (): boolean => {
        if (ownerSession) return ownerSession.isActive;
        if (!elState.sessions) return false;
        for (const s of elState.sessions) {
          if (s.isActive) return true;
        }
        return false;
      };

      const onPointerMove = (raw: Event) => {
        const event = raw as PointerEvent & {
          readonly altitudeAngle?: number;
          readonly azimuthAngle?: number;
          readonly persistentDeviceId?: number;
        };
        // read live ownerDocument so cross-realm adoption checks the active realm's pointerLockElement
        const doc = target.ownerDocument;
        if (event.buttons !== 0 || doc?.pointerLockElement) return;
        const deviceKind = (event.pointerType || 'unknown') as DeviceKind;
        if (!allowedKinds.includes(deviceKind)) return;
        if (deviceKind === 'mouse') {
          // Drop synthetic mouse hover within 500ms of any document touch (without Chromium-only firesTouchEvents)
          if (isPostTouch(event, doc)) return;
        } else if (deviceKind === 'pen' && ((elState.activePenCount ?? 0) > 0 || getDocumentPenCount(doc) > 0)) {
          // Suppress iPadOS Pencil split-pipeline hover events while a pen contact is active
          return;
        }
        const projector = getSessionProjector(elState, ownerSession);
        const projected = projector ? projector.projectPoint(event.clientX, event.clientY) : undefined;
        if (projected === null) return;
        const rawDevId = event.persistentDeviceId;
        const contact: DirectContact = {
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
          altitudeAngle: normalizeAltitudeAngle(event),
          azimuthAngle: event.azimuthAngle || 0,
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
        if (typeof rawDevId === 'number' && rawDevId > 0) {
          (contact as { persistentDeviceId?: number }).persistentDeviceId = rawDevId;
        }
        const changed = [contact];
        sink({
          kind: 'direct',
          phase: 'hover',
          timeStamp: event.timeStamp,
          changed,
          active: EMPTY_CONTACTS,
          coalesced: changed,
          predicted: EMPTY_CONTACTS,
          isTrusted: event.isTrusted,
          modifiers: readModifiers(event),
          nativeEvent: event,
        });
      };

      const wantsHover = (): boolean =>
        !lazy || matchesSurfacePolicy(elState, ownerSession, (p) => Boolean(p.requireHoverFrames), false);

      bindLazyPolicy(
        elState,
        signal,
        wantsHover,
        (listenerSignal) => {
          const releaseTouchTracker = acquireDocumentTouchTracker(target.ownerDocument);
          target.addEventListener('pointermove', onPointerMove, { passive: true, signal: listenerSignal });
          target.addEventListener(
            'pointerenter',
            (raw) => {
              const ev = raw as PointerEvent;
              const doc = target.ownerDocument;
              if (
                !ev.buttons &&
                !doc?.pointerLockElement &&
                !elState.activeTouchCount &&
                !elState.activePenCount &&
                !elState.safariGestureActive &&
                !hasActiveSession() &&
                !(ev.pointerType === 'mouse' && isPostTouch(ev, doc))
              ) {
                const proj = getSessionProjector(elState, ownerSession);
                proj?.invalidate?.();
                proj?.sync?.();
              }
            },
            { passive: true, signal: listenerSignal },
          );
          return releaseTouchTracker;
        },
        undefined,
        undefined,
        lazy,
      );
    },
  };
}
