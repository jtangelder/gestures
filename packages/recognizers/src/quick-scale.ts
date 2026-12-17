import type {
  CancelReason,
  GestureEmitState,
  InputFrame,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  TimerId,
} from '@gestures/core';
import { defaultSlop, isDirectFrameTrusted, isMouseBlocked, makeRecognizerId } from './shared.js';

export interface QuickScalePayload {
  readonly scale: number;
  readonly deltaScale: number;
  readonly focalX: number;
  readonly focalY: number;
  /** Per-frame vertical step delta in CSS px (0 on ended). */
  readonly deltaY: number;
  /** Cumulative vertical drag displacement since activation in CSS px. */
  readonly totalY: number;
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
  readonly buttons?: readonly number[];
  readonly allowCtrlPrimary?: boolean;
  readonly onStart?: (payload: QuickScalePayload) => void;
  readonly onChange?: (payload: QuickScalePayload) => void;
  readonly onEnd?: (payload: QuickScalePayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSync?: (payload: QuickScalePayload, state: GestureEmitState) => void;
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
  let lastTotalY = 0;
  let lastScale = 1;
  let deviceKind = 'touch';
  let streamTrusted = true;
  let timer: TimerId | undefined;

  const isArmed = () => stage === 'await-tap2' || stage === 'tap2-down' || stage === 'scaling';

  const clearTimer = (ctx?: RecognizerContext) => {
    if (ctx && timer !== undefined) ctx.cancelTimer(timer);
    timer = undefined;
  };

  const reset = (ctx?: RecognizerContext) => {
    const wasArmed = isArmed();
    stage = 'idle';
    downTime = tap1UpTime = focalX = focalY = dragStartX = dragStartY = dragOriginY = lastTotalY = 0;
    lastScale = 1;
    streamTrusted = true;
    timer = undefined;
    if (wasArmed) ctx?.syncPolicy?.();
  };

  return {
    id,
    explicitId,
    kind: 'quick-scale',
    // Two-step policy: stay `manipulation` while idle / Tap #1 so native scrolling is unlocked,
    // and only claim pinch-zoom (`touch-action: none`) between Tap #1 lift and Tap #2 end/timeout.
    get policy() {
      return {
        claimPinchZoom: isArmed(),
        suppressDoubleTapZoom: true,
        suppressSelection: 'surface' as const,
        suppressCallout: true,
        suppressNativeDrag: 'surface' as const,
        minContacts: 1,
      };
    },
    get handlers() {
      return cfg;
    },
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...(next as QuickScaleOptions) };
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<QuickScalePayload> {
      const holdState = (): RecognizerResult<QuickScalePayload> => ({
        state: stage === 'scaling' ? 'unchanged' : stage === 'idle' ? 'idle' : 'possible',
      });
      if (frame.kind !== 'direct') return holdState();

      const maxTapDur = cfg.maxTapDurationMs ?? 500;
      const maxIti = cfg.maxIntervalMs ?? 300;
      const scaleFactor = Math.max(1, ctx.metrics.visualScale);
      const interSlop = (cfg.interTapSlopPx ?? 80) / scaleFactor;
      const dragSlop = (cfg.dragSlopPx ?? 8) / scaleFactor;
      const sens = (cfg.sensitivity ?? 0.008) * (cfg.invertY ? -1 : 1);

      if (frame.phase === 'down') {
        if (isMouseBlocked(frame, cfg.buttons, cfg.allowCtrlPrimary)) {
          if (stage === 'scaling') return { state: 'unchanged' };
          clearTimer(ctx);
          reset(ctx);
          return { state: 'failed' };
        }
        if (frame.active.length > 1 || stage === 'scaling') {
          const was = stage === 'scaling';
          clearTimer(ctx);
          reset(ctx);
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
            reset(ctx);
            return { state: 'failed' };
          }
          streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
          stage = 'tap2-down';
          focalX = dragStartX = pt.x;
          focalY = dragStartY = dragOriginY = pt.y;
          lastTotalY = 0;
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
            reset(ctx);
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
          if (Math.abs(dy) === 0 || Math.abs(dx) > Math.abs(dy) * tanCone) {
            reset(ctx);
            return { state: 'failed' };
          }
          dragOriginY = dragStartY + Math.sign(dy) * Math.min(Math.abs(dy), dragSlop);
          stage = 'scaling';
          ctx.requestCapture(pt.epoch);
          const totalY = pt.y - dragOriginY;
          const stepY = totalY - lastTotalY;
          lastTotalY = totalY;
          const scale = Math.exp(totalY * sens);
          const deltaScale = scale / lastScale;
          lastScale = scale;
          return {
            state: 'began',
            payload: { scale, deltaScale, focalX, focalY, deltaY: stepY, totalY, timeStamp: frame.timeStamp, isTrusted: streamTrusted },
          };
        }
        if (stage === 'scaling') {
          const totalY = pt.y - dragOriginY;
          const stepY = totalY - lastTotalY;
          lastTotalY = totalY;
          const scale = Math.exp(totalY * sens);
          const deltaScale = scale / lastScale;
          lastScale = scale;
          return {
            state: 'changed',
            payload: { scale, deltaScale, focalX, focalY, deltaY: stepY, totalY, timeStamp: frame.timeStamp, isTrusted: streamTrusted },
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
            reset(ctx);
            return { state: 'failed' };
          }
          stage = 'await-tap2';
          tap1UpTime = frame.timeStamp;
          timer = ctx.scheduleTimer(maxIti);
          ctx.syncPolicy?.();
          return { state: 'possible' };
        }
        if (stage === 'tap2-down') {
          clearTimer(ctx);
          reset(ctx);
          return { state: 'failed' };
        }
        if (stage === 'scaling') {
          const payload: QuickScalePayload = {
            scale: lastScale,
            deltaScale: 1,
            focalX,
            focalY,
            deltaY: 0,
            totalY: lastTotalY,
            timeStamp: frame.timeStamp,
            isTrusted: streamTrusted,
          };
          reset(ctx);
          return { state: 'ended', payload };
        }
        return { state: 'idle' };
      }

      if (frame.phase === 'cancel') {
        if (stage !== 'idle' && frame.active.length > 0) {
          return { state: stage === 'scaling' ? 'unchanged' : 'possible' };
        }
        const was = stage === 'scaling';
        clearTimer(ctx);
        reset(ctx);
        return { state: was ? 'cancelled' : 'failed' };
      }

      return holdState();
    },
    onTimer(tid: TimerId, _now: number, ctx: RecognizerContext): RecognizerResult<QuickScalePayload> {
      if (tid === timer) {
        clearTimer(ctx);
        reset(ctx);
        return { state: 'failed' };
      }
      return { state: stage === 'scaling' ? 'unchanged' : 'possible' };
    },
    onCancel(_reason, ctx) {
      clearTimer(ctx);
      reset(ctx);
    },
    reset: () => reset(),
  };
}
