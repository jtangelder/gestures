import type {
  ActivationSeed,
  CancelReason,
  DeviceKind,
  DirectContact,
  GestureEmitState,
  IndirectPinchFrame,
  IndirectScrollFrame,
  InputFrame,
  LogicalDeltas,
  ModifierMask,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  SurfacePolicyRequirements,
  VelocityEstimate,
  VelocityStrategy,
} from '@gestures/core';
import { lsq2Restricted, VelocityEngine } from '@gestures/core/velocity';
import {
  centroidOf,
  defaultSlop,
  feedVelocity,
  isDirectFrameTrusted,
  isMouseBlocked,
  makeRecognizerId,
} from './shared.js';

export type PanAxis = 'x' | 'y' | 'both' | 'lock';

export interface PanPayload {
  readonly x: number;
  readonly y: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly totalX: number;
  readonly totalY: number;
  readonly vx: number;
  readonly vy: number;
  readonly speed: number;
  readonly lockedAxis: 'x' | 'y' | 'both' | null;
  readonly logical: LogicalDeltas;
  readonly physical: boolean;
  readonly reducedMotion: boolean;
  readonly pointers: number;
  readonly modality: 'direct' | 'wheel' | 'delta' | 'semantic';
  readonly deviceKind: DeviceKind | 'wheel' | 'delta' | 'semantic';
  readonly modifiers: ModifierMask;
  readonly boundary?: 'min' | 'max';
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface PanOptions {
  readonly id?: string;
  readonly enabled?: boolean;
  readonly axis?: PanAxis;
  readonly slopPx?: number;
  readonly catchUpDistancePx?: number;
  readonly lockAngleDeg?: number;
  readonly breakoutDistancePx?: number;
  readonly preservePinchZoom?: boolean;
  readonly physical?: boolean;
  readonly pointers?: number;
  readonly maxPointers?: number;
  /** Allowed mouse button indices (default: [0] primary button only). */
  readonly buttons?: readonly number[];
  /** Allow macOS Ctrl + Left-Drag to start pan (default: false). */
  readonly allowCtrlPrimary?: boolean;
  readonly acceptWheel?: boolean;
  readonly acceptMomentum?: boolean;
  readonly acceptDelta?: boolean;
  readonly acceptSemantic?: boolean;
  readonly velocityStrategy?: VelocityStrategy;
  readonly canConsume?: (dx: number, dy: number) => { readonly consumedX: number; readonly consumedY: number };
  readonly onStart?: (payload: PanPayload) => void;
  readonly onChange?: (payload: PanPayload) => void;
  readonly onEnd?: (payload: PanPayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSync?: (payload: PanPayload, state: GestureEmitState) => void;
}

const ZERO_VEL: VelocityEstimate = { vx: 0, vy: 0, speed: 0 };
const TAN_BREAKOUT_ANGLE = Math.tan((55 * Math.PI) / 180);
const EPS = 1e-6;

/**
 * Multi-modal pan recognizer with anchor-rebased multi-finger translation, smoothstep slop catch-up,
 * sticky-rail axis lock/breakout, Tick-#1 wheel interception, logical axes, and boundary yield.
 */
export function pan(options: PanOptions = {}): Recognizer<PanPayload> {
  const { id, explicitId } = makeRecognizerId('pan', options.id);
  let cfg: PanOptions = { ...options };
  // Chromium Aura/Android uses an 80ms UP stop tolerance for mouse (button-release micro-pause) vs 40ms for touch
  const makeVel = (strategy?: VelocityStrategy) =>
    new VelocityEngine({ strategy: strategy ?? lsq2Restricted(), mouseLiftGapMs: 80 });
  let velocity = makeVel(cfg.velocityStrategy);

  let epochs: number[] = [];
  let anchorX = 0;
  let anchorY = 0;
  let baseX = 0;
  let baseY = 0;
  let rawX = 0;
  let rawY = 0;

  let phase: 'idle' | 'possible' | 'active' = 'idle';
  let lockedAxis: 'x' | 'y' | 'both' | null = null;
  let slopX = 0;
  let slopY = 0;
  let slopDist = 0;
  let catchUpMax = 0;
  let lockRawX = 0;
  let lockRawY = 0;
  let railAlong = 0;
  let lastDirX = 0;
  let lastDirY = 0;
  let railOffsetX = 0;
  let railOffsetY = 0;
  let prevTargetX = 0;
  let prevTargetY = 0;
  let totalX = 0;
  let totalY = 0;
  let activeModality: 'direct' | 'wheel' | 'delta' | null = null;
  let lastWheelTime = 0;
  let slopBypassed = false;
  let deviceKind: DeviceKind = 'touch';
  let streamTrusted = true;

  const updateCentroid = (contacts: readonly DirectContact[]) => {
    const center = centroidOf(contacts);
    if (contacts.length !== epochs.length || !contacts.every((c) => epochs.includes(c.epoch))) {
      epochs = contacts.map((c) => c.epoch);
      baseX = rawX;
      baseY = rawY;
      anchorX = center.x;
      anchorY = center.y;
    } else {
      rawX = baseX + (center.x - anchorX);
      rawY = baseY + (center.y - anchorY);
    }
    return center;
  };

  const reset = () => {
    velocity.reset();
    epochs = [];
    phase = 'idle';
    lockedAxis = null;
    activeModality = null;
    anchorX =
      anchorY =
      baseX =
      baseY =
      rawX =
      rawY =
      slopX =
      slopY =
      slopDist =
      catchUpMax =
      lockRawX =
      lockRawY =
      railAlong =
      lastDirX =
      lastDirY =
      railOffsetX =
      railOffsetY =
      prevTargetX =
      prevTargetY =
      totalX =
      totalY =
      lastWheelTime =
        0;
    slopBypassed = false;
    streamTrusted = true;
  };

  const resolveWheelAxis = (axis: PanAxis, dx: number, dy: number): 'x' | 'y' | 'both' =>
    axis === 'lock' ? (Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y') : axis;

  const projectAxis = (dx: number, dy: number, override?: 'x' | 'y' | 'both' | null): [number, number] => {
    const mode = override ?? lockedAxis ?? (cfg.axis === 'x' || cfg.axis === 'y' ? cfg.axis : 'both');
    return mode === 'x' ? [dx, 0] : mode === 'y' ? [0, dy] : [dx, dy];
  };

  const buildResult = (
    state: GestureEmitState,
    ctx: RecognizerContext,
    frame: InputFrame,
    x: number,
    y: number,
    deltaX: number,
    deltaY: number,
    vel: VelocityEstimate,
    pointers: number,
    modality: PanPayload['modality'],
    isTrusted: boolean,
    boundary?: 'min' | 'max',
  ): RecognizerResult<PanPayload> => {
    const physical = Boolean(cfg.physical);
    let [vx, vy] = projectAxis(vel.vx, vel.vy);
    // 1D anti-whiplash: 2D LSQ dot-product can stay positive via orthogonal drift while the locked axis reversed
    if (modality === 'direct' && ((lockedAxis === 'x' && vx * lastDirX < 0) || (lockedAxis === 'y' && vy * lastDirY < 0))) {
      vx = vy = 0;
    }
    const { writingMode, direction, reducedMotion } = ctx.metrics;
    return {
      state,
      payload: {
        x,
        y,
        deltaX,
        deltaY,
        totalX,
        totalY,
        vx,
        vy,
        speed: Math.hypot(vx, vy),
        lockedAxis,
        logical: physical
          ? { inlineHandle: deltaX, blockHandle: deltaY, inlineAdvance: -deltaX, blockAdvance: -deltaY, writingMode, direction }
          : ctx.projectLogical(deltaX, deltaY),
        physical,
        reducedMotion,
        pointers,
        modality,
        deviceKind: modality === 'direct' ? deviceKind : modality,
        modifiers: 'modifiers' in frame ? frame.modifiers : 0,
        ...(boundary !== undefined ? { boundary } : {}),
        timeStamp: frame.timeStamp,
        isTrusted,
      },
    };
  };

  const tryConsumeOrYield = (ctx: RecognizerContext, dx: number, dy: number): [number, number] | null => {
    if (!cfg.canConsume) return [dx, dy];
    const { consumedX, consumedY } = cfg.canConsume(dx, dy);
    const remX = dx - consumedX;
    const remY = dy - consumedY;
    if ((Math.abs(remX) > EPS || Math.abs(remY) > EPS) && Math.abs(consumedX) < EPS && Math.abs(consumedY) < EPS) {
      if (ctx.yieldBoundary(remX, remY)) return null;
    }
    return [consumedX, consumedY];
  };

  const cancelOrFail = (wasActive: boolean): RecognizerResult<PanPayload> => {
    reset();
    return { state: wasActive ? 'cancelled' : 'failed' };
  };

  const isAxisMismatch = (axis: PanAxis, dx: number, dy: number): boolean => {
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);
    return (axis === 'x' && absX < absY) || (axis === 'y' && absY < absX);
  };

  const holdState = (): RecognizerResult<PanPayload> => ({ state: phase === 'active' ? 'unchanged' : phase });

  const onSemantic = (frame: Extract<InputFrame, { kind: 'semantic' }>, ctx: RecognizerContext): RecognizerResult<PanPayload> => {
    if (frame.action !== 'nudge' || cfg.acceptSemantic === false) return holdState();
    const [dx, dy] = projectAxis(frame.deltaX, frame.deltaY);
    if (dx === 0 && dy === 0 && frame.boundary === undefined) return holdState();
    totalX += dx;
    totalY += dy;
    return buildResult('changed', ctx, frame, 0, 0, dx, dy, ZERO_VEL, 1, 'semantic', frame.isTrusted, frame.boundary);
  };

  const onIndirect = (
    frame: Extract<InputFrame, { kind: 'indirect' }>,
    ctx: RecognizerContext,
    axis: PanAxis,
  ): RecognizerResult<PanPayload> => {
    const isWheel = frame.modality === 'scroll' && cfg.acceptWheel !== false;
    const isDelta = frame.modality === 'delta' && cfg.acceptDelta !== false;
    if (!isWheel && !isDelta) return holdState();
    const mode = isWheel ? 'wheel' : 'delta';
    if (activeModality && activeModality !== mode) return { state: 'unchanged' };
    if (activeModality === null && phase === 'possible') return holdState();

    const isActive = activeModality === mode;
    const px = isWheel ? frame.x : 0;
    const py = isWheel ? frame.y : 0;
    const ptrs = isWheel ? 0 : 1;

    const isMomentumStop = isWheel && frame.isMomentum && !cfg.acceptMomentum;
    if (frame.phase === 'cancel' || frame.phase === 'end' || isMomentumStop) {
      if (!isActive) return { state: frame.phase === 'cancel' ? 'failed' : 'idle' };
      if (frame.phase === 'cancel') return cancelOrFail(true);
      const velAt = isWheel ? lastWheelTime : frame.timeStamp;
      const result = buildResult(
        'ended',
        ctx,
        frame,
        px,
        py,
        0,
        0,
        velocity.compute(velAt),
        ptrs,
        mode,
        streamTrusted && frame.isTrusted,
      );
      reset();
      return result;
    }

    const inDx = isWheel ? -frame.deltaX : frame.deltaX;
    const inDy = isWheel ? -frame.deltaY : frame.deltaY;

    if (!isActive) {
      if (!inDx && !inDy) return { state: 'idle' };
      if (isAxisMismatch(axis, inDx, inDy)) return { state: 'failed' };
      totalX = 0;
      totalY = 0;
      velocity.reset();
      lockedAxis = resolveWheelAxis(axis, inDx, inDy);
    }

    streamTrusted = streamTrusted && frame.isTrusted;
    const [axisDx, axisDy] = projectAxis(inDx, inDy);
    const consumed = isWheel ? tryConsumeOrYield(ctx, axisDx, axisDy) : ([axisDx, axisDy] as const);
    if (!consumed) {
      reset();
      return { state: 'cancelled', cancelReason: 'yielded' };
    }
    const [dx, dy] = consumed;
    totalX += dx;
    totalY += dy;
    if (isWheel) lastWheelTime = frame.timeStamp;
    velocity.addSample(frame.timeStamp, totalX, totalY);
    activeModality = mode;
    phase = 'active';
    return buildResult(isActive ? 'changed' : 'began', ctx, frame, px, py, dx, dy, velocity.compute(frame.timeStamp), ptrs, mode, streamTrusted);
  };

  const onDirect = (
    frame: Extract<InputFrame, { kind: 'direct' }>,
    ctx: RecognizerContext,
    axis: PanAxis,
  ): RecognizerResult<PanPayload> => {
    if (activeModality && activeModality !== 'direct') return { state: 'unchanged' };

    const minPtrs = Math.max(1, cfg.pointers ?? 1);
    const maxPtrs = cfg.maxPointers !== undefined ? Math.max(minPtrs, cfg.maxPointers) : Infinity;

    if (frame.phase === 'down') {
      if (isMouseBlocked(frame, cfg.buttons, cfg.allowCtrlPrimary)) {
        if (phase === 'active') return { state: 'unchanged' };
        reset();
        return { state: 'failed' };
      }
      if (phase === 'possible' && frame.active.length === frame.changed.length) reset();
      if (frame.active.length > maxPtrs) return cancelOrFail(phase === 'active');
      if (frame.active.length >= minPtrs) {
        streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
        updateCentroid(frame.active);
        deviceKind = frame.active[0]?.deviceKind ?? 'touch';
        if (phase === 'idle') {
          totalX = totalY = 0;
          phase = 'possible';
          velocity.addSample(frame.timeStamp, rawX, rawY);
        }
      }
      return holdState();
    }

    if (frame.phase === 'move' || frame.phase === 'chord') {
      if (phase === 'idle' || frame.active.length < minPtrs) return holdState();
      streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
      const prevRX = rawX;
      const prevRY = rawY;
      const center = updateCentroid(frame.active);
      const dRawX = rawX - prevRX;
      const dRawY = rawY - prevRY;
      if (Math.abs(dRawX) >= 0.5) lastDirX = dRawX;
      if (Math.abs(dRawY) >= 0.5) lastDirY = dRawY;
      feedVelocity(velocity, frame, rawX, rawY, baseX - anchorX, baseY - anchorY);

      const dist = Math.hypot(rawX, rawY);
      const isFirstActive = phase === 'possible';
      if (isFirstActive) {
        const slop = slopBypassed ? 0 : defaultSlop(deviceKind, ctx.metrics.visualScale, cfg.slopPx);
        if (dist === 0 || dist < slop) return { state: 'possible' };
        const angleDeg = cfg.lockAngleDeg ?? 30;
        const tanCone = angleDeg >= 90 ? Infinity : Math.tan((Math.max(1, angleDeg) * Math.PI) / 180);
        const absX = Math.abs(rawX);
        const absY = Math.abs(rawY);
        if ((axis === 'x' && absY > absX * tanCone) || (axis === 'y' && absX > absY * tanCone)) {
          return cancelOrFail(false);
        }
        if (axis === 'lock') {
          lockedAxis = absX >= absY ? 'x' : 'y';
          lockRawX = rawX;
          lockRawY = rawY;
          railAlong = 0;
        } else {
          lockedAxis = axis;
        }
        slopDist = slop;
        catchUpMax = dist;
        slopX = (rawX / dist) * slop;
        slopY = (rawY / dist) * slop;
        totalX = 0;
        totalY = 0;
        phase = 'active';
        activeModality = 'direct';
        const primary = frame.active[0];
        if (primary) ctx.requestCapture(primary.epoch);
      } else if (axis === 'lock' && lockedAxis !== 'both' && cfg.breakoutDistancePx !== undefined) {
        // Rolling sticky-rail breakout: bound accumulated primary-axis travel by current orthogonal excursion
        // so a deliberate 90-degree turn after a long 300px pan still breaks out cleanly, while gradual diagonal scrub stays locked.
        const isX = lockedAxis === 'x';
        const prevOrtho = Math.abs(isX ? prevRY - lockRawY : prevRX - lockRawX);
        railAlong = Math.min(railAlong, prevOrtho * 1.5) + Math.abs(isX ? dRawX : dRawY);
        const dLock = isX ? rawY - lockRawY : rawX - lockRawX;
        const orthogonal = Math.abs(dLock);
        if (orthogonal >= cfg.breakoutDistancePx && orthogonal > railAlong * TAN_BREAKOUT_ANGLE) {
          const offset = Math.sign(dLock) * cfg.breakoutDistancePx;
          if (isX) {
            railOffsetY = lockRawY + offset;
            slopY = 0;
          } else {
            railOffsetX = lockRawX + offset;
            slopX = 0;
          }
          lockedAxis = 'both';
        }
      }

      if (dist > catchUpMax) catchUpMax = dist;
      const catchUp = cfg.catchUpDistancePx ?? 32;
      const t = catchUp > 0 ? Math.min(1, Math.max(0, (catchUpMax - slopDist) / catchUp)) : 0;
      const blend = t * t * (3 - 2 * t);
      const [targetX, targetY] = projectAxis(
        rawX - railOffsetX - slopX * (1 - blend),
        rawY - railOffsetY - slopY * (1 - blend),
      );
      const stepX = targetX - prevTargetX;
      const stepY = targetY - prevTargetY;
      prevTargetX = targetX;
      prevTargetY = targetY;
      const consumed = tryConsumeOrYield(ctx, stepX, stepY);
      if (!consumed) {
        reset();
        return { state: 'cancelled', cancelReason: 'yielded' };
      }
      const [dx, dy] = consumed;
      totalX += dx;
      totalY += dy;
      return buildResult(
        isFirstActive ? 'began' : 'changed',
        ctx,
        frame,
        center.x,
        center.y,
        dx,
        dy,
        velocity.compute(frame.timeStamp, deviceKind === 'mouse'),
        frame.active.length,
        'direct',
        streamTrusted,
      );
    }

    if (frame.phase === 'up' || frame.phase === 'cancel') {
      if (frame.active.length >= minPtrs && phase !== 'idle') {
        updateCentroid(frame.active);
        return holdState();
      }
      if (frame.phase === 'cancel' || phase !== 'active') return cancelOrFail(phase === 'active');
      const isMouse = deviceKind === 'mouse';
      velocity.endSample(frame.timeStamp, isMouse);
      const endCenter = frame.changed.length > 0 ? centroidOf(frame.changed) : { x: anchorX, y: anchorY };
      const result = buildResult(
        'ended',
        ctx,
        frame,
        endCenter.x,
        endCenter.y,
        0,
        0,
        velocity.compute(frame.timeStamp, isMouse),
        frame.active.length,
        'direct',
        streamTrusted && isDirectFrameTrusted(frame),
      );
      reset();
      return result;
    }

    return holdState();
  };

  return {
    id,
    explicitId,
    kind: 'pan',
    get policy(): SurfacePolicyRequirements {
      const axis = cfg.axis ?? 'both';
      return {
        claimPanX: axis !== 'y',
        claimPanY: axis !== 'x',
        preservePinchZoom: Boolean(cfg.preservePinchZoom),
        suppressSelection: 'while-active',
        suppressNativeDrag: 'surface',
        suppressMiddleClickAutoscroll: Boolean(cfg.buttons?.includes(1)),
        requireTick1Wheel: cfg.acceptWheel ?? true,
        minContacts: cfg.pointers ?? 1,
      };
    },
    get handlers() {
      return cfg;
    },
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      const nextCfg: PanOptions = { ...(next as PanOptions) };
      if (nextCfg.velocityStrategy !== cfg.velocityStrategy) velocity = makeVel(nextCfg.velocityStrategy);
      cfg = nextCfg;
    },
    shouldInterceptWheel(frame: IndirectScrollFrame | IndirectPinchFrame): 'intercept' | 'passthrough' {
      const axis = cfg.axis ?? 'both';
      if (cfg.acceptWheel === false || frame.modality !== 'scroll') return 'passthrough';
      if (frame.isMomentum && !cfg.acceptMomentum) return 'passthrough';
      if (activeModality === 'wheel') return 'intercept';
      if ((!frame.deltaX && !frame.deltaY) || isAxisMismatch(axis, frame.deltaX, frame.deltaY)) {
        return 'passthrough';
      }
      if (cfg.canConsume) {
        const inDx = -frame.deltaX;
        const inDy = -frame.deltaY;
        const [dx, dy] = projectAxis(inDx, inDy, resolveWheelAxis(axis, inDx, inDy));
        const { consumedX, consumedY } = cfg.canConsume(dx, dy);
        if (Math.abs(consumedX) < EPS && Math.abs(consumedY) < EPS) return 'passthrough';
      }
      return 'intercept';
    },
    onActivate(seed: ActivationSeed) {
      reset();
      const count = seed.activeContacts.length;
      const minPtrs = Math.max(1, cfg.pointers ?? 1);
      const maxPtrs = cfg.maxPointers !== undefined ? Math.max(minPtrs, cfg.maxPointers) : Infinity;
      if (count >= minPtrs && count <= maxPtrs) {
        updateCentroid(seed.activeContacts);
        phase = 'possible';
        slopBypassed = true;
        deviceKind = seed.activeContacts[0]?.deviceKind ?? 'touch';
        streamTrusted = seed.activeContacts.every((c) => c.isTrusted);
        velocity.addSample(seed.timeStamp, rawX, rawY);
      }
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<PanPayload> {
      const axis = cfg.axis ?? 'both';
      if (frame.kind === 'semantic') return onSemantic(frame, ctx);
      if (frame.kind === 'indirect') return onIndirect(frame, ctx, axis);
      if (frame.kind === 'direct') return onDirect(frame, ctx, axis);
      return holdState();
    },
    onCancel: reset,
    reset,
  };
}
