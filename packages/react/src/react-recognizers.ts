import {
  asRecognizerId,
  type CancelReason,
  type DeviceKind,
  type InputFrame,
  type ModifierMask,
  type Recognizer,
  type RecognizerContext,
  type RecognizerResult,
  type SurfacePolicyRequirements,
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

interface IdleStreamOptions<TPayload> {
  readonly enabled?: boolean;
  readonly idleMs?: number;
  readonly onStart?: (p: TPayload) => void;
  readonly onChange?: (p: TPayload) => void;
  readonly onEnd?: (p: TPayload) => void;
  readonly onCancel?: (reason: CancelReason) => void;
}

interface IdleStreamState {
  active: boolean;
  totalX: number;
  totalY: number;
  lastTime: number;
  lastModifiers: ModifierMask;
}

interface IdleStreamSpec<TOpts extends IdleStreamOptions<TPayload>, TPayload> {
  readonly id: string;
  readonly kind: string;
  readonly policy: SurfacePolicyRequirements;
  readonly initialOpts: TOpts;
  readonly shouldInterceptWheel?: (
    frame: Extract<InputFrame, { readonly kind: 'indirect'; readonly modality: 'scroll' | 'pinch' }>,
    cfg: TOpts,
  ) => 'intercept' | 'passthrough';
  readonly onReset: () => void;
  readonly onFrame: (
    frame: InputFrame,
    ctx: RecognizerContext,
    cfg: TOpts,
    state: IdleStreamState,
    tools: {
      readonly clearTimer: (ctx: RecognizerContext) => void;
      readonly armIdle: (ctx: RecognizerContext) => void;
      readonly reset: () => void;
      readonly hold: () => RecognizerResult<TPayload>;
    },
  ) => RecognizerResult<TPayload>;
  readonly buildEndPayload: (now: number, state: IdleStreamState) => TPayload;
}

function createIdleStreamRecognizer<TOpts extends IdleStreamOptions<TPayload>, TPayload>(
  spec: IdleStreamSpec<TOpts, TPayload>,
): Recognizer<TPayload> {
  const state: IdleStreamState = { active: false, totalX: 0, totalY: 0, lastTime: 0, lastModifiers: 0 };
  let idleTimer: TimerId | undefined;
  let cfg = spec.initialOpts;

  const clearTimer = (ctx: RecognizerContext) => {
    if (idleTimer !== undefined) {
      ctx.cancelTimer(idleTimer);
      idleTimer = undefined;
    }
  };
  const armIdle = (ctx: RecognizerContext) => {
    clearTimer(ctx);
    idleTimer = ctx.scheduleTimer(cfg.idleMs ?? DEFAULT_IDLE_MS);
  };
  const reset = () => {
    state.active = false;
    state.totalX = 0;
    state.totalY = 0;
    state.lastTime = 0;
    state.lastModifiers = 0;
    idleTimer = undefined;
    spec.onReset();
  };
  const hold = (): RecognizerResult<TPayload> => ({ state: state.active ? 'unchanged' : 'idle' });

  return {
    id: asRecognizerId(spec.id),
    explicitId: true,
    kind: spec.kind,
    policy: spec.policy,
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    ...(spec.shouldInterceptWheel
      ? {
          shouldInterceptWheel(frame) {
            return spec.shouldInterceptWheel?.(frame, cfg) ?? 'passthrough';
          },
        }
      : {}),
    onFrame(frame, ctx) {
      return spec.onFrame(frame, ctx, cfg, state, { clearTimer, armIdle, reset, hold });
    },
    onTimer(timerId, now) {
      if (!state.active || timerId !== idleTimer) return hold();
      const payload = spec.buildEndPayload(now, state);
      reset();
      return { state: 'ended', payload };
    },
    reset,
    onCancel: reset,
    updateOptions(next: unknown) {
      if (next && typeof next === 'object') cfg = next as TOpts;
    },
    handlers: {
      onStart: (p) => cfg.onStart?.(p),
      onChange: (p) => cfg.onChange?.(p),
      onEnd: (p) => cfg.onEnd?.(p),
      onCancel: (p) => cfg.onCancel?.(p.reason),
    },
  };
}

/** Lightweight recognizer consuming IndirectScrollFrames emitted by trackpadSensor(). */
export function createWheelRecognizer(
  opts: IdleStreamOptions<WheelRecognizerPayload> & { readonly acceptMomentum?: boolean },
): Recognizer<WheelRecognizerPayload> {
  let lastMomentum = false;
  const makePayload = (
    state: IdleStreamState,
    deltaX: number,
    deltaY: number,
    vx: number,
    vy: number,
    momentum: boolean,
    modifiers: ModifierMask,
    timeStamp: number,
  ): WheelRecognizerPayload => ({
    deltaX,
    deltaY,
    totalX: state.totalX,
    totalY: state.totalY,
    vx,
    vy,
    momentum,
    modifiers,
    timeStamp,
  });

  return createIdleStreamRecognizer({
    id: 'react-wheel',
    kind: 'wheel',
    policy: { requireTick1Wheel: true },
    initialOpts: opts,
    shouldInterceptWheel: (frame, cfg) =>
      cfg.enabled === false || frame.modality !== 'scroll' || (frame.isMomentum && cfg.acceptMomentum === false)
        ? 'passthrough'
        : 'intercept',
    onReset: () => {
      lastMomentum = false;
    },
    onFrame(frame, ctx, cfg, state, { clearTimer, armIdle, reset, hold }) {
      if (frame.kind !== 'indirect' || frame.modality !== 'scroll') return hold();
      if (frame.phase === 'cancel') {
        clearTimer(ctx);
        const wasActive = state.active;
        reset();
        return { state: wasActive ? 'cancelled' : 'idle' };
      }
      if (frame.isMomentum && cfg.acceptMomentum === false) return hold();
      if (frame.phase === 'end') {
        if (!state.active) return { state: 'idle' };
        clearTimer(ctx);
        const payload = makePayload(state, 0, 0, 0, 0, frame.isMomentum, frame.modifiers, frame.timeStamp);
        reset();
        return { state: 'ended', payload };
      }

      const wasActive = state.active;
      const dt = wasActive ? Math.max(1, frame.timeStamp - state.lastTime) : 16;
      state.active = true;
      state.totalX += frame.deltaX;
      state.totalY += frame.deltaY;
      state.lastTime = frame.timeStamp;
      state.lastModifiers = frame.modifiers;
      lastMomentum = frame.isMomentum;
      armIdle(ctx);
      return {
        state: wasActive ? 'changed' : 'began',
        payload: makePayload(
          state,
          frame.deltaX,
          frame.deltaY,
          (frame.deltaX / dt) * 1000,
          (frame.deltaY / dt) * 1000,
          frame.isMomentum,
          frame.modifiers,
          frame.timeStamp,
        ),
      };
    },
    buildEndPayload: (now, state) => makePayload(state, 0, 0, 0, 0, lastMomentum, state.lastModifiers, now),
  });
}

/** Lightweight recognizer consuming DirectContactFrames with `phase: 'hover'` from hoverSensor(). */
export function createMoveRecognizer(
  opts: IdleStreamOptions<MoveRecognizerPayload>,
): Recognizer<MoveRecognizerPayload> {
  let lastX = 0;
  let lastY = 0;
  let lastDeviceKind: DeviceKind = 'mouse';

  return createIdleStreamRecognizer({
    id: 'react-move',
    kind: 'move',
    policy: { requireHoverFrames: true },
    initialOpts: opts,
    onReset: () => {
      // Preserve lastX/lastY/lastDeviceKind for continuity while idle reset clears stream totals in shared shell
    },
    onFrame(frame, ctx, _cfg, state, { armIdle, hold }) {
      if (frame.kind !== 'direct' || frame.phase !== 'hover') return hold();
      const contact = frame.changed[0];
      if (!contact) return hold();

      const wasActive = state.active;
      const dx = wasActive ? contact.x - lastX : 0;
      const dy = wasActive ? contact.y - lastY : 0;
      const dt = wasActive ? Math.max(1, frame.timeStamp - state.lastTime) : 16;
      state.active = true;
      lastX = contact.x;
      lastY = contact.y;
      state.totalX += dx;
      state.totalY += dy;
      state.lastTime = frame.timeStamp;
      state.lastModifiers = frame.modifiers;
      lastDeviceKind = contact.deviceKind;
      armIdle(ctx);
      return {
        state: wasActive ? 'changed' : 'began',
        payload: {
          x: contact.x,
          y: contact.y,
          deltaX: dx,
          deltaY: dy,
          totalX: state.totalX,
          totalY: state.totalY,
          vx: wasActive ? (dx / dt) * 1000 : 0,
          vy: wasActive ? (dy / dt) * 1000 : 0,
          deviceKind: contact.deviceKind,
          modifiers: frame.modifiers,
          timeStamp: frame.timeStamp,
        },
      };
    },
    buildEndPayload: (now, state) => ({
      x: lastX,
      y: lastY,
      deltaX: 0,
      deltaY: 0,
      totalX: state.totalX,
      totalY: state.totalY,
      vx: 0,
      vy: 0,
      deviceKind: lastDeviceKind,
      modifiers: state.lastModifiers,
      timeStamp: now,
    }),
  });
}
