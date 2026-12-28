import type {
  DeviceKind,
  DirectContact,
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
  centroidOf,
  defaultSlop,
  exceedsOriginLimit,
  isDirectFrameTrusted,
  isMouseBlocked,
  isMouseContactAllowed,
  makeRecognizerId,
  normalizeOptions,
  pickByDevice,
  surfaceCenter,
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
  readonly modifiers: ModifierMask;
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface TapOptions {
  readonly id?: string;
  readonly enabled?: boolean;
  /** Required tap count, e.g. 2 for double-tap (default: 1). */
  readonly taps?: number;
  /** Simultaneous contact count required per tap (default: 1). */
  readonly pointers?: number;
  readonly maxDurationMs?: number;
  readonly maxIntervalMs?: number;
  /** Minimum inter-tap gap in ms (default: 40ms touch bounce filter, 0ms mouse/pen). */
  readonly minIntervalMs?: number;
  readonly slopPx?: number;
  readonly interTapSlopPx?: number;
  readonly bounds?: TapBounds;
  readonly boundsHysteresisPx?: number;
  readonly buttons?: readonly number[];
  readonly allowCtrlPrimary?: boolean;
  readonly acceptSemantic?: boolean;
  readonly onRecognize?: (payload: TapPayload) => void;
  readonly onSync?: (payload: TapPayload, state: GestureEmitState) => void;
}

/** Multi-tap recognizer with touch bounce minIntervalMs, SC 2.5.2 bounds abort, and semantic tap support. */
export function tap(optionsOrOnRecognize?: TapOptions | ((payload: TapPayload) => void)): Recognizer<TapPayload> {
  let cfg: TapOptions = normalizeOptions<TapOptions, TapPayload>(optionsOrOnRecognize, 'onRecognize');
  const { id, explicitId } = makeRecognizerId('tap', cfg.id);
  let tapCount = 0;
  let downActive = false;
  let downTime = 0;
  let lastX = 0;
  let lastY = 0;
  let lastUpTime = -Infinity;
  let lastTapX = 0;
  let lastTapY = 0;
  let maxPtrs = 0;
  let pendingInterCheck = false;
  let liftedInTap = false;
  let deviceKind: DeviceKind = 'touch';
  let streamTrusted = true;
  let durTimer: TimerId | undefined;
  let itiTimer: TimerId | undefined;
  let lastCtx: RecognizerContext | undefined;
  const downByEpoch = new Map<number, readonly [x: number, y: number]>();
  const bounceOrigins = new Map<number, readonly [x: number, y: number]>();

  const clearTimers = (ctx?: RecognizerContext) => {
    const targetCtx = ctx ?? lastCtx;
    if (targetCtx) {
      if (durTimer !== undefined) targetCtx.cancelTimer(durTimer);
      if (itiTimer !== undefined) targetCtx.cancelTimer(itiTimer);
    }
    durTimer = undefined;
    itiTimer = undefined;
  };

  const reset = (ctx?: RecognizerContext) => {
    clearTimers(ctx);
    lastCtx = undefined;
    tapCount = 0;
    downActive = false;
    pendingInterCheck = false;
    liftedInTap = false;
    downTime = lastX = lastY = lastTapX = lastTapY = maxPtrs = 0;
    lastUpTime = -Infinity;
    streamTrusted = true;
    downByEpoch.clear();
    bounceOrigins.clear();
  };

  const fail = (ctx?: RecognizerContext): RecognizerResult<TapPayload> => {
    reset(ctx);
    return { state: 'failed' };
  };

  const exceedsSlop = (contacts: readonly DirectContact[], slop: number): boolean =>
    exceedsOriginLimit(downByEpoch, contacts, slop);

  const idleOrPossible = (): RecognizerResult<TapPayload> => ({ state: tapCount > 0 || downActive ? 'possible' : 'idle' });

  const onSemanticTap = (
    frame: Extract<InputFrame, { kind: 'semantic' }>,
    ctx: RecognizerContext,
    targetTaps: number,
    targetPtrs: number,
  ): RecognizerResult<TapPayload> => {
    if (frame.action !== 'tap' || cfg.acceptSemantic === false) return idleOrPossible();
    if (targetTaps !== 1 || targetPtrs !== 1) return fail(ctx);
    reset(ctx);
    const center = surfaceCenter(ctx.metrics);
    return {
      state: 'ended',
      payload: {
        x: frame.x ?? center.x,
        y: frame.y ?? center.y,
        taps: 1,
        pointers: 1,
        deviceKind: 'semantic',
        modifiers: 0,
        timeStamp: frame.timeStamp,
        isTrusted: frame.isTrusted,
      },
    };
  };

  const validateNextTapTiming = (
    frame: DirectContactFrame,
    first: DirectContact,
    pos: { readonly x: number; readonly y: number },
    targetPtrs: number,
    interSlop: number,
    maxIti: number,
  ): 'ok' | 'bounce' | 'fail' => {
    if (first.deviceKind !== deviceKind) return 'fail';
    const iti = frame.timeStamp - lastUpTime;
    // Android AOSP DOUBLE_TAP_MIN_TIME = 40ms filters capacitive lift-off contact bounce on touchscreens,
    // while high-polling desktop mice legitimately double-click faster and default to 0ms.
    const minIti = cfg.minIntervalMs ?? (deviceKind === 'touch' ? 40 : 0);
    const checkSpatial = targetPtrs === 1 || frame.active.length === targetPtrs;
    const withinInterSlop = !checkSpatial || Math.hypot(pos.x - lastTapX, pos.y - lastTapY) <= interSlop;
    if (iti < minIti) return withinInterSlop ? 'bounce' : 'fail';
    if (iti > maxIti) return 'fail';
    if (checkSpatial) return withinInterSlop ? 'ok' : 'fail';
    // 2-finger landings skew by up to ~100ms: defer centroid comparison until all targetPtrs arrive
    pendingInterCheck = true;
    return 'ok';
  };

  const onDown = (
    frame: DirectContactFrame,
    ctx: RecognizerContext,
    targetPtrs: number,
    maxDur: number,
    scale: number,
    maxIti: number,
  ): RecognizerResult<TapPayload> => {
    if (
      isMouseBlocked(frame, cfg.buttons, cfg.allowCtrlPrimary) ||
      frame.active.some((c) => !isMouseContactAllowed(c, cfg.buttons))
    ) {
      return fail(ctx);
    }
    if (downActive && frame.active.length === frame.changed.length) {
      reset(ctx);
      lastCtx = ctx;
    }
    if (frame.active.length > targetPtrs) return fail(ctx);
    const first = frame.active[0];
    if (!first) return { state: 'idle' };

    const pos = centroidOf(frame.active);
    // Inter-tap radius: 5px desktop mouse (Win32 SM_CXDOUBLECLK / Qt), 14px pen, 100px touch (Android AOSP DOUBLE_TAP_SLOP)
    const interSlop = (cfg.interTapSlopPx ?? pickByDevice(first.deviceKind, 5, 14, 100)) / scale;

    if (!downActive) {
      if (tapCount > 0) {
        const timing = validateNextTapTiming(frame, first, pos, targetPtrs, interSlop, maxIti);
        if (timing === 'bounce') {
          for (const c of frame.changed) bounceOrigins.set(c.epoch, [c.x, c.y]);
          return { state: 'possible' };
        }
        if (timing === 'fail') return fail(ctx);
      } else {
        deviceKind = first.deviceKind;
      }
      streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
      clearTimers(ctx);
      downByEpoch.clear();
      downActive = true;
      downTime = frame.timeStamp;
      maxPtrs = frame.active.length;
      durTimer = ctx.scheduleTimer(maxDur);
    } else {
      streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
      if (liftedInTap) return fail(ctx);
      maxPtrs = Math.max(maxPtrs, frame.active.length);
      if (pendingInterCheck && frame.active.length === targetPtrs) {
        pendingInterCheck = false;
        if (Math.hypot(pos.x - lastTapX, pos.y - lastTapY) > interSlop) return fail(ctx);
      }
    }
    lastX = pos.x;
    lastY = pos.y;
    for (const contact of frame.active) {
      if (!downByEpoch.has(contact.epoch)) downByEpoch.set(contact.epoch, [contact.x, contact.y]);
    }
    for (const contact of frame.changed) downByEpoch.set(contact.epoch, [contact.x, contact.y]);
    return { state: 'possible' };
  };

  const onMove = (
    frame: DirectContactFrame,
    ctx: RecognizerContext,
    maxDur: number,
    scale: number,
  ): RecognizerResult<TapPayload> => {
    const slop = defaultSlop(deviceKind, scale, cfg.slopPx);
    if (!downActive) {
      if (bounceOrigins.size > 0 && exceedsOriginLimit(bounceOrigins, frame.active, slop)) return fail(ctx);
      return idleOrPossible();
    }
    streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
    if (frame.timeStamp - downTime > maxDur) return fail(ctx);
    const pos = centroidOf(frame.active);
    if (frame.active.length === maxPtrs) {
      lastX = pos.x;
      lastY = pos.y;
    }
    if (exceedsSlop(frame.active, slop)) return fail(ctx);
    return { state: 'possible' };
  };

  const onUp = (
    frame: DirectContactFrame,
    ctx: RecognizerContext,
    targetTaps: number,
    targetPtrs: number,
    maxDur: number,
    scale: number,
    maxIti: number,
  ): RecognizerResult<TapPayload> => {
    if (!downActive) {
      for (const c of frame.changed) bounceOrigins.delete(c.epoch);
      return idleOrPossible();
    }
    streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
    const slop = defaultSlop(deviceKind, scale, cfg.slopPx);
    if (exceedsSlop(frame.changed, slop)) return fail(ctx);
    if (targetPtrs === 1) {
      const lifted = frame.changed[0];
      if (lifted) {
        lastX = lifted.x;
        lastY = lifted.y;
      }
    }
    if (frame.active.length > 0) {
      liftedInTap = true;
      return { state: 'possible' };
    }

    clearTimers(ctx);
    downActive = false;
    pendingInterCheck = false;
    liftedInTap = false;
    downByEpoch.clear();
    if (frame.timeStamp - downTime > maxDur || maxPtrs !== targetPtrs) return fail();
    const b = cfg.bounds;
    if (b) {
      const pad = cfg.boundsHysteresisPx ?? 0;
      if (lastX < b.minX - pad || lastX > b.maxX + pad || lastY < b.minY - pad || lastY > b.maxY + pad) {
        return fail();
      }
    }

    tapCount++;
    lastUpTime = frame.timeStamp;
    lastTapX = lastX;
    lastTapY = lastY;

    if (tapCount >= targetTaps) {
      const payload: TapPayload = {
        x: lastX,
        y: lastY,
        taps: tapCount,
        pointers: targetPtrs,
        deviceKind,
        modifiers: frame.modifiers,
        timeStamp: frame.timeStamp,
        isTrusted: streamTrusted,
      };
      reset();
      return { state: 'ended', payload };
    }
    itiTimer = ctx.scheduleTimer(maxIti);
    return { state: 'possible' };
  };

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
        // Multi-tap surfaces set touch-action: manipulation so iOS Safari drops its 350ms double-tap-to-zoom delay
        suppressDoubleTapZoom: taps > 1,
        suppressMiddleClickAutoscroll: Boolean(cfg.buttons?.includes(1)),
      };
    },
    get handlers() {
      return cfg;
    },
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...(next as TapOptions) };
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<TapPayload> {
      const targetTaps = Math.max(1, cfg.taps ?? 1);
      const targetPtrs = Math.max(1, cfg.pointers ?? 1);

      if (frame.kind === 'semantic') return onSemanticTap(frame, ctx, targetTaps, targetPtrs);
      if (frame.kind !== 'direct') return { state: 'unchanged' };
      if (frame.phase === 'hover') return idleOrPossible();
      lastCtx = ctx;

      // 500ms default accommodates Android Accessibility triple-tap magnification's 250ms OS latency floor
      const maxDur = cfg.maxDurationMs ?? 500;
      const scale = Math.max(1, ctx.metrics.visualScale);
      // Match Win32 GetDoubleClickTime (500ms mouse), Qt/pen (400ms), and Android/Gecko DOUBLE_TAP_TIMEOUT (300ms touch)
      const maxIti = cfg.maxIntervalMs ?? pickByDevice(deviceKind, 500, 400, 300);

      if (frame.phase === 'down') return onDown(frame, ctx, targetPtrs, maxDur, scale, maxIti);
      if (frame.phase === 'move' || frame.phase === 'chord') return onMove(frame, ctx, maxDur, scale);
      if (frame.phase === 'up') return onUp(frame, ctx, targetTaps, targetPtrs, maxDur, scale, maxIti);
      if (frame.phase === 'cancel') {
        if (!downActive && frame.changed.length > 0 && frame.changed.every((c) => bounceOrigins.has(c.epoch))) {
          for (const c of frame.changed) bounceOrigins.delete(c.epoch);
          return idleOrPossible();
        }
        if (downActive && frame.active.length > 0 && !frame.changed.some((c) => downByEpoch.has(c.epoch))) {
          return { state: 'unchanged' };
        }
        return fail(ctx);
      }
      return idleOrPossible();
    },
    onTimer(tid: TimerId, _now: number, ctx: RecognizerContext): RecognizerResult<TapPayload> {
      lastCtx = ctx;
      if (tid === durTimer || tid === itiTimer) return fail(ctx);
      return idleOrPossible();
    },
    onCancel(_reason, ctx) {
      lastCtx = ctx;
      reset(ctx);
    },
    reset: () => reset(),
    onDispose: () => reset(),
  };
}
