import {
  asContactEpoch,
  readModifiers,
  type AbortSignalLike,
  type ContactEpoch,
  type DeviceKind,
  type DirectContact,
  type DirectContactFrame,
  type InputFrame,
  type Sensor,
} from '@gestures/core';
import { getDocumentDispatcher, type DispatcherListener } from '../dispatcher.js';
import { getElementState } from '../sensor-state.js';

export const MAX_ACTIVE_CONTACTS = 32;
export const MAX_COALESCED_PER_FRAME = 32;
// W3C Pointer Events L3 button bitmask (32) and button index (5) for active stylus eraser end
const BUTTONS_ERASER_MASK = 32;
const BUTTON_ERASER = 5;

export interface PointerSensorOptions {
  readonly allowedDeviceKinds?: readonly DeviceKind[];
}

const isMouseOrPen = (kind: DeviceKind): boolean => kind === 'mouse' || kind === 'pen';
const deviceKindOf = (event: PointerEvent): DeviceKind => (event.pointerType || 'mouse') as DeviceKind;

let epochSeq = 0;
// Share one ContactEpoch per native pointerdown event so nested surfaces arbitrate the same contact
const eventEpochs = new WeakMap<Event, ContactEpoch>();

/**
 * Hardened Pointer Events L3 sensor with T02 finger-walking leak purge, T03 synthetic cancel
 * coordinates, W05 detached-target reaping, W72 deferred post-slop capture, and 32-contact LRU eviction.
 */
