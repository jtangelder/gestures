import { asContactEpoch, type AbortSignalLike, type DeviceKind, type DirectContact, type InputFrame, type Sensor } from '@gestures/core';
import { getElementState, getLastDocumentTouchTime, readModifiers } from '../sensor-state.js';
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
      let listenerAc: AbortController | null = null;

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
          const localTouch =
            elState.lastPointerType === 'touch'
              ? Math.max(elState.lastPointerDownTime ?? -Infinity, elState.lastPointerUpTime ?? -Infinity)
              : -Infinity;
          const lastTouch = Math.max(getLastDocumentTouchTime(doc), localTouch);
          const dt = event.timeStamp - lastTouch;
          if (dt >= 0 && dt < POST_TOUCH_HOVER_SUPPRESS_MS) return;
        } else if (deviceKind === 'pen' && (elState.activePenCount ?? 0) > 0) {
          // Suppress iPadOS Pencil split-pipeline hover events while a pen contact is active on this surface
          return;
        }
        const projected = elState.projector ? elState.projector.projectPoint(event.clientX, event.clientY, false) : undefined;
        if (projected === null) return;
        const rawDevId = event.persistentDeviceId;
        const persistentDeviceId = typeof rawDevId === 'number' && rawDevId > 0 ? rawDevId : undefined;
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
          ...(persistentDeviceId ? { persistentDeviceId } : {}),
          timeStamp: event.timeStamp,
          isTrusted: event.isTrusted,
        };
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

      const wantsHover = (): boolean => {
        if (!lazy) return true;
        if (ownerSession) return Boolean(ownerSession.policy.requireHoverFrames);
        return Boolean(elState.sessions && [...elState.sessions].some((s) => s.policy.requireHoverFrames));
      };

      const syncBinding = () => {
        if (signal.aborted) return;
        const want = wantsHover();
        if (want && !listenerAc) {
          listenerAc = new AbortController();
          target.addEventListener('pointermove', onPointerMove, { passive: true, signal: listenerAc.signal });
          target.addEventListener(
            'pointerenter',
            (raw) => {
              if (!(raw as PointerEvent).buttons && !elState.activeTouchCount && !elState.activePenCount) {
                elState.projector?.sync?.();
              }
            },
            { passive: true, signal: listenerAc.signal },
          );
        } else if (!want && listenerAc) {
          listenerAc.abort();
          listenerAc = null;
        }
      };

      if (lazy) (elState.sync ??= new Set()).add(syncBinding);
      syncBinding();

      signal.addEventListener(
        'abort',
        () => {
          if (lazy) elState.sync?.delete(syncBinding);
          listenerAc?.abort();
          listenerAc = null;
        },
        { once: true },
      );
    },
  };
}
