import type { CancelReason } from '@gestures/core';
import { bindPageVisibilityCancel, flatParent } from './sensor-state.js';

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
  setActive(listener: DispatcherListener, active: boolean, target?: Element): void;
}

const DISPATCHERS = /* @__PURE__ */ new WeakMap<Document, DocumentDispatcher>();
const DOC_POINTER_EVENTS = ['pointermove', 'pointerup', 'pointercancel', 'lostpointercapture'] as const;
const flatDepth = (el: Element | null | undefined): number => {
  let d = 0;
  for (; el; el = flatParent(el)) d++;
  return d;
};

/** Orders descendants before ancestors across light & shadow DOM via transitive flat-tree depth. */
function sortListeners(entries: Map<DispatcherListener, Element | undefined>): DispatcherListener[] {
  return entries.size <= 1
    ? [...entries.keys()]
    : [...entries]
        .map(([fn, el]) => [fn, flatDepth(el)] as const)
        .sort((a, b) => b[1] - a[1])
        .map(([fn]) => fn);
}

function createDocumentDispatcher(doc: Document): DocumentDispatcher {
  const activeListeners = new Map<DispatcherListener, Element | undefined>();
  const guards = new Set<PointerDownGuard>();
  let ordered: DispatcherListener[] = [];
  let armedController: AbortController | null = null;

  const broadcastCancel = (reason: CancelReason, timeStamp: number) => {
    ordered.forEach((listener) => listener(null, reason, timeStamp));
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
    isBlocked: (event, target) => [...guards].some((guard) => guard(event, target)),
    broadcastCancel,
    setActive(listener, active, target) {
      if (active) activeListeners.set(listener, target);
      else activeListeners.delete(listener);
      ordered = sortListeners(activeListeners);

      if (activeListeners.size > 0 && !armedController) {
        const signal = (armedController = new AbortController()).signal;
        const listen = (type: string, handler: EventListener, capture = false) => {
          doc.addEventListener(type, handler, { passive: true, capture, signal });
        };

        const onDocumentPointer = (event: Event) => {
          ordered.forEach((sub) => sub(event as PointerEvent));
        };
        // Bind all document pointer events in capture phase so child stopPropagation() never strands pointers
        DOC_POINTER_EVENTS.forEach((eventType) => listen(eventType, onDocumentPointer, true));

        // w3c/pointerevents#408: Cancel active contacts if an unprevented native contextmenu opens
        listen('contextmenu', (event) => {
          if (!event.defaultPrevented) broadcastCancel('platform-cancel', event.timeStamp);
        });
        // Entering or exiting pointer lock invalidates in-flight direct contacts
        listen('pointerlockchange', (event) => broadcastCancel('environment-change', event.timeStamp));
        bindPageVisibilityCancel(doc, (event) => broadcastCancel('window-blur', event.timeStamp), signal);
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
