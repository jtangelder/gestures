import type {
  CancelReason,
  ContactEpoch,
  DeviceKind,
  InputFrame,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  RecognizerState,
  TimerId,
} from '@gestures/core';
import { centroidOf, defaultSlop, isDirectFrameTrusted, isMouseBlocked, makeHandlers, makeRecognizerId } from './shared.js';

export interface HoldPayload {
  readonly x: number;
  readonly y: number;
  readonly durationMs: number;
  readonly stage: 'highlight' | 'held';
  readonly deviceKind: DeviceKind;
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface HoldOptions {
  readonly id?: string;
  /** Hold threshold in ms, or per-device overrides (e.g. `{ mouse: 0, touch: 400 }`; 0 activates synchronously on down). */
  readonly delayMs?: number | Partial<Record<DeviceKind, number>>;
  readonly highlightDelayMs?: number;
  readonly slopPx?: number;
  readonly allowableMovementPx?: number;
  readonly pointers?: number;
  readonly suppressSelection?: 'never' | 'while-active' | 'surface';
  readonly suppressTouchContextMenu?: boolean;
  readonly onHighlight?: (payload: HoldPayload) => void;
  readonly onStart?: (payload: HoldPayload) => void;
  readonly onMove?: (payload: HoldPayload) => void;
  readonly onEnd?: (payload: HoldPayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onRecognize?: (payload: HoldPayload) => void;
  readonly onSync?: (payload: HoldPayload, state: RecognizerState) => void;
}

/** Two-stage hold recognizer: 100ms non-claiming highlight followed by 400ms (or per-device) active hold. */
export function hold(options: HoldOptions = {}): Recognizer<HoldPayload> {
  const { id, explicitId } = makeRecognizerId('hold', options.id);
  let cfg: HoldOptions = { ...options };
  let active = false;
  let held = false;
  let startTime = 0;
  let startX = 0;
  let startY = 0;
  let curX = 0;
  let curY = 0;
  let primaryEpoch: ContactEpoch | undefined;
  let deviceKind: DeviceKind = 'touch';
  let trusted = true;
  let hlTimer: TimerId | undefined;
  let holdTimer: TimerId | undefined;
  // Per-epoch origins ensure symmetric multi-finger pinch/rotate fails hold()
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
    held = false;
    startTime = startX = startY = curX = curY = 0;
    primaryEpoch = undefined;
    trusted = true;
    hlTimer = undefined;
    holdTimer = undefined;
    origins.clear();
  };

  const makePayload = (stage: 'highlight' | 'held', now: number): HoldPayload => ({
    x: curX,
    y: curY,
    durationMs: Math.max(0, now - startTime),
    stage,
    deviceKind,
    timeStamp: now,
    isTrusted: trusted,
  });

  const resolveDelay = (kind: DeviceKind): number => {
    const raw = cfg.delayMs;
    if (typeof raw === 'number') return raw;
    if (raw && typeof raw === 'object') return raw[kind] ?? 400;
    return 400;
  };

  const exceedsOriginLimit = (contacts: readonly { readonly epoch: number; readonly x: number; readonly y: number }[], limit: number): boolean => {
    for (const c of contacts) {
      const origin = origins.get(c.epoch);
      if (origin && Math.hypot(c.x - origin[0], c.y - origin[1]) > limit) return true;
    }
    return false;
  };

  const handlers = makeHandlers<HoldPayload>(() => cfg);

  return {
    id,
    explicitId,
    kind: 'hold',
    get policy() {
      return {
        minContacts: cfg.pointers ?? 1,
        suppressCallout: true,
        // Surface-scoped selection suppression blocks iOS callout/selection BEFORE delayMs elapses (configurable via suppressSelection)
        suppressSelection: cfg.suppressSelection ?? ('surface' as const),
        suppressTouchContextMenu: cfg.suppressTouchContextMenu ?? true,
      };
    },
    handlers,
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...cfg, ...(next as HoldOptions) };
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<HoldPayload> {
      if (frame.kind !== 'direct') return { state: held ? 'changed' : active ? 'possible' : 'idle' };
      const targetPtrs = cfg.pointers ?? 1;
      const hlDelay = cfg.highlightDelayMs ?? 100;

      if (frame.phase === 'down') {
        if (isMouseBlocked(frame)) return { state: held ? 'changed' : 'failed' };
        if (frame.active.length > targetPtrs || held) {
          clearTimers(ctx);
          const wasHeld = held;
          reset();
          return { state: wasHeld ? 'cancelled' : 'failed' };
        }
        if (frame.active.length === targetPtrs) {
          const pos = centroidOf(frame.active);
          const first = frame.active[0];
          active = true;
          held = false;
          startTime = frame.timeStamp;
          startX = curX = pos.x;
          startY = curY = pos.y;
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
        trusted = trusted && isDirectFrameTrusted(frame);
        if (!held) {
          const slop = defaultSlop(deviceKind, ctx.metrics.visualScale, cfg.slopPx);
          if (Math.hypot(curX - startX, curY - startY) > slop || exceedsOriginLimit(frame.active, slop)) {
            clearTimers(ctx);
            reset();
            return { state: 'failed' };
          }
          return { state: 'possible' };
        }
        if (
          cfg.allowableMovementPx !== undefined &&
          (Math.hypot(curX - startX, curY - startY) > cfg.allowableMovementPx ||
            exceedsOriginLimit(frame.active, cfg.allowableMovementPx))
        ) {
          clearTimers(ctx);
          reset();
          return { state: 'cancelled' };
        }
        return { state: 'changed', payload: makePayload('held', frame.timeStamp) };
      }

      if (frame.phase === 'up') {
        if (!active) {
          // Unblock exclusive(hold({ pointers: 2 }), tap()) when a 1F stroke ends
          return { state: frame.active.length === 0 ? 'failed' : 'idle' };
        }
        trusted = trusted && isDirectFrameTrusted(frame);
        if (frame.active.length >= targetPtrs && !held) return { state: 'possible' };
        clearTimers(ctx);
        if (held) {
          const payload = makePayload('held', frame.timeStamp);
          reset();
          return { state: 'ended', payload };
        }
        reset();
        return { state: 'failed' };
      }

      if (frame.phase === 'cancel') {
        if (active && frame.active.length >= targetPtrs) return { state: held ? 'changed' : 'possible' };
        const wasHeld = held;
        clearTimers(ctx);
        reset();
        return { state: wasHeld ? 'cancelled' : 'failed' };
      }

      return { state: held ? 'changed' : active ? 'possible' : 'idle' };
    },
    onTimer(tid: TimerId, now: number, ctx: RecognizerContext): RecognizerResult<HoldPayload> {
      if (tid === hlTimer && active && !held) {
        hlTimer = undefined;
        cfg.onHighlight?.(makePayload('highlight', now));
        return { state: 'possible' };
      }
      if (tid === holdTimer && active && !held) {
        holdTimer = undefined;
        held = true;
        if (primaryEpoch !== undefined) ctx.requestCapture(primaryEpoch);
        return { state: 'began', payload: makePayload('held', now) };
      }
      return { state: held ? 'changed' : active ? 'possible' : 'idle' };
    },
    onCancel(_reason, ctx) {
      clearTimers(ctx);
      reset();
    },
    reset,
  };
}
