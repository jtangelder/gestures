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
  onlyNonTouch?: boolean,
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
  broadcastCancel(reason: CancelReason, timeStamp: number, onlyNonTouch?: boolean): void;
  setActive(listener: DispatcherListener, active: boolean, target?: Element): void;
}

const DISPATCHERS = new WeakMap<Document, DocumentDispatcher>();
const DOC_POINTER_EVENTS = ['pointermove', 'pointerup', 'pointercancel', 'lostpointercapture'] as const;
const POS_CONTAINED_BY = 16; // Node.DOCUMENT_POSITION_CONTAINED_BY

function sortListeners(entries: Map<DispatcherListener, Element | undefined>): DispatcherListener[] {
  if (entries.size <= 1) return [...entries.keys()];
  return [...entries.entries()]
    .sort(([, a], [, b]) => {
      if (!a || !b || a === b || typeof a.compareDocumentPosition !== 'function') return 0;
      const pos = a.compareDocumentPosition(b);
      // Dispatch descendants before ancestors so inner surfaces arbitrate first
      if (pos & POS_CONTAINED_BY) return 1;
      if (pos & 8) return -1;
      return 0;
    })
    .map(([fn]) => fn);
}

function createDocumentDispatcher(doc: Document): DocumentDispatcher {
  const activeListeners = new Map<DispatcherListener, Element | undefined>();
  const guards = new Set<PointerDownGuard>();
  let armedController: AbortController | null = null;

  const broadcastCancel = (reason: CancelReason, timeStamp: number, onlyNonTouch = false) => {
    for (const listener of [...activeListeners.keys()]) listener(null, reason, timeStamp, onlyNonTouch);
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
    setActive(listener, active, target) {
      if (active) activeListeners.set(listener, target);
      else activeListeners.delete(listener);

      if (activeListeners.size > 0 && !armedController) {
        armedController = new AbortController();
        const win = doc.defaultView;
        const signal = armedController.signal;
        const listen = (host: EventTarget | null | undefined, type: string, handler: EventListener, capture = false) => {
          if (host && typeof host.addEventListener === 'function') {
            host.addEventListener(type, handler, { passive: true, capture, signal });
          }
        };

        const onDocumentPointer = (event: Event) => {
          for (const sub of sortListeners(activeListeners)) sub(event as PointerEvent);
        };
        // Bind all document pointer events in capture phase so child stopPropagation() never strands pointers
        for (const eventType of DOC_POINTER_EVENTS) {
          listen(doc, eventType, onDocumentPointer, true);
        }

        // W9 / W92: Cancel non-touch active drags if an unprevented native contextmenu opens
        listen(doc, 'contextmenu', (event) => {
          if (!event.defaultPrevented) broadcastCancel('platform-cancel', event.timeStamp, true);
        });
        // W125: Entering or exiting pointer lock invalidates in-flight direct contacts
        listen(doc, 'pointerlockchange', (event) => broadcastCancel('environment-change', event.timeStamp));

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
