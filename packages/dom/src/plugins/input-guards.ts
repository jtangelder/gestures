import type { AttachPlugin } from '../attach.js';
import { getDocumentDispatcher } from '../dispatcher.js';
import { tagPlugin } from '../plugin-util.js';
import {
  bindPageVisibilityCancel,
  eventOrigin,
  flatContains,
  flatParent,
  isEditableElement,
  resolveElement,
} from '../sensor-state.js';

const IME_POST_GUARD_MS = 100;

/** Safely checks CSS Selectors L4 `:modal` (throws SyntaxError on Chrome/Firefox 90-104 and Safari 15.0-15.5). */
function isModalDialog(el: Element): boolean {
  try {
    return Boolean(el.matches?.(':modal'));
  } catch {
    // Baseline browsers without CSS Selectors L4 `:modal` support throw SyntaxError
    return false;
  }
}

/** Walks the flat tree from `node` to find an enclosing modal `<dialog>`, including inside Shadow DOM roots. */
function findModalAncestor(node: Node | null): Element | null {
  for (let cur = resolveElement(node); cur; cur = flatParent(cur)) {
    if (cur.tagName === 'DIALOG' && isModalDialog(cur)) return cur;
  }
  return null;
}

interface SharedInputGuards {
  refs: number;
  teardown: () => void;
}

const DOC_INPUT_GUARDS = /* @__PURE__ */ new WeakMap<Document, SharedInputGuards>();

/**
 * Internal ref-counted per-Document IME composition blocking (+ detached-target recovery & 100ms post-guard),
 * editable-descendant yield, stacked top-layer dialog:modal blocking (safe for surfaces inside modal shadow trees),
 * and environment/dragstart/modal-dialog-toggle cancel guards.
 */
