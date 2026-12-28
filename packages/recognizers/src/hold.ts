import type {
  CancelReason,
  ContactEpoch,
  DeviceKind,
  DirectContactFrame,
  GestureEmitState,
  InputFrame,
  KnownDeviceKind,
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
} from './shared.js';

export interface HoldPayload {
  readonly x: number;
  readonly y: number;
  readonly durationMs: number;
  readonly stage: 'highlight' | 'held';
  readonly pointers: number;
  readonly deviceKind: DeviceKind;
  readonly modifiers: ModifierMask;
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface HoldOptions {
  readonly id?: string;
  readonly enabled?: boolean;
  /** Hold delay in ms, or per-device overrides (e.g. `{ mouse: 0, touch: 400 }`; 0 activates synchronously on down). */
  readonly delayMs?: number | Partial<Record<KnownDeviceKind, number>>;
  /** Stage-1 highlight delay in ms before stage-2 hold commits (default: 100ms). */
  readonly highlightDelayMs?: number;
  readonly slopPx?: number;
  /** Optional movement limit in CSS px allowed while already held before cancelling. */
  readonly allowableMovementPx?: number;
  /** Simultaneous contact count required to hold (default: 1). */
  readonly pointers?: number;
  readonly buttons?: readonly number[];
  readonly allowCtrlPrimary?: boolean;
  readonly suppressSelection?: 'none' | 'while-active' | 'surface';
  readonly suppressTouchContextMenu?: boolean;
  /**
   * Stage-1 highlight callback; invoked directly on highlight timer expiry even when `invokeHandlers: false`
   * and paired with `onCancel` if aborted before stage-2 commits. Under `invokeHandlers: false`, prefer reading
   * session snapshots because `onSync` never runs to mark stage-2 committed.
   */
  readonly onHighlight?: (payload: HoldPayload) => void;
  readonly onStart?: (payload: HoldPayload) => void;
  readonly onChange?: (payload: HoldPayload) => void;
  readonly onEnd?: (payload: HoldPayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSync?: (payload: HoldPayload, state: GestureEmitState) => void;
}

/** Two-stage hold recognizer: 100ms non-claiming highlight followed by 400ms (or per-device) active hold. */
export function hold(optionsOrOnStart?: HoldOptions | ((payload: HoldPayload) => void)): Recognizer<HoldPayload> {
  let cfg: HoldOptions = normalizeOptions<HoldOptions, HoldPayload>(optionsOrOnStart, 'onStart');
  const { id, explicitId } = makeRecognizerId('hold', cfg.id);
  let active = false;
  let highlighted = false;
  let held = false;
  let committedHeld = false;
  let startTime = 0;
  let curX = 0;
  let curY = 0;
  let activePtrs = 0;
  let deviceKind: DeviceKind = 'touch';
  let modifiers = 0;
  let trusted = true;
  let hlTimer: TimerId | undefined;
  let holdTimer: TimerId | undefined;
  let lastCtx: RecognizerContext | undefined;
  const origins = new Map<number, readonly [number, number]>();
  const trackedEpochs = new Set<ContactEpoch>();

  const clearTimers = (ctx?: RecognizerContext) => {
    const targetCtx = ctx ?? lastCtx;
    if (targetCtx) {
      if (hlTimer !== undefined) targetCtx.cancelTimer(hlTimer);
      if (holdTimer !== undefined) targetCtx.cancelTimer(holdTimer);
    }
    hlTimer = undefined;
    holdTimer = undefined;
    lastCtx = undefined;
  };

  let waiting = false;
  const reset = () => {
    clearTimers();
    active = false;
    waiting = false;
    highlighted = false;
    held = false;
    committedHeld = false;
    startTime = curX = curY = activePtrs = modifiers = 0;
    trusted = true;
    origins.clear();
    trackedEpochs.clear();
  };

  /** Resets hold state and pairs a prior stage-1 onHighlight with a single onCancel if aborted before stage-2 commits. */
  const abort = (ctx: RecognizerContext | undefined, reason: CancelReason, wasCommitted: boolean) => {
    const notifyHighlightCancel = highlighted && !wasCommitted;
    clearTimers(ctx);
    reset();
    if (notifyHighlightCancel) cfg.onCancel?.({ reason });
  };

  const makePayload = (stage: 'highlight' | 'held', now: number, pointers = activePtrs): HoldPayload => ({
    x: curX,
    y: curY,
    durationMs: Math.max(0, now - startTime),
    stage,
    pointers,
    deviceKind,
    modifiers,
    timeStamp: now,
    isTrusted: trusted,
  });

  const resolveDelay = (kind: DeviceKind): number => {
    const raw = cfg.delayMs;
    if (typeof raw === 'number') return Number.isFinite(raw) || raw === Infinity ? raw : 400;
    if (raw && typeof raw === 'object' && Object.prototype.hasOwnProperty.call(raw, kind)) {
      const value = raw[kind as KnownDeviceKind];
      if (typeof value === 'number' && (Number.isFinite(value) || value === Infinity)) return value;
    }
    return 400;
  };

  const holdState = (): RecognizerResult<HoldPayload> => ({
    state: held ? 'unchanged' : active || waiting ? 'possible' : 'idle',
  });

  const hasTrackedContactEnded = (frame: DirectContactFrame): boolean => {
    if (frame.changed.some((c) => trackedEpochs.has(c.epoch))) return true;
    for (const epoch of trackedEpochs) {
      if (!frame.active.some((c) => c.epoch === epoch)) return true;
    }
    return false;
  };

  const onDown = (frame: DirectContactFrame, ctx: RecognizerContext, targetPtrs: number, hlDelay: number): RecognizerResult<HoldPayload> => {
    if (
      isMouseBlocked(frame, cfg.buttons, cfg.allowCtrlPrimary) ||
      (!held && frame.active.some((c) => !isMouseContactAllowed(c, cfg.buttons)))
    ) {
      if (held && !hasTrackedContactEnded(frame)) return { state: 'unchanged' };
      abort(ctx, 'platform-cancel', false);
      return { state: 'failed' };
    }
    if (frame.active.length > targetPtrs || held) {
      const wasHeld = held;
      abort(ctx, 'platform-cancel', committedHeld);
      return { state: wasHeld ? 'cancelled' : 'failed' };
    }
    if (active && frame.active.length === frame.changed.length) {
      abort(ctx, 'platform-cancel', false);
    }
    if (frame.active.length !== targetPtrs) {
      modifiers = frame.modifiers;
      waiting = frame.active.length > 0;
      return { state: 'possible' };
    }

    if (active && highlighted && !committedHeld) {
      abort(ctx, 'platform-cancel', false);
    }
    modifiers = frame.modifiers;
    const pos = centroidOf(frame.active);
    const first = frame.active[0];
    active = true;
    waiting = false;
    highlighted = false;
    held = false;
    committedHeld = false;
    startTime = frame.timeStamp;
    curX = pos.x;
    curY = pos.y;
    activePtrs = frame.active.length;
    deviceKind = first?.deviceKind ?? 'touch';
    trusted = isDirectFrameTrusted(frame);
    origins.clear();
    trackedEpochs.clear();
    for (const c of frame.active) {
      origins.set(c.epoch, [c.x, c.y]);
      trackedEpochs.add(c.epoch);
    }
    clearTimers(ctx);
    const delay = resolveDelay(deviceKind);
    if (delay <= 0) {
      held = true;
      for (const epoch of trackedEpochs) ctx.requestCapture(epoch);
      return { state: 'began', payload: makePayload('held', frame.timeStamp) };
    }
    lastCtx = ctx;
    if (Number.isFinite(delay)) {
      if (hlDelay > 0 && hlDelay < delay) hlTimer = ctx.scheduleTimer(hlDelay);
      holdTimer = ctx.scheduleTimer(delay);
    }
    return { state: 'possible' };
  };

  const onMove = (frame: DirectContactFrame, ctx: RecognizerContext, targetPtrs: number): RecognizerResult<HoldPayload> => {
    if (!active) {
      if (!waiting) return { state: 'idle' };
      waiting = frame.active.length > 0 && frame.active.length < targetPtrs;
      return { state: waiting ? 'possible' : 'idle' };
    }
    const tracked = frame.active.filter((c) => trackedEpochs.has(c.epoch));
    if (tracked.length < targetPtrs || frame.changed.every((c) => !trackedEpochs.has(c.epoch))) {
      return { state: 'unchanged' };
    }
    modifiers = frame.modifiers;
    const pos = centroidOf(tracked);
    curX = pos.x;
    curY = pos.y;
    activePtrs = tracked.length;
    trusted = trusted && isDirectFrameTrusted(frame);
    const visualScale = Math.max(1, ctx.metrics.visualScale);
    if (!held) {
      const slop = defaultSlop(deviceKind, visualScale, cfg.slopPx);
      if (exceedsOriginLimit(origins, tracked, slop)) {
        abort(ctx, 'platform-cancel', false);
        return { state: 'failed' };
      }
      return { state: 'possible' };
    }
    if (cfg.allowableMovementPx !== undefined) {
      const limit = cfg.allowableMovementPx / visualScale;
      if (exceedsOriginLimit(origins, tracked, limit)) {
        abort(ctx, 'platform-cancel', committedHeld);
        return { state: 'cancelled' };
      }
    }
    return { state: 'changed', payload: makePayload('held', frame.timeStamp) };
  };

  const onUp = (frame: DirectContactFrame, ctx: RecognizerContext, targetPtrs: number): RecognizerResult<HoldPayload> => {
    if (!active) {
      if (!waiting) return { state: 'idle' };
      if (frame.active.length === 0) {
        waiting = false;
        return { state: 'failed' };
      }
      waiting = frame.active.length < targetPtrs;
      return { state: waiting ? 'possible' : 'idle' };
    }
    if (!hasTrackedContactEnded(frame)) return { state: 'unchanged' };
    trusted = trusted && isDirectFrameTrusted(frame);
    if (held) {
      const pendingHighlight = highlighted && !committedHeld;
      modifiers = frame.modifiers;
      clearTimers(ctx);
      const remainingTracked = frame.active.filter((c) => trackedEpochs.has(c.epoch)).length;
      const payload = makePayload('held', frame.timeStamp, remainingTracked);
      reset();
      highlighted = pendingHighlight;
      return { state: 'ended', payload };
    }
    abort(ctx, 'platform-cancel', false);
    return { state: 'failed' };
  };

  const onCancelFrame = (frame: DirectContactFrame, ctx: RecognizerContext, targetPtrs: number): RecognizerResult<HoldPayload> => {
    if (!active) {
      if (!waiting) return { state: 'idle' };
      waiting = frame.active.length > 0 && frame.active.length < targetPtrs;
      return { state: waiting ? 'possible' : 'failed' };
    }
    if (!hasTrackedContactEnded(frame)) return { state: 'unchanged' };
    const wasHeld = held;
    abort(ctx, frame.cancelReason ?? 'platform-cancel', committedHeld);
    return { state: wasHeld ? 'cancelled' : 'failed' };
  };

  const onSync = (payload: HoldPayload, state: 'began' | 'changed' | 'ended') => {
    if (state === 'began') {
      highlighted = false;
      committedHeld = true;
    }
    cfg.onSync?.(payload, state);
  };
  let cachedHandlers = { ...cfg, onSync };

  return {
    id,
    explicitId,
    kind: 'hold',
    get policy() {
      const ptrs = cfg.pointers ?? 1;
      return {
        minContacts: ptrs,
        claimPinchZoom: ptrs > 1,
        suppressCallout: true,
        suppressNativeDrag: 'surface' as const,
        suppressSelection: cfg.suppressSelection ?? ('surface' as const),
        suppressTouchContextMenu: cfg.suppressTouchContextMenu ?? true,
        suppressMiddleClickAutoscroll: Boolean(cfg.buttons?.includes(1)),
      };
    },
    get handlers() {
      return cachedHandlers;
    },
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...(next as HoldOptions) };
      cachedHandlers = { ...cfg, onSync };
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<HoldPayload> {
      if (frame.kind !== 'direct') return { state: 'unchanged' };
      if (frame.phase === 'hover') return holdState();
      const targetPtrs = Math.max(1, cfg.pointers ?? 1);
      const hlDelay = cfg.highlightDelayMs ?? 100;

      if (frame.phase === 'down') return onDown(frame, ctx, targetPtrs, hlDelay);
      if (frame.phase === 'move' || frame.phase === 'chord') return onMove(frame, ctx, targetPtrs);
      if (frame.phase === 'up') return onUp(frame, ctx, targetPtrs);
      if (frame.phase === 'cancel') return onCancelFrame(frame, ctx, targetPtrs);
      return holdState();
    },
    onTimer(tid: TimerId, now: number, ctx: RecognizerContext): RecognizerResult<HoldPayload> {
      if (tid === hlTimer && active && !held) {
        hlTimer = undefined;
        if (cfg.onHighlight) {
          highlighted = true;
          cfg.onHighlight(makePayload('highlight', now));
        }
        return active && !held ? { state: 'possible' } : { state: 'unchanged' };
      }
      if (tid === holdTimer && active && !held) {
        holdTimer = undefined;
        clearTimers(ctx);
        held = true;
        for (const epoch of trackedEpochs) ctx.requestCapture(epoch);
        return { state: 'began', payload: makePayload('held', now) };
      }
      return holdState();
    },
    onCancel(reason, ctx) {
      abort(ctx, reason, committedHeld);
    },
    reset,
    onDispose: reset,
  };
}
