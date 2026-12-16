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
import { adjustDocumentTouchCount, getElementState, recordDocumentTouchTime } from '../sensor-state.js';

export const MAX_ACTIVE_CONTACTS = 32;
export const MAX_COALESCED_PER_FRAME = 32;
// W3C Pointer Events L3 button bitmask (32) and button index (5) for active stylus eraser end
const BUTTONS_ERASER_MASK = 32;
const BUTTON_ERASER = 5;
const HALF_PI = Math.PI / 2;
const COALESCED_BUCKET_MS = 4;
const EMPTY_CONTACTS: readonly DirectContact[] = Object.freeze([]);

export interface PointerSensorOptions {
  readonly allowedDeviceKinds?: readonly DeviceKind[];
}

type ExtendedPointerEvent = PointerEvent & {
  readonly altitudeAngle?: number;
  readonly azimuthAngle?: number;
  readonly persistentDeviceId?: number;
};

const isMouseOrPen = (kind: DeviceKind): boolean => kind === 'mouse' || kind === 'pen';
// E4: empty pointerType represents an unrecognized device kind, never mislabeled as mouse
const deviceKindOf = (event: PointerEvent): DeviceKind => (event.pointerType || 'unknown') as DeviceKind;

/** W01 / W115: avoids false flat-pen altitudeAngle===0 when tilt/azimuth are absent. */
export function normalizeAltitudeAngle(event: ExtendedPointerEvent): number {
  const raw = event.altitudeAngle;
  if (raw && raw > 0) return raw;
  const flat = raw === 0 && (Boolean(event.azimuthAngle) || Math.abs(event.tiltX || 0) >= 89 || Math.abs(event.tiltY || 0) >= 89);
  return flat ? 0 : HALF_PI;
}

let epochSeq = 0;
// Share one ContactEpoch per native pointerdown event so nested surfaces arbitrate the same contact
const eventEpochs = new WeakMap<Event, ContactEpoch>();

/**
 * Hardened Pointer Events L3 sensor with W02 stale primary purge, T03 synthetic cancel coords,
 * W05 multi-touch detached-target reaping, W101 time-bucketed coalescing, W115 stylus normalization,
 * W119 cross-realm rebinding, W124 LRU eviction cancel, and 32-contact cap.
 */
