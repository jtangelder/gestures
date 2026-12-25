import type { GestureSession } from '@gestures/core';
import type { AttachPlugin } from '../attach.js';
import { tagPlugin } from '../plugin-util.js';
import { applySurfacePolicy, type StyleableElement, type SurfacePolicyOptions } from '../policy.js';
import {
  getDocSelection,
  getElementState,
  isAssistiveClick,
  isEditableElement,
  isNonDirectPayload,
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
    let activeMode = SESSION_TOUCH_ACTION_MODES.get(ctx.session) ?? options.touchActionMode ?? ctx.touchActionMode;
    // Claim exclusive touch-action ownership so base attach() never writes inline touch-action alongside this lease
    ctx.claimTouchActionOwnership();
    const lease = applySurfacePolicy(target as StyleableElement, ctx.session.policy, {
      ...options,
      touchActionMode: activeMode,
    });
    ctx.session.updateOptions({
      onPolicyChange: (policy) => {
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
    let nonDirectDispatch = false;
    const activeDirectRecognizers = new Set<string>();
    const nonDirectRecognizers = new Set<string>();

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

    const armClickSuppress = () => {
      disarmClickSuppress();
      armedClickSuppress = true;
      clickDoc = target.ownerDocument;
      clickDoc.addEventListener('click', onDocClick, { capture: true });
      disarmTimer = setTimeout(disarmClickSuppress, 0);
    };

    ctx.signal.addEventListener(
      'abort',
      () => {
        disarmClickSuppress();
        activeDirectRecognizers.clear();
        nonDirectRecognizers.clear();
        lease.release();
      },
      { once: true },
    );

    const syncActiveState = () => {
      if (!ctx.session.isActive) {
        activeDirectRecognizers.clear();
        nonDirectRecognizers.clear();
      }
      const active = activeDirectRecognizers.size > 0;
      // Clear accidental slop-window micro-selection upon direct gesture commit if no selection existed before down
      if (active && !wasActive && !hadSelectionAtDown && !elState.selectionYielded) {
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
      const prevNonDirect = nonDirectDispatch;
      nonDirectDispatch = !isDirectContact;
      if (isDirectContact) {
        const first = frame.changed[0] ?? frame.active[0];
        if (frame.phase === 'down' && frame.active.length === frame.changed.length) {
          const sel = getDocSelection(target.ownerDocument);
          hadSelectionAtDown = Boolean(sel && !sel.isCollapsed);
          wasActiveNonTouch = false;
          inNonTouchStroke = Boolean(first && first.deviceKind !== 'touch');
        }

        let committed: boolean;
        try {
          committed = nextDispatch(frame);
        } finally {
          nonDirectDispatch = prevNonDirect;
        }
        syncActiveState();

        if (frame.phase === 'up' && frame.active.length === 0) {
          inNonTouchStroke = false;
          if (wasActiveNonTouch && first?.button === 0) {
            wasActiveNonTouch = false;
            armClickSuppress();
          }
        } else if (frame.phase === 'cancel' && frame.active.length === 0) {
          inNonTouchStroke = false;
          wasActiveNonTouch = false;
        }
        return committed;
      }
      let committed: boolean;
      try {
        committed = nextDispatch(frame);
      } finally {
        nonDirectDispatch = prevNonDirect;
      }
      syncActiveState();
      return committed;
    };

    const nextEmit = ctx.emit;
    ctx.emit = (snapshot) => {
      const prevDenied = Boolean(elState.emitDenied);
      elState.emitDenied = false;
      let denied = false;
      try {
        nextEmit(snapshot);
        denied = Boolean(elState.emitDenied);
      } finally {
        elState.emitDenied = prevDenied;
      }
      const recId = snapshot.recognizerId as string;
      const isNonDirect = nonDirectDispatch || isNonDirectPayload(snapshot.payload) || nonDirectRecognizers.has(recId);
      if (isNonDirect) {
        if (snapshot.state === 'began' || snapshot.state === 'changed') nonDirectRecognizers.add(recId);
        else nonDirectRecognizers.delete(recId);
      } else {
        if (!denied && (snapshot.state === 'began' || snapshot.state === 'changed')) {
          activeDirectRecognizers.add(recId);
        } else {
          activeDirectRecognizers.delete(recId);
        }
        // Arm post-drag click suppression only when an accepted direct gesture became active (or a discrete swipe
        // recognized) during the current non-touch stroke — never from hover or an unrelated indirect wheel tail.
        if (
          !denied &&
          inNonTouchStroke &&
          (snapshot.state === 'began' ||
            snapshot.state === 'changed' ||
            (snapshot.state === 'ended' && snapshot.kind.endsWith('swipe')))
        ) {
          wasActiveNonTouch = true;
        }
      }
      // Also sync here for direct session.dispatch() paths (e.g. coordinator onYieldReceive) that bypass ctx.dispatch
      syncActiveState();
    };

    const nextUpdate = ctx.update;
    ctx.update = (patch) => {
      if (patch.touchActionMode) {
        activeMode = patch.touchActionMode;
        SESSION_TOUCH_ACTION_MODES.set(ctx.session, activeMode);
      }
      nextUpdate(patch);
      lease.update(ctx.session.policy, { touchActionMode: activeMode });
      syncActiveState();
    };
  });
}
