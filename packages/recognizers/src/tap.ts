import type {
  DeviceKind,
  DirectContact,
  InputFrame,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  RecognizerState,
  TimerId,
} from '@gestures/core';
import {
  centroidOf,
  defaultSlop,
  isDirectFrameTrusted,
  isMouseBlocked,
  makeHandlers,
  makeRecognizerId,
  pickByDevice,
} from './shared.js';

export interface TapBounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface TapPayload {
  readonly x: number;
  readonly y: number;
  readonly taps: number;
  readonly pointers: number;
  readonly deviceKind: DeviceKind | 'semantic';
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface TapOptions {
  readonly id?: string;
  readonly taps?: number;
  readonly pointers?: number;
  readonly maxDurationMs?: number;
  readonly maxIntervalMs?: number;
  readonly minIntervalMs?: number;
  readonly slopPx?: number;
  readonly interTapSlopPx?: number;
  readonly bounds?: TapBounds;
  readonly boundsHysteresisPx?: number;
  readonly onRecognize?: (payload: TapPayload) => void;
  readonly onSync?: (payload: TapPayload, state: RecognizerState) => void;
}

/** Multi-tap recognizer with touch bounce minIntervalMs, SC 2.5.2 bounds abort, and semantic tap support. */
export function tap(options: TapOptions = {}): Recognizer<TapPayload> {
  const { id, explicitId } = makeRecognizerId('tap', options.id);
  let cfg: TapOptions = { ...options };
  let tapCount = 0;
  let downActive = false;
  let downTime = 0;
  let downX = 0;
  let downY = 0;
  let lastX = 0;
  let lastY = 0;
  let lastUpTime = -Infinity;
  let lastTapX = 0;
  let lastTapY = 0;
  let maxPtrs = 0;
  let pendingInterCheck = false;
  let deviceKind: DeviceKind = 'touch';
  let streamTrusted = true;
  let durTimer: TimerId | undefined;
  let itiTimer: TimerId | undefined;
  // Key origins by ContactEpoch (never recycled pointerId, W4)
  const downByEpoch = new Map<number, readonly [x: number, y: number]>();

  const clearTimers = (ctx?: RecognizerContext) => {
    if (ctx) {
      if (durTimer !== undefined) ctx.cancelTimer(durTimer);
      if (itiTimer !== undefined) ctx.cancelTimer(itiTimer);
    }
    durTimer = undefined;
    itiTimer = undefined;
  };

  const reset = () => {
    tapCount = 0;
    downActive = false;
    pendingInterCheck = false;
    downTime = downX = downY = lastX = lastY = lastTapX = lastTapY = maxPtrs = 0;
    lastUpTime = -Infinity;
    streamTrusted = true;
    durTimer = undefined;
    itiTimer = undefined;
    downByEpoch.clear();
  };

  const fail = (ctx?: RecognizerContext): RecognizerResult<TapPayload> => {
    clearTimers(ctx);
    reset();
    return { state: 'failed' };
  };

  const exceedsSlop = (contacts: readonly DirectContact[], slop: number): boolean => {
    for (const contact of contacts) {
      const origin = downByEpoch.get(contact.epoch);
      if (origin && Math.hypot(contact.x - origin[0], contact.y - origin[1]) > slop) return true;
    }
    return false;
  };

  const handlers = makeHandlers<TapPayload>(() => cfg);

  return {
    id,
    explicitId,
    kind: 'tap',
    get policy() {
      const ptrs = cfg.pointers ?? 1;
      const taps = cfg.taps ?? 1;
      return {
        minContacts: ptrs,
        claimPinchZoom: ptrs > 1,
        suppressDoubleTapZoom: taps > 1,
      };
    },
    handlers,
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...cfg, ...(next as TapOptions) };
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<TapPayload> {
      const targetTaps = cfg.taps ?? 1;
      const targetPtrs = cfg.pointers ?? 1;
      const idleOrPossible = (): RecognizerResult<TapPayload> => ({ state: tapCount > 0 || downActive ? 'possible' : 'idle' });

      if (frame.kind === 'semantic') {
        if (frame.action === 'tap') {
          if (targetTaps !== 1) return fail(ctx);
          clearTimers(ctx);
          reset();
          return {
            state: 'ended',
            payload: {
              x: ctx.metrics.width * 0.5,
              y: ctx.metrics.height * 0.5,
              taps: 1,
              pointers: 1,
              deviceKind: 'semantic',
              timeStamp: frame.timeStamp,
              isTrusted: frame.isTrusted,
            },
          };
        }
        return idleOrPossible();
      }

      if (frame.kind !== 'direct') return idleOrPossible();

      const maxDur = cfg.maxDurationMs ?? 500;
      const scale = Math.max(1, ctx.metrics.visualScale);
      const maxIti = cfg.maxIntervalMs ?? pickByDevice(deviceKind, 500, 400, 300);

      if (frame.phase === 'down') {
        if (isMouseBlocked(frame)) return fail(ctx);
        if (downActive && frame.active.length === frame.changed.length) {
          clearTimers(ctx);
          reset();
        }
        if (frame.active.length > targetPtrs) return fail(ctx);
        const first = frame.active[0];
        if (!first) return { state: 'idle' };
        streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
        const pos = centroidOf(frame.active);
        const interSlop = (cfg.interTapSlopPx ?? pickByDevice(first.deviceKind, 5, 14, 100)) / scale;
        if (!downActive) {
          if (tapCount > 0) {
            if (first.deviceKind !== deviceKind) return fail(ctx);
            const iti = frame.timeStamp - lastUpTime;
            const minIti = cfg.minIntervalMs ?? (deviceKind === 'touch' ? 40 : 0);
            if (iti < minIti || iti > maxIti) return fail(ctx);
            // For multi-finger double-tap, wait until all targetPtrs land before comparing centroids
            if (targetPtrs === 1 || frame.active.length === targetPtrs) {
              if (Math.hypot(pos.x - lastTapX, pos.y - lastTapY) > interSlop) return fail(ctx);
            } else {
              pendingInterCheck = true;
            }
          } else {
            deviceKind = first.deviceKind;
          }
          clearTimers(ctx);
          downByEpoch.clear();
          downActive = true;
          downTime = frame.timeStamp;
          maxPtrs = frame.active.length;
          durTimer = ctx.scheduleTimer(maxDur);
        } else {
          maxPtrs = Math.max(maxPtrs, frame.active.length);
          if (pendingInterCheck && frame.active.length === targetPtrs) {
            pendingInterCheck = false;
            if (Math.hypot(pos.x - lastTapX, pos.y - lastTapY) > interSlop) return fail(ctx);
          }
        }
        downX = lastX = pos.x;
        downY = lastY = pos.y;
        for (const contact of frame.changed) downByEpoch.set(contact.epoch, [contact.x, contact.y]);
        return { state: 'possible' };
      }

      if (frame.phase === 'move' || frame.phase === 'chord') {
        if (!downActive) return idleOrPossible();
        streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
        if (frame.timeStamp - downTime > maxDur) return fail(ctx);
        const pos = centroidOf(frame.active);
        if (frame.active.length === maxPtrs) {
          lastX = pos.x;
          lastY = pos.y;
        }
        const slop = defaultSlop(deviceKind, scale, cfg.slopPx);
        // For multi-finger tap, check per-finger slop so staggered finger lift never shifts centroid into a false fail
        if (exceedsSlop(frame.active, slop) || (targetPtrs === 1 && Math.hypot(pos.x - downX, pos.y - downY) > slop)) {
          return fail(ctx);
        }
        return { state: 'possible' };
      }

      if (frame.phase === 'up') {
        if (!downActive) return idleOrPossible();
        streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
        const slop = defaultSlop(deviceKind, scale, cfg.slopPx);
        // Skip lift-off peel slop check for multi-finger taps (iOS 26.2 W10 staggered peel)
        if (targetPtrs === 1 && exceedsSlop(frame.changed, slop)) return fail(ctx);
        if (targetPtrs === 1 && frame.changed[0]) {
          lastX = frame.changed[0].x;
          lastY = frame.changed[0].y;
        }
        if (frame.active.length > 0) return { state: 'possible' };

        clearTimers(ctx);
        downActive = false;
        pendingInterCheck = false;
        downByEpoch.clear();
        if (frame.timeStamp - downTime > maxDur || maxPtrs !== targetPtrs) return fail();
        if (cfg.bounds) {
          const pad = cfg.boundsHysteresisPx ?? 0;
          const b = cfg.bounds;
          if (lastX < b.minX - pad || lastX > b.maxX + pad || lastY < b.minY - pad || lastY > b.maxY + pad) {
            return fail();
          }
        }
        tapCount++;
        lastUpTime = frame.timeStamp;
        lastTapX = lastX;
        lastTapY = lastY;
        if (tapCount === targetTaps) {
          const payload: TapPayload = {
            x: lastX,
            y: lastY,
            taps: tapCount,
            pointers: targetPtrs,
            deviceKind,
            timeStamp: frame.timeStamp,
            isTrusted: streamTrusted,
          };
          reset();
          return { state: 'ended', payload };
        }
        itiTimer = ctx.scheduleTimer(maxIti);
        return { state: 'possible' };
      }

      if (frame.phase === 'cancel') {
        if (downActive && frame.active.length > 0 && frame.active.some((c) => downByEpoch.has(c.epoch))) {
          return { state: 'possible' };
        }
        return fail(ctx);
      }
      return idleOrPossible();
    },
    onTimer(tid: TimerId, _now: number, ctx: RecognizerContext): RecognizerResult<TapPayload> {
      if (tid === durTimer || tid === itiTimer) return fail(ctx);
      return { state: tapCount > 0 || downActive ? 'possible' : 'idle' };
    },
    onCancel(_reason, ctx) {
      clearTimers(ctx);
      reset();
    },
    reset,
  };
}
