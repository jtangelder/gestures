import {
  asContactEpoch,
  readModifiers,
  type AbortSignalLike,
  type CancelReason,
  type ContactEpoch,
  type DeviceKind,
  type DirectContact,
  type DirectContactFrame,
  type InputFrame,
  type Sensor,
} from '@gestures/core';
import { getDocumentDispatcher, type DispatcherListener } from '../dispatcher.js';
import { adjustDocumentTouchCount, getElementState } from '../sensor-state.js';

export const MAX_ACTIVE_CONTACTS = 32;
export const MAX_COALESCED_PER_FRAME = 32;
// W3C Pointer Events L3 button bitmask (32) and button index (5) for active stylus eraser end
const BUTTONS_ERASER_MASK = 32;
const BUTTON_ERASER = 5;
const EMPTY_CONTACTS: readonly DirectContact[] = Object.freeze([]);

export interface PointerSensorOptions {
  readonly allowedDeviceKinds?: readonly DeviceKind[];
}

const isMouseOrPen = (kind: DeviceKind): boolean => kind === 'mouse' || kind === 'pen';
// E4: empty pointerType represents an unrecognized device kind, never mislabeled as mouse
const deviceKindOf = (event: PointerEvent): DeviceKind => (event.pointerType || 'unknown') as DeviceKind;

let epochSeq = 0;
// Share one ContactEpoch per native pointerdown event so nested surfaces arbitrate the same contact
const eventEpochs = new WeakMap<Event, ContactEpoch>();

/**
 * Hardened Pointer Events L3 sensor with W02 stale primary purge, T03 synthetic cancel
 * coordinates, W05 multi-touch detached-target reaping, W72 deferred capture, and 32-contact cap.
 */
