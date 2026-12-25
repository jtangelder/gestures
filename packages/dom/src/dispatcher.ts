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
    : [...entries].sort((a, b) => flatDepth(b[1]) - flatDepth(a[1])).map(([fn]) => fn);
}

function createDocumentDispatcher(doc: Document): DocumentDispatcher {
  const activeListeners = new Map<DispatcherListener, Element | undefined>();
  const guards = new Set<PointerDownGuard>();
  let ordered: DispatcherListener[] = [];
  let armedController: AbortController | null = null;

  const broadcastCancel = (reason: CancelReason, timeStamp: number) => {
    let firstErr: unknown;
    let hasErr = false;
    const snapshot = ordered;
    for (let i = 0; i < snapshot.length; i++) {
      const fn = snapshot[i];
      if (!fn || !activeListeners.has(fn)) continue;
      try {
        fn(null, reason, timeStamp);
      } catch (err) {
        if (!hasErr) {
          firstErr = err;
          hasErr = true;
        }
      }
    }
    if (hasErr) throw firstErr;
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
      if (active ? activeListeners.has(listener) && activeListeners.get(listener) === target : !activeListeners.has(listener)) {
        return;
      }
      if (active) activeListeners.set(listener, target);
      else activeListeners.delete(listener);
      ordered = sortListeners(activeListeners);

      if (activeListeners.size > 0 && !armedController) {
        const signal = (armedController = new AbortController()).signal;
        const listen = (type: string, handler: EventListener, capture = false) =>
          doc.addEventListener(type, handler, { passive: true, capture, signal });

        const onDocumentPointer = (event: Event) => {
          let firstErr: unknown;
          let hasErr = false;
          const snapshot = ordered;
          for (let i = 0; i < snapshot.length; i++) {
            const sub = snapshot[i];
            if (!sub || !activeListeners.has(sub)) continue;
            try {
              sub(event as PointerEvent);
            } catch (err) {
              if (!hasErr) {
                firstErr = err;
                hasErr = true;
              }
            }
          }
          if (hasErr) throw firstErr;
        };
        // Bind all document pointer events in capture phase so child stopPropagation() never strands pointers
        DOC_POINTER_EVENTS.forEach((t) => listen(t, onDocumentPointer, true));

        // w3c/pointerevents#408: Cancel active contacts if an unprevented native contextmenu opens
        listen('contextmenu', (ev) => {
          if (!ev.defaultPrevented) broadcastCancel('platform-cancel', ev.timeStamp);
        });
        // Entering or exiting pointer lock invalidates in-flight direct contacts
        listen('pointerlockchange', (ev) => broadcastCancel('environment-change', ev.timeStamp));
        bindPageVisibilityCancel(doc, (ev) => broadcastCancel('window-blur', ev.timeStamp), signal);
      } else if (!activeListeners.size && armedController) {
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
