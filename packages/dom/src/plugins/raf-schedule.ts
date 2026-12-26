import type { LogicalDeltas, RecognizerId } from '@gestures/core';
import type { AttachPlugin } from '../attach.js';
import { tagPlugin } from '../plugin-util.js';

/** Accumulates incremental deltas (including logical axes) when coalescing multiple continuous change payloads into one rAF tick. */
function mergeChangePayload(prev: unknown, next: unknown): unknown {
  if (!prev || !next || typeof prev !== 'object' || typeof next !== 'object') return next;
  const p = prev as Record<string, unknown>;
  const n = next as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...n };
  if (typeof p['deltaX'] === 'number' && typeof n['deltaX'] === 'number') {
    merged['deltaX'] = p['deltaX'] + n['deltaX'];
  }
  if (typeof p['deltaY'] === 'number' && typeof n['deltaY'] === 'number') {
    merged['deltaY'] = p['deltaY'] + n['deltaY'];
  }
  if (typeof p['deltaScale'] === 'number' && typeof n['deltaScale'] === 'number') {
    merged['deltaScale'] = p['deltaScale'] * n['deltaScale'];
  }
  if (typeof p['deltaRotationRad'] === 'number' && typeof n['deltaRotationRad'] === 'number') {
    merged['deltaRotationRad'] = p['deltaRotationRad'] + n['deltaRotationRad'];
  }
  const pLog = p['logical'] as LogicalDeltas | undefined;
  const nLog = n['logical'] as LogicalDeltas | undefined;
  if (pLog && nLog && typeof pLog === 'object' && typeof nLog === 'object') {
    merged['logical'] = {
      ...nLog,
      inlineHandle: pLog.inlineHandle + nLog.inlineHandle,
      blockHandle: pLog.blockHandle + nLog.blockHandle,
      inlineAdvance: pLog.inlineAdvance + nLog.inlineAdvance,
      blockAdvance: pLog.blockAdvance + nLog.blockAdvance,
    };
  }
  return merged;
}

/**
 * Coalesces continuous `onChange` callbacks (on `'changed'` frames) into a single requestAnimationFrame tick
 * while keeping `'began'` and semantic frames synchronous, accumulating incremental & logical deltas,
 * and flushing before `onEnd` (works in any plugin order, including `standardPlugins()`).
 */
export function rafSchedulePlugin(): AttachPlugin {
  return tagPlugin('raf-schedule', (ctx) => {
    const pendingChanges = new Map<RecognizerId, readonly [payload: unknown, invoke: (p: unknown) => void]>();
    let rafId: number | null = null;
    let rafWin: Window | null = null;
    let disposed = false;

    const cancelledIds = new Set<RecognizerId>();
    const isLiveRecognizer = (id: RecognizerId): boolean => {
      if (disposed || ctx.session.isDisposed || cancelledIds.has(id)) return false;
      const rec = ctx.session.getRecognizer(id);
      return Boolean(rec) && rec?.config?.['enabled'] !== false;
    };

    const flush = () => {
      if (rafId !== null) {
        (rafWin ?? globalThis).cancelAnimationFrame?.(rafId);
        rafId = null;
        rafWin = null;
      }
      if (disposed || pendingChanges.size === 0) return;
      // Snapshot and clear before invoking so re-entrant changes scheduled inside onChange are preserved
      const batch = [...pendingChanges.entries()];
      pendingChanges.clear();
      for (const [id, [payload, invoke]] of batch) {
        if (isLiveRecognizer(id)) invoke(payload);
      }
    };

    const schedule = () => {
      if (rafId !== null) return;
      const win = ctx.target.ownerDocument.defaultView;
      if (win && typeof win.requestAnimationFrame === 'function') {
        rafWin = win;
        // Invoke as method on owner window to avoid cross-realm Illegal invocation
        rafId = win.requestAnimationFrame(flush);
      } else if (typeof globalThis.requestAnimationFrame === 'function') {
        rafWin = null;
        rafId = globalThis.requestAnimationFrame(flush);
      } else {
        flush();
      }
    };

    ctx.session.updateOptions({
      deferChange(id, payload, invoke) {
        if (disposed) return false;
        cancelledIds.delete(id);
        const existing = pendingChanges.get(id);
        pendingChanges.set(id, [existing ? mergeChangePayload(existing[0], payload) : payload, invoke]);
        schedule();
        return true;
      },
    });

    const flushRecognizer = (id: RecognizerId) => {
      const queued = pendingChanges.get(id);
      if (queued) {
        pendingChanges.delete(id);
        queued[1](queued[0]);
      }
    };

    const nextDispatch = ctx.dispatch;
    ctx.dispatch = (frame) => {
      if (frame.kind === 'semantic' && frame.action !== 'cancel') flush();
      return nextDispatch(frame);
    };

    const nextEmit = ctx.emit;
    ctx.emit = (snapshot) => {
      if (snapshot.state === 'cancelled') {
        pendingChanges.delete(snapshot.recognizerId);
        cancelledIds.add(snapshot.recognizerId);
        nextEmit(snapshot);
        return;
      }
      // Flush queued direct onChange BEFORE nextEmit so onEmit observers and onEnd both see strict chronological
      // order (queued entries only exist after an accepted 'began', and any preemption already cleared them on 'cancelled').
      const payload = snapshot.payload as { readonly modality?: string; readonly deviceKind?: string } | undefined;
      const isSemanticChange =
        snapshot.state === 'changed' && (payload?.modality === 'semantic' || payload?.deviceKind === 'semantic');
      if (snapshot.state === 'ended' || isSemanticChange) {
        cancelledIds.delete(snapshot.recognizerId);
        flushRecognizer(snapshot.recognizerId);
        if (!isLiveRecognizer(snapshot.recognizerId)) return;
      }
      nextEmit(snapshot);
    };

    ctx.signal.addEventListener(
      'abort',
      () => {
        disposed = true;
        if (rafId !== null) {
          if (rafWin && typeof rafWin.cancelAnimationFrame === 'function') {
            rafWin.cancelAnimationFrame(rafId);
          } else {
            globalThis.cancelAnimationFrame?.(rafId);
          }
          rafId = null;
          rafWin = null;
        }
        pendingChanges.clear();
      },
      { once: true },
    );
  });
}
