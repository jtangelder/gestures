import type {
  CancelReason,
  ContactEpoch,
  DeviceKind,
  DirectContactFrame,
  GestureEmitState,
  InputFrame,
  ModifierMask,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  TimerId,
} from '@gestures/core';
import {
  defaultSlop,
  isDirectFrameTrusted,
  isMouseBlocked,
  isTrackedContactEnded,
  makeRecognizerId,
  normalizeOptions,
  pickByDevice,
} from './shared.js';

export interface QuickScalePayload {
  readonly scale: number;
  readonly deltaScale: number;
  readonly focalX: number;
  readonly focalY: number;
  /** Per-frame vertical step delta in CSS px (0 on ended). */
  readonly deltaY: number;
  /** Cumulative vertical drag displacement since activation in CSS px. */
  readonly totalY: number;
  readonly pointers: number;
  readonly deviceKind: DeviceKind;
  readonly modifiers: ModifierMask;
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface QuickScaleOptions {
  readonly id?: string;
  readonly enabled?: boolean;
  readonly maxTapDurationMs?: number;
  /** Minimum inter-tap interval in ms (default: 40ms for touch bounce filtering, 0ms for mouse/pen). */
  readonly minIntervalMs?: number;
  /** Maximum inter-tap interval in ms (default: 300ms touch / 400ms pen / 500ms mouse). */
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

/** One-handed tap-and-a-half vertical zoom (per-device max ITI: 300ms touch / 400ms pen / 500ms mouse); aborts if released without dragging. */
export function quickScale(
  optionsOrOnChange?: QuickScaleOptions | ((payload: QuickScalePayload) => void),
): Recognizer<QuickScalePayload> {
  let cfg: QuickScaleOptions = normalizeOptions<QuickScaleOptions, QuickScalePayload>(optionsOrOnChange, 'onChange');
  const { id, explicitId } = makeRecognizerId('quick-scale', cfg.id);

  let stage: 'idle' | 'tap1-down' | 'await-tap2' | 'tap2-down' | 'scaling' = 'idle';
  let trackedEpoch: ContactEpoch | undefined;
  let lastCtx: RecognizerContext | null = null;
  let downTime = 0;
  let tap1UpTime = 0;
  let focalX = 0;
  let focalY = 0;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOriginY = 0;
  let lastTotalY = 0;
  let lastScale = 1;
  let deviceKind: DeviceKind = 'touch';
  let streamTrusted = true;
  let timer: TimerId | undefined;

  const isArmed = () => stage === 'await-tap2' || stage === 'tap2-down' || stage === 'scaling';

  const clearTimer = (ctx?: RecognizerContext) => {
    const cancelCtx = ctx ?? lastCtx;
    if (cancelCtx && timer !== undefined) cancelCtx.cancelTimer(timer);
    timer = undefined;
  };

  const reset = (ctx?: RecognizerContext) => {
    const syncCtx = ctx ?? lastCtx;
    clearTimer(syncCtx ?? undefined);
    const wasArmed = isArmed();
    stage = 'idle';
    trackedEpoch = undefined;
    downTime = tap1UpTime = focalX = focalY = dragStartX = dragStartY = dragOriginY = lastTotalY = 0;
    lastScale = 1;
    streamTrusted = true;
    lastCtx = null;
    if (wasArmed) syncCtx?.syncPolicy?.();
  };

  const holdState = (): RecognizerResult<QuickScalePayload> => ({
    state: stage === 'scaling' ? 'unchanged' : stage === 'idle' ? 'idle' : 'possible',
  });

  const resolveMaxIti = (kind: typeof deviceKind) => cfg.maxIntervalMs ?? pickByDevice(kind, 500, 400, 300);

  const onDown = (
    frame: DirectContactFrame,
    ctx: RecognizerContext,
    maxTapDur: number,
    scaleFactor: number,
  ): RecognizerResult<QuickScalePayload> => {
    if (isMouseBlocked(frame, cfg.buttons, cfg.allowCtrlPrimary)) {
      if (stage === 'scaling') return { state: 'unchanged' };
      reset(ctx);
      return { state: 'failed' };
    }
    if (frame.active.length > 1 || stage === 'scaling') {
      const was = stage === 'scaling';
      reset(ctx);
      return { state: was ? 'cancelled' : 'failed' };
    }
    const pt = frame.active[0];
    if (!pt) return { state: 'idle' };

    // Stale-pointer recovery: fresh single-contact down replaces stale tap1-down/tap2-down state
    if ((stage === 'tap1-down' || stage === 'tap2-down') && frame.active.length === frame.changed.length) {
      reset(ctx);
      lastCtx = ctx;
    }

    if (stage === 'idle') {
      stage = 'tap1-down';
      trackedEpoch = pt.epoch;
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
      const maxIti = resolveMaxIti(deviceKind);
      const interSlop = (cfg.interTapSlopPx ?? pickByDevice(deviceKind, 5, 14, 80)) / scaleFactor;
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
      trackedEpoch = pt.epoch;
      focalX = dragStartX = pt.x;
      focalY = dragStartY = dragOriginY = pt.y;
      lastTotalY = 0;
      lastScale = 1;
      return { state: 'possible' };
    }
    return { state: 'possible' };
  };

  const emitScale = (
    frame: DirectContactFrame,
    ptY: number,
    sens: number,
    state: 'began' | 'changed',
  ): RecognizerResult<QuickScalePayload> => {
    const totalY = ptY - dragOriginY;
    const deltaY = totalY - lastTotalY;
    lastTotalY = totalY;
    const rawExp = totalY * sens;
    const clampedExp = Number.isFinite(rawExp) ? Math.max(-20, Math.min(20, rawExp)) : 0;
    const scale = Math.exp(clampedExp);
    const deltaScale = lastScale > 0 && Number.isFinite(scale) ? scale / lastScale : 1;
    lastScale = scale;
    return {
      state,
      payload: {
        scale,
        deltaScale,
        focalX,
        focalY,
        deltaY,
        totalY,
        pointers: 1,
        deviceKind,
        modifiers: frame.modifiers,
        timeStamp: frame.timeStamp,
        isTrusted: streamTrusted,
      },
    };
  };

  const onMove = (
    frame: DirectContactFrame,
    ctx: RecognizerContext,
    maxTapDur: number,
    scaleFactor: number,
    dragSlop: number,
    sens: number,
  ): RecognizerResult<QuickScalePayload> => {
    if (stage === 'idle' || stage === 'await-tap2') return holdState();
    const pt = frame.active.find((c) => c.epoch === trackedEpoch);
    if (!pt || frame.changed.every((c) => c.epoch !== trackedEpoch)) return holdState();
    streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
    if (stage === 'tap1-down') {
      const slop = defaultSlop(deviceKind, scaleFactor, cfg.tapSlopPx);
      if (
        frame.timeStamp - downTime > maxTapDur ||
        Math.hypot(pt.x - focalX, pt.y - focalY) > slop
      ) {
        reset(ctx);
        return { state: 'failed' };
      }
      return { state: 'possible' };
    }

    if (stage === 'tap2-down') {
      const dx = pt.x - dragStartX;
      const dy = pt.y - dragStartY;
      const dist = Math.hypot(dx, dy);
      if (dist === 0 || dist < dragSlop) return { state: 'possible' };
      const maxAngle = cfg.maxAngleDeg ?? 45;
      const tanCone = maxAngle >= 90 ? Infinity : Math.tan((maxAngle * Math.PI) / 180);
      if (Math.abs(dy) === 0 || Math.abs(dx) > Math.abs(dy) * tanCone) {
        reset(ctx);
        return { state: 'failed' };
      }
      dragOriginY = dragStartY + Math.sign(dy) * Math.min(Math.abs(dy), dragSlop);
      stage = 'scaling';
      ctx.requestCapture(pt.epoch);
      return emitScale(frame, pt.y, sens, 'began');
    }
    return emitScale(frame, pt.y, sens, 'changed');
  };

  const onUp = (
    frame: DirectContactFrame,
    ctx: RecognizerContext,
    maxTapDur: number,
    scaleFactor: number,
  ): RecognizerResult<QuickScalePayload> => {
    if (stage === 'idle' || stage === 'await-tap2') return holdState();
    if (!isTrackedContactEnded(frame, trackedEpoch)) return holdState();
    streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
    if (stage === 'tap1-down') {
      clearTimer(ctx);
      const up = frame.changed.find((c) => c.epoch === trackedEpoch);
      const slop = defaultSlop(deviceKind, scaleFactor, cfg.tapSlopPx);
      if (
        frame.timeStamp - downTime > maxTapDur ||
        (up && Math.hypot(up.x - focalX, up.y - focalY) > slop)
      ) {
        reset(ctx);
        return { state: 'failed' };
      }
      stage = 'await-tap2';
      trackedEpoch = undefined;
      tap1UpTime = frame.timeStamp;
      timer = ctx.scheduleTimer(resolveMaxIti(deviceKind));
      ctx.syncPolicy?.();
      return { state: 'possible' };
    }
    if (stage === 'tap2-down') {
      reset(ctx);
      return { state: 'failed' };
    }
    const payload: QuickScalePayload = {
      scale: lastScale,
      deltaScale: 1,
      focalX,
      focalY,
      deltaY: 0,
      totalY: lastTotalY,
      pointers: 0,
      deviceKind,
      modifiers: frame.modifiers,
      timeStamp: frame.timeStamp,
      isTrusted: streamTrusted,
    };
    reset(ctx);
    return { state: 'ended', payload };
  };

  const onCancelFrame = (frame: DirectContactFrame, ctx: RecognizerContext): RecognizerResult<QuickScalePayload> => {
    if (stage === 'idle') return { state: 'idle' };
    if (stage === 'await-tap2' && frame.active.length > 0) return { state: 'possible' };
    if (stage !== 'await-tap2' && trackedEpoch !== undefined && frame.active.some((c) => c.epoch === trackedEpoch)) {
      return holdState();
    }
    const was = stage === 'scaling';
    reset(ctx);
    return { state: was ? 'cancelled' : 'failed' };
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
        suppressMiddleClickAutoscroll: Boolean(cfg.buttons?.includes(1)),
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
      if (frame.kind !== 'direct' || frame.phase === 'hover') return holdState();
      lastCtx = ctx;

      const maxTapDur = cfg.maxTapDurationMs ?? 500;
      const scaleFactor = Math.max(1, ctx.metrics.visualScale);
      const dragSlop = (cfg.dragSlopPx ?? 8) / scaleFactor;
      const sens = (cfg.sensitivity ?? 0.008) * (cfg.invertY ? -1 : 1);

      if (frame.phase === 'down') return onDown(frame, ctx, maxTapDur, scaleFactor);
      if (frame.phase === 'move' || frame.phase === 'chord')
        return onMove(frame, ctx, maxTapDur, scaleFactor, dragSlop, sens);
      if (frame.phase === 'up') return onUp(frame, ctx, maxTapDur, scaleFactor);
      if (frame.phase === 'cancel') return onCancelFrame(frame, ctx);
      return holdState();
    },
    onTimer(tid: TimerId, _now: number, ctx: RecognizerContext): RecognizerResult<QuickScalePayload> {
      lastCtx = ctx;
      if (tid === timer) {
        reset(ctx);
        return { state: 'failed' };
      }
      return holdState();
    },
    onCancel(_reason, ctx) {
      lastCtx = ctx;
      reset(ctx);
    },
    reset: () => reset(),
  };
}
