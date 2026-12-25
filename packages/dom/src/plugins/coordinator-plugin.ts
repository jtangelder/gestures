import type { ContactEpoch, DirectContactFrame } from '@gestures/core';
import type { AttachPlugin } from '../attach.js';
import { getDocumentCoordinator } from '../coordinator.js';
import { tagPlugin } from '../plugin-util.js';
import { docNow, getElementState, isNonDirectPayload } from '../sensor-state.js';

/**
 * Pluggable per-Document transferable ownership coordinator (zero stopPropagation()):
 * arbitrates nested/overlapping gesture surfaces, 1F->2F subtree escalation, and voluntary boundary yields.
 */
export function coordinatorPlugin(): AttachPlugin {
  return tagPlugin('coordinator', (ctx) => {
    const coordinator = getDocumentCoordinator(ctx.target.ownerDocument);
    const elState = getElementState(ctx.target);
    const activeEpochs = new Set<ContactEpoch>();
    const activeDirectRecognizers = new Set<string>();
    const nonDirectRecognizers = new Set<string>();
    let primaryEpoch: ContactEpoch | null = null;
    let lastDirectFrame: DirectContactFrame | null = null;
    let reanchorEpoch: ContactEpoch | null = null;
    let suppressDiscreteEpoch: ContactEpoch | null = null;
    let nonDirectDispatch = false;

    ctx.session.updateOptions({
      onYieldBoundary: (dx, dy, timeStamp, isTrusted) =>
        primaryEpoch !== null
          ? coordinator.yieldBoundary(primaryEpoch, ctx.target, dx, dy, timeStamp, isTrusted)
          : false,
    });

    const surfaceId = ctx.session.surfaceId;
    const unsubCoordinator = coordinator.registerSurface(ctx.target, surfaceId, {
      onDeny: () => ctx.session.cancelAll('arbitration-denied'),
      onPreempt: () => ctx.session.cancelAll('escalated'),
      onYieldReceive: (dx, dy, timeStamp, isTrusted) => {
        const ts = timeStamp ?? docNow(ctx.target.ownerDocument);
        const prevNonDirect = nonDirectDispatch;
        nonDirectDispatch = true;
        try {
          ctx.session.dispatch({
            kind: 'semantic',
            action: 'nudge',
            deltaX: dx,
            deltaY: dy,
            timeStamp: ts,
            isTrusted: isTrusted ?? true,
          });
        } finally {
          nonDirectDispatch = prevNonDirect;
        }
        // Re-anchor ancestor recognizers on the live contact so subsequent direct pointermove frames flow seamlessly
        // without double-counting the yielding frame (including same-ms down+move) or firing a stray discrete tap.
        if (primaryEpoch !== null && lastDirectFrame && lastDirectFrame.active.length > 0) {
          suppressDiscreteEpoch = primaryEpoch;
          if (timeStamp !== undefined && lastDirectFrame.timeStamp <= timeStamp) {
            reanchorEpoch = primaryEpoch;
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
    ctx.signal.addEventListener(
      'abort',
      () => {
        for (const e of activeEpochs) coordinator.leaveEpoch(e, surfaceId);
        activeEpochs.clear();
        activeDirectRecognizers.clear();
        nonDirectRecognizers.clear();
        unsubCoordinator();
      },
      { once: true },
    );

    const pruneStaleEpochs = (active: readonly { readonly epoch: ContactEpoch }[]) => {
      for (const e of activeEpochs) {
        let live = false;
        for (let i = 0; i < active.length; i++) {
          if ((active[i] as { readonly epoch: ContactEpoch }).epoch === e) {
            live = true;
            break;
          }
        }
        if (!live) {
          activeEpochs.delete(e);
          coordinator.leaveEpoch(e, surfaceId);
        }
      }
    };

    const observeNewEpochs = (active: readonly { readonly epoch: ContactEpoch }[]) => {
      for (const c of active) {
        if (ctx.signal.aborted) return;
        if (activeEpochs.has(c.epoch)) continue;
        activeEpochs.add(c.epoch);
        coordinator.observe(c.epoch, surfaceId);
        if (activeDirectRecognizers.size === 0) continue;
        const outcome = coordinator.claim(c.epoch, surfaceId, {
          minContacts: Math.max(1, ctx.session.policy.minContacts ?? 1),
        });
        if (outcome === 'denied' || outcome === 'waiting-barrier') {
          ctx.session.cancelAll('arbitration-denied');
        }
      }
    };

    const nextDispatch = ctx.dispatch;
    ctx.dispatch = (frame) => {
      let outbound = frame;
      const isDirectContact = frame.kind === 'direct' && frame.phase !== 'hover';
      if (isDirectContact) {
        lastDirectFrame = frame;
        if (frame.phase === 'down') {
          pruneStaleEpochs(frame.active);
          observeNewEpochs(frame.active);
          primaryEpoch = frame.active[0]?.epoch ?? frame.changed[0]?.epoch ?? null;
        } else if (reanchorEpoch !== null && primaryEpoch === reanchorEpoch && frame.phase === 'move' && frame.active.length > 0) {
          reanchorEpoch = null;
          outbound = { ...frame, phase: 'down', changed: frame.active, coalesced: frame.active };
        }
      }
      const prevNonDirect = nonDirectDispatch;
      nonDirectDispatch = !isDirectContact;
      let committed: boolean;
      try {
        committed = nextDispatch(outbound);
      } finally {
        nonDirectDispatch = prevNonDirect;
      }
      if (isDirectContact && (frame.phase === 'up' || frame.phase === 'cancel')) {
        pruneStaleEpochs(frame.active);
        primaryEpoch = frame.active[0]?.epoch ?? null;
        if (frame.active.length === 0) {
          lastDirectFrame = null;
          reanchorEpoch = null;
          suppressDiscreteEpoch = null;
        }
      }
      return committed;
    };

    const nextEmit = ctx.emit;
    ctx.emit = (snapshot) => {
      const recId = snapshot.recognizerId as string;
      const isNonDirect = nonDirectDispatch || isNonDirectPayload(snapshot.payload) || nonDirectRecognizers.has(recId);
      if (isNonDirect) {
        if (snapshot.state === 'began' || snapshot.state === 'changed') nonDirectRecognizers.add(recId);
        else nonDirectRecognizers.delete(recId);
      } else {
        if (suppressDiscreteEpoch !== null && primaryEpoch === suppressDiscreteEpoch) {
          if (snapshot.state === 'began') {
            suppressDiscreteEpoch = null;
          } else if (snapshot.state === 'ended' && activeDirectRecognizers.size === 0) {
            elState.emitDenied = true;
            ctx.session.cancelAll('arbitration-denied');
            return;
          }
        }
        // Claim ownership across ALL active epochs atomically on continuous 'began' and discrete 'ended'
        if ((snapshot.state === 'began' || snapshot.state === 'ended') && activeEpochs.size > 0) {
          const minContacts = ctx.session.getRecognizer(snapshot.recognizerId)?.policy.minContacts ?? 1;
          const claimedEpochs: ContactEpoch[] = [];
          for (const epoch of [...activeEpochs]) {
            if (ctx.signal.aborted) return;
            const outcome = coordinator.claim(epoch, surfaceId, { minContacts });
            if (outcome === 'denied' || outcome === 'waiting-barrier') {
              for (const ep of claimedEpochs) coordinator.leaveEpoch(ep, surfaceId);
              elState.emitDenied = true;
              ctx.session.cancelAll('arbitration-denied', { suppressUncommittedBegan: snapshot.state === 'began' });
              return;
            }
            if (outcome === 'claimed') claimedEpochs.push(epoch);
          }
        }
        if (snapshot.state === 'began' || snapshot.state === 'changed') activeDirectRecognizers.add(recId);
        else activeDirectRecognizers.delete(recId);
      }
      if (!ctx.signal.aborted) nextEmit(snapshot);
    };
  });
}
