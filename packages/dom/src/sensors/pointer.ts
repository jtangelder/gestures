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
  adjustDocumentPenCount,
  adjustDocumentTouchCount,
  docNow,
  eventOrigin,
  flatContains,
  getElementState,
  getSessionProjector,
  readModifiers,
  recordDocumentTouchTime,
} from '../sensor-state.js';

const MAX_ACTIVE_CONTACTS = 32;
const MAX_COALESCED_PER_FRAME = 32;
// W3C Pointer Events L3 button bitmask (32) and button index (5) for active stylus eraser end
const BUTTONS_ERASER_MASK = 32;
const BUTTON_ERASER = 5;
const BUTTON_MASK = [1, 4, 2, 8, 16, 32] as const;
const HALF_PI = Math.PI / 2;
const DEG_TO_RAD = Math.PI / 180;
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

/**
 * Derives spherical altitudeAngle from tiltX/tiltY when browsers omit altitudeAngle, and avoids
 * false flat-pen altitudeAngle===0 when tilt/azimuth are absent (internal to pointer/hover sensors).
 */
export function normalizeAltitudeAngle(event: ExtendedPointerEvent): number {
  const raw = event.altitudeAngle;
  if (raw && raw > 0) return raw;
  const tiltX = event.tiltX || 0;
  const tiltY = event.tiltY || 0;
  const maxTilt = Math.max(Math.abs(tiltX), Math.abs(tiltY));
  if (raw === 0 && (!!event.azimuthAngle || maxTilt >= 89)) return 0;
  if (maxTilt > 0) {
    if (maxTilt >= 90) return 0;
    return Math.atan2(1, Math.hypot(Math.tan(tiltX * DEG_TO_RAD), Math.tan(tiltY * DEG_TO_RAD)));
  }
  return HALF_PI;
}

