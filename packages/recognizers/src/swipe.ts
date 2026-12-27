import type {
  ActivationSeed,
  DeviceKind,
  DirectContact,
  DirectContactFrame,
  GestureEmitState,
  InputFrame,
  ModifierMask,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  SurfacePolicyRequirements,
  TimerId,
} from '@gestures/core';
import { impulse, VelocityEngine } from '@gestures/core/velocity';
import {
  centroidOf,
  feedVelocity,
  isDirectFrameTrusted,
  isMouseBlocked,
  isMouseContactAllowed,
  makeRecognizerId,
  normalizeOptions,
} from './shared.js';

export type SwipeDirection = 'left' | 'right' | 'up' | 'down';

export interface SwipePayload {
  /** Release X coordinate in projected surface coordinates. */
  readonly x: number;
  /** Release Y coordinate in projected surface coordinates. */
  readonly y: number;
  readonly direction: SwipeDirection;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly vx: number;
  readonly vy: number;
  readonly speed: number;
  readonly durationMs: number;
  readonly pointers: number;
  readonly deviceKind: DeviceKind;
  readonly modifiers: ModifierMask;
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface SwipeOptions {
  readonly id?: string;
  readonly enabled?: boolean;
  /** Allowed swipe directions (default: all four cardinal directions). */
  readonly directions?: readonly SwipeDirection[];
  readonly pointers?: number;
  /**
   * `'strict'` (default) enforces 4-gate displacement alignment, 500ms duration, and 35deg cone.
   * `'fling'` sets pan-friendly defaults (`maxDurationMs: Infinity`, `maxAngleDeg: 45`, `requireDisplacementAlignment: false`)
   * so `simultaneous(pan(), swipe({ mode: 'fling' }))` works without extra overrides.
   */
  readonly mode?: 'strict' | 'fling';
  /** Minimum travel distance in CSS px (default: 30px). */
  readonly minDistancePx?: number;
  /** Minimum release velocity in px/s (default: 300px/s). */
  readonly minVelocityPxPerSec?: number;
  readonly maxDurationMs?: number;
  readonly maxAngleDeg?: number;
  readonly requireDisplacementAlignment?: boolean;
  readonly buttons?: readonly number[];
  readonly allowCtrlPrimary?: boolean;
  readonly onRecognize?: (payload: SwipePayload) => void;
  readonly onSync?: (payload: SwipePayload, state: GestureEmitState) => void;
}

/** 4-gate swipe recognizer (distance, velocity, duration, cone + reversal abort), with `mode: 'fling'` preset for pan composition. */
export function swipe(optionsOrOnRecognize?: SwipeOptions | ((payload: SwipePayload) => void)): Recognizer<SwipePayload> {
  let cfg: SwipeOptions = normalizeOptions<SwipeOptions, SwipePayload>(optionsOrOnRecognize, 'onRecognize');
  const { id, explicitId } = makeRecognizerId('swipe', cfg.id);
  const vel = new VelocityEngine({
    strategy: impulse(),
    minSpeedPxPerSec: 0,
    mouseLiftGapMs: 80,
  });

  let tracking = false;
  let waiting = false;
  let frozen = false;
  let moved = false;
  let startTime = 0;
  let freezeTime = 0;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastY = 0;
  let pathDist = 0;
  let deviceKind: DeviceKind = 'touch';
  let streamTrusted = true;
  let durTimer: TimerId | undefined;
  let lastCtx: RecognizerContext | undefined;

  const clearTimer = (ctx?: RecognizerContext) => {
    const targetCtx = ctx ?? lastCtx;
    if (targetCtx && durTimer !== undefined) targetCtx.cancelTimer(durTimer);
    durTimer = undefined;
    lastCtx = undefined;
  };

  const reset = (ctx?: RecognizerContext) => {
    clearTimer(ctx);
    tracking = false;
    waiting = false;
    frozen = false;
    moved = false;
    startTime = freezeTime = startX = startY = lastX = lastY = pathDist = 0;
    streamTrusted = true;
    vel.reset();
  };

  const startTracking = (
    contacts: readonly DirectContact[],
    timeStamp: number,
    trusted: boolean,
    ctx: RecognizerContext,
    maxDur: number,
  ) => {
    clearTimer(ctx);
    const pos = centroidOf(contacts);
    tracking = true;
    waiting = false;
    frozen = false;
    moved = false;
    startTime = timeStamp;
    freezeTime = 0;
    startX = lastX = pos.x;
    startY = lastY = pos.y;
    pathDist = 0;
    deviceKind = contacts[0]?.deviceKind ?? 'touch';
    streamTrusted = trusted;
    vel.reset();
    vel.addSample(timeStamp, pos.x, pos.y);
    if (Number.isFinite(maxDur)) {
      lastCtx = ctx;
      durTimer = ctx.scheduleTimer(maxDur);
    }
  };

  const resolveSwipeDirection = (x: number, y: number): SwipeDirection => {
    if (Math.abs(x) >= Math.abs(y)) return x > 0 ? 'right' : 'left';
    return y > 0 ? 'down' : 'up';
  };

  const evaluateSwipeRelease = (
    frame: DirectContactFrame,
    ctx: RecognizerContext,
    targetPtrs: number,
    isFling: boolean,
    maxDur: number,
  ): RecognizerResult<SwipePayload> => {
    const dur = Math.max(0, frame.timeStamp - startTime);
    const endX = lastX;
    const endY = lastY;
    const dx = endX - startX;
    const dy = endY - startY;
    const dist = Math.hypot(dx, dy);
    const travelled = pathDist;
    const trusted = streamTrusted;
    const kind = deviceKind;
    const evalTime = frozen ? freezeTime : frame.timeStamp;
    vel.endSample(evalTime, kind === 'mouse');
    const v = vel.compute(evalTime, kind === 'mouse');
    reset(ctx);

    const scale = Math.max(1, ctx.metrics.visualScale);
    const minDist = (cfg.minDistancePx ?? 30) / scale;
    const minVel = (cfg.minVelocityPxPerSec ?? 300) / scale;
    const maxDeg = cfg.maxAngleDeg ?? (isFling ? 45 : 35);
    const tanMax = maxDeg >= 90 ? Infinity : Math.tan((maxDeg * Math.PI) / 180) + 1e-9;
    const dirs = cfg.directions ?? ['left', 'right', 'up', 'down'];
    const alignDisplacement = cfg.requireDisplacementAlignment ?? !isFling;

    if (dur > maxDur || (alignDisplacement ? dist : travelled) < minDist) return { state: 'failed' };

    let direction: SwipeDirection;
    if (alignDisplacement) {
      const horiz = Math.abs(dx) >= Math.abs(dy);
      const primaryDisp = horiz ? dx : dy;
      const perpDisp = horiz ? dy : dx;
      const primaryVel = horiz ? v.vx : v.vy;
      const perpVel = horiz ? v.vy : v.vx;

      if (Math.abs(perpDisp) > Math.abs(primaryDisp) * tanMax) return { state: 'failed' };
      // Enforce both displacement cone and release velocity cone so orthogonal end-hooks cannot commit as straight swipes
      if (primaryVel * primaryDisp <= 0 || Math.abs(primaryVel) < minVel || Math.abs(perpVel) > Math.abs(primaryVel) * tanMax) {
        return { state: 'failed' };
      }
      direction = resolveSwipeDirection(dx, dy);
    } else {
      const horiz = Math.abs(v.vx) >= Math.abs(v.vy);
      const primaryVel = horiz ? v.vx : v.vy;
      const perpVel = horiz ? v.vy : v.vx;
      if (v.speed <= 0 || v.speed < minVel || Math.abs(perpVel) > Math.abs(primaryVel) * tanMax) return { state: 'failed' };
      direction = resolveSwipeDirection(v.vx, v.vy);
    }
    if (!dirs.includes(direction)) return { state: 'failed' };

    return {
      state: 'ended',
      payload: {
        x: endX,
        y: endY,
        direction,
        deltaX: dx,
        deltaY: dy,
        vx: v.vx,
        vy: v.vy,
        speed: v.speed,
        durationMs: dur,
        pointers: targetPtrs,
        deviceKind: kind,
        modifiers: frame.modifiers,
        timeStamp: frame.timeStamp,
        isTrusted: trusted,
      },
    };
  };

  const onDown = (
    frame: DirectContactFrame,
    ctx: RecognizerContext,
    targetPtrs: number,
    maxDur: number,
  ): RecognizerResult<SwipePayload> => {
    if (
      isMouseBlocked(frame, cfg.buttons, cfg.allowCtrlPrimary) ||
      frame.active.some((c) => !isMouseContactAllowed(c, cfg.buttons)) ||
      frame.active.length > targetPtrs
    ) {
      reset(ctx);
      return { state: 'failed' };
    }
    if (tracking && frame.active.length === frame.changed.length) reset(ctx);
    if (frame.active.length === targetPtrs) {
      startTracking(frame.active, frame.timeStamp, isDirectFrameTrusted(frame), ctx, maxDur);
    } else {
      waiting = frame.active.length > 0;
    }
    return { state: 'possible' };
  };

  const onMove = (
    frame: DirectContactFrame,
    ctx: RecognizerContext,
    targetPtrs: number,
    maxDur: number,
  ): RecognizerResult<SwipePayload> => {
    if (!tracking) {
      waiting = frame.active.length > 0 && frame.active.length < targetPtrs;
      return { state: waiting ? 'possible' : 'idle' };
    }
    streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
    if (frame.timeStamp - startTime > maxDur) {
      reset(ctx);
      return { state: 'failed' };
    }
    if (frozen || frame.active.length !== targetPtrs) return { state: 'possible' };
    const pos = centroidOf(frame.active);
    pathDist += Math.hypot(pos.x - lastX, pos.y - lastY);
    lastX = pos.x;
    lastY = pos.y;
    moved = true;
    feedVelocity(vel, frame, pos.x, pos.y);
    return { state: 'possible' };
  };

  const onUp = (
    frame: DirectContactFrame,
    ctx: RecognizerContext,
    targetPtrs: number,
    isFling: boolean,
    maxDur: number,
  ): RecognizerResult<SwipePayload> => {
    if (!tracking) {
      if (frame.active.length === 0) {
        waiting = false;
        return { state: 'failed' };
      }
      waiting = frame.active.length < targetPtrs;
      return { state: waiting ? 'possible' : 'idle' };
    }
    streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
    if (targetPtrs === 1) {
      const up = frame.changed[0];
      if (up) {
        pathDist += Math.hypot(up.x - lastX, up.y - lastY);
        lastX = up.x;
        lastY = up.y;
        if (!moved) vel.addSample(frame.timeStamp, up.x, up.y);
      }
    } else if (!frozen) {
      // Freeze velocity clock on the FIRST finger lift of a 2+ finger swipe so >40ms inter-finger lift stagger never zeroes release velocity
      frozen = true;
      freezeTime = frame.timeStamp;
    }
    if (frame.active.length > 0) return { state: 'possible' };
    return evaluateSwipeRelease(frame, ctx, targetPtrs, isFling, maxDur);
  };

  return {
    id,
    explicitId,
    kind: 'swipe',
    get policy(): SurfacePolicyRequirements {
      const dirs = cfg.directions ?? ['left', 'right', 'up', 'down'];
      const hasX = dirs.includes('left') || dirs.includes('right');
      const hasY = dirs.includes('up') || dirs.includes('down');
      const ptrs = cfg.pointers ?? 1;
      return {
        claimPanX: hasX,
        claimPanY: hasY,
        claimPinchZoom: ptrs > 1,
        suppressNativeDrag: 'surface',
        suppressMiddleClickAutoscroll: Boolean(cfg.buttons?.includes(1)),
        minContacts: ptrs,
      };
    },
    get handlers() {
      return cfg;
    },
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...(next as SwipeOptions) };
    },
    onActivate(seed: ActivationSeed, ctx: RecognizerContext) {
      reset(ctx);
      const targetPtrs = Math.max(1, cfg.pointers ?? 1);
      const isFling = cfg.mode === 'fling';
      const maxDur = cfg.maxDurationMs ?? (isFling ? Infinity : 500);
      if (
        seed.activeContacts.length === targetPtrs &&
        seed.activeContacts.every((c) => isMouseContactAllowed(c, cfg.buttons))
      ) {
        startTracking(
          seed.activeContacts,
          seed.timeStamp,
          seed.activeContacts.every((c) => c.isTrusted),
          ctx,
          maxDur,
        );
      }
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<SwipePayload> {
      if (frame.kind !== 'direct') return { state: 'unchanged' };
      const targetPtrs = Math.max(1, cfg.pointers ?? 1);
      const isFling = cfg.mode === 'fling';
      const maxDur = cfg.maxDurationMs ?? (isFling ? Infinity : 500);

      if (frame.phase === 'down') return onDown(frame, ctx, targetPtrs, maxDur);
      if (frame.phase === 'move' || frame.phase === 'chord') return onMove(frame, ctx, targetPtrs, maxDur);
      if (frame.phase === 'up') return onUp(frame, ctx, targetPtrs, isFling, maxDur);
      if (frame.phase === 'cancel') {
        if (tracking && frame.active.length === targetPtrs) return { state: 'unchanged' };
        reset(ctx);
        return { state: 'failed' };
      }
      return { state: tracking || waiting ? 'possible' : 'idle' };
    },
    onTimer(tid: TimerId, _now: number, ctx: RecognizerContext): RecognizerResult<SwipePayload> {
      if (tid === durTimer && tracking) {
        reset(ctx);
        return { state: 'failed' };
      }
      return { state: tracking || waiting ? 'possible' : 'idle' };
    },
    onCancel(_reason, ctx) {
      reset(ctx);
    },
    reset: () => reset(),
    onDispose: () => reset(),
  };
}
