import type {
  CancelReason,
  InputFrame,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  RecognizerState,
  TimerId,
} from '@gestures/core';
import { defaultSlop, isDirectFrameTrusted, isMouseBlocked, makeHandlers, makeRecognizerId } from './shared.js';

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
  readonly maxAngleDeg?: number;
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
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOriginY = 0;
  let lastDeltaY = 0;
  let lastScale = 1;
  let deviceKind = 'touch';
  let streamTrusted = true;
  let timer: TimerId | undefined;

  const clearTimer = (ctx?: RecognizerContext) => {
    if (ctx && timer !== undefined) ctx.cancelTimer(timer);
    timer = undefined;
  };

  const reset = () => {
    stage = 'idle';
    downTime = tap1UpTime = focalX = focalY = dragStartX = dragStartY = dragOriginY = lastDeltaY = 0;
    lastScale = 1;
    streamTrusted = true;
    timer = undefined;
  };

  const handlers = makeHandlers<QuickScalePayload>(() => cfg);

  return {
    id,
    explicitId,
    kind: 'quick-scale',
    policy: {
      claimPinchZoom: true,
      suppressSelection: 'surface',
      suppressCallout: true,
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

      const maxTapDur = cfg.maxTapDurationMs ?? 500;
      const maxIti = cfg.maxIntervalMs ?? 300;
      const scaleFactor = Math.max(1, ctx.metrics.visualScale);
      const interSlop = (cfg.interTapSlopPx ?? 80) / scaleFactor;
      const dragSlop = (cfg.dragSlopPx ?? 8) / scaleFactor;
      const sens = (cfg.sensitivity ?? 0.008) * (cfg.invertY ? -1 : 1);

      if (frame.phase === 'down') {
        if (isMouseBlocked(frame)) return { state: stage === 'scaling' ? 'changed' : 'failed' };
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
          streamTrusted = isDirectFrameTrusted(frame);
          timer = ctx.scheduleTimer(maxTapDur);
          return { state: 'possible' };
        }
        if (stage === 'await-tap2') {
          const iti = frame.timeStamp - tap1UpTime;
          const minIti = cfg.minIntervalMs ?? (deviceKind === 'touch' ? 40 : 0);
          clearTimer(ctx);
          if (
            pt.deviceKind !== deviceKind ||
            iti < minIti ||
            iti > maxIti ||
            Math.hypot(pt.x - focalX, pt.y - focalY) > interSlop
          ) {
            reset();
            return { state: 'failed' };
          }
          streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
          stage = 'tap2-down';
          focalX = dragStartX = pt.x;
          focalY = dragStartY = dragOriginY = pt.y;
          lastDeltaY = 0;
          lastScale = 1;
          return { state: 'possible' };
        }
        return { state: 'possible' };
      }

      if (frame.phase === 'move' || frame.phase === 'chord') {
        const pt = frame.active[0];
        if (!pt) return { state: 'idle' };
        streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
        if (stage === 'tap1-down') {
          const slop = defaultSlop(deviceKind, scaleFactor, cfg.tapSlopPx);
          if (Math.hypot(pt.x - focalX, pt.y - focalY) > slop) {
            clearTimer(ctx);
            reset();
            return { state: 'failed' };
          }
          return { state: 'possible' };
        }
        if (stage === 'tap2-down') {
          const dx = pt.x - dragStartX;
          const dy = pt.y - dragStartY;
          const dist = Math.hypot(dx, dy);
          if (dist < dragSlop) return { state: 'possible' };
          const maxAngle = cfg.maxAngleDeg ?? 45;
          const tanCone = maxAngle >= 90 ? Infinity : Math.tan((maxAngle * Math.PI) / 180);
          if (Math.abs(dy) < dragSlop || Math.abs(dx) > Math.abs(dy) * tanCone) {
            reset();
            return { state: 'failed' };
          }
          // Subtract dragSlop along Y so scale starts smoothly from 1.0 with zero jump
          dragOriginY = dragStartY + Math.sign(dy) * dragSlop;
          stage = 'scaling';
          ctx.requestCapture(pt.epoch);
          const effDy = pt.y - dragOriginY;
          lastDeltaY = effDy;
          const scale = Math.exp(effDy * sens);
          const deltaScale = scale / lastScale;
          lastScale = scale;
          return {
            state: 'began',
            payload: { scale, deltaScale, focalX, focalY, deltaY: effDy, timeStamp: frame.timeStamp, isTrusted: streamTrusted },
          };
        }
        if (stage === 'scaling') {
          const effDy = pt.y - dragOriginY;
          lastDeltaY = effDy;
          const scale = Math.exp(effDy * sens);
          const deltaScale = scale / lastScale;
          lastScale = scale;
          return {
            state: 'changed',
            payload: { scale, deltaScale, focalX, focalY, deltaY: effDy, timeStamp: frame.timeStamp, isTrusted: streamTrusted },
          };
        }
        return { state: 'possible' };
      }

      if (frame.phase === 'up') {
        streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
        if (stage === 'tap1-down') {
          clearTimer(ctx);
          const up = frame.changed[0];
          const slop = defaultSlop(deviceKind, scaleFactor, cfg.tapSlopPx);
          if (
            frame.timeStamp - downTime > maxTapDur ||
            (up && Math.hypot(up.x - focalX, up.y - focalY) > slop)
          ) {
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
            deltaY: lastDeltaY,
            timeStamp: frame.timeStamp,
            isTrusted: streamTrusted,
          };
          reset();
          return { state: 'ended', payload };
        }
        return { state: 'idle' };
      }

      if (frame.phase === 'cancel') {
        if (stage !== 'idle' && frame.active.length > 0) {
          return { state: stage === 'scaling' ? 'changed' : 'possible' };
        }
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
