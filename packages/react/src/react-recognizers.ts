import {
  asRecognizerId,
  type CancelReason,
  type DeviceKind,
  type InputFrame,
  type ModifierMask,
  type Recognizer,
  type RecognizerContext,
  type RecognizerResult,
  type TimerId,
} from '@gestures/core';

export const DEFAULT_IDLE_MS = 150;

export interface WheelRecognizerPayload {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly totalX: number;
  readonly totalY: number;
  readonly vx: number;
  readonly vy: number;
  readonly momentum: boolean;
  readonly modifiers: ModifierMask;
  readonly timeStamp: number;
}

export interface MoveRecognizerPayload {
  readonly x: number;
  readonly y: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly totalX: number;
  readonly totalY: number;
  readonly vx: number;
  readonly vy: number;
  readonly deviceKind: DeviceKind;
  readonly modifiers: ModifierMask;
  readonly timeStamp: number;
}

/** Lightweight recognizer consuming IndirectScrollFrames emitted by trackpadSensor(). */
export function createWheelRecognizer(opts: {
  readonly enabled?: boolean;
  readonly acceptMomentum?: boolean;
  readonly idleMs?: number;
  readonly onStart?: (p: WheelRecognizerPayload) => void;
  readonly onChange?: (p: WheelRecognizerPayload) => void;
  readonly onEnd?: (p: WheelRecognizerPayload) => void;
  readonly onCancel?: (reason: CancelReason) => void;
}): Recognizer<WheelRecognizerPayload> {
  let active = false;
  let totalX = 0;
  let totalY = 0;
  let lastTime = 0;
  let lastModifiers = 0;
  let lastMomentum = false;
  let idleTimer: TimerId | undefined;
  let cfg = opts;

  const clearTimer = (ctx: RecognizerContext) => {
    if (idleTimer !== undefined) {
      ctx.cancelTimer(idleTimer);
      idleTimer = undefined;
    }
  };

  const reset = () => {
    active = false;
    totalX = 0;
    totalY = 0;
    lastTime = 0;
    lastModifiers = 0;
    lastMomentum = false;
    idleTimer = undefined;
  };

  const buildPayload = (
    p: Omit<WheelRecognizerPayload, 'totalX' | 'totalY'>,
  ): WheelRecognizerPayload => ({
    ...p,
    totalX,
    totalY,
  });

  return {
    id: asRecognizerId('react-wheel'),
    explicitId: true,
    kind: 'wheel',
    policy: { requireTick1Wheel: true },
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    shouldInterceptWheel(frame) {
      if (cfg.enabled === false) return 'passthrough';
      if (frame.modality !== 'scroll') return 'passthrough';
      if (frame.isMomentum && cfg.acceptMomentum === false) return 'passthrough';
      return 'intercept';
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<WheelRecognizerPayload> {
      if (frame.kind !== 'indirect' || frame.modality !== 'scroll') {
        return { state: active ? 'unchanged' : 'idle' };
      }
      if (frame.phase === 'cancel') {
        clearTimer(ctx);
        const wasActive = active;
        reset();
        return { state: wasActive ? 'cancelled' : 'idle' };
      }

      if (frame.isMomentum && cfg.acceptMomentum === false) {
        return { state: active ? 'unchanged' : 'idle' };
      }

      if (frame.phase === 'end') {
        if (!active) return { state: 'idle' };
        clearTimer(ctx);
        const payload = buildPayload({
          deltaX: 0,
          deltaY: 0,
          vx: 0,
          vy: 0,
          momentum: frame.isMomentum,
          modifiers: frame.modifiers,
          timeStamp: frame.timeStamp,
        });
        reset();
        return { state: 'ended', payload };
      }

      const wasActive = active;
      const dt = wasActive ? Math.max(1, frame.timeStamp - lastTime) : 16;
      const vx = (frame.deltaX / dt) * 1000;
      const vy = (frame.deltaY / dt) * 1000;
      active = true;
      totalX += frame.deltaX;
      totalY += frame.deltaY;
      lastTime = frame.timeStamp;
      lastModifiers = frame.modifiers;
      lastMomentum = frame.isMomentum;

      clearTimer(ctx);
      const idleMs = cfg.idleMs ?? DEFAULT_IDLE_MS;
      idleTimer = ctx.scheduleTimer(idleMs);

      const payload = buildPayload({
        deltaX: frame.deltaX,
        deltaY: frame.deltaY,
        vx,
        vy,
        momentum: frame.isMomentum,
        modifiers: frame.modifiers,
        timeStamp: frame.timeStamp,
      });
      return { state: wasActive ? 'changed' : 'began', payload };
    },
    onTimer(timerId: TimerId, now: number): RecognizerResult<WheelRecognizerPayload> {
      if (!active || timerId !== idleTimer) return { state: active ? 'unchanged' : 'idle' };
      const payload = buildPayload({
        deltaX: 0,
        deltaY: 0,
        vx: 0,
        vy: 0,
        momentum: lastMomentum,
        modifiers: lastModifiers,
        timeStamp: now,
      });
      reset();
      return { state: 'ended', payload };
    },
    reset,
    onCancel() {
      reset();
    },
    updateOptions(next: unknown) {
      if (next && typeof next === 'object') cfg = next as typeof opts;
    },
    handlers: {
      onStart: (p) => cfg.onStart?.(p),
      onChange: (p) => cfg.onChange?.(p),
      onEnd: (p) => cfg.onEnd?.(p),
      onCancel: (p) => cfg.onCancel?.(p.reason),
    },
  };
}

/** Lightweight recognizer consuming DirectContactFrames with `phase: 'hover'` from hoverSensor(). */
export function createMoveRecognizer(opts: {
  readonly enabled?: boolean;
  readonly idleMs?: number;
  readonly onStart?: (p: MoveRecognizerPayload) => void;
  readonly onChange?: (p: MoveRecognizerPayload) => void;
  readonly onEnd?: (p: MoveRecognizerPayload) => void;
  readonly onCancel?: (reason: CancelReason) => void;
}): Recognizer<MoveRecognizerPayload> {
  let active = false;
  let lastX = 0;
  let lastY = 0;
  let totalX = 0;
  let totalY = 0;
  let lastTime = 0;
  let lastModifiers = 0;
  let lastDeviceKind: DeviceKind = 'mouse';
  let idleTimer: TimerId | undefined;
  let cfg = opts;

  const clearTimer = (ctx: RecognizerContext) => {
    if (idleTimer !== undefined) {
      ctx.cancelTimer(idleTimer);
      idleTimer = undefined;
    }
  };

  const reset = () => {
    active = false;
    totalX = 0;
    totalY = 0;
    lastTime = 0;
    lastModifiers = 0;
    idleTimer = undefined;
  };

  return {
    id: asRecognizerId('react-move'),
    explicitId: true,
    kind: 'move',
    policy: { requireHoverFrames: true },
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<MoveRecognizerPayload> {
      if (frame.kind !== 'direct' || frame.phase !== 'hover') {
        return { state: active ? 'unchanged' : 'idle' };
      }
      const contact = frame.changed[0];
      if (!contact) return { state: active ? 'unchanged' : 'idle' };

      const wasActive = active;
      const dx = wasActive ? contact.x - lastX : 0;
      const dy = wasActive ? contact.y - lastY : 0;
      const dt = wasActive ? Math.max(1, frame.timeStamp - lastTime) : 16;
      const vx = wasActive ? (dx / dt) * 1000 : 0;
      const vy = wasActive ? (dy / dt) * 1000 : 0;

      active = true;
      lastX = contact.x;
      lastY = contact.y;
      totalX += dx;
      totalY += dy;
      lastTime = frame.timeStamp;
      lastModifiers = frame.modifiers;
      lastDeviceKind = contact.deviceKind;

      clearTimer(ctx);
      const idleMs = cfg.idleMs ?? DEFAULT_IDLE_MS;
      idleTimer = ctx.scheduleTimer(idleMs);

      return {
        state: wasActive ? 'changed' : 'began',
        payload: {
          x: contact.x,
          y: contact.y,
          deltaX: dx,
          deltaY: dy,
          totalX,
          totalY,
          vx,
          vy,
          deviceKind: contact.deviceKind,
          modifiers: frame.modifiers,
          timeStamp: frame.timeStamp,
        },
      };
    },
    onTimer(timerId: TimerId, now: number): RecognizerResult<MoveRecognizerPayload> {
      if (!active || timerId !== idleTimer) return { state: active ? 'unchanged' : 'idle' };
      const payload: MoveRecognizerPayload = {
        x: lastX,
        y: lastY,
        deltaX: 0,
        deltaY: 0,
        totalX,
        totalY,
        vx: 0,
        vy: 0,
        deviceKind: lastDeviceKind,
        modifiers: lastModifiers,
        timeStamp: now,
      };
      reset();
      return { state: 'ended', payload };
    },
    reset,
    onCancel() {
      reset();
    },
    updateOptions(next: unknown) {
      if (next && typeof next === 'object') cfg = next as typeof opts;
    },
    handlers: {
      onStart: (p) => cfg.onStart?.(p),
      onChange: (p) => cfg.onChange?.(p),
      onEnd: (p) => cfg.onEnd?.(p),
      onCancel: (p) => cfg.onCancel?.(p.reason),
    },
  };
}
