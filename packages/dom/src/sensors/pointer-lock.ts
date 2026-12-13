import type { AbortSignalLike, IndirectDeltaFrame, InputFrame, Sensor } from '@gestures/core';

const WARP_WINDOW_MS = 50;
const WARP_SPIKE_PX = 300;

/** Requests Pointer Lock with unadjustedMovement:true and W93 NotSupportedError fallback. */
export async function requestSmartPointerLock(target: Element): Promise<void> {
  const fn = (target as Element & { requestPointerLock?: (opts?: { unadjustedMovement?: boolean }) => Promise<void> | void }).requestPointerLock;
  if (typeof fn !== 'function') return;
  try {
    await fn.call(target, { unadjustedMovement: true });
  } catch (err) {
    if (err instanceof Error && err.name === 'NotSupportedError') {
      await fn.call(target);
      return;
    }
    throw err;
  }
}

/** Pointer Lock relative-delta sensor guarding first-50ms >300px warp spikes. */
export function pointerLockSensor(): Sensor<Element> {
  return {
    id: 'pointer-lock',
    connect(target: Element, sink: (frame: InputFrame) => void, signal: AbortSignalLike): void {
      if (signal.aborted) return;
      const doc = target.ownerDocument;
      const ac = new AbortController();
      let locked = false;
      let lockedAt = -Infinity;

      const isLockedToTarget = (): boolean => {
        const root = target.getRootNode() as Document | ShadowRoot;
        return root.pointerLockElement === target || doc.pointerLockElement === target;
      };

      doc.addEventListener(
        'pointerlockchange',
        (ev) => {
          const nowLocked = isLockedToTarget();
          if (nowLocked && !locked) {
            locked = true;
            lockedAt = ev.timeStamp;
          } else if (!nowLocked && locked) {
            locked = false;
            const endFrame: IndirectDeltaFrame = {
              kind: 'indirect',
              modality: 'delta',
              phase: 'end',
              timeStamp: ev.timeStamp,
              deltaX: 0,
              deltaY: 0,
              isTrusted: ev.isTrusted,
              modifiers: 0,
              nativeEvent: ev,
            };
            sink(endFrame);
          }
        },
        { passive: true, signal: ac.signal },
      );

      doc.addEventListener(
        'pointermove',
        (raw) => {
          if (!locked) return;
          const ev = raw as PointerEvent;
          const dx = ev.movementX ?? 0;
          const dy = ev.movementY ?? 0;
          // Drop first-50ms OS warp spikes >300px
          if (ev.timeStamp - lockedAt < WARP_WINDOW_MS && Math.hypot(dx, dy) > WARP_SPIKE_PX) return;
          const frame: IndirectDeltaFrame = {
            kind: 'indirect',
            modality: 'delta',
            phase: 'move',
            timeStamp: ev.timeStamp,
            deltaX: dx,
            deltaY: dy,
            isTrusted: ev.isTrusted,
            modifiers: 0,
            nativeEvent: ev,
          };
          sink(frame);
        },
        { passive: true, signal: ac.signal },
      );

      signal.addEventListener('abort', () => ac.abort(), { once: true });
    },
  };
}
