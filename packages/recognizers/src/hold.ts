import type {
  CancelReason,
  ContactEpoch,
  DeviceKind,
  GestureEmitState,
  InputFrame,
  KnownDeviceKind,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  TimerId,
} from '@gestures/core';
import { centroidOf, defaultSlop, isDirectFrameTrusted, isMouseBlocked, makeRecognizerId } from './shared.js';

export interface HoldPayload {
  readonly x: number;
  readonly y: number;
  readonly durationMs: number;
  readonly stage: 'highlight' | 'held';
  readonly pointers: number;
  readonly deviceKind: DeviceKind;
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface HoldOptions {
  readonly id?: string;
  /** Hold delay in ms, or per-device overrides (e.g. `{ mouse: 0, touch: 400 }`; 0 activates synchronously on down). */
  readonly delayMs?: number | Partial<Record<KnownDeviceKind, number>>;
  readonly highlightDelayMs?: number;
  readonly slopPx?: number;
  readonly allowableMovementPx?: number;
  readonly pointers?: number;
  readonly buttons?: readonly number[];
  readonly allowCtrlPrimary?: boolean;
  readonly suppressSelection?: 'none' | 'while-active' | 'surface';
  readonly suppressTouchContextMenu?: boolean;
  readonly onHighlight?: (payload: HoldPayload) => void;
  readonly onStart?: (payload: HoldPayload) => void;
  readonly onChange?: (payload: HoldPayload) => void;
  readonly onEnd?: (payload: HoldPayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSync?: (payload: HoldPayload, state: GestureEmitState) => void;
}

/** Two-stage hold recognizer: 100ms non-claiming highlight followed by 400ms (or per-device) active hold. */
export function hold(options: HoldOptions = {}): Recognizer<HoldPayload> {
  const { id, explicitId } = makeRecognizerId('hold', options.id);
  let cfg: HoldOptions = { ...options };
  let active = false;
  let highlighted = false;
  let held = false;
  let startTime = 0;
  let startX = 0;
  let startY = 0;
  let curX = 0;
  let curY = 0;
  let activePtrs = 0;
  let primaryEpoch: ContactEpoch | undefined;
  let deviceKind: DeviceKind = 'touch';
  let trusted = true;
  let hlTimer: TimerId | undefined;
  let holdTimer: TimerId | undefined;
  const origins = new Map<number, readonly [number, number]>();

  const clearTimers = (ctx?: RecognizerContext) => {
    if (ctx) {
      if (hlTimer !== undefined) ctx.cancelTimer(hlTimer);
      if (holdTimer !== undefined) ctx.cancelTimer(holdTimer);
    }
    hlTimer = undefined;
    holdTimer = undefined;
  };

  const reset = () => {
    active = false;
    highlighted = false;
    held = false;
    startTime = startX = startY = curX = curY = activePtrs = 0;
    primaryEpoch = undefined;
    trusted = true;
    hlTimer = undefined;
    holdTimer = undefined;
    origins.clear();
  };

  /** Resets hold state and pairs a prior stage-1 onHighlight with a single onCancel if aborted before stage-2 held. */
  const abort = (ctx: RecognizerContext | undefined, reason: CancelReason, wasHeld: boolean) => {
    const notifyHighlightCancel = highlighted && !wasHeld;
    clearTimers(ctx);
    reset();
    if (notifyHighlightCancel) cfg.onCancel?.({ reason });
  };

  const makePayload = (stage: 'highlight' | 'held', now: number): HoldPayload => ({
    x: curX,
    y: curY,
    durationMs: Math.max(0, now - startTime),
    stage,
    pointers: activePtrs,
    deviceKind,
    timeStamp: now,
    isTrusted: trusted,
  });

  const resolveDelay = (kind: DeviceKind): number => {
    const raw = cfg.delayMs;
    if (typeof raw === 'number') return raw;
    if (raw && typeof raw === 'object') return raw[kind as KnownDeviceKind] ?? 400;
    return 400;
  };

  const exceedsOriginLimit = (
    contacts: readonly { readonly epoch: number; readonly x: number; readonly y: number }[],
    limit: number,
  ): boolean => {
    for (const c of contacts) {
      const origin = origins.get(c.epoch);
      if (origin && Math.hypot(c.x - origin[0], c.y - origin[1]) > limit) return true;
    }
    return false;
  };

  return {
    id,
    explicitId,
    kind: 'hold',
    get policy() {
      return {
        minContacts: cfg.pointers ?? 1,
        suppressCallout: true,
        suppressSelection: cfg.suppressSelection ?? ('surface' as const),
        suppressTouchContextMenu: cfg.suppressTouchContextMenu ?? true,
      };
    },
    get handlers() {
      return cfg;
    },
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...(next as HoldOptions) };
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<HoldPayload> {
      const holdState = (): RecognizerResult<HoldPayload> => ({ state: held ? 'unchanged' : active ? 'possible' : 'idle' });
      if (frame.kind !== 'direct') return holdState();
      const targetPtrs = Math.max(1, cfg.pointers ?? 1);
      const hlDelay = cfg.highlightDelayMs ?? 100;

      if (frame.phase === 'down') {
        if (isMouseBlocked(frame, cfg.buttons, cfg.allowCtrlPrimary)) return { state: held ? 'unchanged' : 'failed' };
        if (frame.active.length > targetPtrs || held) {
          const wasHeld = held;
          abort(ctx, 'platform-cancel', wasHeld);
          return { state: wasHeld ? 'cancelled' : 'failed' };
        }
        if (frame.active.length === targetPtrs) {
          const pos = centroidOf(frame.active);
          const first = frame.active[0];
          active = true;
          highlighted = false;
          held = false;
          startTime = frame.timeStamp;
          startX = curX = pos.x;
          startY = curY = pos.y;
          activePtrs = frame.active.length;
          primaryEpoch = first?.epoch;
          deviceKind = first?.deviceKind ?? 'touch';
          trusted = isDirectFrameTrusted(frame);
          origins.clear();
          for (const c of frame.active) origins.set(c.epoch, [c.x, c.y]);
          clearTimers(ctx);
          const delay = resolveDelay(deviceKind);
          if (delay <= 0) {
            held = true;
            if (primaryEpoch !== undefined) ctx.requestCapture(primaryEpoch);
            return { state: 'began', payload: makePayload('held', frame.timeStamp) };
          }
          if (hlDelay > 0 && hlDelay < delay) hlTimer = ctx.scheduleTimer(hlDelay);
          holdTimer = ctx.scheduleTimer(delay);
        }
        return { state: 'possible' };
      }

      if (frame.phase === 'move' || frame.phase === 'chord') {
        if (!active) return { state: 'idle' };
        const pos = centroidOf(frame.active);
        curX = pos.x;
        curY = pos.y;
        activePtrs = frame.active.length;
        trusted = trusted && isDirectFrameTrusted(frame);
        const visualScale = Math.max(1, ctx.metrics.visualScale);
        if (!held) {
          const slop = defaultSlop(deviceKind, visualScale, cfg.slopPx);
          if (Math.hypot(curX - startX, curY - startY) > slop || exceedsOriginLimit(frame.active, slop)) {
            abort(ctx, 'platform-cancel', false);
            return { state: 'failed' };
          }
          return { state: 'possible' };
        }
        if (cfg.allowableMovementPx !== undefined) {
          const limit = cfg.allowableMovementPx / visualScale;
          if (Math.hypot(curX - startX, curY - startY) > limit || exceedsOriginLimit(frame.active, limit)) {
            clearTimers(ctx);
            reset();
            return { state: 'cancelled' };
          }
        }
        return { state: 'changed', payload: makePayload('held', frame.timeStamp) };
      }

      if (frame.phase === 'up') {
        if (!active) {
          return { state: frame.active.length === 0 ? 'failed' : 'idle' };
        }
        trusted = trusted && isDirectFrameTrusted(frame);
        if (frame.active.length >= targetPtrs && !held) return { state: 'possible' };
        if (held) {
          clearTimers(ctx);
          const payload = makePayload('held', frame.timeStamp);
          reset();
          return { state: 'ended', payload };
        }
        abort(ctx, 'platform-cancel', false);
        return { state: 'failed' };
      }

      if (frame.phase === 'cancel') {
        if (active && frame.active.length >= targetPtrs) return { state: held ? 'unchanged' : 'possible' };
        const wasHeld = held;
        abort(ctx, frame.cancelReason ?? 'platform-cancel', wasHeld);
        return { state: wasHeld ? 'cancelled' : 'failed' };
      }

      return holdState();
    },
    onTimer(tid: TimerId, now: number, ctx: RecognizerContext): RecognizerResult<HoldPayload> {
      if (tid === hlTimer && active && !held) {
        hlTimer = undefined;
        if (cfg.onHighlight) {
          highlighted = true;
          cfg.onHighlight(makePayload('highlight', now));
        }
        return { state: 'possible' };
      }
      if (tid === holdTimer && active && !held) {
        holdTimer = undefined;
        highlighted = false;
        held = true;
        if (primaryEpoch !== undefined) ctx.requestCapture(primaryEpoch);
        return { state: 'began', payload: makePayload('held', now) };
      }
      return { state: held ? 'unchanged' : active ? 'possible' : 'idle' };
    },
    onCancel(reason, ctx) {
      abort(ctx, reason, held);
    },
    reset,
  };
}