export function pointerSensor(options: PointerSensorOptions = {}): Sensor<Element> {
  return {
    id: 'pointer',
    connect(target: Element, sink: (frame: InputFrame) => void, signal: AbortSignalLike): void {
      if (signal.aborted) return;
      let doc = target.ownerDocument;
      let dispatcher = getDocumentDispatcher(doc);
      const elState = getElementState(target);
      const allowedKinds = options.allowedDeviceKinds;
      const contactsByKey = new Map<string, DirectContact>();
      const startMaskByKey = new Map<string, number>();
      const capturedKeys = new Set<string>();
      let trackedTouches = 0;
      let trackedPens = 0;

      const normalize = (
        event: ExtendedPointerEvent,
        epoch: ContactEpoch,
        prev?: DirectContact,
        trustedOverride?: boolean,
        forceEraser?: boolean,
      ): DirectContact | null => {
        // T82: pass clamp=true on move/up so active drags stay clamped inside letterboxed content rects
        const projected = elState.projector?.projectPoint(event.clientX, event.clientY, Boolean(prev));
        // Guard null homography / out-of-content-rect projection: retain previous coords on move/up or drop down
        if (projected === null && !prev) return null;
        const pt = projected === null ? prev : projected;
        const x = pt ? pt.x : event.clientX;
        const y = pt ? pt.y : event.clientY;
        const deviceKind = deviceKindOf(event);
        const rawPressure = Number.isFinite(event.pressure) ? Math.max(0, Math.min(1, event.pressure)) : 0;
        const isUpOrCancel = event.type === 'pointerup' || event.type === 'pointercancel';
        const isContact = !isUpOrCancel && (event.buttons !== 0 || event.type === 'pointerdown');
        // W115: Apple Pencil (USB-C) & non-pressure iOS touch report pressure===0 during active contact -> 0.5 fallback
        const pressure = isContact && rawPressure === 0 ? 0.5 : rawPressure;
        // Monotonic hardware pressure detection: never flicker false when crossing exact 0.5 mid-stroke
        const hasPressure = (prev?.hasPressure ?? false) || (rawPressure > 0 && rawPressure !== 0.5);
        const rawDevId = event.persistentDeviceId;
        const persistentDeviceId =
          typeof rawDevId === 'number' && rawDevId > 0 ? rawDevId : prev?.persistentDeviceId;
        const isEraser =
          Boolean(forceEraser) ||
          (event.buttons & BUTTONS_ERASER_MASK) !== 0 ||
          event.button === BUTTON_ERASER ||
          (isUpOrCancel && Boolean(prev?.isEraser));
        // Monotonic trust: once an epoch is untrusted, never upgrade back to trusted
        const isTrusted = (trustedOverride ?? event.isTrusted) && (prev ? prev.isTrusted : true);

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
          hasPressure,
          altitudeAngle: normalizeAltitudeAngle(event),
          azimuthAngle: event.azimuthAngle || 0,
          tiltX: event.tiltX || 0,
          tiltY: event.tiltY || 0,
          twist: event.twist || 0,
          tangentialPressure: event.tangentialPressure || 0,
          button: event.button,
          buttons: event.buttons,
          isEraser,
          ...(persistentDeviceId ? { persistentDeviceId } : {}),
          timeStamp: prev ? Math.max(prev.timeStamp, event.timeStamp) : event.timeStamp,
          isTrusted,
        };
      };

      const syncCounts = () => {
        let nextTouches = 0;
        let nextPens = 0;
        for (const contact of contactsByKey.values()) {
          if (contact.deviceKind === 'touch') nextTouches++;
          else if (contact.deviceKind === 'pen') nextPens++;
        }
        const touchDelta = nextTouches - trackedTouches;
        if (touchDelta !== 0) {
          trackedTouches = nextTouches;
          elState.activeTouchCount = Math.max(0, (elState.activeTouchCount ?? 0) + touchDelta);
          adjustDocumentTouchCount(doc, touchDelta);
        }
        const penDelta = nextPens - trackedPens;
        if (penDelta !== 0) {
          trackedPens = nextPens;
          elState.activePenCount = Math.max(0, (elState.activePenCount ?? 0) + penDelta);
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
        if (contactsByKey.delete(key)) syncCounts();
      };

      const clearAll = () => {
        for (const [key, contact] of contactsByKey) releaseCapture(key, contact);
        contactsByKey.clear();
        startMaskByKey.clear();
        capturedKeys.clear();
        syncCounts();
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
        let hadTouch = false;
        for (const [key, contact] of entries) {
          if (contact.deviceKind === 'touch') hadTouch = true;
          releaseCapture(key, contact);
          startMaskByKey.delete(key);
          contactsByKey.delete(key);
          cancelled.push({ ...contact, buttons: 0, timeStamp: Math.max(contact.timeStamp, timeStamp) });
        }
        if (hadTouch) recordDocumentTouchTime(doc, timeStamp);
        syncCounts();
        emit('cancel', cancelled, event, cancelled, reason);
      };

      /** W101 / T68: single-pass >=4ms time-bucketed coalesced downsampling preserving oldest [0] and newest [last]. */
      const extractCoalesced = (event: ExtendedPointerEvent, prev: DirectContact, next: DirectContact): DirectContact[] => {
        const raw = event.getCoalescedEvents?.();
        if (!raw || raw.length <= 1) return [next];
        const len = raw.length;
        const mapped: DirectContact[] = [];
        let lastSample = prev;
        let lastT = -Infinity;
        for (let i = 0; i < len; i++) {
          const sample = raw[i] as ExtendedPointerEvent;
          if (len > MAX_COALESCED_PER_FRAME && i > 0 && i < len - 1 && sample.timeStamp - lastT < COALESCED_BUCKET_MS) {
            continue;
          }
          const s = normalize(sample, prev.epoch, lastSample, event.isTrusted && sample.isTrusted, next.isEraser);
          if (s) {
            mapped.push(s);
            lastSample = s;
            lastT = sample.timeStamp;
          }
        }
        if (mapped.length > MAX_COALESCED_PER_FRAME) mapped.splice(1, mapped.length - MAX_COALESCED_PER_FRAME);
        return mapped.length > 0 ? mapped : [next];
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
        // Global cancellation (window blur, pagehide, visibilitychange, pointerlockchange, IME, unprevented contextmenu)
        if (!event) {
          if (!contactsByKey.size) return;
          const timeStamp = cancelTime ?? (doc.defaultView?.performance ?? globalThis.performance)?.now() ?? 0;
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

        const extEvent = event as ExtendedPointerEvent;
        const canChord = isMouseOrPen(deviceKind);
        const isUp = eventType === 'pointerup';
        if (eventType === 'pointermove' || isUp) {
          const next = normalize(extEvent, prev.epoch, prev);
          if (!next) return;
          const buttons = event.buttons;
          const startMask = startMaskByKey.get(key) ?? 0;

          // W7 / W115: emit up when non-chorded pointer lifts OR initial button drops mid-chord
          const primaryReleased = isUp
            ? !(canChord && buttons && (startMask === 0 || (buttons & startMask) !== 0))
            : canChord && startMask !== 0 && buttons !== 0 && (buttons & startMask) === 0;
          if (primaryReleased) {
            removeKey(key);
            elState.lastPointerUpTime = event.timeStamp;
            if (deviceKind === 'touch') recordDocumentTouchTime(doc, event.timeStamp);
            emit('up', [next], event);
            return;
          }
          if (!isUp && canChord && !buttons && prev.buttons) {
            // Mouse/pen button released outside the window while uncaptured -> cancel cleanly (W7)
            cancelEntries([[key, prev]], 'platform-cancel', event.timeStamp, event);
            return;
          }

          contactsByKey.set(key, next);
          const isChord = isUp || (canChord && buttons !== prev.buttons);
          const coalesced = isUp ? [next] : extractCoalesced(extEvent, prev, next);
          emit(isChord ? 'chord' : 'move', [next], event, coalesced);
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
          const event = raw as ExtendedPointerEvent;
          // W119 / T78: Silent cross-document adoption recovery if adoptNode() moved target without calling handle.adopt()
          if (target.ownerDocument && target.ownerDocument !== doc) {
            clearAll();
            doc = target.ownerDocument;
            dispatcher = getDocumentDispatcher(doc);
            elState.projector?.invalidate?.();
          }

          const deviceKind = deviceKindOf(event);
          if ((allowedKinds && !allowedKinds.includes(deviceKind)) || dispatcher.isBlocked(event, target)) return;

          elState.lastPointerType = deviceKind;
          elState.lastPointerDownTime = event.timeStamp;
          if (deviceKind === 'touch') recordDocumentTouchTime(doc, event.timeStamp);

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

          // W124: Evict oldest contact with explicit cancel frame when active count hits MAX_ACTIVE_CONTACTS
          if (contactsByKey.size >= MAX_ACTIVE_CONTACTS) {
            let victim: readonly [string, DirectContact] | undefined;
            for (const entry of contactsByKey) {
              if (event.isTrusted || !entry[1].isTrusted) {
                victim = entry;
                break;
              }
            }
            if (!victim) return;
            cancelEntries([victim], 'platform-cancel', event.timeStamp, event);
          }

          let epoch = eventEpochs.get(event);
          if (!epoch) eventEpochs.set(event, (epoch = asContactEpoch(++epochSeq)));
          const contact = normalize(event, epoch);
          if (!contact) return;
          contactsByKey.set(key, contact);
          if (isMouseOrPen(deviceKind)) startMaskByKey.set(key, event.buttons);
          syncCounts();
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
