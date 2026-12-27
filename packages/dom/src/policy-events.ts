import { bindPageVisibilityCancel, eventOrigin, getElementState, isEditableElement } from './sensor-state.js';

export interface PolicyEventState {
  readonly listenersAc: AbortController;
  suppressRightDragCtx: boolean;
  rightButtonDown: boolean;
  rightDragged: boolean;
  rightDragTimer: ReturnType<typeof setTimeout> | null;
  rightDragDocAc: AbortController | null;
  dragMode: 'none' | 'surface' | 'all';
  suppressDblClick: boolean;
  suppressMiddleClick: boolean;
  suppressSideButtons: boolean;
  suppressTouchCtx: boolean;
}

export function clearRightDrag(stack: PolicyEventState): void {
  stack.rightDragged = false;
  if (stack.rightDragTimer !== null) {
    clearTimeout(stack.rightDragTimer);
    stack.rightDragTimer = null;
  }
  if (stack.rightDragDocAc) {
    stack.rightDragDocAc.abort();
    stack.rightDragDocAc = null;
  }
}

function isMouseContextMenu(ev: Event): boolean {
  const rawPtr = (ev as MouseEvent & { readonly pointerType?: string }).pointerType;
  const mozInputSource = (ev as MouseEvent & { readonly mozInputSource?: number }).mozInputSource;
  return rawPtr !== undefined ? rawPtr === 'mouse' : mozInputSource === undefined || mozInputSource === 1;
}

/** Manages the post-release right-drag contextmenu suppression window across the document. */
export function syncRightDragWindow(
  doc: Document | null,
  stack: PolicyEventState,
  isRightMouseActive: boolean,
  anyActive: boolean,
): void {
  if (!stack.suppressRightDragCtx) {
    clearRightDrag(stack);
    return;
  }
  if (isRightMouseActive) {
    clearRightDrag(stack);
    stack.rightDragged = true;
  } else if (!anyActive && stack.rightDragged && stack.rightDragTimer === null) {
    // Disarm shortly after pointerup so a later unrelated right-click is never swallowed.
    // Bind a temporary capture-phase document listener so Windows right-drags releasing outside `el` are still suppressed.
    if (doc && !stack.rightDragDocAc) {
      const ac = (stack.rightDragDocAc = new AbortController());
      doc.addEventListener(
        'contextmenu',
        (ev) => {
          if (!ev.cancelable || isEditableElement(eventOrigin(ev)) || !isMouseContextMenu(ev)) return;
          clearRightDrag(stack);
          ev.preventDefault();
        },
        { capture: true, signal: ac.signal },
      );
    }
    stack.rightDragTimer = setTimeout(() => clearRightDrag(stack), 50);
  }
}