const EPOCH_STATE_KEY = Symbol.for('@gestures/epoch-state:v1');
interface SharedEpochState {
  seq: number;
  readonly events: WeakMap<Event, ContactEpoch>;
}
const sharedEpochHost = globalThis as unknown as Record<symbol, SharedEpochState | undefined>;
// Share one ContactEpoch sequence and WeakMap per native pointerdown across nested surfaces AND multiple library copies
const sharedEpochState: SharedEpochState = (sharedEpochHost[EPOCH_STATE_KEY] ??= {
  seq: 0,
  events: /* @__PURE__ */ new WeakMap<Event, ContactEpoch>(),
});
const eventEpochs = sharedEpochState.events;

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
      const ownerSession = elState.connectingSession ?? null;
      const allowedKinds = options.allowedDeviceKinds;
      const contactsByKey = new Map<string, DirectContact>();
      const startMaskByKey = new Map<string, number>();
      const capturedKeys = new Set<string>();
      let trackedTouches = 0;
      let trackedPens = 0;
      let lastKeyKind: DeviceKind | '' = '';
      let lastKeyId = -1;
      let lastKey = '';

      const normalize = (
        event: ExtendedPointerEvent,
        epoch: ContactEpoch,
        prev?: DirectContact,
        trustedOverride = event.isTrusted,
        forceEraser?: boolean,
      ): DirectContact | null => {
        const cx = event.clientX;
        const cy = event.clientY;
        const projected = getSessionProjector(elState, ownerSession)?.projectPoint(cx, cy);
        if (projected === null && !prev) return null;
        const pt = projected === null ? prev : projected;
        const rawPressure = Number.isFinite(event.pressure) ? Math.max(0, Math.min(1, event.pressure)) : 0;
        const isUpEvent = event.type === 'pointerup';
        const persistentDeviceId =
          (event.persistentDeviceId ?? 0) > 0 ? event.persistentDeviceId : prev?.persistentDeviceId;

        const contact: DirectContact = {
          epoch,
          pointerId: event.pointerId,
          deviceKind: deviceKindOf(event),
          isPrimary: event.isPrimary,
          x: pt ? pt.x : cx,
          y: pt ? pt.y : cy,
          width: event.width > 0 ? event.width : 1,
          height: event.height > 0 ? event.height : 1,
          // Apple Pencil (USB-C) & non-pressure iOS touch report pressure===0 during active contact -> 0.5 fallback
          pressure:
            !isUpEvent && (event.buttons !== 0 || event.type === 'pointerdown') && rawPressure === 0 ? 0.5 : rawPressure,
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
            (isUpEvent && !!prev?.isEraser),
          timeStamp: prev ? Math.max(prev.timeStamp, event.timeStamp) : event.timeStamp,
          // Monotonic trust: once an epoch is untrusted, never upgrade back to trusted
          isTrusted: trustedOverride && (prev?.isTrusted ?? true),
        };
        if (persistentDeviceId) (contact as { persistentDeviceId?: number }).persistentDeviceId = persistentDeviceId;
        return contact;
      };

      const syncCounts = () => {
        let nextTouches = 0;
        let nextPens = 0;
        contactsByKey.forEach((contact) => {
          if (contact.deviceKind === 'touch') nextTouches++;
          else if (contact.deviceKind === 'pen') nextPens++;
        });
        if (nextTouches !== trackedTouches) {
          elState.activeTouchCount = Math.max(0, (elState.activeTouchCount ?? 0) + nextTouches - trackedTouches);
          adjustDocumentTouchCount(doc, nextTouches - trackedTouches);
          trackedTouches = nextTouches;
        }
        if (nextPens !== trackedPens) {
          elState.activePenCount = Math.max(0, (elState.activePenCount ?? 0) + nextPens - trackedPens);
          adjustDocumentPenCount(doc, nextPens - trackedPens);
          trackedPens = nextPens;
        }
        dispatcher.setActive(onDocumentEvent, contactsByKey.size > 0, target);
      };

      const dropContact = (key: string, contact = contactsByKey.get(key)): boolean => {
        const hadCapture = capturedKeys.delete(key);
        startMaskByKey.delete(key);
        const removed = contactsByKey.delete(key);
        if (hadCapture && contact) {
          const counts = elState.capturedCounts;
          const remaining = (counts?.get(contact.pointerId) ?? 1) - 1;
          if (remaining > 0) {
            counts?.set(contact.pointerId, remaining);
          } else {
            counts?.delete(contact.pointerId);
            try {
              if (!target.hasPointerCapture || target.hasPointerCapture(contact.pointerId)) {
                target.releasePointerCapture?.(contact.pointerId);
              }
            } catch {
              // Non-fatal if target was detached or capture already released by the UA
            }
          }
        }
        return removed;
      };

      const clearAll = () => {
        contactsByKey.forEach((contact, key) => dropContact(key, contact));
        syncCounts();
      };

      const allTrusted = (list: readonly DirectContact[]): boolean =>
        list.length === 1 ? (list[0] as DirectContact).isTrusted : list.every((c) => c.isTrusted);

      const emit = (
        phase: DirectContactFrame['phase'],
        changed: DirectContact[],
        event?: PointerEvent,
        coalesced: DirectContact[] = changed,
        cancelReason?: CancelReason,
        singleActive = false,
      ) => {
        const active =
          contactsByKey.size === 0 ? EMPTY_CONTACTS : singleActive ? changed : [...contactsByKey.values()];
        const frame: DirectContactFrame = {
          kind: 'direct',
          phase,
          timeStamp: (changed[0] as DirectContact).timeStamp,
          changed,
          active,
          coalesced,
          predicted: EMPTY_CONTACTS,
          isTrusted: (event?.isTrusted ?? true) && allTrusted(changed) && (singleActive || allTrusted(active)),
          modifiers: event ? readModifiers(event) : 0,
          nativeEvent: event,
        };
        if (cancelReason) (frame as { cancelReason?: CancelReason }).cancelReason = cancelReason;
        sink(frame);
      };

      /** Synthesize cancel coordinates from last valid sample (never bogus browser (0, 0)). */
      const cancelContacts = (
        reason: CancelReason,
        timeStamp: number,
        event?: PointerEvent,
        pred?: (contact: DirectContact, key: string) => boolean,
      ) => {
        const cancelled: DirectContact[] = [];
        contactsByKey.forEach((contact, key) => {
          if (!pred || pred(contact, key)) {
            if (contact.deviceKind === 'touch') recordDocumentTouchTime(doc, timeStamp);
            dropContact(key, contact);
            cancelled.push({ ...contact, buttons: 0, timeStamp: Math.max(contact.timeStamp, timeStamp) });
          }
        });
        if (cancelled.length) {
          syncCounts();
          emit('cancel', cancelled, event, cancelled, reason);
        }
      };

      const cancelKey = (key: string, event: PointerEvent, reason: CancelReason = 'platform-cancel') =>
        cancelContacts(reason, event.timeStamp, event, (_, candidateKey) => candidateKey === key);

      /** single-pass >=4ms time-bucketed coalesced downsampling preserving oldest [0] and newest [last]. */
      const extractCoalesced = (
        event: ExtendedPointerEvent,
        prev: DirectContact,
        next: DirectContact,
        singleFallback: DirectContact[],
      ): DirectContact[] => {
        const raw = event.getCoalescedEvents?.();
        if (!raw || raw.length <= 1) return singleFallback;
        const mapped: DirectContact[] = [];
        let lastSample = prev;
        let lastT = -Infinity;
        for (let i = 0; i < raw.length; i++) {
          const sample = raw[i] as ExtendedPointerEvent;
          if (
            raw.length > MAX_COALESCED_PER_FRAME &&
            i > 0 &&
            i < raw.length - 1 &&
            sample.timeStamp - lastT < COALESCED_BUCKET_MS
          ) {
            continue;
          }
          const s = normalize(
            sample,
            prev.epoch,
            lastSample,
            event.isTrusted && sample.isTrusted,
            next.isEraser,
          );
          if (s) {
            mapped.push((lastSample = s));
            lastT = sample.timeStamp;
          }
        }
        if (mapped.length > MAX_COALESCED_PER_FRAME) mapped.splice(1, mapped.length - MAX_COALESCED_PER_FRAME);
        return mapped.length ? mapped : singleFallback;
      };

      // Deferred post-slop pointer capture registered in multi-handle Set
      const captureCb = (epoch: ContactEpoch) => {
        contactsByKey.forEach((contact, key) => {
          if (contact.epoch === epoch && !capturedKeys.has(key) && target.isConnected && contact.buttons && contact.isTrusted) {
            try {
              target.setPointerCapture(contact.pointerId);
              capturedKeys.add(key);
              const counts = (elState.capturedCounts ??= new Map());
              counts.set(contact.pointerId, (counts.get(contact.pointerId) ?? 0) + 1);
            } catch {
              // Non-fatal if pointer locked, already lifted, or browser declined capture
            }
          }
        });
      };
      const taggedCaptureCb = Object.assign(captureCb, { owner: ownerSession });
      (elState.captureCallbacks ??= new Set()).add(taggedCaptureCb);

      // Key by `${deviceKind}:${pointerId}` (never bare pointerId or dense array): Firefox mouse uses pointerId=0,
      // and iOS WebKit seeds touch IDs via arc4random() wrapping UINT_MAX -> 1 without excluding mousePointerID=1.
      const contactKey = (kind: DeviceKind, ev: PointerEvent) => {
        if (kind === lastKeyKind && ev.pointerId === lastKeyId) return lastKey;
        lastKeyKind = kind;
        lastKeyId = ev.pointerId;
        return (lastKey = `${kind}:${ev.pointerId}`);
      };

      const onDocumentEvent: DispatcherListener = (event, cancelReason, cancelTime) => {
        // Global cancellation (window blur, pagehide, visibilitychange, pointerlockchange, IME, unprevented contextmenu)
        if (!event) {
          cancelContacts(cancelReason ?? 'platform-cancel', cancelTime ?? docNow(doc));
          return;
        }

        const eventType = event.type;
        // Detaching target while multi-touch is active cancels ALL tracked contacts on this surface
        if (eventType === 'lostpointercapture' && !target.isConnected) {
          cancelContacts('lost-capture', event.timeStamp, event, (contact) => event.isTrusted || !contact.isTrusted);
          return;
        }

        const deviceKind = deviceKindOf(event);
        const key = contactKey(deviceKind, event);
        const prev = contactsByKey.get(key);
        // Enforce isTrusted lock-in (block untrusted interference with trusted contacts)
        if (!prev || (prev.isTrusted && !event.isTrusted)) return;

        const extEvent = event as ExtendedPointerEvent;
        const canChord = isMouseOrPen(deviceKind);
        const isUp = eventType === 'pointerup';
        if (eventType === 'pointermove' || isUp) {
          const next = normalize(extEvent, prev.epoch, prev);
          if (!next) return;
          const buttons = event.buttons;
          const startMask = startMaskByKey.get(key) ?? 0;

          // W3C PE L3 §4.1.1: chorded mouse/pen button transitions fire `pointermove` (not `pointerup`),
          // so detect initial-button release via `(buttons & startMask) === 0` mid-chord as well as final `pointerup`.
          const primaryReleased = isUp
            ? !(canChord && buttons && (!startMask || (buttons & startMask) !== 0))
            : canChord && startMask && buttons && (buttons & startMask) === 0;
          if (primaryReleased) {
            if (dropContact(key)) syncCounts();
            elState.lastPointerUpTime = event.timeStamp;
            elState.lastPointerUpX = event.clientX;
            elState.lastPointerUpY = event.clientY;
            if (deviceKind === 'touch') recordDocumentTouchTime(doc, event.timeStamp);
            emit('up', [next], event);
            return;
          }
          if (!isUp && canChord && !buttons && prev.buttons) {
            // Mouse/pen button released outside the window while uncaptured -> cancel contact
            cancelKey(key, event);
            return;
          }

          contactsByKey.set(key, next);
          const changed = [next];
          emit(
            isUp || (canChord && buttons !== prev.buttons) ? 'chord' : 'move',
            changed,
            event,
            isUp ? changed : extractCoalesced(extEvent, prev, next, changed),
            undefined,
            contactsByKey.size === 1,
          );
        } else if (eventType === 'pointercancel') {
          // Blink CreatePointerCancelEvent() and WebKit out-of-band cancelPointer() zero clientX/Y to (0, 0);
          // cancelKey synthesizes cancel frames from `prev`'s last valid coordinates.
          cancelKey(key, event);
        } else {
          // WebKit PointerCaptureController::elementWasRemovedSlow() returns after the FIRST matching pointer when a
          // multi-touch child node unmounts (and Gecko zeroes lostpointercapture coords), so reap all replaceable contacts.
          const rawTarget = eventOrigin(event) as Node | null;
          const eventTarget = rawTarget === doc ? (event.target as Node | null) : rawTarget;
          if (eventTarget) {
            if (!eventTarget.isConnected || eventTarget === doc) {
              const surfaceHoldsCapture = (contact: DirectContact, candidateKey: string) =>
                eventTarget !== target &&
                capturedKeys.has(candidateKey) &&
                typeof target.hasPointerCapture === 'function' &&
                target.hasPointerCapture(contact.pointerId);
              if (surfaceHoldsCapture(prev, key)) return;
              cancelContacts(
                'lost-capture',
                event.timeStamp,
                event,
                (contact, candidateKey) => (event.isTrusted || !contact.isTrusted) && !surfaceHoldsCapture(contact, candidateKey),
              );
            } else if (
              capturedKeys.has(key) &&
              (eventTarget === target ||
                (typeof target.hasPointerCapture === 'function' &&
                  !target.hasPointerCapture(prev.pointerId) &&
                  !flatContains(target, eventTarget)))
            ) {
              cancelKey(key, event, 'lost-capture');
            }
          }
        }
      };

      const onPointerDown = (raw: Event) => {
        const event = raw as ExtendedPointerEvent;
        // Silent cross-document adoption recovery if adoptNode() moved target without calling handle.adopt()
        if (target.ownerDocument && target.ownerDocument !== doc) {
          if (contactsByKey.size > 0) cancelContacts('environment-change', docNow(doc));
          else clearAll();
          if (signal.aborted) return;
          dispatcher = getDocumentDispatcher((doc = target.ownerDocument));
          getSessionProjector(elState, ownerSession)?.invalidate?.();
        }

        const deviceKind = deviceKindOf(event);
        if ((allowedKinds && !allowedKinds.includes(deviceKind)) || dispatcher.isBlocked(event, target)) return;

        // Cold-boundary projector refresh before normalizing contact #1 of an idle session (zero pointermove / Finger-2 reflows)
        if (contactsByKey.size === 0 && !ownerSession?.isActive) {
          const proj = getSessionProjector(elState, ownerSession);
          proj?.invalidate?.();
          proj?.sync?.();
        }

        // Pre-validate trust replacement, 32-contact cap, and null projection before mutating shared elState/DOC_TOUCH_TIMES
        const canReplace = (contact: DirectContact) => event.isTrusted || !contact.isTrusted;
        const key = contactKey(deviceKind, event);
        const existing = contactsByKey.get(key);
        if (existing && !canReplace(existing)) return;
        const buttons = event.buttons;
        const btnMask = event.button >= 0 && event.button < BUTTON_MASK.length ? (BUTTON_MASK[event.button] ?? 0) : 0;
        const prevMask = startMaskByKey.get(key) ?? 0;
        // Only classify as a chord when the original pressed button is still held alongside a newly pressed button;
        // otherwise a missed pointerup left a stale contact that must be purged for this fresh primary press.
        const chordBase =
          existing && prevMask && (buttons & prevMask) !== 0 && btnMask !== 0 && (btnMask & prevMask) === 0
            ? existing
            : undefined;
        let victimKey: string | undefined;
        if (!existing && contactsByKey.size >= MAX_ACTIVE_CONTACTS) {
          contactsByKey.forEach((contact, candidateKey) => {
            if (!victimKey && canReplace(contact)) victimKey = candidateKey;
          });
          if (!victimKey) return;
        }

        let epoch = chordBase?.epoch ?? eventEpochs.get(event);
        if (!epoch) eventEpochs.set(event, (epoch = asContactEpoch(++sharedEpochState.seq)));
        const contact = normalize(event, epoch, chordBase);
        if (!contact) return;

        elState.lastPointerType = deviceKind;
        elState.lastMouseButton = deviceKind === 'mouse' ? event.button : -1;
        elState.lastPointerDownTime = event.timeStamp;
        if (deviceKind === 'touch') recordDocumentTouchTime(doc, event.timeStamp);

        if (chordBase) {
          contactsByKey.set(key, contact);
          emit('chord', [contact], event);
          return;
        }
        // Purge any duplicate/evicted contact, and on a fresh primary down invalidate all stale contacts of the same
        // deviceKind (valid multi-touch finger-walking uses isPrimary: false on subsequent fingers).
        cancelContacts(
          'platform-cancel',
          event.timeStamp,
          event,
          (candidate, candidateKey) =>
            candidateKey === key ||
            candidateKey === victimKey ||
            (event.isPrimary && candidate.deviceKind === deviceKind && canReplace(candidate)),
        );
        if (signal.aborted) return;

        contactsByKey.set(key, contact);
        if (isMouseOrPen(deviceKind)) startMaskByKey.set(key, btnMask || buttons);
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