export function pointerSensor(options: PointerSensorOptions = {}): Sensor<Element> {
  return {
    id: 'pointer',
    connect(target: Element, sink: (frame: InputFrame) => void, signal: AbortSignalLike): void {
      const dispatcher = getDocumentDispatcher(target.ownerDocument);
      const elState = getElementState(target);
      const allowedKinds = options.allowedDeviceKinds;
      // Map insertion order doubles as O(1) least-recently-updated eviction order
      const contactsByKey = new Map<string, DirectContact>();
      const capturedKeys = new Set<string>();

      const normalize = (event: PointerEvent, epoch: ContactEpoch): DirectContact => {
        const projected = elState.projector?.projectPoint(event.clientX, event.clientY);
        const deviceKind = deviceKindOf(event);
        const ext = event as PointerEvent & { altitudeAngle?: number; azimuthAngle?: number };
        // W01: default perpendicular altitudeAngle to pi/2 (never 0) when unsupported or non-pen zero
        const rawAltitude = ext.altitudeAngle ?? -1;
        const pressure = event.pressure || 0;

        return {
          epoch,
          pointerId: event.pointerId,
          deviceKind,
          isPrimary: event.isPrimary,
          x: projected?.x ?? event.clientX,
          y: projected?.y ?? event.clientY,
          width: event.width > 0 ? event.width : 1,
          height: event.height > 0 ? event.height : 1,
          pressure,
          // Safari reports pressure=0 for touch; browsers synthesize 0.5 when hardware pressure is absent
          hasPressure: pressure > 0 && (deviceKind === 'pen' || pressure !== 0.5),
          altitudeAngle: rawAltitude > 0 || (deviceKind === 'pen' && rawAltitude === 0) ? rawAltitude : Math.PI / 2,
          azimuthAngle: ext.azimuthAngle || 0,
          tiltX: event.tiltX || 0,
          tiltY: event.tiltY || 0,
          twist: event.twist || 0,
          tangentialPressure: event.tangentialPressure || 0,
          button: event.button,
          buttons: event.buttons,
          isEraser: (event.buttons & BUTTONS_ERASER_MASK) !== 0 || event.button === BUTTON_ERASER,
          timeStamp: event.timeStamp,
          isTrusted: event.isTrusted,
        };
      };

      const syncCounts = () => {
        let activeTouches = 0;
        for (const contact of contactsByKey.values()) {
          if (contact.deviceKind === 'touch') activeTouches++;
        }
        elState.activeTouchCount = activeTouches;
        dispatcher.setActive(onDocumentEvent, contactsByKey.size > 0);
      };

      const setContact = (key: string, contact: DirectContact) => {
        // Re-inserting refreshes Map iteration order so the oldest key stays at the front (O(1) LRU)
        contactsByKey.delete(key);
        contactsByKey.set(key, contact);
      };

      const removeKey = (key: string) => {
        capturedKeys.delete(key);
        if (contactsByKey.delete(key)) syncCounts();
      };

      const clearAll = () => {
        contactsByKey.clear();
        capturedKeys.clear();
        syncCounts();
      };

      const emit = (
        phase: DirectContactFrame['phase'],
        changed: DirectContact[],
        event?: PointerEvent,
        coalesced: DirectContact[] = changed,
      ) => {
        const first = changed[0] as DirectContact;
        sink({
          kind: 'direct',
          phase,
          timeStamp: first.timeStamp,
          changed,
          active: [...contactsByKey.values()],
          coalesced,
          predicted: [],
          isTrusted: event ? first.isTrusted : true,
          modifiers: event ? readModifiers(event) : 0,
          nativeEvent: event,
        });
      };

      /** T03: Synthesize cancel coordinates from last valid sample (never bogus browser (0, 0)). */
      const cancelTracked = (key: string, contact: DirectContact, event: PointerEvent) => {
        removeKey(key);
        emit('cancel', [{ ...contact, buttons: 0, timeStamp: event.timeStamp }], event);
      };

      // W72: Deferred post-slop pointer capture preserves child click targets and popover light-dismiss
      elState.captureEpoch = (epoch: ContactEpoch) => {
        for (const [key, contact] of contactsByKey) {
          if (contact.epoch !== epoch) continue;
          if (!capturedKeys.has(key) && target.isConnected && contact.buttons && contact.isTrusted) {
            try {
              target.setPointerCapture(contact.pointerId);
              capturedKeys.add(key);
            } catch {
              // Non-fatal if pointer locked, already lifted, or browser declined capture
            }
          }
          return;
        }
      };

      const onDocumentEvent: DispatcherListener = (event, _cancelReason, cancelTime) => {
        // Global cancellation (window blur, pagehide, visibilitychange, IME, etc.)
        if (!event) {
          if (!contactsByKey.size) return;
          const timeStamp = cancelTime ?? Date.now();
          const cancelled = [...contactsByKey.values()].map((contact) => ({ ...contact, buttons: 0, timeStamp }));
          clearAll();
          emit('cancel', cancelled);
          return;
        }

        const deviceKind = deviceKindOf(event);
        const key = `${deviceKind}:${event.pointerId}`;
        const prev = contactsByKey.get(key);
        if (!prev) return;

        const eventType = event.type;
        // Enforce isTrusted lock-in (lostpointercapture is exempted for synthetic/detach reaping)
        if (eventType !== 'lostpointercapture' && prev.isTrusted && !event.isTrusted) return;

        const canChord = isMouseOrPen(deviceKind);
        const isUp = eventType === 'pointerup';
        if (eventType === 'pointermove' || isUp) {
          const next = normalize(event, prev.epoch);
          const buttons = event.buttons;
          // Lift contact on final pointerup OR mouse/pen button released outside the window
          if (isUp ? !(canChord && buttons) : canChord && !buttons && prev.buttons) {
            removeKey(key);
            emit('up', [next], event);
            return;
          }
          setContact(key, next);
          if (isUp || (canChord && buttons !== prev.buttons)) {
            emit('chord', [next], event);
            return;
          }
          const rawCoalesced = event.getCoalescedEvents?.();
          emit(
            'move',
            [next],
            event,
            rawCoalesced?.length
              ? rawCoalesced.slice(0, MAX_COALESCED_PER_FRAME).map((sample) => normalize(sample, prev.epoch))
              : [next],
          );
        } else if (eventType === 'pointercancel') {
          cancelTracked(key, prev, event);
        } else {
          // lostpointercapture: reap detached nodes (W5) or surface capture loss, ignoring connected child handoffs
          const eventTarget = event.target as Node | null;
          if (eventTarget?.isConnected === false || !target.isConnected || (eventTarget === target && capturedKeys.has(key))) {
            cancelTracked(key, prev, event);
          }
        }
      };

      target.addEventListener(
        'pointerdown',
        (raw) => {
          const event = raw as PointerEvent;
          const deviceKind = deviceKindOf(event);
          if ((allowedKinds && !allowedKinds.includes(deviceKind)) || dispatcher.isBlocked(event, target)) return;

          elState.lastPointerType = deviceKind;
          elState.lastPointerDownTime = event.timeStamp;
          const key = `${deviceKind}:${event.pointerId}`;
          const existing = contactsByKey.get(key);
          if (existing) {
            if (existing.isTrusted && !event.isTrusted) return;
            if (isMouseOrPen(deviceKind)) {
              const next = normalize(event, existing.epoch);
              setContact(key, next);
              emit('chord', [next], event);
              return;
            }
            removeKey(key);
          }

          // T02: Purge only stale primary contacts of the same pointerType so finger-walking stays intact
          if (event.isPrimary) {
            for (const [trackedKey, contact] of contactsByKey) {
              if (contact.deviceKind === deviceKind && contact.isPrimary && trackedKey !== key) removeKey(trackedKey);
            }
          }

          // Evict least-recently-updated contact when active contact count hits MAX_ACTIVE_CONTACTS
          if (contactsByKey.size >= MAX_ACTIVE_CONTACTS) {
            removeKey(contactsByKey.keys().next().value as string);
          }

          let epoch = eventEpochs.get(event);
          if (!epoch) eventEpochs.set(event, (epoch = asContactEpoch(++epochSeq)));
          const contact = normalize(event, epoch);
          setContact(key, contact);
          syncCounts();
          emit('down', [contact], event);
        },
        { passive: true, signal: signal as AbortSignal },
      );

      signal.addEventListener(
        'abort',
        () => {
          clearAll();
          elState.captureEpoch = null;
        },
        { once: true },
      );
    },
  };
}
