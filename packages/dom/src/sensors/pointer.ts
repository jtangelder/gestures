import {
  asContactEpoch,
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
import {
  adjustDocumentTouchCount,
  docNow,
  eventOrigin,
  getElementState,
  readModifiers,
  recordDocumentTouchTime,
} from '../sensor-state.js';

const MAX_ACTIVE_CONTACTS = 32;
const MAX_COALESCED_PER_FRAME = 32;
// W3C Pointer Events L3 button bitmask (32) and button index (5) for active stylus eraser end
const BUTTONS_ERASER_MASK = 32;
const BUTTON_ERASER = 5;
const HALF_PI = Math.PI / 2;
const COALESCED_BUCKET_MS = 4;
const EMPTY_CONTACTS: readonly DirectContact[] = [];

export interface PointerSensorOptions {
  readonly allowedDeviceKinds?: readonly DeviceKind[];
}

type ExtendedPointerEvent = PointerEvent & {
  readonly altitudeAngle?: number;
  readonly azimuthAngle?: number;
  readonly persistentDeviceId?: number;
};

const isMouseOrPen = (kind: DeviceKind): boolean => kind === 'mouse' || kind === 'pen';
// empty pointerType represents an unrecognized device kind, never mislabeled as mouse
const deviceKindOf = (event: PointerEvent): DeviceKind => (event.pointerType || 'unknown') as DeviceKind;

/** avoids false flat-pen altitudeAngle===0 when tilt/azimuth are absent (internal to pointer/hover sensors). */
export function normalizeAltitudeAngle(event: ExtendedPointerEvent): number {
  const raw = event.altitudeAngle;
  return raw && raw > 0
    ? raw
    : raw === 0 && (!!event.azimuthAngle || Math.abs(event.tiltX || 0) >= 89 || Math.abs(event.tiltY || 0) >= 89)
      ? 0
      : HALF_PI;
}

let epochSeq = 0;
// Share one ContactEpoch per native pointerdown event so nested surfaces arbitrate the same contact
const eventEpochs = /* @__PURE__ */ new WeakMap<Event, ContactEpoch>();

/**
 * Hardened Pointer Events L3 sensor with stale primary purge, synthetic cancel coords,
 * multi-touch detached-target reaping, time-bucketed coalescing, stylus normalization,
 * cross-realm rebinding, LRU eviction cancel, and 32-contact cap.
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
        trusted = event.isTrusted,
        forceEraser?: boolean,
      ): DirectContact | null => {
        // pass clamp=true on move/up so active drags stay clamped inside letterboxed content rects
        const projected = elState.projector?.projectPoint(event.clientX, event.clientY, !!prev);
        // Guard null homography / out-of-content-rect projection: retain previous coords on move/up or drop down
        if (projected === null && !prev) return null;
        const pt = projected === null ? prev : projected;
        const rawPressure = Number.isFinite(event.pressure) ? Math.max(0, Math.min(1, event.pressure)) : 0;
        const isUpEv = event.type === 'pointerup';
        const persistentDeviceId =
          (event.persistentDeviceId ?? 0) > 0 ? event.persistentDeviceId : prev?.persistentDeviceId;

        return {
          epoch,
          pointerId: event.pointerId,
          deviceKind: deviceKindOf(event),
          isPrimary: event.isPrimary,
          x: pt ? pt.x : event.clientX,
          y: pt ? pt.y : event.clientY,
          width: event.width > 0 ? event.width : 1,
          height: event.height > 0 ? event.height : 1,
          // Apple Pencil (USB-C) & non-pressure iOS touch report pressure===0 during active contact -> 0.5 fallback
          pressure:
            !isUpEv && (event.buttons !== 0 || event.type === 'pointerdown') && rawPressure === 0 ? 0.5 : rawPressure,
          // Monotonic hardware pressure detection: never flicker false when crossing exact 0.5 mid-stroke
          hasPressure: !!prev?.hasPressure || (rawPressure > 0 && rawPressure !== 0.5),
          altitudeAngle: normalizeAltitudeAngle(event),
          azimuthAngle: event.azimuthAngle || 0,
          tiltX: event.tiltX || 0,
          tiltY: event.tiltY || 0,
          twist: event.twist || 0,
          tangentialPressure: event.tangentialPressure || 0,
          button: event.button,
          buttons: event.buttons,
          isEraser:
            !!forceEraser ||
            (event.buttons & BUTTONS_ERASER_MASK) !== 0 ||
            event.button === BUTTON_ERASER ||
            (isUpEv && !!prev?.isEraser),
          ...(persistentDeviceId ? { persistentDeviceId } : {}),
          timeStamp: prev ? Math.max(prev.timeStamp, event.timeStamp) : event.timeStamp,
          isTrusted: trusted && (prev?.isTrusted ?? true),
        };
      };

      const syncCounts = () => {
        let t = 0;
        let p = 0;
        contactsByKey.forEach((c) => {
          if (c.deviceKind === 'touch') t++;
          else if (c.deviceKind === 'pen') p++;
        });
        if (t !== trackedTouches) {
          elState.activeTouchCount = Math.max(0, (elState.activeTouchCount ?? 0) + t - trackedTouches);
          adjustDocumentTouchCount(doc, t - trackedTouches);
          trackedTouches = t;
        }
        if (p !== trackedPens) {
          elState.activePenCount = Math.max(0, (elState.activePenCount ?? 0) + p - trackedPens);
          trackedPens = p;
        }
        dispatcher.setActive(onDocumentEvent, contactsByKey.size > 0, target);
      };

      const dropContact = (key: string, contact = contactsByKey.get(key)): boolean => {
        if (capturedKeys.delete(key) && contact) {
          try {
            if (!target.hasPointerCapture || target.hasPointerCapture(contact.pointerId)) {
              target.releasePointerCapture?.(contact.pointerId);
            }
          } catch {
            // Non-fatal if target was detached or capture already released by the UA
          }
        }
        startMaskByKey.delete(key);
        return contactsByKey.delete(key);
      };

      const clearAll = () => {
        contactsByKey.forEach((c, k) => dropContact(k, c));
        syncCounts();
      };

      const allTrusted = (list: readonly DirectContact[]): boolean => list.every((c) => c.isTrusted);

      const emit = (
        phase: DirectContactFrame['phase'],
        changed: DirectContact[],
        event?: PointerEvent,
        coalesced: DirectContact[] = changed,
        cancelReason?: CancelReason,
      ) => {
        const active = [...contactsByKey.values()];
        sink({
          kind: 'direct',
          phase,
          timeStamp: (changed[0] as DirectContact).timeStamp,
          changed,
          active,
          coalesced,
          predicted: EMPTY_CONTACTS,
          isTrusted: (event?.isTrusted ?? true) && allTrusted(changed) && allTrusted(active),
          modifiers: event ? readModifiers(event) : 0,
          nativeEvent: event,
          ...(cancelReason ? { cancelReason } : {}),
        });
      };

      /** Synthesize cancel coordinates from last valid sample (never bogus browser (0, 0)). */
      const cancelContacts = (
        reason: CancelReason,
        timeStamp: number,
        event?: PointerEvent,
        pred?: (c: DirectContact, key: string) => boolean,
      ) => {
        const cancelled: DirectContact[] = [];
        contactsByKey.forEach((c, k) => {
          if (!pred || pred(c, k)) {
            if (c.deviceKind === 'touch') recordDocumentTouchTime(doc, timeStamp);
            dropContact(k, c);
            cancelled.push({ ...c, buttons: 0, timeStamp: Math.max(c.timeStamp, timeStamp) });
          }
        });
        if (cancelled.length) {
          syncCounts();
          emit('cancel', cancelled, event, cancelled, reason);
        }
      };

      const cancelKey = (key: string, event: PointerEvent, reason: CancelReason = 'platform-cancel') =>
        cancelContacts(reason, event.timeStamp, event, (_, k) => k === key);

      /** single-pass >=4ms time-bucketed coalesced downsampling preserving oldest [0] and newest [last]. */
      const extractCoalesced = (event: ExtendedPointerEvent, prev: DirectContact, next: DirectContact): DirectContact[] => {
        const raw = event.getCoalescedEvents?.();
        if (!raw || raw.length <= 1) return [next];
        const mapped: DirectContact[] = [];
        let lastSample = prev;
        let lastT = -Infinity;
        raw.forEach((sample, i) => {
          if (
            raw.length > MAX_COALESCED_PER_FRAME &&
            i > 0 &&
            i < raw.length - 1 &&
            sample.timeStamp - lastT < COALESCED_BUCKET_MS
          ) {
            return;
          }
          const s = normalize(
            sample as ExtendedPointerEvent,
            prev.epoch,
            lastSample,
            event.isTrusted && sample.isTrusted,
            next.isEraser,
          );
          if (s) {
            mapped.push((lastSample = s));
            lastT = sample.timeStamp;
          }
        });
        if (mapped.length > MAX_COALESCED_PER_FRAME) mapped.splice(1, mapped.length - MAX_COALESCED_PER_FRAME);
        return mapped.length ? mapped : [next];
      };

      // Deferred post-slop pointer capture registered in multi-handle Set
      const captureCb = (epoch: ContactEpoch) => {
        contactsByKey.forEach((contact, key) => {
          if (contact.epoch === epoch && !capturedKeys.has(key) && target.isConnected && contact.buttons && contact.isTrusted) {
            try {
              target.setPointerCapture(contact.pointerId);
              capturedKeys.add(key);
            } catch {
              // Non-fatal if pointer locked, already lifted, or browser declined capture
            }
          }
        });
      };
      (elState.captureCallbacks ??= new Set()).add(captureCb);

      const contactKey = (kind: DeviceKind, ev: PointerEvent) => `${kind}:${ev.pointerId}`;

      const onDocumentEvent: DispatcherListener = (event, cancelReason, cancelTime) => {
        // Global cancellation (window blur, pagehide, visibilitychange, pointerlockchange, IME, unprevented contextmenu)
        if (!event) {
          cancelContacts(cancelReason ?? 'platform-cancel', cancelTime ?? docNow(doc));
          return;
        }

        const eventType = event.type;
        // Detaching target while multi-touch is active cancels ALL tracked contacts on this surface
        if (eventType === 'lostpointercapture' && !target.isConnected) {
          cancelContacts('lost-capture', event.timeStamp, event);
          return;
        }

        const deviceKind = deviceKindOf(event);
        const key = contactKey(deviceKind, event);
        const prev = contactsByKey.get(key);
        if (!prev || (prev.isTrusted && !event.isTrusted)) return;

        const extEvent = event as ExtendedPointerEvent;
        const canChord = isMouseOrPen(deviceKind);
        const isUp = eventType === 'pointerup';
        if (eventType === 'pointermove' || isUp) {
          const next = normalize(extEvent, prev.epoch, prev);
          if (!next) return;
          const buttons = event.buttons;
          const startMask = startMaskByKey.get(key) ?? 0;

          // emit up when non-chorded pointer lifts OR initial button drops mid-chord
          const primaryReleased = isUp
            ? !(canChord && buttons && (!startMask || (buttons & startMask) !== 0))
            : canChord && startMask && buttons && (buttons & startMask) === 0;
          if (primaryReleased) {
            if (dropContact(key)) syncCounts();
            elState.lastPointerUpTime = event.timeStamp;
            if (deviceKind === 'touch') recordDocumentTouchTime(doc, event.timeStamp);
            emit('up', [next], event);
            return;
          }
          if (!isUp && canChord && !buttons && prev.buttons) {
            // Mouse/pen button released outside the window while uncaptured -> cancel cleanly
            cancelKey(key, event);
            return;
          }

          contactsByKey.set(key, next);
          emit(
            isUp || (canChord && buttons !== prev.buttons) ? 'chord' : 'move',
            [next],
            event,
            isUp ? [next] : extractCoalesced(extEvent, prev, next),
          );
        } else if (eventType === 'pointercancel') {
          cancelKey(key, event);
        } else {
          // lostpointercapture: reap detached nodes, detached child target === doc (all contacts on W5), or surface capture loss
          const rawTarget = eventOrigin(event) as Node | null;
          const eventTarget = rawTarget === doc ? (event.target as Node | null) : rawTarget;
          if (eventTarget) {
            if (!eventTarget.isConnected || eventTarget === doc) {
              cancelContacts('lost-capture', event.timeStamp, event, (c) => event.isTrusted || !c.isTrusted);
            } else if (eventTarget === target && capturedKeys.has(key)) {
              cancelKey(key, event, 'lost-capture');
            }
          }
        }
      };

      const onPointerDown = (raw: Event) => {
        const event = raw as ExtendedPointerEvent;
        // Silent cross-document adoption recovery if adoptNode() moved target without calling handle.adopt()
        if (target.ownerDocument && target.ownerDocument !== doc) {
          clearAll();
          dispatcher = getDocumentDispatcher((doc = target.ownerDocument));
          elState.projector?.invalidate?.();
        }

        const deviceKind = deviceKindOf(event);
        if ((allowedKinds && !allowedKinds.includes(deviceKind)) || dispatcher.isBlocked(event, target)) return;

        // Cold-boundary projector sync before normalizing contact #1 (zero pointermove reflows)
        elState.projector?.sync?.();

        const canReplace = (c: DirectContact) => event.isTrusted || !c.isTrusted;
        const key = contactKey(deviceKind, event);
        const existing = contactsByKey.get(key);
        if (existing && !canReplace(existing)) return;
        const isChord = Boolean(existing && isMouseOrPen(deviceKind));
        let victimKey: string | undefined;
        if (!existing && contactsByKey.size >= MAX_ACTIVE_CONTACTS) {
          contactsByKey.forEach((c, k) => {
            if (!victimKey && canReplace(c)) victimKey = k;
          });
          if (!victimKey) return;
        }

        let epoch = existing?.epoch ?? eventEpochs.get(event);
        if (!epoch) eventEpochs.set(event, (epoch = asContactEpoch(++epochSeq)));
        const contact = normalize(event, epoch, isChord ? existing : undefined);
        if (!contact) return;

        elState.lastPointerType = deviceKind;
        elState.lastMouseButton = deviceKind === 'mouse' ? event.button : -1;
        elState.lastPointerDownTime = event.timeStamp;
        if (deviceKind === 'touch') recordDocumentTouchTime(doc, event.timeStamp);

        if (isChord) {
          contactsByKey.set(key, contact);
          emit('chord', [contact], event);
          return;
        }
        if (existing) cancelKey(key, event);

        // A fresh primary down invalidates all stale leaked contacts of that deviceKind (W2)
        if (event.isPrimary) {
          cancelContacts('platform-cancel', event.timeStamp, event, (c) => c.deviceKind === deviceKind && canReplace(c));
        }

        // Evict oldest contact with explicit cancel frame when active count hits MAX_ACTIVE_CONTACTS
        if (victimKey) cancelKey(victimKey, event);

        contactsByKey.set(key, contact);
        if (isMouseOrPen(deviceKind)) startMaskByKey.set(key, event.buttons);
        syncCounts();
        emit('down', [contact], event);
      };

      target.addEventListener('pointerdown', onPointerDown, { passive: true });
      signal.addEventListener(
        'abort',
        () => {
          target.removeEventListener('pointerdown', onPointerDown);
          clearAll();
          elState.captureCallbacks?.delete(captureCb);
        },
        { once: true },
      );
    },
  };
}
