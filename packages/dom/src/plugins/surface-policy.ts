import type { AttachPlugin } from '../attach.js';
import { tagPlugin } from '../plugin-util.js';
import { applySurfacePolicy, type StyleableElement, type SurfacePolicyOptions } from '../policy.js';
import {
  getDocSelection,
  getElementState,
  isAssistiveClick,
  isEditableElement,
} from '../sensor-state.js';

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
    let activeMode = options.touchActionMode ?? ctx.touchActionMode;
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

    const disarmClickSuppress = () => {
      armedClickSuppress = false;
      if (disarmTimer !== null) {
        clearTimeout(disarmTimer);
        disarmTimer = null;
      }
    };

    const armClickSuppress = () => {
      disarmClickSuppress();
      armedClickSuppress = true;
      disarmTimer = setTimeout(disarmClickSuppress, 0);
    };

    // Bind on `target.ownerDocument` (capture phase) rather than `target`: per UI Events / Blink
    // `MouseEventManager::DispatchMouseClickIfNeeded` (W96), when a drag starts inside `target` and releases
    // outside `target`, the UA synthesizes `click` on their lowest common ancestor (e.g. a wrapping `<a href>`),
    // which never traverses `target`!
    target.ownerDocument.addEventListener(
      'click',
      (raw) => {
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
      },
      { capture: true, signal: ctx.signal },
    );

    ctx.signal.addEventListener(
      'abort',
      () => {
        disarmClickSuppress();
        lease.release();
      },
      { once: true },
    );

    const syncActiveState = () => {
      const active = ctx.session.isActive;
      // Clear accidental slop-window micro-selection upon gesture commit if no selection existed before down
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
      if (frame.kind === 'direct') {
        const first = frame.changed[0] ?? frame.active[0];
        if (frame.phase === 'down' && frame.active.length === frame.changed.length) {
          const sel = getDocSelection(target.ownerDocument);
          hadSelectionAtDown = Boolean(sel && !sel.isCollapsed);
          wasActiveNonTouch = false;
          inNonTouchStroke = Boolean(first && first.deviceKind !== 'touch');
        }
        const activeBefore = ctx.session.isActive;
        if (activeBefore && first && first.deviceKind !== 'touch') wasActiveNonTouch = true;

        const committed = nextDispatch(frame);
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
      const committed = nextDispatch(frame);
      syncActiveState();
      return committed;
    };

    const nextEmit = ctx.emit;
    ctx.emit = (snapshot) => {
      // Discrete `swipe()` recognizes on `pointerup` without entering continuous `session.isActive`; suppress the
      // trailing mouse click after a committed non-touch swipe while leaving discrete `tap()` clicks untouched.
      if (inNonTouchStroke && snapshot.state === 'ended' && snapshot.kind.endsWith('swipe')) {
        wasActiveNonTouch = true;
      }
      nextEmit(snapshot);
      // Also sync here for direct session.dispatch() paths (e.g. coordinator onYieldReceive) that bypass ctx.dispatch
      syncActiveState();
    };

    const nextUpdate = ctx.update;
    ctx.update = (patch) => {
      if (patch.touchActionMode) activeMode = patch.touchActionMode;
      nextUpdate(patch);
      lease.update(ctx.session.policy, { touchActionMode: activeMode });
      syncActiveState();
    };
  });
}
