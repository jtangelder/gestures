import type { AttachPlugin } from '../attach.js';
import { getDocumentDispatcher } from '../dispatcher.js';
import { tagPlugin } from '../plugin-util.js';
import {
  bindPageVisibilityCancel,
  eventOrigin,
  flatParent,
  isEditableElement,
} from '../sensor-state.js';

const IME_POST_GUARD_MS = 100;

function flatContains(container: Element, node: Node | null): boolean {
  if (!node) return false;
  if (container === node || container.contains(node)) return true;
  let cur: Element | null = node.nodeType === 1 ? (node as Element) : node.parentElement;
  while (cur) {
    if (cur === container) return true;
    cur = flatParent(cur);
  }
  return false;
}

interface SharedInputGuards {
  refs: number;
  teardown: () => void;
}

const DOC_INPUT_GUARDS = /* @__PURE__ */ new WeakMap<Document, SharedInputGuards>();

/**
 * Internal ref-counted per-Document IME composition blocking (+ detached-target recovery & 100ms post-guard),
 * editable-descendant yield, stacked top-layer dialog:modal blocking (Shadow DOM safe),
 * and environment/dragstart/top-layer-toggle cancel guards.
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

    doc.addEventListener('fullscreenchange', onEnvironmentChange, passiveOpts);
    // Only cancel on top-layer popover/dialog toggles, never unrelated <details> accordions
    doc.addEventListener(
      'toggle',
      (event) => {
        const el = event.target as Element | null;
        if (el && (el.tagName === 'DIALOG' || el.hasAttribute?.('popover'))) onEnvironmentChange(event);
      },
      captureOpts,
    );
    const screenOrient = (win as (Window & { screen?: { orientation?: EventTarget } }) | null)?.screen?.orientation;
    screenOrient?.addEventListener?.('change', onEnvironmentChange, passiveOpts);

    const unregisterGuard = dispatcher.registerGuard((event, target) => {
      const originNode = eventOrigin(event) as Node | null;
      // Auto-recover if the composing input unmounted without firing compositionend (W119)
      if (composing && composingTarget && !composingTarget.isConnected) {
        resetComposing();
      }
      const postImeDt = event.timeStamp - lastCompositionEnd;
      if (composing || (postImeDt >= 0 && postImeDt < IME_POST_GUARD_MS)) {
        // Android Gboard keeps an IME composition session active across every word typed in `<input>`; scope IME
        // blocking to the composing element (or document-wide synthetic composition events) so external controls
        // such as a sibling "Send" button remain interactive during composition.
        const imeNode = composing ? composingTarget : lastComposingTarget;
        if (imeNode && imeNode !== doc && !imeNode.isConnected) {
          lastComposingTarget = null;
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
        // Fast-path live HTMLCollection tag lookup to avoid full `querySelectorAll('dialog:modal')` scan when no <dialog> exists
        if (typeof doc.getElementsByTagName === 'function' && doc.getElementsByTagName('dialog').length === 0) {
          return false;
        }
        const modals = doc.querySelectorAll('dialog:modal');
        if (!modals.length) return false;
        // Check the topmost stacked modal dialog across flat DOM / Shadow DOM boundaries
        const topModal = modals[modals.length - 1] as Element;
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