export function pointerSensor(options: PointerSensorOptions = {}): Sensor<Element> {
  return {
    id: 'pointer',
    connect(target: Element, sink: (frame: InputFrame) => void, signal: AbortSignalLike): void {
      if (signal.aborted) return;
      const doc = target.ownerDocument;
      const dispatcher = getDocumentDispatcher(doc);
      const elState = getElementState(target);
      const allowedKinds = options.allowedDeviceKinds;
      const contactsByKey = new Map<string, DirectContact>();
      const startMaskByKey = new Map<string, number>();
      const capturedKeys = new Set<string>();
      let trackedTouches = 0;

      const normalize = (
        event: PointerEvent,
        epoch: ContactEpoch,
        prev?: DirectContact,
        trustedOverride?: boolean,
      ): DirectContact | null => {
        const projected = elState.projector ? elState.projector.projectPoint(event.clientX, event.clientY) : undefined;
        // Guard null homography projection: retain previous valid coords on move/up or drop down
        if (projected === null && !prev) return null;
        const x = projected ? projected.x : projected === null && prev ? prev.x : event.clientX;
        const y = projected ? projected.y : projected === null && prev ? prev.y : event.clientY;
        const deviceKind = deviceKindOf(event);
        const ext = event as PointerEvent & { altitudeAngle?: number; azimuthAngle?: number };
        // W01: default perpendicular altitudeAngle to pi/2 (never 0) when unsupported or non-pen zero
        const rawAltitude = ext.altitudeAngle ?? -1;
        const pressure = event.pressure || 0;
        // Monotonic trust: once an epoch is untrusted, never upgrade back to trusted
        const isTrusted =
          (trustedOverride ?? event.isTrusted) && (prev ? prev.isTrusted : true);

        return {
          epoch,
          pointerId: event.pointerId,
          deviceKind,
          isPrimary: event.isPrimary,
          x,
          y,
          width: event.width > 0 ? event.width : 1,
          height: event.height > 0 ? event.height : 1,
          pressure,
          // Hardware pressure: browsers synthesize 0.5 when absent (including Apple Pencil USB-C)
          hasPressure: pressure > 0 && pressure !== 0.5,
          altitudeAngle: rawAltitude > 0 || (deviceKind === 'pen' && rawAltitude === 0) ? rawAltitude : Math.PI / 2,
          azimuthAngle: ext.azimuthAngle || 0,
          tiltX: event.tiltX || 0,
          tiltY: event.tiltY || 0,
          twist: event.twist || 0,
          tangentialPressure: event.tangentialPressure || 0,
          button: event.button,
          buttons: event.buttons,
          isEraser: (event.buttons & BUTTONS_ERASER_MASK) !== 0 || event.button === BUTTON_ERASER,
          timeStamp: prev ? Math.max(prev.timeStamp, event.timeStamp) : event.timeStamp,
          isTrusted,
        };
      };

      const syncTouchDelta = () => {
        let nextTouches = 0;
        for (const contact of contactsByKey.values()) {
          if (contact.deviceKind === 'touch') nextTouches++;
        }
        const delta = nextTouches - trackedTouches;
        if (delta !== 0) {
          trackedTouches = nextTouches;
          elState.activeTouchCount = Math.max(0, (elState.activeTouchCount ?? 0) + delta);
          adjustDocumentTouchCount(doc, delta);
        }
        dispatcher.setActive(onDocumentEvent, contactsByKey.size > 0, target);
      };

      const releaseCapture = (key: string, contact?: DirectContact) => {
        if (!capturedKeys.delete(key)) return;
        const pid = contact?.pointerId;
        if (pid !== undefined && typeof target.releasePointerCapture === 'function') {
          try {
            if (typeof target.hasPointerCapture !== 'function' || target.hasPointerCapture(pid)) {
              target.releasePointerCapture(pid);
            }
          } catch {
            // Non-fatal if target was detached or capture already released by the UA
          }
        }
      };

      const removeKey = (key: string) => {
        const prev = contactsByKey.get(key);
        releaseCapture(key, prev);
        startMaskByKey.delete(key);
        if (contactsByKey.delete(key)) syncTouchDelta();
      };

      const clearAll = () => {
        for (const [key, contact] of contactsByKey) releaseCapture(key, contact);
        contactsByKey.clear();
        startMaskByKey.clear();
        capturedKeys.clear();
        syncTouchDelta();
      };

      const emit = (
        phase: DirectContactFrame['phase'],
        changed: DirectContact[],
        event?: PointerEvent,
        coalesced: DirectContact[] = changed,
        cancelReason?: CancelReason,
      ) => {
        const first = changed[0] as DirectContact;
        const active = [...contactsByKey.values()];
        const trusted =
          (event ? event.isTrusted : true) &&
          changed.every((c) => c.isTrusted) &&
          active.every((c) => c.isTrusted);
        sink({
          kind: 'direct',
          phase,
          timeStamp: first.timeStamp,
          changed,
          active,
          coalesced,
          predicted: EMPTY_CONTACTS,
          isTrusted: trusted,
          modifiers: event ? readModifiers(event) : 0,
          ...(cancelReason ? { cancelReason } : {}),
          nativeEvent: event,
        });
      };

      /** T03: Synthesize cancel coordinates from last valid sample (never bogus browser (0, 0)). */
      const cancelEntries = (
        entries: readonly (readonly [string, DirectContact])[],
        reason: CancelReason,
        timeStamp: number,
        event?: PointerEvent,
      ) => {
        if (!entries.length) return;
        const cancelled: DirectContact[] = [];
        for (const [key, contact] of entries) {
          releaseCapture(key, contact);
          startMaskByKey.delete(key);
          contactsByKey.delete(key);
          cancelled.push({ ...contact, buttons: 0, timeStamp: Math.max(contact.timeStamp, timeStamp) });
        }
        syncTouchDelta();
        emit('cancel', cancelled, event, cancelled, reason);
      };

      // W72: Deferred post-slop pointer capture registered in multi-handle Set
      const captureCb = (epoch: ContactEpoch) => {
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
      (elState.captureCallbacks ??= new Set()).add(captureCb);
      elState.captureEpoch = captureCb;

      const onDocumentEvent: DispatcherListener = (event, cancelReason, cancelTime, onlyNonTouch) => {
        // Global cancellation (window blur, pagehide, visibilitychange, IME, unprevented contextmenu)
        if (!event) {
          if (!contactsByKey.size) return;
          const timeStamp = cancelTime ?? (globalThis.performance?.now() ?? 0);
          const matching = [...contactsByKey.entries()].filter(
            ([, contact]) => !onlyNonTouch || contact.deviceKind !== 'touch',
          );
          cancelEntries(matching, cancelReason ?? 'platform-cancel', timeStamp);
          return;
        }

        const eventType = event.type;
        // W5: Detaching target while multi-touch is active cancels ALL tracked contacts on this surface
        if (eventType === 'lostpointercapture' && !target.isConnected && contactsByKey.size > 0) {
          cancelEntries([...contactsByKey.entries()], 'lost-capture', event.timeStamp, event);
          return;
        }

        const deviceKind = deviceKindOf(event);
        const key = `${deviceKind}:${event.pointerId}`;
        const prev = contactsByKey.get(key);
        if (!prev) return;

        // Enforce isTrusted lock-in (block untrusted interference with trusted contacts)
        if (prev.isTrusted && !event.isTrusted) return;

        const canChord = isMouseOrPen(deviceKind);
        const isUp = eventType === 'pointerup';
        if (eventType === 'pointermove' || isUp) {
          const next = normalize(event, prev.epoch, prev);
          if (!next) return;
          const buttons = event.buttons;
          const startMask = startMaskByKey.get(key) ?? 0;

          if (isUp) {
            // W7: If chorded mouse/pen released its initial primary button while another button stays down, stay chord or up cleanly
            if (!(canChord && buttons && (startMask === 0 || (buttons & startMask) !== 0))) {
              removeKey(key);
              elState.lastPointerUpTime = event.timeStamp;
              emit('up', [next], event);
              return;
            }
          } else if (canChord && !buttons && prev.buttons) {
            // Mouse/pen button released outside the window while uncaptured -> cancel cleanly (W7)
            cancelEntries([[key, prev]], 'platform-cancel', event.timeStamp, event);
            return;
          }

          contactsByKey.set(key, next);
          if (isUp || (canChord && buttons !== prev.buttons)) {
            emit('chord', [next], event);
            return;
          }

          const rawCoalesced = event.getCoalescedEvents?.();
          let coalesced: DirectContact[] = [next];
          if (rawCoalesced && rawCoalesced.length > 1) {
            // Retain newest MAX_COALESCED_PER_FRAME samples with monotonic timestamps and propagated trust
            const slice =
              rawCoalesced.length > MAX_COALESCED_PER_FRAME
                ? rawCoalesced.slice(-MAX_COALESCED_PER_FRAME)
                : rawCoalesced;
            const mapped: DirectContact[] = [];
            let lastSample = prev;
            for (const sample of slice) {
              const s = normalize(sample, prev.epoch, lastSample, event.isTrusted && sample.isTrusted);
              if (s) {
                mapped.push(s);
                lastSample = s;
              }
            }
            if (mapped.length > 0) coalesced = mapped;
          }
          emit('move', [next], event, coalesced);
        } else if (eventType === 'pointercancel') {
          cancelEntries([[key, prev]], 'platform-cancel', event.timeStamp, event);
        } else {
          // lostpointercapture: reap detached nodes (W5), detached child target === doc, or surface capture loss
          const rawTarget = event.target as Node | null;
          const pathTarget = (event.composedPath?.()[0] ?? null) as Node | null;
          const eventTarget = pathTarget && pathTarget !== doc ? pathTarget : rawTarget;
          if (
            eventTarget?.isConnected === false ||
            eventTarget === doc ||
            (eventTarget === target && capturedKeys.has(key))
          ) {
            cancelEntries([[key, prev]], 'lost-capture', event.timeStamp, event);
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
              const next = normalize(event, existing.epoch, existing);
              if (next) {
                contactsByKey.set(key, next);
                emit('chord', [next], event);
              }
              return;
            }
            cancelEntries([[key, existing]], 'platform-cancel', event.timeStamp, event);
          }

          // W2: A fresh primary down of a deviceKind invalidates stale stranded primary contacts of that deviceKind (preserving non-primary finger-walking)
          if (event.isPrimary) {
            const stale = [...contactsByKey.entries()].filter(
              ([trackedKey, contact]) =>
                trackedKey !== key &&
                contact.isPrimary &&
                contact.deviceKind === deviceKind &&
                (event.isTrusted || !contact.isTrusted),
            );
            if (stale.length > 0) cancelEntries(stale, 'platform-cancel', event.timeStamp, event);
          }

          // Evict oldest contact when active contact count hits MAX_ACTIVE_CONTACTS (never let untrusted evict trusted)
          if (contactsByKey.size >= MAX_ACTIVE_CONTACTS) {
            let victimKey: string | undefined;
            for (const [k, c] of contactsByKey) {
              if (event.isTrusted || !c.isTrusted) {
                victimKey = k;
                break;
              }
            }
            if (!victimKey) return;
            removeKey(victimKey);
          }

          let epoch = eventEpochs.get(event);
          if (!epoch) eventEpochs.set(event, (epoch = asContactEpoch(++epochSeq)));
          const contact = normalize(event, epoch);
          if (!contact) return;
          contactsByKey.set(key, contact);
          if (isMouseOrPen(deviceKind)) startMaskByKey.set(key, event.buttons);
          syncTouchDelta();
          emit('down', [contact], event);
        },
        { passive: true, signal: signal as AbortSignal },
      );

      signal.addEventListener(
        'abort',
        () => {
          clearAll();
          elState.captureCallbacks?.delete(captureCb);
          if (elState.captureEpoch === captureCb) elState.captureEpoch = null;
        },
        { once: true },
      );
    },
  };
}
