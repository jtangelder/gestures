import type {
  DeviceKind,
  DirectContact,
  GestureHandlers,
  InputFrame,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  RecognizerState,
  TimerId,
} from '@gestures/core';
import { centroidOf, defaultSlop, makeRecognizerId } from './shared.js';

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
  let deviceKind: DeviceKind = 'touch';
  let durTimer: TimerId | undefined;
  let itiTimer: TimerId | undefined;
  const downByPointer = new Map<number, readonly [x: number, y: number]>();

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
    downTime = downX = downY = lastX = lastY = lastTapX = lastTapY = maxPtrs = 0;
    lastUpTime = -Infinity;
    durTimer = undefined;
    itiTimer = undefined;
    downByPointer.clear();
  };

  const fail = (ctx?: RecognizerContext): RecognizerResult<TapPayload> => {
    clearTimers(ctx);
    reset();
    return { state: 'failed' };
  };

  const exceedsSlop = (contacts: readonly DirectContact[], slop: number): boolean => {
    for (const contact of contacts) {
      const origin = downByPointer.get(contact.pointerId);
      if (origin && Math.hypot(contact.x - origin[0], contact.y - origin[1]) > slop) return true;
    }
    return false;
  };

  const handlers: GestureHandlers<TapPayload> = {
    onRecognize: (payload) => cfg.onRecognize?.(payload),
    onSync: (payload, state) => cfg.onSync?.(payload, state),
  };

  return {
    id,
    explicitId,
    kind: 'tap',
    get policy() {
      return { minContacts: cfg.pointers ?? 1 };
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

      if (frame.kind === 'semantic') {
        if (frame.action === 'tap' && targetTaps === 1) {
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
        return { state: 'idle' };
      }

      const idleOrPossible = (): RecognizerResult<TapPayload> => ({ state: tapCount > 0 || downActive ? 'possible' : 'idle' });
      if (frame.kind !== 'direct') return idleOrPossible();

      const maxDur = cfg.maxDurationMs ?? 300;
      const maxIti = cfg.maxIntervalMs ?? 300;
      const interSlop = cfg.interTapSlopPx ?? 100;

      if (frame.phase === 'down') {
        if (frame.active.length > targetPtrs) return fail(ctx);
        const first = frame.active[0];
        if (!first) return { state: 'idle' };
        const pos = centroidOf(frame.active);
        if (!downActive) {
          deviceKind = first.deviceKind;
          if (tapCount > 0) {
            const iti = frame.timeStamp - lastUpTime;
            const minIti = cfg.minIntervalMs ?? (deviceKind === 'touch' ? 40 : 0);
            if (iti < minIti || iti > maxIti || Math.hypot(pos.x - lastTapX, pos.y - lastTapY) > interSlop) {
              return fail(ctx);
            }
          }
          clearTimers(ctx);
          downByPointer.clear();
          downActive = true;
          downTime = frame.timeStamp;
          maxPtrs = frame.active.length;
          durTimer = ctx.scheduleTimer(maxDur);
        } else {
          maxPtrs = Math.max(maxPtrs, frame.active.length);
        }
        downX = lastX = pos.x;
        downY = lastY = pos.y;
        for (const contact of frame.changed) downByPointer.set(contact.pointerId, [contact.x, contact.y]);
        return { state: 'possible' };
      }

      if (frame.phase === 'move') {
        if (!downActive) return idleOrPossible();
        const pos = centroidOf(frame.active);
        lastX = pos.x;
        lastY = pos.y;
        const slop = defaultSlop(deviceKind, ctx.metrics.visualScale, cfg.slopPx);
        if (exceedsSlop(frame.active, slop) || Math.hypot(pos.x - downX, pos.y - downY) > slop) return fail(ctx);
        return { state: 'possible' };
      }

      if (frame.phase === 'up') {
        if (!downActive) return idleOrPossible();
        const slop = defaultSlop(deviceKind, ctx.metrics.visualScale, cfg.slopPx);
        if (exceedsSlop(frame.changed, slop)) return fail(ctx);
        if (targetPtrs === 1 && frame.changed[0]) {
          lastX = frame.changed[0].x;
          lastY = frame.changed[0].y;
        }
        if (frame.active.length > 0) return { state: 'possible' };

        clearTimers(ctx);
        downActive = false;
        downByPointer.clear();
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
            isTrusted: frame.isTrusted,
          };
          reset();
          return { state: 'ended', payload };
        }
        itiTimer = ctx.scheduleTimer(maxIti);
        return { state: 'possible' };
      }

      if (frame.phase === 'cancel') return fail(ctx);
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
