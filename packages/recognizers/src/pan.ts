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
  createMultiLiftVelocity,
  createVelocityEngine,
  defaultSlop,
  feedVelocity,
  filterIgnoredContacts,
  isDirectFrameTrusted,
  isIgnoredOnlyMove,
  isMouseBlocked,
  isMouseContactAllowed,
  makeRecognizerId,
  normalizeOptions,
  shouldIgnoreUpOrCancel,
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
  const multiLift = createMultiLiftVelocity();
  const ignoredEpochs = new Set<number>();

  const panState: {
    phase: 'idle' | 'possible' | 'active';
    lockedAxis: 'x' | 'y' | 'both' | null;
    activeModality: 'direct' | 'wheel' | null;
    slopBypassed: boolean;
    deviceKind: DeviceKind;
    streamTrusted: boolean;
    totalX: number;
    totalY: number;
    lastWheelTime: number;
  } = {
    phase: 'idle',
    lockedAxis: null,
    activeModality: null,
    slopBypassed: false,
    deviceKind: 'touch',
    streamTrusted: true,
    totalX: 0,
    totalY: 0,
    lastWheelTime: 0,
  };

  const centroid: {
    epochs: number[];
    anchorX: number;
    anchorY: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    baseX: number;
    baseY: number;
    rawX: number;
    rawY: number;
  } = {
    epochs: [],
    anchorX: 0,
    anchorY: 0,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    baseX: 0,
    baseY: 0,
    rawX: 0,
    rawY: 0,
  };

  const slop = { x: 0, y: 0, dist: 0, catchUpMax: 0, prevTargetX: 0, prevTargetY: 0 };
  const axisDir = { x: 0, y: 0, counterX: 0, counterY: 0 };
  const projected = { x: 0, y: 0 };
  const consumed = { x: 0, y: 0 };

  const updateAxisDirection = (axis: 'x' | 'y', delta: number): void => {
    if (delta === 0) return;
    const counterKey = axis === 'x' ? 'counterX' : 'counterY';
    const dir = axisDir[axis];
    if (dir === 0) {
      if (Math.abs(delta) >= 0.5) axisDir[axis] = Math.sign(delta);
    } else if (delta * dir > 0) {
      axisDir[counterKey] = 0;
    } else if ((axisDir[counterKey] += Math.abs(delta)) >= DIR_REVERSAL_PX) {
      axisDir[axis] = Math.sign(delta);
      axisDir[counterKey] = 0;
    }
  };

  const updateCentroid = (contacts: readonly DirectContact[]) => {
    const center = centroidOf(contacts);
    centroid.lastX = center.x;
    centroid.lastY = center.y;
    let sameEpochs = contacts.length === centroid.epochs.length;
    if (sameEpochs) {
      for (let i = 0; i < contacts.length; i++) {
        if (!centroid.epochs.includes((contacts[i] as DirectContact).epoch)) {
          sameEpochs = false;
          break;
        }
      }
    }
    if (!sameEpochs) {
      centroid.epochs = contacts.map((c) => c.epoch);
      centroid.baseX = centroid.rawX;
      centroid.baseY = centroid.rawY;
      centroid.anchorX = center.x;
      centroid.anchorY = center.y;
    } else {
      centroid.rawX = centroid.baseX + (center.x - centroid.anchorX);
      centroid.rawY = centroid.baseY + (center.y - centroid.anchorY);
    }
    return center;
  };

  const reset = () => {
    velocity.reset();
    multiLift.clear();
    ignoredEpochs.clear();
    centroid.epochs = [];
    centroid.anchorX =
      centroid.anchorY =
      centroid.startX =
      centroid.startY =
      centroid.lastX =
      centroid.lastY =
      centroid.baseX =
      centroid.baseY =
      centroid.rawX =
      centroid.rawY =
        0;
    panState.phase = 'idle';
    panState.lockedAxis = null;
    panState.activeModality = null;
    panState.slopBypassed = false;
    panState.streamTrusted = true;
    panState.totalX = panState.totalY = panState.lastWheelTime = 0;
    slop.x = slop.y = slop.dist = slop.catchUpMax = slop.prevTargetX = slop.prevTargetY = 0;
    axisDir.x = axisDir.y = axisDir.counterX = axisDir.counterY = 0;
  };

  const resolveWheelAxis = (axis: PanAxis, dx: number, dy: number): 'x' | 'y' | 'both' =>
    axis === 'lock' ? (Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y') : axis;

  const projectAxis = (dx: number, dy: number, override?: 'x' | 'y' | 'both' | null): void => {
    const mode = override ?? panState.lockedAxis ?? (cfg.axis === 'x' || cfg.axis === 'y' ? cfg.axis : 'both');
    projected.x = mode === 'y' ? 0 : dx;
    projected.y = mode === 'x' ? 0 : dy;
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
    let vx = projected.x;
    let vy = projected.y;
    // 1D anti-whiplash: 2D LSQ dot-product can stay positive via orthogonal drift while the locked axis reversed
    if (
      p.modality === 'direct' &&
      ((panState.lockedAxis === 'x' && vx * axisDir.x < 0) || (panState.lockedAxis === 'y' && vy * axisDir.y < 0))
    ) {
      vx = vy = 0;
    }
    const { direction, reducedMotion } = p.ctx.metrics;
    return {
      state: p.state,
      payload: {
        x: p.x,
        y: p.y,
        startX: p.modality === 'direct' ? centroid.startX : p.x,
        startY: p.modality === 'direct' ? centroid.startY : p.y,
        deltaX: p.deltaX,
        deltaY: p.deltaY,
        totalX: panState.totalX,
        totalY: panState.totalY,
        vx,
        vy,
        speed: Math.hypot(vx, vy),
        lockedAxis: panState.lockedAxis,
        direction,
        reducedMotion,
        pointers: p.pointers,
        modality: p.modality,
        deviceKind: p.modality === 'direct' ? panState.deviceKind : p.modality,
        modifiers: 'modifiers' in p.frame ? p.frame.modifiers : 0,
        ...(p.boundary !== undefined ? { boundary: p.boundary } : {}),
        timeStamp: p.frame.timeStamp,
        isTrusted: p.isTrusted,
      },
    };
  };

  const tryConsumeOrYield = (ctx: RecognizerContext, dx: number, dy: number): boolean => {
    if (!cfg.canConsume) {
      consumed.x = dx;
      consumed.y = dy;
      return true;
    }
    const { consumedX, consumedY } = cfg.canConsume(dx, dy);
    const remX = dx - consumedX;
    const remY = dy - consumedY;
    if ((Math.abs(remX) > EPS || Math.abs(remY) > EPS) && Math.abs(consumedX) < EPS && Math.abs(consumedY) < EPS) {
      if (ctx.yieldBoundary(remX, remY)) return false;
    }
    consumed.x = consumedX;
    consumed.y = consumedY;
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

  const holdState = (): RecognizerResult<PanPayload> => ({
    state: panState.phase === 'active' ? 'unchanged' : panState.phase,
  });

  const onSemantic = (frame: Extract<InputFrame, { kind: 'semantic' }>, ctx: RecognizerContext): RecognizerResult<PanPayload> => {
    if (frame.action !== 'nudge' || cfg.acceptSemantic === false) return { state: 'unchanged' };
    projectAxis(frame.deltaX, frame.deltaY);
    let dx = projected.x;
    let dy = projected.y;
    if (cfg.canConsume && (dx !== 0 || dy !== 0)) {
      const res = cfg.canConsume(dx, dy);
      dx = res.consumedX;
      dy = res.consumedY;
      if (Math.abs(dx) < EPS && Math.abs(dy) < EPS && frame.boundary === undefined) return { state: 'unchanged' };
    } else if (dx === 0 && dy === 0 && frame.boundary === undefined) {
      return { state: 'unchanged' };
    }
    panState.totalX += dx;
    panState.totalY += dy;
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
    const isWheel =
      frame.modality === 'scroll' && (cfg.acceptWheel !== false || (isClosing && panState.activeModality === 'wheel'));
    if (!isWheel) return { state: 'unchanged' };
    if (panState.activeModality && panState.activeModality !== 'wheel') return { state: 'unchanged' };
    if (panState.activeModality === null && panState.phase === 'possible') return { state: 'unchanged' };

    const isActive = panState.activeModality === 'wheel';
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
        vel: velocity.compute(panState.lastWheelTime),
        pointers: 0,
        modality: 'wheel',
        isTrusted: panState.streamTrusted && frame.isTrusted,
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
      panState.totalX = 0;
      panState.totalY = 0;
      velocity.reset();
      panState.lockedAxis = resolveWheelAxis(axis, inDx, inDy);
    }

    panState.streamTrusted = panState.streamTrusted && frame.isTrusted;
    projectAxis(inDx, inDy);
    if (!tryConsumeOrYield(ctx, projected.x, projected.y)) {
      reset();
      return { state: 'cancelled', cancelReason: 'yielded' };
    }
    if (!isActive && cfg.canConsume && Math.abs(consumed.x) < EPS && Math.abs(consumed.y) < EPS) {
      reset();
      return { state: 'failed' };
    }
    const dx = consumed.x;
    const dy = consumed.y;
    panState.totalX += dx;
    panState.totalY += dy;
    panState.lastWheelTime = frame.timeStamp;
    velocity.addSample(frame.timeStamp, panState.totalX, panState.totalY);
    panState.activeModality = 'wheel';
    panState.phase = 'active';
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
      isTrusted: panState.streamTrusted,
      boundary: undefined,
    });
  };

  const slopProgress = (dist: number): number =>
    panState.lockedAxis === 'x'
      ? slop.x !== 0
        ? centroid.rawX * Math.sign(slop.x)
        : 0
      : panState.lockedAxis === 'y'
        ? slop.y !== 0
          ? centroid.rawY * Math.sign(slop.y)
          : 0
        : slop.dist > 0
          ? (centroid.rawX * slop.x + centroid.rawY * slop.y) / slop.dist
          : dist;

  const activateDirectPan = (
    ctx: RecognizerContext,
    axis: PanAxis,
    dist: number,
  ): 'activated' | 'possible' | 'failed' => {
    const baseSlop = defaultSlop(panState.deviceKind, ctx.metrics.visualScale, cfg.slopPx);
    const activeSlop = panState.slopBypassed ? 0 : baseSlop;
    // Keep a tiny directional threshold after hold handoff so sub-pixel jitter does not wrong-lock or fail axis-constrained pan
    const lockGate =
      panState.slopBypassed && axis !== 'both' && cfg.slopPx !== 0 ? Math.min(baseSlop, 4) : activeSlop;
    if (dist === 0 || dist < lockGate) return 'possible';
    const absX = Math.abs(centroid.rawX);
    const absY = Math.abs(centroid.rawY);
    if ((axis === 'x' && absY > absX * LOCK_CONE_TAN) || (axis === 'y' && absX > absY * LOCK_CONE_TAN)) {
      return 'failed';
    }
    panState.lockedAxis = axis === 'lock' ? (absX >= absY ? 'x' : 'y') : axis;
    slop.x = (centroid.rawX / dist) * activeSlop;
    slop.y = (centroid.rawY / dist) * activeSlop;
    slop.dist =
      panState.lockedAxis === 'x' ? Math.abs(slop.x) : panState.lockedAxis === 'y' ? Math.abs(slop.y) : activeSlop;
    slop.catchUpMax = slopProgress(dist);
    panState.totalX = 0;
    panState.totalY = 0;
    panState.phase = 'active';
    panState.activeModality = 'direct';
    return 'activated';
  };

  const onDirectDown = (frame: DirectContactFrame, minPtrs: number, maxPtrs: number): RecognizerResult<PanPayload> => {
    if (isMouseBlocked(frame, cfg.buttons, cfg.allowCtrlPrimary)) {
      for (const c of frame.changed) ignoredEpochs.add(c.epoch);
      if (panState.phase === 'active') return { state: 'unchanged' };
      const kept = filterIgnoredContacts(ignoredEpochs, frame.active);
      if (kept.length > 0) return { state: 'unchanged' };
      reset();
      return { state: 'failed' };
    }
    for (const c of frame.active) {
      if (!isMouseContactAllowed(c, cfg.buttons)) ignoredEpochs.add(c.epoch);
    }
    const active = filterIgnoredContacts(ignoredEpochs, frame.active);
    if (active.length === frame.changed.length) {
      if (panState.phase === 'active') return cancelOrFail(true);
      if (panState.phase === 'possible') {
        const liveIgnored = frame.active.filter((c) => ignoredEpochs.has(c.epoch)).map((c) => c.epoch);
        reset();
        for (const epoch of liveIgnored) ignoredEpochs.add(epoch);
      }
    }
    if (active.length > maxPtrs) return cancelOrFail(panState.phase === 'active');
    if (active.length >= minPtrs) {
      if (active.length >= 2) multiLift.clear();
      panState.streamTrusted = panState.streamTrusted && isDirectFrameTrusted(frame);
      const center = updateCentroid(active);
      panState.deviceKind = active[0]?.deviceKind ?? 'touch';
      if (panState.phase === 'idle') {
        centroid.startX = center.x;
        centroid.startY = center.y;
        panState.totalX = panState.totalY = 0;
        panState.phase = 'possible';
        velocity.addSample(frame.timeStamp, centroid.rawX, centroid.rawY);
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
    if (isIgnoredOnlyMove(ignoredEpochs, frame)) return { state: 'unchanged' };
    const active = filterIgnoredContacts(ignoredEpochs, frame.active);
    if (active.length < minPtrs || active.length > maxPtrs) return { state: 'unchanged' };
    if (panState.phase === 'idle') {
      if (minPtrs < 2) return { state: 'unchanged' };
      panState.streamTrusted = panState.streamTrusted && isDirectFrameTrusted(frame);
      const center = updateCentroid(active);
      centroid.startX = center.x;
      centroid.startY = center.y;
      panState.deviceKind = active[0]?.deviceKind ?? 'touch';
      panState.totalX = panState.totalY = 0;
      panState.phase = 'possible';
      velocity.addSample(frame.timeStamp, centroid.rawX, centroid.rawY);
      return { state: 'possible' };
    }
    panState.streamTrusted = panState.streamTrusted && isDirectFrameTrusted(frame);
    const prevRX = centroid.rawX;
    const prevRY = centroid.rawY;
    const center = updateCentroid(active);
    updateAxisDirection('x', centroid.rawX - prevRX);
    updateAxisDirection('y', centroid.rawY - prevRY);
    feedVelocity(
      velocity,
      frame,
      centroid.rawX,
      centroid.rawY,
      centroid.baseX - centroid.anchorX,
      centroid.baseY - centroid.anchorY,
    );

    const dist = Math.hypot(centroid.rawX, centroid.rawY);
    const isFirstActive = panState.phase === 'possible';
    if (isFirstActive) {
      const outcome = activateDirectPan(ctx, axis, dist);
      if (outcome === 'possible') return { state: 'possible' };
      if (outcome === 'failed') return cancelOrFail(false);
    }

    const progress = slopProgress(dist);
    if (progress > slop.catchUpMax) slop.catchUpMax = progress;
    const t = Math.min(1, Math.max(0, (slop.catchUpMax - slop.dist) / CATCH_UP_DISTANCE_PX));
    const blend = t * t * (3 - 2 * t);
    projectAxis(centroid.rawX - slop.x * (1 - blend), centroid.rawY - slop.y * (1 - blend));
    const targetX = projected.x;
    const targetY = projected.y;
    const stepX = targetX - slop.prevTargetX;
    const stepY = targetY - slop.prevTargetY;
    const prevTX = slop.prevTargetX;
    const prevTY = slop.prevTargetY;
    slop.prevTargetX = targetX;
    slop.prevTargetY = targetY;
    let probeX = stepX;
    let probeY = stepY;
    if (isFirstActive && cfg.canConsume && stepX === 0 && stepY === 0) {
      projectAxis(centroid.rawX, centroid.rawY);
      probeX = projected.x;
      probeY = projected.y;
    }
    if (!tryConsumeOrYield(ctx, probeX, probeY)) {
      reset();
      return { state: 'cancelled', cancelReason: 'yielded' };
    }
    if (isFirstActive && cfg.canConsume && Math.abs(consumed.x) < EPS && Math.abs(consumed.y) < EPS) {
      panState.phase = 'possible';
      panState.activeModality = null;
      panState.lockedAxis = null;
      slop.prevTargetX = prevTX;
      slop.prevTargetY = prevTY;
      return { state: 'possible' };
    }
    if (isFirstActive) {
      for (const c of active) ctx.requestCapture(c.epoch);
    }
    const dx = stepX === 0 && stepY === 0 ? 0 : consumed.x;
    const dy = stepX === 0 && stepY === 0 ? 0 : consumed.y;
    panState.totalX += dx;
    panState.totalY += dy;
    const rawVel = velocity.compute(frame.timeStamp, panState.deviceKind === 'mouse');
    return buildResult({
      state: isFirstActive ? 'began' : 'changed',
      ctx,
      frame,
      x: center.x,
      y: center.y,
      deltaX: dx,
      deltaY: dy,
      vel: active.length === 1 ? multiLift.resolve(frame.timeStamp, rawVel) : rawVel,
      pointers: active.length,
      modality: 'direct',
      isTrusted: panState.streamTrusted,
      boundary: undefined,
    });
  };

  const onDirectUpOrCancel = (
    frame: DirectContactFrame,
    ctx: RecognizerContext,
    minPtrs: number,
  ): RecognizerResult<PanPayload> => {
    const changedAllowed = filterIgnoredContacts(ignoredEpochs, frame.changed);
    if (shouldIgnoreUpOrCancel(ignoredEpochs, frame, minPtrs)) return { state: 'unchanged' };
    const active = filterIgnoredContacts(ignoredEpochs, frame.active);
    if (panState.phase === 'idle') return { state: 'idle' };
    if (active.length >= minPtrs) {
      if (frame.phase === 'up' && centroid.epochs.length >= 2 && active.length < centroid.epochs.length) {
        const heldVel =
          panState.phase === 'active'
            ? velocity.compute(frame.timeStamp, panState.deviceKind === 'mouse')
            : { vx: 0, vy: 0, speed: 0 };
        multiLift.record(frame.timeStamp, heldVel);
      }
      panState.streamTrusted = panState.streamTrusted && isDirectFrameTrusted(frame);
      updateCentroid(active);
      return holdState();
    }
    if (frame.phase === 'cancel' || panState.phase !== 'active') return cancelOrFail(panState.phase === 'active');
    const isMouse = panState.deviceKind === 'mouse';
    velocity.endSample(frame.timeStamp, isMouse);
    const endVel = multiLift.resolve(frame.timeStamp, velocity.compute(frame.timeStamp, isMouse));
    const endCenter =
      active.length === 0 && changedAllowed.length > 0
        ? centroidOf(changedAllowed)
        : { x: centroid.lastX, y: centroid.lastY };
    const result = buildResult({
      state: 'ended',
      ctx,
      frame,
      x: endCenter.x,
      y: endCenter.y,
      deltaX: 0,
      deltaY: 0,
      vel: endVel,
      pointers: active.length,
      modality: 'direct',
      isTrusted: panState.streamTrusted && isDirectFrameTrusted(frame),
      boundary: undefined,
    });
    reset();
    return result;
  };

  const onDirect = (frame: DirectContactFrame, ctx: RecognizerContext, axis: PanAxis): RecognizerResult<PanPayload> => {
    if (panState.activeModality && panState.activeModality !== 'direct') return { state: 'unchanged' };
    const minPtrs = Math.max(1, cfg.pointers ?? 1);
    const maxPtrs = cfg.maxPointers !== undefined ? Math.max(minPtrs, cfg.maxPointers) : Infinity;

    if (frame.phase === 'down') return onDirectDown(frame, minPtrs, maxPtrs);
    if (frame.phase === 'move' || frame.phase === 'chord') return onDirectMove(frame, ctx, axis, minPtrs, maxPtrs);
    if (frame.phase === 'up' || frame.phase === 'cancel') return onDirectUpOrCancel(frame, ctx, minPtrs);
    return { state: 'unchanged' };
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
      if (panState.activeModality === 'wheel') return 'intercept';
      if (panState.phase !== 'idle') return 'passthrough';
      if ((!frame.deltaX && !frame.deltaY) || isAxisMismatch(axis, frame.deltaX, frame.deltaY)) {
        return 'passthrough';
      }
      if (cfg.canConsume) {
        const inDx = -frame.deltaX;
        const inDy = -frame.deltaY;
        projectAxis(inDx, inDy, resolveWheelAxis(axis, inDx, inDy));
        const { consumedX, consumedY } = cfg.canConsume(projected.x, projected.y);
        if (Math.abs(consumedX) < EPS && Math.abs(consumedY) < EPS) return 'passthrough';
      }
      return 'intercept';
    },
    onActivate(seed: ActivationSeed) {
      reset();
      const allowed: DirectContact[] = [];
      for (const c of seed.activeContacts) {
        if (isMouseContactAllowed(c, cfg.buttons)) allowed.push(c);
        else ignoredEpochs.add(c.epoch);
      }
      const count = allowed.length;
      const minPtrs = Math.max(1, cfg.pointers ?? 1);
      const maxPtrs = cfg.maxPointers !== undefined ? Math.max(minPtrs, cfg.maxPointers) : Infinity;
      if (count >= minPtrs && count <= maxPtrs) {
        const center = updateCentroid(allowed);
        centroid.startX = center.x;
        centroid.startY = center.y;
        panState.phase = 'possible';
        panState.slopBypassed = true;
        panState.deviceKind = allowed[0]?.deviceKind ?? 'touch';
        panState.streamTrusted = allowed.every((c) => c.isTrusted);
        velocity.addSample(seed.timeStamp, centroid.rawX, centroid.rawY);
      }
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<PanPayload> {
      const axis = cfg.axis ?? 'both';
      if (frame.kind === 'semantic') return onSemantic(frame, ctx);
      if (frame.kind === 'indirect') return onIndirect(frame, ctx, axis);
      if (frame.kind === 'direct') return onDirect(frame, ctx, axis);
      return { state: 'unchanged' };
    },
    onCancel: reset,
    reset,
  };
}

