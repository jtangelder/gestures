import type { ContactEpoch, DirectContactFrame } from '@gestures/core';
import type { AttachPlugin } from '../attach.js';
import { getDocumentCoordinator } from '../coordinator.js';
import { tagPlugin } from '../plugin-util.js';
import { docNow } from '../sensor-state.js';

/**
 * Pluggable per-Document transferable ownership coordinator (zero stopPropagation()):
 * arbitrates nested/overlapping gesture surfaces, 1F->2F subtree escalation, and voluntary boundary yields.
 */
export function coordinatorPlugin(): AttachPlugin {
  return tagPlugin('coordinator', (ctx) => {
    const coordinator = getDocumentCoordinator(ctx.target.ownerDocument);
    let currentEpoch: ContactEpoch | null = null;
    let lastDirectFrame: DirectContactFrame | null = null;
    let reanchorEpoch: ContactEpoch | null = null;
    let suppressDiscreteEpoch: ContactEpoch | null = null;

    ctx.session.updateOptions({
      onYieldBoundary: (dx, dy, timeStamp, isTrusted) =>
        currentEpoch !== null
          ? coordinator.yieldBoundary(currentEpoch, ctx.target, dx, dy, timeStamp, isTrusted)
          : false,
    });

    const surfaceId = ctx.session.surfaceId;
    const unsubCoordinator = coordinator.registerSurface(ctx.target, surfaceId, {
      onDeny: () => ctx.session.cancelAll('arbitration-denied'),
      onPreempt: () => ctx.session.cancelAll('escalated'),
      onYieldReceive: (dx, dy, timeStamp, isTrusted) => {
        const ts = timeStamp ?? docNow(ctx.target.ownerDocument);
        ctx.session.dispatch({
          kind: 'semantic',
          action: 'nudge',
          deltaX: dx,
          deltaY: dy,
          timeStamp: ts,
          isTrusted: isTrusted ?? true,
        });
        // Re-anchor ancestor recognizers on the live contact so subsequent direct pointermove frames flow seamlessly
        // without double-counting the yielding frame or firing a stray discrete tap on immediate lift.
        if (currentEpoch !== null && lastDirectFrame && lastDirectFrame.active.length > 0) {
          suppressDiscreteEpoch = currentEpoch;
          if (timeStamp !== undefined && lastDirectFrame.timeStamp < timeStamp) {
            reanchorEpoch = currentEpoch;
          } else {
            ctx.session.dispatch({
              ...lastDirectFrame,
              phase: 'down',
              changed: lastDirectFrame.active,
              coalesced: lastDirectFrame.active,
            });
          }
        }
      },
    });
    ctx.signal.addEventListener('abort', unsubCoordinator, { once: true });

    const nextDispatch = ctx.dispatch;
    ctx.dispatch = (frame) => {
      let outbound = frame;
      if (frame.kind === 'direct') {
        lastDirectFrame = frame.phase === 'hover' ? lastDirectFrame : frame;
        const epoch = frame.active[0]?.epoch ?? frame.changed[0]?.epoch ?? null;
        if (frame.phase === 'down' && epoch !== null) {
          if (currentEpoch !== null && currentEpoch !== epoch) {
            coordinator.leaveEpoch(currentEpoch, surfaceId);
          }
          currentEpoch = epoch;
          coordinator.observe(epoch, surfaceId);
        } else if (reanchorEpoch !== null && currentEpoch === reanchorEpoch && frame.phase === 'move' && frame.active.length > 0) {
          reanchorEpoch = null;
          outbound = { ...frame, phase: 'down', changed: frame.active, coalesced: frame.active };
        }
      }
      const committed = nextDispatch(outbound);
      if (
        frame.kind === 'direct' &&
        (frame.phase === 'up' || frame.phase === 'cancel') &&
        frame.active.length === 0 &&
        currentEpoch !== null
      ) {
        coordinator.leaveEpoch(currentEpoch, surfaceId);
        currentEpoch = null;
        lastDirectFrame = null;
        reanchorEpoch = null;
        suppressDiscreteEpoch = null;
      }
      return committed;
    };

    const nextEmit = ctx.emit;
    ctx.emit = (snapshot) => {
      if (suppressDiscreteEpoch !== null && currentEpoch === suppressDiscreteEpoch) {
        if (snapshot.state === 'began') {
          suppressDiscreteEpoch = null;
        } else if (snapshot.state === 'ended' && !ctx.session.isActive) {
          ctx.session.cancelAll('arbitration-denied');
          return;
        }
      }
      // Claim ownership on continuous 'began' and discrete 'ended' (e.g. nested tap/swipe) using the winning recognizer's minContacts
      if ((snapshot.state === 'began' || snapshot.state === 'ended') && currentEpoch !== null) {
        const minContacts = ctx.session.getRecognizer(snapshot.recognizerId)?.policy.minContacts ?? 1;
        const outcome = coordinator.claim(currentEpoch, surfaceId, { minContacts });
        if (outcome === 'denied' || outcome === 'waiting-barrier') {
          ctx.session.cancelAll('arbitration-denied');
          return;
        }
      }
      nextEmit(snapshot);
    };
  });
}
