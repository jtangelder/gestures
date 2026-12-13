import type {
  CancelReason,
  GestureHandlers,
  InputFrame,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  RecognizerState,
  TimerId,
} from '@gestures/core';
import { defaultSlop, makeRecognizerId } from './shared.js';

export interface QuickScalePayload {
  readonly scale: number;
  readonly deltaScale: number;
  readonly focalX: number;
  readonly focalY: number;
  readonly deltaY: number;
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface QuickScaleOptions {
  readonly id?: string;
  readonly maxTapDurationMs?: number;
  readonly minIntervalMs?: number;
  readonly maxIntervalMs?: number;
  readonly tapSlopPx?: number;
  readonly interTapSlopPx?: number;
  readonly dragSlopPx?: number;
  readonly sensitivity?: number;
  readonly invertY?: boolean;
  readonly onStart?: (payload: QuickScalePayload) => void;
  readonly onMove?: (payload: QuickScalePayload) => void;
  readonly onEnd?: (payload: QuickScalePayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSync?: (payload: QuickScalePayload, state: RecognizerState) => void;
}

/** One-handed tap-and-a-half vertical zoom (40..300ms ITI); aborts cleanly if released without dragging. */
export function quickScale(options: QuickScaleOptions = {}): Recognizer<QuickScalePayload> {
  const { id, explicitId } = makeRecognizerId('quick-scale', options.id);
  let cfg: QuickScaleOptions = { ...options };

  let stage: 'idle' | 'tap1-down' | 'await-tap2' | 'tap2-down' | 'scaling' = 'idle';
  let downTime = 0;
  let tap1UpTime = 0;
  let focalX = 0;
  let focalY = 0;
  let dragStartY = 0;
  let lastScale = 1;
  let deviceKind = 'touch';
  let timer: TimerId | undefined;

  const clearTimer = (ctx?: RecognizerContext) => {
    if (ctx && timer !== undefined) ctx.cancelTimer(timer);
    timer = undefined;
  };

  const reset = () => {
    stage = 'idle';
    downTime = tap1UpTime = focalX = focalY = dragStartY = 0;
    lastScale = 1;
    timer = undefined;
  };

  const handlers: GestureHandlers<QuickScalePayload> = {
    onStart: (p) => cfg.onStart?.(p),
    onMove: (p) => cfg.onMove?.(p),
    onEnd: (p) => cfg.onEnd?.(p),
    onCancel: (p) => cfg.onCancel?.(p),
    onSync: (p, s) => cfg.onSync?.(p, s),
  };

  return {
    id,
    explicitId,
    kind: 'quick-scale',
    policy: {
      claimPinchZoom: true,
      suppressSelection: 'while-active',
      suppressNativeDrag: 'surface',
      minContacts: 1,
    },
    handlers,
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...cfg, ...(next as QuickScaleOptions) };
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<QuickScalePayload> {
      if (frame.kind !== 'direct') return { state: stage === 'scaling' ? 'changed' : stage === 'idle' ? 'idle' : 'possible' };

      const maxTapDur = cfg.maxTapDurationMs ?? 300;
      const maxIti = cfg.maxIntervalMs ?? 300;
      const interSlop = cfg.interTapSlopPx ?? 80;
      const dragSlop = (cfg.dragSlopPx ?? 8) / Math.max(1, ctx.metrics.visualScale);
      const sens = (cfg.sensitivity ?? 0.008) * (cfg.invertY ? -1 : 1);

      if (frame.phase === 'down') {
        if (frame.active.length > 1 || stage === 'scaling') {
          const was = stage === 'scaling';
          clearTimer(ctx);
          reset();
          return { state: was ? 'cancelled' : 'failed' };
        }
        const pt = frame.active[0];
        if (!pt) return { state: 'idle' };

        if (stage === 'idle') {
          stage = 'tap1-down';
          downTime = frame.timeStamp;
          focalX = pt.x;
          focalY = pt.y;
          deviceKind = pt.deviceKind;
          timer = ctx.scheduleTimer(maxTapDur);
          return { state: 'possible' };
        }
        if (stage === 'await-tap2') {
          const iti = frame.timeStamp - tap1UpTime;
          const minIti = cfg.minIntervalMs ?? (deviceKind === 'touch' ? 40 : 0);
          clearTimer(ctx);
          if (iti < minIti || iti > maxIti || Math.hypot(pt.x - focalX, pt.y - focalY) > interSlop) {
            reset();
            return { state: 'failed' };
          }
          stage = 'tap2-down';
          dragStartY = pt.y;
          lastScale = 1;
          return { state: 'possible' };
        }
        return { state: 'possible' };
      }

      if (frame.phase === 'move') {
        const pt = frame.active[0];
        if (!pt) return { state: 'idle' };
        if (stage === 'tap1-down') {
          const slop = defaultSlop(deviceKind, ctx.metrics.visualScale, cfg.tapSlopPx);
          if (Math.hypot(pt.x - focalX, pt.y - focalY) > slop) {
            clearTimer(ctx);
            reset();
            return { state: 'failed' };
          }
          return { state: 'possible' };
        }
        if (stage === 'tap2-down') {
          const dy = pt.y - dragStartY;
          if (Math.abs(dy) < dragSlop) return { state: 'possible' };
          stage = 'scaling';
          ctx.requestCapture(pt.epoch);
          const scale = Math.exp(dy * sens);
          const deltaScale = scale / lastScale;
          lastScale = scale;
          return {
            state: 'began',
            payload: { scale, deltaScale, focalX, focalY, deltaY: dy, timeStamp: frame.timeStamp, isTrusted: frame.isTrusted },
          };
        }
        if (stage === 'scaling') {
          const dy = pt.y - dragStartY;
          const scale = Math.exp(dy * sens);
          const deltaScale = scale / lastScale;
          lastScale = scale;
          return {
            state: 'changed',
            payload: { scale, deltaScale, focalX, focalY, deltaY: dy, timeStamp: frame.timeStamp, isTrusted: frame.isTrusted },
          };
        }
        return { state: 'possible' };
      }

      if (frame.phase === 'up') {
        if (stage === 'tap1-down') {
          clearTimer(ctx);
          if (frame.timeStamp - downTime > maxTapDur) {
            reset();
            return { state: 'failed' };
          }
          stage = 'await-tap2';
          tap1UpTime = frame.timeStamp;
          timer = ctx.scheduleTimer(maxIti);
          return { state: 'possible' };
        }
        if (stage === 'tap2-down') {
          // Released without dragging -> abort cleanly!
          clearTimer(ctx);
          reset();
          return { state: 'failed' };
        }
        if (stage === 'scaling') {
          const payload: QuickScalePayload = {
            scale: lastScale,
            deltaScale: 1,
            focalX,
            focalY,
            deltaY: 0,
            timeStamp: frame.timeStamp,
            isTrusted: frame.isTrusted,
          };
          reset();
          return { state: 'ended', payload };
        }
        return { state: 'idle' };
      }

      if (frame.phase === 'cancel') {
        const was = stage === 'scaling';
        clearTimer(ctx);
        reset();
        return { state: was ? 'cancelled' : 'failed' };
      }

      return { state: stage === 'scaling' ? 'changed' : stage === 'idle' ? 'idle' : 'possible' };
    },
    onTimer(tid: TimerId, _now: number, ctx: RecognizerContext): RecognizerResult<QuickScalePayload> {
      if (tid === timer) {
        clearTimer(ctx);
        reset();
        return { state: 'failed' };
      }
      return { state: stage === 'scaling' ? 'changed' : 'possible' };
    },
    onCancel(_reason, ctx) {
      clearTimer(ctx);
      reset();
    },
    reset,
  };
}
