import type { AbortSignalLike, IndirectDeltaFrame, InputFrame, Sensor } from '@gestures/core';
import { bindPageVisibilityCancel, docNow, readModifiers } from '../sensor-state.js';

const WARP_WINDOW_MS = 50;
const WARP_SPIKE_PX = 300;

/** Requests Pointer Lock with unadjustedMovement:true, Safari void return support, and NotSupportedError fallback. */
export async function requestSmartPointerLock(target: Element): Promise<void> {
  const fn = (target as Element & { requestPointerLock?: (opts?: { unadjustedMovement?: boolean }) => Promise<void> | void })
    .requestPointerLock;
  if (typeof fn !== 'function') return;
  try {
    const res = fn.call(target, { unadjustedMovement: true });
    if (res && typeof (res as Promise<void>).then === 'function') await res;
  } catch (err) {
    // Cross-realm DOMException check (never rely strictly on instanceof Error across iframes).
    // macOS Safari 18.4+ throws NotSupportedError for { unadjustedMovement: true } on built-in trackpads
    // when no external accessory mouse is attached (WebKit hasAccessoryMousePointingDevice()).
    const name = err && typeof err === 'object' ? (err as { readonly name?: unknown }).name : undefined;
    if (name === 'NotSupportedError') {
      const fallback = fn.call(target);
      if (fallback && typeof (fallback as Promise<void>).then === 'function') await fallback;
      return;
    }
    throw err;
  }
}

/**
 * Pointer Lock relative-delta sensor lazily binding document pointermove only while locked,
 * guarding warp spikes and NaN/(0,0) pings, synchronous moveBefore lock drops,
 * and blur/pagehide/visibility/pointerlockerror failsafes.
 */
export function pointerLockSensor(): Sensor<Element> {
  return {
    id: 'pointer-lock',
    connect(target: Element, sink: (frame: InputFrame) => void, signal: AbortSignalLike): void {
      if (signal.aborted) return;
      const doc = target.ownerDocument;
      const ac = new AbortController();
      let lockAc: AbortController | null = null;

      const isLockedToTarget = (): boolean => {
        const root = target.getRootNode?.() as (Document | ShadowRoot) | undefined;
        return root?.pointerLockElement === target || doc.pointerLockElement === target;
      };

      const now = (): number => docNow(doc);

      let locked = false;
      let lockedAt = -Infinity;
      let seenFirstMove = false;
      let emittedFirstMove = false;
      let sessionTrusted: boolean | null = null;

      const disarmLockListeners = () => {
        lockAc?.abort();
        lockAc = null;
      };

      const terminateLock = (phase: 'end' | 'cancel', timeStamp: number, ev?: Event) => {
        if (!locked) return;
        locked = false;
        emittedFirstMove = false;
        disarmLockListeners();
        const frame: IndirectDeltaFrame = {
          kind: 'indirect',
          modality: 'delta',
          phase,
          timeStamp,
          deltaX: 0,
          deltaY: 0,
          isTrusted: (sessionTrusted ?? true) && (ev ? ev.isTrusted : true),
          modifiers: 0,
          nativeEvent: ev,
        };
        sessionTrusted = null;
        sink(frame);
      };

      const armLockListeners = () => {
        disarmLockListeners();
        lockAc = new AbortController();
        const sig = lockAc.signal;
        doc.addEventListener(
          'pointermove',
          (raw) => {
            if (!locked) return;
            const ev = raw as PointerEvent;
            // Blink moveBefore() can synchronously drop pointer lock before pointerlockchange fires
            if (!isLockedToTarget()) {
              terminateLock('end', ev.timeStamp, ev);
              return;
            }
            if (sessionTrusted === true && !ev.isTrusted) return;
            const dx = ev.movementX ?? 0;
            const dy = ev.movementY ?? 0;
            // drop non-finite deltas and initial (0, 0) lock-entry pings before seenFirstMove
            if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
            if (!seenFirstMove && dx === 0 && dy === 0) return;
            const isFirst = !seenFirstMove;
            seenFirstMove = true;
            // Drop both first-move warp spikes (even past 50ms) and any >300px warp within 50ms of lock
            if ((isFirst || ev.timeStamp - lockedAt < WARP_WINDOW_MS) && Math.hypot(dx, dy) > WARP_SPIKE_PX) {
              return;
            }
            const phase: 'start' | 'move' = emittedFirstMove ? 'move' : 'start';
            emittedFirstMove = true;
            sessionTrusted = (sessionTrusted ?? ev.isTrusted) && ev.isTrusted;
            const frame: IndirectDeltaFrame = {
              kind: 'indirect',
              modality: 'delta',
              phase,
              timeStamp: ev.timeStamp,
              deltaX: dx,
              deltaY: dy,
              isTrusted: sessionTrusted,
              modifiers: readModifiers(ev),
              nativeEvent: ev,
            };
            sink(frame);
          },
          { capture: true, passive: true, signal: sig },
        );

        // Focus loss / pagehide / tab hide / pointerlockerror cancel active relative streams
        const onCancel = (ev: Event) => terminateLock('cancel', ev.timeStamp, ev);
        bindPageVisibilityCancel(doc, onCancel, sig);
        doc.addEventListener(
          'pointerlockerror',
          (ev) => {
            if (!isLockedToTarget()) terminateLock('cancel', ev.timeStamp, ev);
          },
          { passive: true, signal: sig },
        );
      };

      // Sync initial lock state if sensor connects after pointer lock was already acquired
      if (isLockedToTarget()) {
        locked = true;
        lockedAt = now();
        seenFirstMove = false;
        emittedFirstMove = false;
        armLockListeners();
      }

      doc.addEventListener(
        'pointerlockchange',
        (ev) => {
          const nowLocked = isLockedToTarget();
          if (nowLocked && !locked) {
            locked = true;
            lockedAt = ev.timeStamp;
            seenFirstMove = false;
            emittedFirstMove = false;
            sessionTrusted = ev.isTrusted;
            armLockListeners();
          } else if (!nowLocked && locked) {
            terminateLock('end', ev.timeStamp, ev);
          }
        },
        { passive: true, signal: ac.signal },
      );

      signal.addEventListener(
        'abort',
        () => {
          disarmLockListeners();
          ac.abort();
          if (locked && isLockedToTarget()) {
            try {
              doc.exitPointerLock?.();
            } catch {
              // Non-fatal if document already lost focus or exited pointer lock
            }
          }
          locked = false;
        },
        { once: true },
      );
    },
  };
}
