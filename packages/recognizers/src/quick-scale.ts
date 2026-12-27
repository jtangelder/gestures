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

  const qs: {
    stage: 'idle' | 'tap1-down' | 'await-tap2' | 'tap2-down' | 'scaling';
    epoch: ContactEpoch | undefined;
    lastCtx: RecognizerContext | null;
    downTime: number;
    tap1UpTime: number;
    focalX: number;
    focalY: number;
    dragStartX: number;
    dragStartY: number;
    dragOriginY: number;
    lastTotalY: number;
    lastScale: number;
    deviceKind: DeviceKind;
    trusted: boolean;
    timer: TimerId | undefined;
  } = {
    stage: 'idle',
    epoch: undefined,
    lastCtx: null,
    downTime: 0,
    tap1UpTime: 0,
    focalX: 0,
    focalY: 0,
    dragStartX: 0,
    dragStartY: 0,
    dragOriginY: 0,
    lastTotalY: 0,
    lastScale: 1,
    deviceKind: 'touch',
    trusted: true,
    timer: undefined,
  };

  const isArmed = () => qs.stage === 'await-tap2' || qs.stage === 'tap2-down' || qs.stage === 'scaling';

  const clearTimer = (ctx?: RecognizerContext) => {
    const cancelCtx = ctx ?? qs.lastCtx;
    if (cancelCtx && qs.timer !== undefined) cancelCtx.cancelTimer(qs.timer);
    qs.timer = undefined;
  };

  const reset = (ctx?: RecognizerContext) => {
    const syncCtx = ctx ?? qs.lastCtx;
    clearTimer(syncCtx ?? undefined);
    const wasArmed = isArmed();
    qs.stage = 'idle';
    qs.epoch = undefined;
    qs.downTime =
      qs.tap1UpTime =
      qs.focalX =
      qs.focalY =
      qs.dragStartX =
      qs.dragStartY =
      qs.dragOriginY =
      qs.lastTotalY =
        0;
    qs.lastScale = 1;
    qs.trusted = true;
    qs.lastCtx = null;
    if (wasArmed) syncCtx?.syncPolicy?.();
  };

  const holdState = (): RecognizerResult<QuickScalePayload> => ({
    state: qs.stage === 'scaling' ? 'unchanged' : qs.stage === 'idle' ? 'idle' : 'possible',
  });

  const resolveMaxIti = (kind: DeviceKind) => cfg.maxIntervalMs ?? pickByDevice(kind, 500, 400, 300);

  const onDown = (
    frame: DirectContactFrame,
    ctx: RecognizerContext,
    maxTapDur: number,
    scaleFactor: number,
  ): RecognizerResult<QuickScalePayload> => {
    if (isMouseBlocked(frame, cfg.buttons, cfg.allowCtrlPrimary)) {
      if (qs.stage === 'scaling') return { state: 'unchanged' };
      reset(ctx);
      return { state: 'failed' };
    }
    if (frame.active.length > 1 || qs.stage === 'scaling') {
      const was = qs.stage === 'scaling';
      reset(ctx);
      return { state: was ? 'cancelled' : 'failed' };
    }
    const pt = frame.active[0];
    if (!pt) return { state: 'idle' };

    // Stale-pointer recovery: fresh single-contact down replaces stale tap1-down/tap2-down state
    if ((qs.stage === 'tap1-down' || qs.stage === 'tap2-down') && frame.active.length === frame.changed.length) {
      reset(ctx);
      qs.lastCtx = ctx;
    }

    if (qs.stage === 'idle') {
      qs.stage = 'tap1-down';
      qs.epoch = pt.epoch;
      qs.downTime = frame.timeStamp;
      qs.focalX = pt.x;
      qs.focalY = pt.y;
      qs.deviceKind = pt.deviceKind;
      qs.trusted = isDirectFrameTrusted(frame);
      qs.timer = ctx.scheduleTimer(maxTapDur);
      return { state: 'possible' };
    }

    if (qs.stage === 'await-tap2') {
      const iti = frame.timeStamp - qs.tap1UpTime;
      const minIti = cfg.minIntervalMs ?? (qs.deviceKind === 'touch' ? 40 : 0);
      const maxIti = resolveMaxIti(qs.deviceKind);
      const interSlop = (cfg.interTapSlopPx ?? pickByDevice(qs.deviceKind, 5, 14, 80)) / scaleFactor;
      clearTimer(ctx);
      if (
        pt.deviceKind !== qs.deviceKind ||
        iti < minIti ||
        iti > maxIti ||
        Math.hypot(pt.x - qs.focalX, pt.y - qs.focalY) > interSlop
      ) {
        reset(ctx);
        return { state: 'failed' };
      }
      qs.trusted = qs.trusted && isDirectFrameTrusted(frame);
      qs.stage = 'tap2-down';
      qs.epoch = pt.epoch;
      qs.focalX = qs.dragStartX = pt.x;
      qs.focalY = qs.dragStartY = qs.dragOriginY = pt.y;
      qs.lastTotalY = 0;
      qs.lastScale = 1;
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
    const totalY = ptY - qs.dragOriginY;
    const deltaY = totalY - qs.lastTotalY;
    qs.lastTotalY = totalY;
    const rawExp = totalY * sens;
    const clampedExp = Number.isFinite(rawExp) ? Math.max(-20, Math.min(20, rawExp)) : 0;
    const scale = Math.exp(clampedExp);
    const deltaScale = qs.lastScale > 0 && Number.isFinite(scale) ? scale / qs.lastScale : 1;
    qs.lastScale = scale;
    return {
      state,
      payload: {
        scale,
        deltaScale,
        focalX: qs.focalX,
        focalY: qs.focalY,
        deltaY,
        totalY,
        pointers: 1,
        deviceKind: qs.deviceKind,
        modifiers: frame.modifiers,
        timeStamp: frame.timeStamp,
        isTrusted: qs.trusted,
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
    if (qs.stage === 'idle' || qs.stage === 'await-tap2') return holdState();
    const pt = frame.active.find((c) => c.epoch === qs.epoch);
    if (!pt || frame.changed.every((c) => c.epoch !== qs.epoch)) return holdState();
    qs.trusted = qs.trusted && isDirectFrameTrusted(frame);
    if (qs.stage === 'tap1-down') {
      const slop = defaultSlop(qs.deviceKind, scaleFactor, cfg.tapSlopPx);
      if (
        frame.timeStamp - qs.downTime > maxTapDur ||
        Math.hypot(pt.x - qs.focalX, pt.y - qs.focalY) > slop
      ) {
        reset(ctx);
        return { state: 'failed' };
      }
      return { state: 'possible' };
    }

    if (qs.stage === 'tap2-down') {
      const dx = pt.x - qs.dragStartX;
      const dy = pt.y - qs.dragStartY;
      const dist = Math.hypot(dx, dy);
      if (dist === 0 || dist < dragSlop) return { state: 'possible' };
      const maxAngle = cfg.maxAngleDeg ?? 45;
      const tanCone = maxAngle >= 90 ? Infinity : Math.tan((maxAngle * Math.PI) / 180);
      if (Math.abs(dy) === 0 || Math.abs(dx) > Math.abs(dy) * tanCone) {
        reset(ctx);
        return { state: 'failed' };
      }
      qs.dragOriginY = qs.dragStartY + Math.sign(dy) * Math.min(Math.abs(dy), dragSlop);
      qs.stage = 'scaling';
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
    if (qs.stage === 'idle' || qs.stage === 'await-tap2') return holdState();
    if (!isTrackedContactEnded(frame, qs.epoch)) return holdState();
    qs.trusted = qs.trusted && isDirectFrameTrusted(frame);
    if (qs.stage === 'tap1-down') {
      clearTimer(ctx);
      const up = frame.changed.find((c) => c.epoch === qs.epoch);
      const slop = defaultSlop(qs.deviceKind, scaleFactor, cfg.tapSlopPx);
      if (
        frame.timeStamp - qs.downTime > maxTapDur ||
        (up && Math.hypot(up.x - qs.focalX, up.y - qs.focalY) > slop)
      ) {
        reset(ctx);
        return { state: 'failed' };
      }
      qs.stage = 'await-tap2';
      qs.epoch = undefined;
      qs.tap1UpTime = frame.timeStamp;
      qs.timer = ctx.scheduleTimer(resolveMaxIti(qs.deviceKind));
      ctx.syncPolicy?.();
      return { state: 'possible' };
    }
    if (qs.stage === 'tap2-down') {
      reset(ctx);
      return { state: 'failed' };
    }
    const payload: QuickScalePayload = {
      scale: qs.lastScale,
      deltaScale: 1,
      focalX: qs.focalX,
      focalY: qs.focalY,
      deltaY: 0,
      totalY: qs.lastTotalY,
      pointers: 0,
      deviceKind: qs.deviceKind,
      modifiers: frame.modifiers,
      timeStamp: frame.timeStamp,
      isTrusted: qs.trusted,
    };
    reset(ctx);
    return { state: 'ended', payload };
  };

  const onCancelFrame = (frame: DirectContactFrame, ctx: RecognizerContext): RecognizerResult<QuickScalePayload> => {
    if (qs.stage === 'idle') return { state: 'idle' };
    if (qs.stage === 'await-tap2' && frame.active.length > 0) return { state: 'possible' };
    if (qs.stage !== 'await-tap2' && qs.epoch !== undefined && frame.active.some((c) => c.epoch === qs.epoch)) {
      return holdState();
    }
    const was = qs.stage === 'scaling';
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
      qs.lastCtx = ctx;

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
      qs.lastCtx = ctx;
      if (tid === qs.timer) {
        reset(ctx);
        return { state: 'failed' };
      }
      return holdState();
    },
    onCancel(_reason, ctx) {
      qs.lastCtx = ctx;
      reset(ctx);
    },
    reset: () => reset(),
  };
}

