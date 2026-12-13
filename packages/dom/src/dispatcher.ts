import type { CancelReason } from '@gestures/core';

/**
 * Unified callback registered on DocumentDispatcher while a sensor has active contacts:
 * - When `event` is a PointerEvent, handle document-level move / up / cancel / lostpointercapture.
 * - When `event` is null, handle a global cancellation (blur, pagehide, visibilitychange, IME, etc.).
 */
export type DispatcherListener = (
  event: PointerEvent | null,
  cancelReason?: CancelReason,
  timeStamp?: number,
) => void;

/** Optional pluggable predicate checked on pointerdown (used by inputGuardsPlugin for IME & modal dialogs). */
export type PointerDownGuard = (event: PointerEvent, target: Element) => boolean;

/**
 * Single per-Document lazy dispatcher: arms global pointer and focus-loss listeners ONLY while
 * at least one sensor has active contacts, and supports pluggable pointerdown guards (IME & dialog:modal).
 */
export interface DocumentDispatcher {
  readonly isArmed: boolean;
  registerGuard(guard: PointerDownGuard): () => void;
  isBlocked(event: PointerEvent, target: Element): boolean;
  broadcastCancel(reason: CancelReason, timeStamp: number): void;
  setActive(listener: DispatcherListener, active: boolean): void;
}

const DISPATCHERS = new WeakMap<Document, DocumentDispatcher>();
const DOC_POINTER_EVENTS = ['pointermove', 'pointerup', 'pointercancel', 'lostpointercapture'] as const;

function createDocumentDispatcher(doc: Document): DocumentDispatcher {
  const activeListeners = new Set<DispatcherListener>();
  const guards = new Set<PointerDownGuard>();
  let armedController: AbortController | null = null;

  const broadcastCancel = (reason: CancelReason, timeStamp: number) => {
    for (const listener of activeListeners) listener(null, reason, timeStamp);
  };

  return {
    get isArmed() {
      return armedController !== null;
    },
    registerGuard(guard) {
      guards.add(guard);
      return () => {
        guards.delete(guard);
      };
    },
    isBlocked(event, target) {
      for (const guard of guards) {
        if (guard(event, target)) return true;
      }
      return false;
    },
    broadcastCancel,
    setActive(listener, active) {
      if (active) activeListeners.add(listener);
      else activeListeners.delete(listener);

      if (activeListeners.size > 0 && !armedController) {
        armedController = new AbortController();
        const win = doc.defaultView ?? globalThis;
        const signal = armedController.signal;
        const listen = (host: EventTarget, type: string, handler: EventListener, capture = false) =>
          host.addEventListener(type, handler, { passive: true, capture, signal });

        const onDocumentPointer = (event: Event) => {
          for (const sub of activeListeners) sub(event as PointerEvent);
        };
        // Bind document pointer events lazily; lostpointercapture uses capture phase to reap detached targets (W5)
        for (const eventType of DOC_POINTER_EVENTS) {
          listen(doc, eventType, onDocumentPointer, eventType === 'lostpointercapture');
        }

        const onWindowBlur = (event: Event) => broadcastCancel('window-blur', event.timeStamp);
        listen(win, 'blur', onWindowBlur);
        listen(win, 'pagehide', onWindowBlur);
        listen(doc, 'visibilitychange', (event) => {
          if (doc.visibilityState === 'hidden') onWindowBlur(event);
        });
      } else if (activeListeners.size === 0 && armedController) {
        armedController.abort();
        armedController = null;
      }
    },
  };
}

export function getDocumentDispatcher(doc: Document): DocumentDispatcher {
  let dispatcher = DISPATCHERS.get(doc);
  if (!dispatcher) DISPATCHERS.set(doc, (dispatcher = createDocumentDispatcher(doc)));
  return dispatcher;
}