export function bindInputGuards(doc: Document, signal: AbortSignal): () => void {
  if (signal.aborted) return () => {};

  let shared = DOC_INPUT_GUARDS.get(doc);
  if (!shared) {
    const dispatcher = getDocumentDispatcher(doc);
    // never fall back to opener globalThis on detached documents
    const win = doc.defaultView;
    const controller = new AbortController();
    const captureOpts: AddEventListenerOptions = { capture: true, passive: true, signal: controller.signal };
    const passiveOpts: AddEventListenerOptions = { passive: true, signal: controller.signal };

    let composing = false;
    let composingTarget: Node | null = null;
    let lastComposingTarget: Node | null = null;
    let lastCompositionEnd = -Infinity;

    doc.addEventListener(
      'compositionstart',
      (event) => {
        composing = true;
        composingTarget = eventOrigin(event) as Node | null;
        lastComposingTarget = composingTarget;
        dispatcher.broadcastCancel('ime-composition', event.timeStamp);
      },
      captureOpts,
    );
    doc.addEventListener(
      'compositionend',
      (event) => {
        composing = false;
        lastComposingTarget = (eventOrigin(event) as Node | null) ?? composingTarget;
        composingTarget = null;
        lastCompositionEnd = event.timeStamp;
      },
      captureOpts,
    );

    const resetComposing = () => {
      composing = false;
      composingTarget = null;
      lastComposingTarget = null;
      lastCompositionEnd = -Infinity;
    };
    bindPageVisibilityCancel(doc, resetComposing, controller.signal);

    const onEnvironmentChange = (event: Event) => dispatcher.broadcastCancel('environment-change', event.timeStamp);
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('orientationchange', onEnvironmentChange, passiveOpts);
      // Bubble-phase dragstart fail-safe: cancels only when native drag was NOT prevented by surface policy
      win.addEventListener(
        'dragstart',
        (event) => {
          if (!event.defaultPrevented) dispatcher.broadcastCancel('drag-start', event.timeStamp);
        },
        { capture: false, passive: true, signal: controller.signal },
      );
    }

    const openDialogs: Element[] = [];
    doc.addEventListener('fullscreenchange', onEnvironmentChange, passiveOpts);
    if ('onwebkitfullscreenchange' in doc && !('onfullscreenchange' in doc)) {
      (doc as EventTarget).addEventListener('webkitfullscreenchange', onEnvironmentChange, passiveOpts);
    }
    const pruneOpenDialogs = () => {
      for (let i = openDialogs.length - 1; i >= 0; i--) {
        const d = openDialogs[i] as Element;
        if (!d.isConnected || d.ownerDocument !== doc || !isModalDialog(d)) openDialogs.splice(i, 1);
      }
    };
    doc.addEventListener(
      'close',
      (event) => {
        const el = event.target as Element | null;
        if (el?.tagName === 'DIALOG') {
          const idx = openDialogs.indexOf(el);
          if (idx >= 0) {
            openDialogs.splice(idx, 1);
            onEnvironmentChange(event);
          }
        }
      },
      captureOpts,
    );
    // Only cancel on modal <dialog> toggles; non-modal popovers (e.g. toasts) and <details> do not block the page
    doc.addEventListener(
      'toggle',
      (event) => {
        const el = event.target as Element | null;
        if (!el || el.tagName !== 'DIALOG') return;
        for (let i = openDialogs.length - 1; i >= 0; i--) {
          const d = openDialogs[i] as Element;
          if (!d.isConnected || d.ownerDocument !== doc) openDialogs.splice(i, 1);
        }
        const idx = openDialogs.indexOf(el);
        const wasTracked = idx >= 0;
        if (wasTracked) openDialogs.splice(idx, 1);
        const newState = (event as Event & { readonly newState?: string }).newState;
        const isModal = isModalDialog(el);
        if (isModal && (newState === 'open' || newState === undefined)) {
          openDialogs.push(el);
          onEnvironmentChange(event);
        } else if (wasTracked) {
          onEnvironmentChange(event);
        }
      },
      captureOpts,
    );
    const screenOrient = (win as (Window & { screen?: { orientation?: EventTarget } }) | null)?.screen?.orientation;
    screenOrient?.addEventListener?.('change', onEnvironmentChange, passiveOpts);

    const unregisterGuard = dispatcher.registerGuard((event, target) => {
      const originNode = eventOrigin(event) as Node | null;
      // Auto-recover if the composing input unmounted or was adopted out without firing compositionend
      if (
        composing &&
        composingTarget &&
        composingTarget !== doc &&
        (!composingTarget.isConnected || composingTarget.ownerDocument !== doc)
      ) {
        resetComposing();
      }
      const postImeDt = event.timeStamp - lastCompositionEnd;
      if (composing || (postImeDt >= 0 && postImeDt < IME_POST_GUARD_MS)) {
        // Android Gboard keeps an IME composition session active across every word typed in `<input>`; scope IME
        // blocking to the composing element (or document-wide synthetic composition events) so external controls
        // such as a sibling "Send" button remain interactive during composition.
        const imeNode = composing ? composingTarget : lastComposingTarget;
        if (imeNode && imeNode !== doc && (!imeNode.isConnected || imeNode.ownerDocument !== doc)) {
          lastComposingTarget = null;
          lastCompositionEnd = -Infinity;
        } else {
          const imeEl = imeNode && imeNode.nodeType === 1 ? (imeNode as Element) : (imeNode?.parentElement ?? null);
          if (!imeNode || imeNode === doc || (imeEl !== null && (flatContains(imeEl, target) || flatContains(imeEl, originNode)))) {
            return true;
          }
        }
      }

      // Yield when pointerdown originates inside a nested editable control inside a non-editable gesture surface
      if (originNode && originNode !== target && !isEditableElement(target) && isEditableElement(originNode)) {
        return true;
      }

      try {
        // Fast-path live HTMLCollection tag lookup to avoid full `querySelectorAll('dialog:modal')` scan when no light-DOM <dialog> exists
        if (typeof doc.getElementsByTagName === 'function' && doc.getElementsByTagName('dialog').length === 0) {
          openDialogs.length = 0;
          return false;
        }
        const modals = doc.querySelectorAll('dialog:modal');
        if (!modals.length) {
          openDialogs.length = 0;
          return false;
        }
        // Prefer tracked top-layer open order over DOM tree order for stacked modals
        pruneOpenDialogs();
        // Sync any modal opened synchronously on this tick before its async `toggle` event fires
        for (let i = 0; i < modals.length; i++) {
          const m = modals[i] as Element;
          if (openDialogs.indexOf(m) < 0) openDialogs.push(m);
        }
        // Accept a target inside (or slotted into) a modal <dialog> living in a Shadow DOM tree above light-DOM modals
        const targetModal = findModalAncestor(target);
        if (
          targetModal &&
          targetModal.getRootNode?.()?.nodeType === 11 &&
          (!originNode || flatContains(targetModal, originNode))
        ) {
          return false;
        }
        const topModal = openDialogs[openDialogs.length - 1] as Element;
        return !flatContains(topModal, target) || (originNode !== null && !flatContains(topModal, originNode));
      } catch {
        return false;
      }
    });

    shared = {
      refs: 0,
      teardown() {
        controller.abort();
        unregisterGuard();
        DOC_INPUT_GUARDS.delete(doc);
      },
    };
    DOC_INPUT_GUARDS.set(doc, shared);
  }

  shared.refs++;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    signal.removeEventListener('abort', cleanup);
    if (shared && --shared.refs <= 0) shared.teardown();
  };
  signal.addEventListener('abort', cleanup, { once: true });
  return cleanup;
}

/** Attaches IME, editable-descendant, top-layer dialog:modal, and environment/dragstart input guards as an AttachPlugin. */
export function inputGuardsPlugin(): AttachPlugin {
  return tagPlugin('input-guards', (ctx) => {
    bindInputGuards(ctx.target.ownerDocument, ctx.signal);
  });
}
