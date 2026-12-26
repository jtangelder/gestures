import type {
  ActivationSeed,
  CancelReason,
  DeviceKind,
  DirectContact,
  DirectContactFrame,
  GestureEmitState,
  IndirectPinchFrame,
  IndirectScrollFrame,
  InputFrame,
  ModifierMask,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  SurfacePolicyRequirements,
  TextDirection,
  VelocityEstimate,
} from '@gestures/core';
import {
  centroidOf,
  createVelocityEngine,
  defaultSlop,
  feedVelocity,
  isDirectFrameTrusted,
  isMouseBlocked,
  makeRecognizerId,
  normalizeOptions,
  surfaceCenter,
} from './shared.js';

export type PanAxis = 'x' | 'y' | 'both' | 'lock';

export interface PanPayload {
  readonly x: number;
  readonly y: number;
  /** Initial anchor X coordinate where the gesture started (or current `x` for wheel/semantic). */
  readonly startX: number;
  /** Initial anchor Y coordinate where the gesture started (or current `y` for wheel/semantic). */
  readonly startY: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly totalX: number;
  readonly totalY: number;
  readonly vx: number;
  readonly vy: number;
  readonly speed: number;
  readonly lockedAxis: 'x' | 'y' | 'both' | null;
  readonly direction: TextDirection;
  readonly reducedMotion: boolean;
  readonly pointers: number;
  readonly modality: 'direct' | 'wheel' | 'semantic';
  readonly deviceKind: DeviceKind | 'wheel' | 'semantic';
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
  readonly preservePinchZoom?: boolean;
  readonly pointers?: number;
  readonly maxPointers?: number;
  /** Allowed mouse button indices (default: [0] primary button only). */
  readonly buttons?: readonly number[];
  /** Allow macOS Ctrl + Left-Drag to start pan (default: false). */
  readonly allowCtrlPrimary?: boolean;
  /** Intercept wheel scroll streams on tick 1 (default: true). */
  readonly acceptWheel?: boolean;
  /** Continue emitting wheel scroll frames during trackpad momentum inertia (default: false). */
  readonly acceptMomentum?: boolean;
  readonly acceptSemantic?: boolean;
  /** Reports how much of `(dx, dy)` this surface consumed; zero consumption may yield to an ancestor. */
  readonly canConsume?: (dx: number, dy: number) => { readonly consumedX: number; readonly consumedY: number };
  readonly onStart?: (payload: PanPayload) => void;
  readonly onChange?: (payload: PanPayload) => void;
  readonly onEnd?: (payload: PanPayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSync?: (payload: PanPayload, state: GestureEmitState) => void;
}

const ZERO_VEL: VelocityEstimate = { vx: 0, vy: 0, speed: 0 };
const LOCK_CONE_TAN = Math.tan((30 * Math.PI) / 180);
const CATCH_UP_DISTANCE_PX = 32;
const DIR_REVERSAL_PX = 4;
const EPS = 1e-6;

/**
 * Multi-modal pan recognizer with anchor-rebased multi-finger translation, smoothstep slop catch-up,
 * axis locking, Tick-#1 wheel interception, and boundary yield.
 */
export function pan(optionsOrOnChange?: PanOptions | ((payload: PanPayload) => void)): Recognizer<PanPayload> {
  let cfg: PanOptions = normalizeOptions<PanOptions, PanPayload>(optionsOrOnChange, 'onChange');
  const { id, explicitId } = makeRecognizerId('pan', cfg.id);
  // Chromium Aura/Android uses an 80ms UP stop tolerance for mouse (button-release micro-pause) vs 40ms for touch
  const velocity = createVelocityEngine();

  let epochs: number[] = [];
  const ignoredEpochs = new Set<number>();
  let anchorX = 0;
  let anchorY = 0;
  let startX = 0;
  let startY = 0;
  let lastCenterX = 0;
  let lastCenterY = 0;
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
  let lastDirX = 0;
  let lastDirY = 0;
  let counterX = 0;
  let counterY = 0;
  let prevTargetX = 0;
  let prevTargetY = 0;
  let totalX = 0;
  let totalY = 0;
  let activeModality: 'direct' | 'wheel' | null = null;
  let lastWheelTime = 0;
  let slopBypassed = false;
  let deviceKind: DeviceKind = 'touch';
  let streamTrusted = true;

  const filterIgnored = (contacts: readonly DirectContact[]): readonly DirectContact[] =>
    ignoredEpochs.size === 0 ? contacts : contacts.filter((c) => !ignoredEpochs.has(c.epoch));

  const updateCentroid = (contacts: readonly DirectContact[]) => {
    const center = centroidOf(contacts);
    lastCenterX = center.x;
    lastCenterY = center.y;
    let sameEpochs = contacts.length === epochs.length;
    if (sameEpochs) {
      for (let i = 0; i < contacts.length; i++) {
        if (!epochs.includes((contacts[i] as DirectContact).epoch)) {
          sameEpochs = false;
          break;
        }
      }
    }
    if (!sameEpochs) {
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
    ignoredEpochs.clear();
    lastCenterX = lastCenterY = startX = startY = 0;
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
      lastDirX =
      lastDirY =
      counterX =
      counterY =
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

  let projX = 0;
  let projY = 0;
  let consX = 0;
  let consY = 0;

  const projectAxis = (dx: number, dy: number, override?: 'x' | 'y' | 'both' | null): void => {
    const mode = override ?? lockedAxis ?? (cfg.axis === 'x' || cfg.axis === 'y' ? cfg.axis : 'both');
    projX = mode === 'y' ? 0 : dx;
    projY = mode === 'x' ? 0 : dy;
  };

  const buildResult = (p: {
    readonly state: GestureEmitState;
    readonly ctx: RecognizerContext;
    readonly frame: InputFrame;
    readonly x: number;
    readonly y: number;
    readonly deltaX: number;
    readonly deltaY: number;
    readonly vel: VelocityEstimate;
    readonly pointers: number;
    readonly modality: PanPayload['modality'];
    readonly isTrusted: boolean;
    readonly boundary?: 'min' | 'max' | undefined;
  }): RecognizerResult<PanPayload> => {
    projectAxis(p.vel.vx, p.vel.vy);
    let vx = projX;
    let vy = projY;
    // 1D anti-whiplash: 2D LSQ dot-product can stay positive via orthogonal drift while the locked axis reversed
    if (p.modality === 'direct' && ((lockedAxis === 'x' && vx * lastDirX < 0) || (lockedAxis === 'y' && vy * lastDirY < 0))) {
      vx = vy = 0;
    }
    const { direction, reducedMotion } = p.ctx.metrics;
    return {
      state: p.state,
      payload: {
        x: p.x,
        y: p.y,
        startX: p.modality === 'direct' ? startX : p.x,
        startY: p.modality === 'direct' ? startY : p.y,
        deltaX: p.deltaX,
        deltaY: p.deltaY,
        totalX,
        totalY,
        vx,
        vy,
        speed: Math.hypot(vx, vy),
        lockedAxis,
        direction,
        reducedMotion,
        pointers: p.pointers,
        modality: p.modality,
        deviceKind: p.modality === 'direct' ? deviceKind : p.modality,
        modifiers: 'modifiers' in p.frame ? p.frame.modifiers : 0,
        ...(p.boundary !== undefined ? { boundary: p.boundary } : {}),
        timeStamp: p.frame.timeStamp,
        isTrusted: p.isTrusted,
      },
    };
  };

  const tryConsumeOrYield = (ctx: RecognizerContext, dx: number, dy: number): boolean => {
    if (!cfg.canConsume) {
      consX = dx;
      consY = dy;
      return true;
    }
    const { consumedX, consumedY } = cfg.canConsume(dx, dy);
    const remX = dx - consumedX;
    const remY = dy - consumedY;
    if ((Math.abs(remX) > EPS || Math.abs(remY) > EPS) && Math.abs(consumedX) < EPS && Math.abs(consumedY) < EPS) {
      if (ctx.yieldBoundary(remX, remY)) return false;
    }
    consX = consumedX;
    consY = consumedY;
    return true;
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
    projectAxis(frame.deltaX, frame.deltaY);
    const dx = projX;
    const dy = projY;
    if (dx === 0 && dy === 0 && frame.boundary === undefined) return holdState();
    totalX += dx;
    totalY += dy;
    const center = surfaceCenter(ctx.metrics);
    return buildResult({
      state: 'changed',
      ctx,
      frame,
      x: center.x,
      y: center.y,
      deltaX: dx,
      deltaY: dy,
      vel: ZERO_VEL,
      pointers: 0,
      modality: 'semantic',
      isTrusted: frame.isTrusted,
      boundary: frame.boundary,
    });
  };

  const onIndirect = (
    frame: Extract<InputFrame, { kind: 'indirect' }>,
    ctx: RecognizerContext,
    axis: PanAxis,
  ): RecognizerResult<PanPayload> => {
    const isClosing = frame.phase === 'cancel' || frame.phase === 'end';
    const isWheel = frame.modality === 'scroll' && (cfg.acceptWheel !== false || (isClosing && activeModality === 'wheel'));
    if (!isWheel) return holdState();
    if (activeModality && activeModality !== 'wheel') return { state: 'unchanged' };
    if (activeModality === null && phase === 'possible') return holdState();

    const isActive = activeModality === 'wheel';
    const isMomentumStop = frame.isMomentum && !cfg.acceptMomentum;
    if (isClosing || isMomentumStop) {
      if (!isActive) return { state: frame.phase === 'cancel' ? 'failed' : 'idle' };
      if (frame.phase === 'cancel') return cancelOrFail(true);
      const result = buildResult({
        state: 'ended',
        ctx,
        frame,
        x: frame.x,
        y: frame.y,
        deltaX: 0,
        deltaY: 0,
        vel: velocity.compute(lastWheelTime),
        pointers: 0,
        modality: 'wheel',
        isTrusted: streamTrusted && frame.isTrusted,
        boundary: undefined,
      });
      reset();
      return result;
    }

    const inDx = -frame.deltaX;
    const inDy = -frame.deltaY;

    if (!isActive) {
      if (!inDx && !inDy) return { state: 'idle' };
      if (isAxisMismatch(axis, inDx, inDy)) return { state: 'failed' };
      totalX = 0;
      totalY = 0;
      velocity.reset();
      lockedAxis = resolveWheelAxis(axis, inDx, inDy);
    }

    streamTrusted = streamTrusted && frame.isTrusted;
    projectAxis(inDx, inDy);
    if (!tryConsumeOrYield(ctx, projX, projY)) {
      reset();
      return { state: 'cancelled', cancelReason: 'yielded' };
    }
    if (!isActive && cfg.canConsume && Math.abs(consX) < EPS && Math.abs(consY) < EPS) {
      reset();
      return { state: 'failed' };
    }
    const dx = consX;
    const dy = consY;
    totalX += dx;
    totalY += dy;
    lastWheelTime = frame.timeStamp;
    velocity.addSample(frame.timeStamp, totalX, totalY);
    activeModality = 'wheel';
    phase = 'active';
    return buildResult({
      state: isActive ? 'changed' : 'began',
      ctx,
      frame,
      x: frame.x,
      y: frame.y,
      deltaX: dx,
      deltaY: dy,
      vel: velocity.compute(frame.timeStamp),
      pointers: 0,
      modality: 'wheel',
      isTrusted: streamTrusted,
      boundary: undefined,
    });
  };

  const activateDirectPan = (
    ctx: RecognizerContext,
    axis: PanAxis,
    dist: number,
  ): 'activated' | 'possible' | 'failed' => {
    const slop = slopBypassed ? 0 : defaultSlop(deviceKind, ctx.metrics.visualScale, cfg.slopPx);
    // Keep a tiny directional threshold after hold handoff so sub-pixel jitter does not wrong-lock or fail axis-constrained pan
    const lockGate =
      slopBypassed && axis !== 'both' && cfg.slopPx !== 0
        ? Math.min(defaultSlop(deviceKind, ctx.metrics.visualScale, cfg.slopPx), 4)
        : slop;
    if (dist === 0 || dist < lockGate) return 'possible';
    const absX = Math.abs(rawX);
    const absY = Math.abs(rawY);
    if ((axis === 'x' && absY > absX * LOCK_CONE_TAN) || (axis === 'y' && absX > absY * LOCK_CONE_TAN)) {
      return 'failed';
    }
    lockedAxis = axis === 'lock' ? (absX >= absY ? 'x' : 'y') : axis;
    slopDist = slop;
    catchUpMax = dist;
    slopX = (rawX / dist) * slop;
    slopY = (rawY / dist) * slop;
    totalX = 0;
    totalY = 0;
    phase = 'active';
    activeModality = 'direct';
    return 'activated';
  };

  const onDirectDown = (frame: DirectContactFrame, minPtrs: number, maxPtrs: number): RecognizerResult<PanPayload> => {
    if (isMouseBlocked(frame, cfg.buttons, cfg.allowCtrlPrimary)) {
      for (const c of frame.changed) ignoredEpochs.add(c.epoch);
      if (phase === 'active') return { state: 'unchanged' };
      const kept = filterIgnored(frame.active);
      if (kept.length > 0) return holdState();
      reset();
      return { state: 'failed' };
    }
    const active = filterIgnored(frame.active);
    if (active.length === frame.changed.length) {
      if (phase === 'active') return cancelOrFail(true);
      if (phase === 'possible') reset();
    }
    if (active.length > maxPtrs) return cancelOrFail(phase === 'active');
    if (active.length >= minPtrs) {
      streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
      const center = updateCentroid(active);
      deviceKind = active[0]?.deviceKind ?? 'touch';
      if (phase === 'idle') {
        startX = center.x;
        startY = center.y;
        totalX = totalY = 0;
        phase = 'possible';
        velocity.addSample(frame.timeStamp, rawX, rawY);
      }
    }
    return holdState();
  };

  const onDirectMove = (
    frame: DirectContactFrame,
    ctx: RecognizerContext,
    axis: PanAxis,
    minPtrs: number,
    maxPtrs: number,
  ): RecognizerResult<PanPayload> => {
    if (ignoredEpochs.size > 0 && frame.changed.length > 0 && frame.changed.every((c) => ignoredEpochs.has(c.epoch))) {
      return holdState();
    }
    const active = filterIgnored(frame.active);
    if (active.length < minPtrs || active.length > maxPtrs) return holdState();
    if (phase === 'idle') {
      if (minPtrs < 2) return holdState();
      streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
      const center = updateCentroid(active);
      startX = center.x;
      startY = center.y;
      deviceKind = active[0]?.deviceKind ?? 'touch';
      totalX = totalY = 0;
      phase = 'possible';
      velocity.addSample(frame.timeStamp, rawX, rawY);
      return { state: 'possible' };
    }
    streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
    const prevRX = rawX;
    const prevRY = rawY;
    const center = updateCentroid(active);
    const dRawX = rawX - prevRX;
    const dRawY = rawY - prevRY;
    if (dRawX !== 0) {
      if (lastDirX === 0) {
        if (Math.abs(dRawX) >= 0.5) lastDirX = Math.sign(dRawX);
      } else if (dRawX * lastDirX > 0) {
        counterX = 0;
      } else if ((counterX += Math.abs(dRawX)) >= DIR_REVERSAL_PX) {
        lastDirX = Math.sign(dRawX);
        counterX = 0;
      }
    }
    if (dRawY !== 0) {
      if (lastDirY === 0) {
        if (Math.abs(dRawY) >= 0.5) lastDirY = Math.sign(dRawY);
      } else if (dRawY * lastDirY > 0) {
        counterY = 0;
      } else if ((counterY += Math.abs(dRawY)) >= DIR_REVERSAL_PX) {
        lastDirY = Math.sign(dRawY);
        counterY = 0;
      }
    }
    feedVelocity(velocity, frame, rawX, rawY, baseX - anchorX, baseY - anchorY);

    const dist = Math.hypot(rawX, rawY);
    const isFirstActive = phase === 'possible';
    if (isFirstActive) {
      const outcome = activateDirectPan(ctx, axis, dist);
      if (outcome === 'possible') return { state: 'possible' };
      if (outcome === 'failed') return cancelOrFail(false);
    }

    if (dist > catchUpMax) catchUpMax = dist;
    const t = Math.min(1, Math.max(0, (catchUpMax - slopDist) / CATCH_UP_DISTANCE_PX));
    const blend = t * t * (3 - 2 * t);
    projectAxis(
      rawX - slopX * (1 - blend),
      rawY - slopY * (1 - blend),
    );
    const targetX = projX;
    const targetY = projY;
    const stepX = targetX - prevTargetX;
    const stepY = targetY - prevTargetY;
    const prevTX = prevTargetX;
    const prevTY = prevTargetY;
    prevTargetX = targetX;
    prevTargetY = targetY;
    let probeX = stepX;
    let probeY = stepY;
    if (isFirstActive && cfg.canConsume && stepX === 0 && stepY === 0) {
      projectAxis(rawX, rawY);
      probeX = projX;
      probeY = projY;
    }
    if (!tryConsumeOrYield(ctx, probeX, probeY)) {
      reset();
      return { state: 'cancelled', cancelReason: 'yielded' };
    }
    if (isFirstActive && cfg.canConsume && Math.abs(consX) < EPS && Math.abs(consY) < EPS) {
      phase = 'possible';
      activeModality = null;
      lockedAxis = null;
      prevTargetX = prevTX;
      prevTargetY = prevTY;
      return { state: 'possible' };
    }
    if (isFirstActive) {
      for (const c of active) ctx.requestCapture(c.epoch);
    }
    const dx = stepX === 0 && stepY === 0 ? 0 : consX;
    const dy = stepX === 0 && stepY === 0 ? 0 : consY;
    totalX += dx;
    totalY += dy;
    return buildResult({
      state: isFirstActive ? 'began' : 'changed',
      ctx,
      frame,
      x: center.x,
      y: center.y,
      deltaX: dx,
      deltaY: dy,
      vel: velocity.compute(frame.timeStamp, deviceKind === 'mouse'),
      pointers: active.length,
      modality: 'direct',
      isTrusted: streamTrusted,
      boundary: undefined,
    });
  };

  const onDirectUpOrCancel = (
    frame: DirectContactFrame,
    ctx: RecognizerContext,
    minPtrs: number,
  ): RecognizerResult<PanPayload> => {
    if (ignoredEpochs.size > 0) {
      let droppedCount = 0;
      for (const c of frame.changed) {
        if (ignoredEpochs.delete(c.epoch)) droppedCount++;
      }
      if (droppedCount > 0 && droppedCount === frame.changed.length) {
        const activeAfter = filterIgnored(frame.active);
        if (activeAfter.length >= minPtrs) return holdState();
      }
    }
    const active = filterIgnored(frame.active);
    if (phase === 'idle') return { state: 'idle' };
    if (active.length >= minPtrs) {
      streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
      updateCentroid(active);
      return holdState();
    }
    if (frame.phase === 'cancel' || phase !== 'active') return cancelOrFail(phase === 'active');
    const isMouse = deviceKind === 'mouse';
    velocity.endSample(frame.timeStamp, isMouse);
    const endCenter =
      active.length === 0 && frame.changed.length > 0 ? centroidOf(frame.changed) : { x: lastCenterX, y: lastCenterY };
    const result = buildResult({
      state: 'ended',
      ctx,
      frame,
      x: endCenter.x,
      y: endCenter.y,
      deltaX: 0,
      deltaY: 0,
      vel: velocity.compute(frame.timeStamp, isMouse),
      pointers: active.length,
      modality: 'direct',
      isTrusted: streamTrusted && isDirectFrameTrusted(frame),
      boundary: undefined,
    });
    reset();
    return result;
  };

  const onDirect = (frame: DirectContactFrame, ctx: RecognizerContext, axis: PanAxis): RecognizerResult<PanPayload> => {
    if (activeModality && activeModality !== 'direct') return { state: 'unchanged' };
    const minPtrs = Math.max(1, cfg.pointers ?? 1);
    const maxPtrs = cfg.maxPointers !== undefined ? Math.max(minPtrs, cfg.maxPointers) : Infinity;

    if (frame.phase === 'down') return onDirectDown(frame, minPtrs, maxPtrs);
    if (frame.phase === 'move' || frame.phase === 'chord') return onDirectMove(frame, ctx, axis, minPtrs, maxPtrs);
    if (frame.phase === 'up' || frame.phase === 'cancel') return onDirectUpOrCancel(frame, ctx, minPtrs);
    return holdState();
  };

  return {
    id,
    explicitId,
    kind: 'pan',
    get policy(): SurfacePolicyRequirements {
      const axis = cfg.axis ?? 'both';
      const ptrs = cfg.pointers ?? 1;
      return {
        claimPanX: axis !== 'y',
        claimPanY: axis !== 'x',
        claimPinchZoom: ptrs > 1,
        preservePinchZoom: Boolean(cfg.preservePinchZoom),
        suppressSelection: 'while-active',
        suppressNativeDrag: 'surface',
        suppressMiddleClickAutoscroll: Boolean(cfg.buttons?.includes(1)),
        requireTick1Wheel: cfg.acceptWheel ?? true,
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
      cfg = { ...(next as PanOptions) };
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
        projectAxis(inDx, inDy, resolveWheelAxis(axis, inDx, inDy));
        const { consumedX, consumedY } = cfg.canConsume(projX, projY);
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
        const center = updateCentroid(seed.activeContacts);
        startX = center.x;
        startY = center.y;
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
