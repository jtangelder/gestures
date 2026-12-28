import type { GestureSession } from '@gestures/core';
import type { AttachPlugin } from '../attach.js';
import { tagPlugin, trackDirectActivity } from '../plugin-util.js';
import { applySurfacePolicy, type StyleableElement, type SurfacePolicyOptions } from '../policy.js';
import {
  getDocSelection,
  getElementState,
  isAssistiveClick,
  isEditableElement,
} from '../sensor-state.js';
import type { TouchActionMode } from '../touch-action.js';

const SESSION_TOUCH_ACTION_MODES = /* @__PURE__ */ new WeakMap<GestureSession, TouchActionMode>();

/**
 * Full multi-property ref-counted SurfacePolicy plugin (touch-action, user-select, -webkit-user-select,
 * root drag selection lock, -webkit-touch-callout, -webkit-user-drag, editable exclusions, dragstart,
 * touch/pen contextmenu suppression, micro-selection cleanup, and post-drag mouse click suppression).
 */
export function surfacePolicyPlugin(options: SurfacePolicyOptions = {}): AttachPlugin {
  return tagPlugin('surface-policy', (ctx) => {
    const target = ctx.target;
    if (!('style' in target)) return;
    const elState = getElementState(target);
    const direct = trackDirectActivity(ctx);
    let activeMode = SESSION_TOUCH_ACTION_MODES.get(ctx.session) ?? options.touchActionMode ?? ctx.touchActionMode;
    let syncedMode = activeMode;
    // Claim exclusive touch-action ownership so base attach() never writes inline touch-action alongside this lease
    ctx.claimTouchActionOwnership();
    const lease = applySurfacePolicy(target as StyleableElement, ctx.session.policy, {
      ...options,
      touchActionMode: activeMode,
    });
    ctx.session.updateOptions({
      onPolicyChange: (policy) => {
        syncedMode = activeMode;
        lease.update(policy, { touchActionMode: activeMode });
        elState.sync?.forEach((fn) => fn());
      },
    });

    // One-shot post-drag desktop mouse click suppressor (preserves keyboard & AT clicks, auto-disarms next macrotask)
    let armedClickSuppress = false;
    let disarmTimer: ReturnType<typeof setTimeout> | null = null;
    let wasActiveNonTouch = false;
    let inNonTouchStroke = false;
    let wasActive = false;
    let hadSelectionAtDown = false;

    // Bind on `target.ownerDocument` (capture phase) lazily ONLY during the 0ms post-drag suppression window:
    // per UI Events / Blink `MouseEventManager::DispatchMouseClickIfNeeded`, when a drag releases outside `target`,
    // the UA synthesizes `click` on their lowest common ancestor (e.g. a wrapping `<a href>`), bypassing `target`.
    const onDocClick = (raw: Event) => {
      if (!armedClickSuppress) return;
      const ev = raw as MouseEvent & {
        readonly pointerId?: number;
        readonly pointerType?: string;
        readonly mozInputSource?: number;
      };
      // Never suppress keyboard Enter/Space or AT synthetic clicks
      if (isAssistiveClick(ev)) return;
      disarmClickSuppress();
      if (ev.cancelable) ev.preventDefault();
      // Isolated one-shot post-drag click suppression (NOT cross-tree pointer arbitration)
      ev.stopImmediatePropagation();
    };

    let clickDoc: Document | null = null;

    const disarmClickSuppress = () => {
      if (armedClickSuppress) {
        armedClickSuppress = false;
        clickDoc?.removeEventListener('click', onDocClick, { capture: true });
        clickDoc = null;
      }
      if (disarmTimer !== null) {
        clearTimeout(disarmTimer);
        disarmTimer = null;
      }
    };

    const armClickSuppress = (doc: Document | null = target.ownerDocument) => {
      if (!doc) return;
      disarmClickSuppress();
      armedClickSuppress = true;
      clickDoc = doc;
      clickDoc.addEventListener('click', onDocClick, { capture: true });
      disarmTimer = setTimeout(disarmClickSuppress, 0);
    };

    ctx.signal.addEventListener(
      'abort',
      () => {
        disarmClickSuppress();
        lease.release();
      },
      { once: true },
    );

    const syncActiveState = () => {
      const active = direct.hasActiveDirect();
      // Clear accidental slop-window micro-selection upon direct gesture commit if no selection existed before down
      if (active && !wasActive && !hadSelectionAtDown) {
        const doc = target.ownerDocument;
        const sel = getDocSelection(doc);
        if (sel && !sel.isCollapsed && !isEditableElement(doc.activeElement)) {
          sel.removeAllRanges();
        }
      }
      wasActive = active;
      lease.setActive(active);
    };

    const nextDispatch = ctx.dispatch;
    ctx.dispatch = (frame) => {
      const isDirectContact = frame.kind === 'direct' && frame.phase !== 'hover';
      const first = isDirectContact ? (frame.changed[0] ?? frame.active[0]) : undefined;
      const upDoc = target.ownerDocument;
      if (isDirectContact && frame.phase === 'down' && frame.active.length === frame.changed.length) {
        const sel = getDocSelection(upDoc);
        hadSelectionAtDown = Boolean(sel && !sel.isCollapsed);
        wasActiveNonTouch = false;
        inNonTouchStroke = Boolean(first && first.deviceKind !== 'touch');
      }

      try {
        return nextDispatch(frame);
      } finally {
        if (!ctx.signal.aborted) syncActiveState();
        if (isDirectContact && frame.active.length === 0) {
          if (frame.phase === 'up') {
            inNonTouchStroke = false;
            if (wasActiveNonTouch && first?.button === 0) {
              wasActiveNonTouch = false;
              armClickSuppress(upDoc);
            }
          } else if (frame.phase === 'cancel') {
            inNonTouchStroke = false;
            wasActiveNonTouch = false;
          }
        }
      }
    };

    const nextEmit = ctx.emit;
    ctx.emit = (snapshot) => {
      // Capture before nextEmit so re-entrant handle.trigger() inside onEmit or nonDirect cleanup on 'ended' never clobbers it
      const isDirect = direct.isDirectEmit(snapshot);
      const prevDenied = Boolean(elState.emitDenied);
      elState.emitDenied = false;
      let denied = false;
      try {
        nextEmit(snapshot);
        denied = Boolean(elState.emitDenied);
      } finally {
        elState.emitDenied = prevDenied;
        // Arm post-drag click suppression only when an accepted direct gesture became active (or a discrete swipe
        // recognized) during the current non-touch stroke — never from hover or an unrelated indirect wheel tail.
        if (
          !denied &&
          inNonTouchStroke &&
          isDirect &&
          (snapshot.state === 'began' ||
            snapshot.state === 'changed' ||
            (snapshot.state === 'ended' && snapshot.kind.endsWith('swipe')))
        ) {
          wasActiveNonTouch = true;
        }
        // Also sync here for direct session.dispatch() paths (e.g. coordinator onYieldReceive) that bypass ctx.dispatch
        syncActiveState();
      }
    };

    const nextUpdate = ctx.update;
    ctx.update = (patch) => {
      if (patch.touchActionMode) {
        activeMode = patch.touchActionMode;
        SESSION_TOUCH_ACTION_MODES.set(ctx.session, activeMode);
      }
      try {
        nextUpdate(patch);
      } finally {
        if (activeMode !== syncedMode) {
          syncedMode = activeMode;
          lease.update(ctx.session.policy, { touchActionMode: activeMode });
        }
        syncActiveState();
      }
    };
  });
}
