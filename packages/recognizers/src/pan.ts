import type {
  ActivationSeed,
  CancelReason,
  DeviceKind,
  DirectContact,
  IndirectPinchFrame,
  IndirectScrollFrame,
  InputFrame,
  LogicalDeltas,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  RecognizerState,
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
  makeHandlers,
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
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface PanOptions {
  readonly id?: string;
  readonly axis?: PanAxis;
  readonly slopPx?: number;
  readonly catchUpDistancePx?: number;
  readonly lockAngleDeg?: number;
  readonly breakoutDistancePx?: number;
  readonly preservePinchZoom?: boolean;
  readonly physical?: boolean;
  readonly pointers?: number;
  readonly maxPointers?: number;
  /** Allowed mouse button indices (default: [0] primary button only; W99 / T65). */
  readonly buttons?: readonly number[];
  /** Allow macOS Ctrl + Left-Drag to start pan (default: false; W99). */
  readonly allowCtrlPrimary?: boolean;
  readonly acceptWheel?: boolean;
  readonly acceptMomentum?: boolean;
  readonly acceptDelta?: boolean;
  readonly acceptSemantic?: boolean;
  readonly velocityStrategy?: VelocityStrategy;
  readonly canConsume?: (dx: number, dy: number) => { readonly consumedX: number; readonly consumedY: number };
  readonly onStart?: (payload: PanPayload) => void;
  readonly onMove?: (payload: PanPayload) => void;
  readonly onEnd?: (payload: PanPayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSync?: (payload: PanPayload, state: RecognizerState) => void;
}

const ZERO_VEL: VelocityEstimate = { vx: 0, vy: 0, speed: 0 };
const TAN_BREAKOUT_ANGLE = Math.tan((55 * Math.PI) / 180);

/**
 * Multi-modal pan recognizer with anchor-rebased multi-finger translation, smoothstep slop catch-up,
 * sticky-rail axis lock/breakout, Tick-#1 wheel interception, logical axes, and boundary yield.
 */
export function pan(options: PanOptions = {}): Recognizer<PanPayload> {
  const { id, explicitId } = makeRecognizerId('pan', options.id);
  let cfg: PanOptions = { ...options };
  // Default 40ms touch stop detection + 80ms mouse lift-gap tolerance (T30)
  const makeVel = (strategy?: VelocityStrategy) =>
    new VelocityEngine({ strategy: strategy ?? lsq2Restricted(), mouseLiftGapToleranceMs: 80 });
  let velocity = makeVel(cfg.velocityStrategy);

  // Zero-alloc 1F epoch tracking + sorted epoch array fallback for 2+ fingers
  let singleEpoch = -1;
  let multiEpochs: number[] | null = null;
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

  const sameContacts = (contacts: readonly DirectContact[]): boolean => {
    const n = contacts.length;
    if (n === 1) return multiEpochs === null && singleEpoch === (contacts[0] as DirectContact).epoch;
    if (!multiEpochs || multiEpochs.length !== n) return false;
    for (let i = 0; i < n; i++) {
      if (!multiEpochs.includes((contacts[i] as DirectContact).epoch)) return false;
    }
    return true;
  };

  const updateCentroid = (contacts: readonly DirectContact[]) => {
    const center = centroidOf(contacts);
    if (!sameContacts(contacts)) {
      if (contacts.length === 1) {
        singleEpoch = (contacts[0] as DirectContact).epoch;
        multiEpochs = null;
      } else {
        singleEpoch = -1;
        multiEpochs = contacts.map((c) => c.epoch);
      }
      // Commit accumulated translation and re-anchor to the new centroid when contacts are added/removed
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
    singleEpoch = -1;
    multiEpochs = null;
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

  const projectAxis = (dx: number, dy: number): [number, number] => {
    const mode = lockedAxis ?? (cfg.axis === 'x' || cfg.axis === 'y' ? cfg.axis : 'both');
    return mode === 'x' ? [dx, 0] : mode === 'y' ? [0, dy] : [dx, dy];
  };

  const projectVel = (v: VelocityEstimate): VelocityEstimate => {
    const [vx, vy] = projectAxis(v.vx, v.vy);
    return { vx, vy, speed: Math.hypot(vx, vy) };
  };

  const buildResult = (
    state: RecognizerState,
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
  ): RecognizerResult<PanPayload> => {
    const physical = Boolean(cfg.physical);
    const pv = projectVel(vel);
    return {
      state,
      payload: {
        x,
        y,
        deltaX,
        deltaY,
        totalX,
        totalY,
        vx: pv.vx,
        vy: pv.vy,
        speed: pv.speed,
        lockedAxis,
        logical: physical
          ? {
              inlineHandle: deltaX,
              blockHandle: deltaY,
              inlineAdvance: -deltaX,
              blockAdvance: -deltaY,
              writingMode: ctx.metrics.writingMode,
              direction: ctx.metrics.direction,
            }
          : ctx.projectLogical(deltaX, deltaY),
        physical,
        reducedMotion: ctx.metrics.reducedMotion,
        pointers,
        modality,
        deviceKind: modality === 'direct' ? deviceKind : modality,
        timeStamp: frame.timeStamp,
        isTrusted,
      },
    };
  };

  /** Applies optional canConsume clamping and yields unconsumed boundary deltas to ancestor surfaces. */
  const tryConsumeOrYield = (ctx: RecognizerContext, dx: number, dy: number): [number, number, boolean] => {
    if (!cfg.canConsume) return [dx, dy, false];
    const { consumedX, consumedY } = cfg.canConsume(dx, dy);
    const remX = dx - consumedX;
    const remY = dy - consumedY;
    if ((Math.abs(remX) > 1e-6 || Math.abs(remY) > 1e-6) && Math.abs(consumedX) < 1e-6 && Math.abs(consumedY) < 1e-6) {
      if (ctx.yieldBoundary(remX, remY)) return [0, 0, true];
    }
    return [consumedX, consumedY, false];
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

  const handlers = makeHandlers<PanPayload>(() => cfg);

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
    handlers,
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      const nextCfg = { ...cfg, ...(next as PanOptions) };
      if (nextCfg.velocityStrategy !== cfg.velocityStrategy) velocity = makeVel(nextCfg.velocityStrategy);
      cfg = nextCfg;
    },
    shouldInterceptWheel(frame: IndirectScrollFrame | IndirectPinchFrame): 'intercept' | 'passthrough' {
      const axis = cfg.axis ?? 'both';
      if (cfg.acceptWheel === false || frame.modality !== 'scroll') return 'passthrough';
      if (frame.isMomentum && !cfg.acceptMomentum) return 'passthrough';
      // Keep intercepting mid-pan trackpad wobble while an active wheel pan owns the stream
      if (activeModality === 'wheel') return 'intercept';
      if ((!frame.deltaX && !frame.deltaY) || isAxisMismatch(axis, frame.deltaX, frame.deltaY)) {
        return 'passthrough';
      }
      if (cfg.canConsume) {
        // Negate W3C scroll delta into handle displacement so canConsume matches direct-touch polarity
        const [dx, dy] = axis === 'x' ? [-frame.deltaX, 0] : axis === 'y' ? [0, -frame.deltaY] : [-frame.deltaX, -frame.deltaY];
        const consumed = cfg.canConsume(dx, dy);
        if (Math.abs(consumed.consumedX) < 1e-6 && Math.abs(consumed.consumedY) < 1e-6) return 'passthrough';
      }
      return 'intercept';
    },
    onActivate(seed: ActivationSeed) {
      reset();
      if (seed.activeContacts.length > 0) {
        updateCentroid(seed.activeContacts);
        phase = 'possible';
        slopBypassed = true;
        deviceKind = seed.activeContacts[0]?.deviceKind ?? 'touch';
        streamTrusted = seed.activeContacts.every((c) => c.isTrusted);
      }
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<PanPayload> {
      const axis = cfg.axis ?? 'both';
      const holdState = (): RecognizerResult<PanPayload> => ({ state: phase === 'active' ? 'changed' : 'idle' });

      if (frame.kind === 'semantic') {
        if (frame.action === 'nudge' && cfg.acceptSemantic !== false) {
          const [dx, dy] = projectAxis(frame.deltaX, frame.deltaY);
          // W107: never emit a spurious zero-delta onMove when an orthogonal keyboard nudge projects to 0
          if (dx === 0 && dy === 0) return holdState();
          totalX += dx;
          totalY += dy;
          return buildResult('changed', ctx, frame, 0, 0, dx, dy, ZERO_VEL, 1, 'semantic', frame.isTrusted);
        }
        return holdState();
      }

      // Unified indirect stream handler for trackpad scroll (`wheel`) and pointer-lock (`delta`)
      if (frame.kind === 'indirect') {
        const isWheel = frame.modality === 'scroll' && cfg.acceptWheel !== false;
        const isDelta = frame.modality === 'delta' && cfg.acceptDelta !== false;
        if (!isWheel && !isDelta) return holdState();
        const mode = isWheel ? 'wheel' : 'delta';
        if (activeModality && activeModality !== mode) return { state: 'changed' };

        const isActive = activeModality === mode;
        const px = isWheel ? frame.x : 0;
        const py = isWheel ? frame.y : 0;
        const ptrs = isWheel ? 0 : 1;

        const isMomentumStop = isWheel && frame.isMomentum && !cfg.acceptMomentum;
        if (frame.phase === 'cancel' || frame.phase === 'end' || isMomentumStop) {
          if (!isActive) return { state: frame.phase === 'cancel' ? 'failed' : 'idle' };
          if (frame.phase === 'cancel') return cancelOrFail(true);
          // Evaluate wheel release velocity at the last actual wheel tick (avoid +150ms idle lag decay)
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

        // Convert W3C wheel scroll delta into handle/camera displacement to match direct-touch polarity
        const inDx = isWheel ? -frame.deltaX : frame.deltaX;
        const inDy = isWheel ? -frame.deltaY : frame.deltaY;

        if (!isActive) {
          if (!inDx && !inDy) return { state: 'idle' };
          if (isAxisMismatch(axis, inDx, inDy)) return { state: 'failed' };
          lockedAxis = axis === 'lock' ? (Math.abs(inDx) >= Math.abs(inDy) ? 'x' : 'y') : axis;
        }

        streamTrusted = streamTrusted && frame.isTrusted;
        const [axisDx, axisDy] = projectAxis(inDx, inDy);
        const [dx, dy, yielded] = isWheel ? tryConsumeOrYield(ctx, axisDx, axisDy) : [axisDx, axisDy, false];
        if (yielded) {
          reset();
          return { state: 'cancelled', cancelReason: 'yielded' };
        }
        totalX += dx;
        totalY += dy;
        if (isWheel) lastWheelTime = frame.timeStamp;
        velocity.addSample(frame.timeStamp, totalX, totalY);
        activeModality = mode;
        phase = 'active';
        return buildResult(isActive ? 'changed' : 'began', ctx, frame, px, py, dx, dy, velocity.compute(frame.timeStamp), ptrs, mode, streamTrusted);
      }

      if (frame.kind !== 'direct') return holdState();
      if (activeModality && activeModality !== 'direct') return { state: 'changed' };

      const minPtrs = cfg.pointers ?? 1;
      const maxPtrs = cfg.maxPointers ?? Infinity;

      if (frame.phase === 'down') {
        if (isMouseBlocked(frame, cfg.buttons, cfg.allowCtrlPrimary)) {
          return { state: phase === 'active' ? 'changed' : 'failed' };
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
        return { state: phase === 'active' ? 'changed' : phase };
      }

      if (frame.phase === 'move' || frame.phase === 'chord') {
        if (phase === 'idle' || frame.active.length < minPtrs) return { state: phase === 'active' ? 'changed' : phase };
        streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
        const center = updateCentroid(frame.active);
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
          } else {
            lockedAxis = axis;
          }
          slopDist = slop;
          catchUpMax = dist;
          slopX = (rawX / dist) * slop;
          slopY = (rawY / dist) * slop;
          phase = 'active';
          activeModality = 'direct';
          const primary = frame.active[0];
          if (primary) ctx.requestCapture(primary.epoch);
        } else if (axis === 'lock' && lockedAxis !== 'both' && cfg.breakoutDistancePx !== undefined) {
          // Require both breakout distance AND steep orthogonal angle (>55deg), then rebase rail offset for zero jump
          const dLockX = rawX - lockRawX;
          const dLockY = rawY - lockRawY;
          const orthogonal = lockedAxis === 'x' ? Math.abs(dLockY) : Math.abs(dLockX);
          const along = lockedAxis === 'x' ? Math.abs(dLockX) : Math.abs(dLockY);
          if (orthogonal >= cfg.breakoutDistancePx && orthogonal > along * TAN_BREAKOUT_ANGLE) {
            if (lockedAxis === 'x') {
              railOffsetY = lockRawY + Math.sign(dLockY) * cfg.breakoutDistancePx;
            } else {
              railOffsetX = lockRawX + Math.sign(dLockX) * cfg.breakoutDistancePx;
            }
            lockedAxis = 'both';
          }
        }

        // Monotonic smoothstep slop catch-up smoothly blends out slop without reversing on pull-back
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
        const [dx, dy, yielded] = tryConsumeOrYield(ctx, stepX, stepY);
        if (yielded) {
          reset();
          return { state: 'cancelled', cancelReason: 'yielded' };
        }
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
        // W19 / T09 / W116: partial multi-touch lift or cancel rebases surviving contacts instead of aborting
        if (frame.active.length >= minPtrs && phase !== 'idle') {
          updateCentroid(frame.active);
          return { state: phase === 'active' ? 'changed' : 'possible' };
        }
        if (frame.phase === 'cancel' || phase !== 'active') return cancelOrFail(phase === 'active');
        const isMouse = deviceKind === 'mouse';
        velocity.endSample(frame.timeStamp, isMouse);
        const up = frame.changed[0];
        const result = buildResult(
          'ended',
          ctx,
          frame,
          up?.x ?? 0,
          up?.y ?? 0,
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
      return { state: phase === 'active' ? 'changed' : phase };
    },
    onCancel() {
      reset();
    },
    reset,
  };
}
