import type { CancelReason, ContactEpoch, DirectContactFrame } from '@gestures/core';
import type { AttachPlugin } from '../attach.js';
import { getDocumentCoordinator } from '../coordinator.js';
import { tagPlugin, trackDirectActivity } from '../plugin-util.js';
import { docNow, getElementState, recordSessionFrame } from '../sensor-state.js';

/**
 * Pluggable per-Document transferable ownership coordinator (zero stopPropagation()):
 * arbitrates nested/overlapping gesture surfaces, 1F->2F subtree escalation, and voluntary boundary yields.
 */
export function coordinatorPlugin(): AttachPlugin {
  return tagPlugin('coordinator', (ctx) => {
    let coordDoc = ctx.target.ownerDocument;
    let coordinator = getDocumentCoordinator(coordDoc);
    const elState = getElementState(ctx.target);
    const direct = trackDirectActivity(ctx);
    const activeEpochs = new Set<ContactEpoch>();
    const pendingEpochs = new Set<ContactEpoch>();
    let primaryEpoch: ContactEpoch | null = null;
    let lastDirectFrame: DirectContactFrame | null = null;
    let reanchorPending = false;
    let suppressDiscrete = false;
    let claimingBegan = false;
    let strokeCancelRecorded = false;

    const surfaceId = ctx.session.surfaceId;
    const cancelWithRecord = (
      reason: CancelReason,
      options?: { readonly suppressUncommittedBegan?: boolean; readonly forceRecord?: boolean },
    ) => {
      const shouldRecord =
        !strokeCancelRecorded &&
        (Boolean(options?.forceRecord) || ctx.session.isActive || ctx.session.isPending || claimingBegan);
      try {
        if (shouldRecord) {
          strokeCancelRecorded = true;
          recordSessionFrame(ctx.session, {
            kind: 'semantic',
            action: 'cancel',
            reason,
            timeStamp: lastDirectFrame?.timeStamp ?? docNow(coordDoc),
            isTrusted: lastDirectFrame?.isTrusted ?? true,
          });
        }
      } finally {
        ctx.session.cancelAll(reason, options);
      }
    };
    const registerOnCoordinator = () =>
      coordinator.registerSurface(ctx.target, surfaceId, {
        onDeny: () => cancelWithRecord('arbitration-denied', { suppressUncommittedBegan: claimingBegan }),
        onPreempt: () => cancelWithRecord('escalated', { suppressUncommittedBegan: claimingBegan }),
        onYieldReceive: (dx, dy, timeStamp, isTrusted) => {
          const ts = timeStamp ?? docNow(ctx.target.ownerDocument);
          const committed = direct.runNonDirect(() =>
            nextDispatch({
              kind: 'semantic',
              action: 'nudge',
              deltaX: dx,
              deltaY: dy,
              timeStamp: ts,
              isTrusted: isTrusted ?? true,
            }),
          );
          if (!committed) return false;
          // Re-anchor ancestor recognizers on the live contact so subsequent direct pointermove frames continue without a jump
          // without double-counting the yielding frame (including same-ms down+move) or firing a stray discrete tap.
          if (primaryEpoch !== null && lastDirectFrame && lastDirectFrame.active.length > 0) {
            suppressDiscrete = true;
            if (timeStamp !== undefined && lastDirectFrame.timeStamp <= timeStamp) {
              reanchorPending = true;
            } else {
              nextDispatch({
                ...lastDirectFrame,
                phase: 'down',
                changed: lastDirectFrame.active,
                coalesced: lastDirectFrame.active,
              });
            }
          }
          return true;
        },
      });

    let unsubCoordinator = registerOnCoordinator();

    const syncCoordinator = () => {
      const nextDoc = ctx.target.ownerDocument;
      if (!nextDoc || nextDoc === coordDoc) return;
      for (const e of activeEpochs) coordinator.leaveEpoch(e, surfaceId);
      for (const e of pendingEpochs) coordinator.leaveEpoch(e, surfaceId);
      activeEpochs.clear();
      pendingEpochs.clear();
      unsubCoordinator();
      coordDoc = nextDoc;
      coordinator = getDocumentCoordinator(coordDoc);
      unsubCoordinator = registerOnCoordinator();
    };

    ctx.session.updateOptions({
      onYieldBoundary: (dx, dy, timeStamp, isTrusted) =>
        primaryEpoch !== null
          ? coordinator.yieldBoundary(primaryEpoch, ctx.target, dx, dy, timeStamp, isTrusted, surfaceId)
          : false,
    });

    ctx.signal.addEventListener(
      'abort',
      () => {
        for (const e of activeEpochs) coordinator.leaveEpoch(e, surfaceId);
        for (const e of pendingEpochs) coordinator.leaveEpoch(e, surfaceId);
        activeEpochs.clear();
        pendingEpochs.clear();
        unsubCoordinator();
      },
      { once: true },
    );

    const clearPendingEpochs = () => {
      for (const e of pendingEpochs) {
        if (!activeEpochs.has(e)) coordinator.leaveEpoch(e, surfaceId);
      }
      pendingEpochs.clear();
    };

    const pruneStaleEpochs = (active: readonly { readonly epoch: ContactEpoch }[], retainPending = false) => {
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
          if (retainPending) pendingEpochs.add(e);
          else if (!pendingEpochs.has(e)) coordinator.leaveEpoch(e, surfaceId);
        }
      }
    };

    const observeNewEpochs = (active: readonly { readonly epoch: ContactEpoch }[]) => {
      const newlyClaimed: ContactEpoch[] = [];
      for (const c of active) {
        if (ctx.signal.aborted) return;
        if (activeEpochs.has(c.epoch)) continue;
        activeEpochs.add(c.epoch);
        coordinator.observe(c.epoch, surfaceId);
        if (!direct.hasActiveDirect()) continue;
        const outcome = coordinator.claim(c.epoch, surfaceId, {
          minContacts: direct.activeMinContacts(),
        });
        if (outcome !== 'claimed') {
          for (const ep of newlyClaimed) {
            coordinator.leaveEpoch(ep, surfaceId);
            coordinator.observe(ep, surfaceId);
          }
          cancelWithRecord('arbitration-denied');
          return;
        }
        newlyClaimed.push(c.epoch);
      }
    };

    const nextDispatch = ctx.dispatch;
    ctx.dispatch = (frame) => {
      syncCoordinator();
      let outbound = frame;
      const isDirectContact = frame.kind === 'direct' && frame.phase !== 'hover';
      if (isDirectContact) {
        lastDirectFrame = frame;
        if (frame.phase === 'down') {
          strokeCancelRecorded = false;
          if (!ctx.session.isPending) clearPendingEpochs();
          pruneStaleEpochs(frame.active);
          observeNewEpochs(frame.active);
          primaryEpoch = frame.active[0]?.epoch ?? frame.changed[0]?.epoch ?? null;
        } else if (reanchorPending && frame.phase === 'move' && frame.active.length > 0) {
          reanchorPending = false;
          strokeCancelRecorded = false;
          outbound = { ...frame, phase: 'down', changed: frame.active, coalesced: frame.active };
        }
        if (
          outbound.kind === 'direct' &&
          outbound.phase !== 'up' &&
          outbound.phase !== 'cancel' &&
          !direct.hasActiveDirect() &&
          activeEpochs.size > 0
        ) {
          for (const ep of activeEpochs) {
            if (!coordinator.canClaim(ep, surfaceId, { minContacts: frame.active.length })) {
              return false;
            }
          }
        }
      }
      try {
        return nextDispatch(outbound);
      } finally {
        if (isDirectContact && (frame.phase === 'up' || frame.phase === 'cancel')) {
          const keepPending = frame.active.length === 0 && ctx.session.isPending;
          pruneStaleEpochs(frame.active, keepPending);
          primaryEpoch = frame.active[0]?.epoch ?? null;
          if (frame.active.length === 0) {
            lastDirectFrame = null;
            reanchorPending = false;
            strokeCancelRecorded = false;
            if (!keepPending) {
              suppressDiscrete = false;
              clearPendingEpochs();
            }
          }
        }
      }
    };

    const nextEmit = ctx.emit;
    ctx.emit = (snapshot) => {
      if (direct.isDirectEmit(snapshot)) {
        if (suppressDiscrete) {
          if (snapshot.state === 'began') {
            suppressDiscrete = false;
          } else if (snapshot.state === 'ended' && !direct.hasActiveDirect()) {
            elState.emitDenied = true;
            cancelWithRecord('arbitration-denied', { forceRecord: true });
            return;
          }
        }
        // Claim ownership across ALL active/pending epochs atomically on continuous 'began' and discrete 'ended'
        const shouldClaim =
          (snapshot.state === 'began' || (snapshot.state === 'ended' && !direct.hasActiveDirect())) &&
          (activeEpochs.size > 0 || pendingEpochs.size > 0);
        if (shouldClaim) {
          const minContacts = ctx.session.getRecognizer(snapshot.recognizerId)?.policy.minContacts ?? 1;
          const epochs = [...new Set([...activeEpochs, ...pendingEpochs])];
          if (epochs.length > 1 && epochs.some((ep) => !coordinator.canClaim(ep, surfaceId, { minContacts }))) {
            elState.emitDenied = true;
            cancelWithRecord('arbitration-denied', {
              suppressUncommittedBegan: snapshot.state === 'began',
              forceRecord: true,
            });
            return;
          }
          const claimedEpochs: ContactEpoch[] = [];
          const prevClaiming = claimingBegan;
          claimingBegan = snapshot.state === 'began';
          try {
            for (const epoch of epochs) {
              if (ctx.signal.aborted) return;
              const outcome = coordinator.claim(epoch, surfaceId, { minContacts });
              if (outcome !== 'claimed') {
                for (const ep of claimedEpochs) {
                  coordinator.leaveEpoch(ep, surfaceId);
                  coordinator.observe(ep, surfaceId);
                }
                elState.emitDenied = true;
                cancelWithRecord('arbitration-denied', {
                  suppressUncommittedBegan: snapshot.state === 'began',
                  forceRecord: true,
                });
                return;
              }
              claimedEpochs.push(epoch);
            }
          } finally {
            claimingBegan = prevClaiming;
          }
        }
      }
      if (!ctx.signal.aborted) nextEmit(snapshot);
    };
  });
}