/** Binds non-scroll policy listeners once per PolicyStack under a single AbortSignal, gated by live stack flags. */
export function bindPolicyListeners(el: Element, stack: PolicyEventState): void {
  const signal = stack.listenersAc.signal;
  const opts: AddEventListenerOptions = { signal };
  const elState = getElementState(el);

  // macOS (`NSView rightMouseDown:`) and Linux/GTK fire `contextmenu` synchronously on `pointerdown(button: 2)`
  // BEFORE the pointer moves past slop (`anyActive` is still false), whereas Windows fires `contextmenu` AFTER `pointerup`.
  // Tracking `rightButtonDown` lets `suppressRightDragContextMenu` prevent macOS/Linux early `contextmenu` (avoiding
  // DocumentDispatcher's unprevented-contextmenu cancel) while preserving Windows stationary right-click menus.
  let rightReleaseAc: AbortController | null = null;
  const clearRightDown = () => {
    stack.rightButtonDown = false;
    rightReleaseAc?.abort();
    rightReleaseAc = null;
  };
  el.addEventListener(
    'pointerdown',
    (raw) => {
      const ev = raw as PointerEvent;
      if (
        stack.suppressRightDragCtx &&
        ev.pointerType === 'mouse' &&
        ev.button === 2 &&
        !isEditableElement(eventOrigin(ev))
      ) {
        clearRightDown();
        stack.rightButtonDown = true;
        const doc = el.ownerDocument;
        const ac = (rightReleaseAc = new AbortController());
        const docOpts: AddEventListenerOptions = { capture: true, passive: true, signal: ac.signal };
        const onRightRelease = (releaseRaw: Event) => {
          const releaseEv = releaseRaw as PointerEvent;
          if (releaseEv.pointerType !== 'mouse') return;
          if (releaseEv.type === 'pointerup' && releaseEv.button !== 2 && (releaseEv.buttons & 2) !== 0) return;
          clearRightDown();
        };
        const onRightMove = (moveRaw: Event) => {
          const moveEv = moveRaw as PointerEvent;
          if (moveEv.pointerType === 'mouse' && (moveEv.buttons & 2) === 0) clearRightDown();
        };
        doc.addEventListener('pointerup', onRightRelease, docOpts);
        doc.addEventListener('pointercancel', onRightRelease, docOpts);
        doc.addEventListener('pointermove', onRightMove, docOpts);
        bindPageVisibilityCancel(doc, clearRightDown, ac.signal);
      }
    },
    { capture: true, passive: true, signal },
  );
  signal.addEventListener('abort', clearRightDown, { once: true });

  el.addEventListener(
    'contextmenu',
    (ev) => {
      if (!ev.cancelable || isEditableElement(eventOrigin(ev))) return;
      const rawPtr = (ev as MouseEvent & { readonly pointerType?: string }).pointerType;
      if (stack.suppressTouchCtx) {
        // Explicit !== undefined prevents keyboard/AT contextmenu (pointerType: '') from falling back to stale lastPointerType.
        // When pointerType is absent (Safari / older engines), classify Gecko mozInputSource (2/3/5 touch/pen vs 0/1/4/6 non-touch)
        // and require active touch/pen contact or a release within the 500ms long-press window.
        const lastPtr = elState.lastPointerType;
        const mozInputSource = (ev as MouseEvent & { readonly mozInputSource?: number }).mozInputSource;
        const isTouchOrPen =
          rawPtr !== undefined
            ? rawPtr === 'touch' || rawPtr === 'pen'
            : mozInputSource === 2 ||
              mozInputSource === 3 ||
              mozInputSource === 5 ||
              (mozInputSource !== 0 &&
                mozInputSource !== 1 &&
                mozInputSource !== 4 &&
                mozInputSource !== 6 &&
                (lastPtr === 'touch' || lastPtr === 'pen') &&
                ((elState.activeTouchCount ?? 0) > 0 ||
                  (elState.activePenCount ?? 0) > 0 ||
                  (elState.lastPointerUpTime !== undefined &&
                    ev.timeStamp >= elState.lastPointerUpTime &&
                    ev.timeStamp - elState.lastPointerUpTime < 500)));
        if (isTouchOrPen) {
          ev.preventDefault();
          return;
        }
      }
      if (stack.suppressRightDragCtx && (stack.rightButtonDown || stack.rightDragged) && isMouseContextMenu(ev)) {
        clearRightDrag(stack);
        ev.preventDefault();
      }
    },
    opts,
  );

  el.addEventListener(
    'dragstart',
    (ev) => {
      if (stack.dragMode === 'none' || !ev.cancelable) return;
      if (stack.dragMode === 'surface' && isEditableElement(eventOrigin(ev))) return;
      ev.preventDefault();
    },
    opts,
  );

  el.addEventListener(
    'mousedown',
    (raw) => {
      if (!stack.suppressDblClick && !stack.suppressMiddleClick) return;
      const ev = raw as MouseEvent;
      if (!ev.cancelable || isEditableElement(eventOrigin(ev))) return;
      if (stack.suppressMiddleClick && ev.button === 1) {
        ev.preventDefault();
        return;
      }
      if (stack.suppressDblClick && ev.button === 0 && ev.detail > 1) {
        ev.preventDefault();
      }
    },
    opts,
  );

  el.addEventListener(
    'auxclick',
    (raw) => {
      if (!stack.suppressMiddleClick) return;
      const ev = raw as MouseEvent;
      if (ev.button === 1 && ev.cancelable && !isEditableElement(eventOrigin(ev))) ev.preventDefault();
    },
    opts,
  );

  const onSideUp = (raw: Event) => {
    if (!stack.suppressSideButtons) return;
    const ev = raw as MouseEvent;
    if ((ev.button === 3 || ev.button === 4) && ev.cancelable) ev.preventDefault();
  };
  el.addEventListener('mouseup', onSideUp, opts);
  el.addEventListener('pointerup', onSideUp, opts);
}
