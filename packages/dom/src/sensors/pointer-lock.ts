import { readModifiers, type AbortSignalLike, type IndirectDeltaFrame, type InputFrame, type Sensor } from '@gestures/core';

const WARP_WINDOW_MS = 50;
const WARP_SPIKE_PX = 300;

/** Requests Pointer Lock with unadjustedMovement:true, Safari void return support, and W93 NotSupportedError fallback. */
export async function requestSmartPointerLock(target: Element): Promise<void> {
  const fn = (target as Element & { requestPointerLock?: (opts?: { unadjustedMovement?: boolean }) => Promise<void> | void })
    .requestPointerLock;
  if (typeof fn !== 'function') return;
  try {
    const res = fn.call(target, { unadjustedMovement: true });
    if (res && typeof (res as Promise<void>).then === 'function') await res;
  } catch (err) {
    // Cross-realm DOMException check (never rely strictly on instanceof Error across iframes)
    const name = err && typeof err === 'object' ? (err as { readonly name?: unknown }).name : undefined;
    if (name === 'NotSupportedError') {
      const fallback = fn.call(target);
      if (fallback && typeof (fallback as Promise<void>).then === 'function') await fallback;
      return;
    }
    throw err;
  }
}

/** Pointer Lock relative-delta sensor lazily binding document pointermove only while locked and guarding warp spikes. */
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

      let locked = false;
      let lockedAt = -Infinity;
      let seenFirstMove = false;
      let sessionTrusted = true;

      const disarmLockListeners = () => {
        lockAc?.abort();
        lockAc = null;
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
            const dx = ev.movementX ?? 0;
            const dy = ev.movementY ?? 0;
            const isFirst = !seenFirstMove;
            seenFirstMove = true;
            // Drop both first-move warp spikes (even past 50ms) and any >300px warp within 50ms of lock
            if ((isFirst || ev.timeStamp - lockedAt < WARP_WINDOW_MS) && Math.hypot(dx, dy) > WARP_SPIKE_PX) {
              return;
            }
            sessionTrusted = sessionTrusted && ev.isTrusted;
            const frame: IndirectDeltaFrame = {
              kind: 'indirect',
              modality: 'delta',
              phase: 'move',
              timeStamp: ev.timeStamp,
              deltaX: dx,
              deltaY: dy,
              isTrusted: sessionTrusted,
              modifiers: readModifiers(ev),
              nativeEvent: ev,
            };
            sink(frame);
          },
          { passive: true, signal: sig },
        );
      };

      // Sync initial lock state if sensor connects after pointer lock was already acquired
      if (isLockedToTarget()) {
        locked = true;
        lockedAt = globalThis.performance?.now() ?? 0;
        seenFirstMove = false;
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
            sessionTrusted = ev.isTrusted;
            armLockListeners();
          } else if (!nowLocked && locked) {
            locked = false;
            disarmLockListeners();
            const endFrame: IndirectDeltaFrame = {
              kind: 'indirect',
              modality: 'delta',
              phase: 'end',
              timeStamp: ev.timeStamp,
              deltaX: 0,
              deltaY: 0,
              isTrusted: sessionTrusted && ev.isTrusted,
              modifiers: 0,
              nativeEvent: ev,
            };
            sessionTrusted = true;
            sink(endFrame);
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
