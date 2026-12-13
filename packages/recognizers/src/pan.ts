import type {
  ActivationSeed,
  CancelReason,
  DirectContact,
  GestureHandlers,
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
import { centroidOf, defaultSlop, makeRecognizerId } from './shared.js';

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

/**
 * Multi-modal pan recognizer with anchor-rebased multi-finger translation, smoothstep slop catch-up,
 * sticky-rail axis lock/breakout, Tick-#1 wheel interception, logical axes, and boundary yield.
 */
export function pan(options: PanOptions = {}): Recognizer<PanPayload> {
  const { id, explicitId } = makeRecognizerId('pan', options.id);
  let cfg: PanOptions = { ...options };
  // Single velocity engine (defaults to lsq2Restricted; callers may supply impulse() via velocityStrategy)
  const velocity = new VelocityEngine({ strategy: cfg.velocityStrategy ?? lsq2Restricted(), assumeStoppedMs: 80 });

  // Anchor-rebased multi-finger centroid translation tracker (re-anchors on pointer set change for zero jumps)
  let pointerSig = '';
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
  let lockRawX = 0;
  let lockRawY = 0;
  let totalX = 0;
  let totalY = 0;
  let activeModality: 'direct' | 'wheel' | 'delta' | null = null;
  let slopBypassed = false;
  let deviceKind = 'touch';

  const updateCentroid = (contacts: readonly DirectContact[]) => {
    const center = centroidOf(contacts);
    // Key by ContactEpoch (handles recycled pointerIds) with zero-allocation fast path for 1-finger moves
    const sig =
      contacts.length === 1
        ? String((contacts[0] as DirectContact).epoch)
        : contacts.map((contact) => contact.epoch).sort((a, b) => a - b).join(',');
    if (sig !== pointerSig) {
      // Commit accumulated translation and re-anchor to the new centroid when contacts are added/removed
      pointerSig = sig;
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
    pointerSig = '';
    phase = 'idle';
    lockedAxis = null;
    activeModality = null;
    anchorX = anchorY = baseX = baseY = rawX = rawY = slopX = slopY = slopDist = lockRawX = lockRawY = totalX = totalY = 0;
    slopBypassed = false;
  };

  const projectAxis = (dx: number, dy: number): [number, number] => {
    const mode = lockedAxis ?? (cfg.axis === 'x' || cfg.axis === 'y' ? cfg.axis : 'both');
    return mode === 'x' ? [dx, 0] : mode === 'y' ? [0, dy] : [dx, dy];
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
  ): RecognizerResult<PanPayload> => {
    const physical = Boolean(cfg.physical);
    return {
      state,
      payload: {
        x,
        y,
        deltaX,
        deltaY,
        totalX,
        totalY,
        vx: vel.vx,
        vy: vel.vy,
        speed: vel.speed,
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
        timeStamp: frame.timeStamp,
        isTrusted: frame.isTrusted,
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

  const handlers: GestureHandlers<PanPayload> = {
    onStart: (payload) => cfg.onStart?.(payload),
    onMove: (payload) => cfg.onMove?.(payload),
    onEnd: (payload) => cfg.onEnd?.(payload),
    onCancel: (payload) => cfg.onCancel?.(payload),
    onSync: (payload, state) => cfg.onSync?.(payload, state),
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
        requireTick1Wheel: cfg.acceptWheel ?? true,
        minContacts: cfg.pointers ?? 1,
      };
    },
    handlers,
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...cfg, ...(next as PanOptions) };
    },
    shouldInterceptWheel(frame: IndirectScrollFrame | IndirectPinchFrame): 'intercept' | 'passthrough' {
      const axis = cfg.axis ?? 'both';
      if (
        cfg.acceptWheel === false ||
        frame.modality !== 'scroll' ||
        (frame.isMomentum && !cfg.acceptMomentum) ||
        (!frame.deltaX && !frame.deltaY) ||
        isAxisMismatch(axis, frame.deltaX, frame.deltaY)
      ) {
        return 'passthrough';
      }
      if (cfg.canConsume) {
        const [dx, dy] = axis === 'x' ? [frame.deltaX, 0] : axis === 'y' ? [0, frame.deltaY] : [frame.deltaX, frame.deltaY];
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
      }
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<PanPayload> {
      const axis = cfg.axis ?? 'both';
      const holdState = (): RecognizerResult<PanPayload> => ({ state: phase === 'active' ? 'changed' : 'idle' });

      if (frame.kind === 'semantic') {
        if (frame.action === 'nudge' && cfg.acceptSemantic !== false) {
          const [dx, dy] = projectAxis(frame.deltaX, frame.deltaY);
          totalX += dx;
          totalY += dy;
          return buildResult('changed', ctx, frame, 0, 0, dx, dy, ZERO_VEL, 1, 'semantic');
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

        if (frame.phase === 'cancel' || frame.phase === 'end') {
          if (!isActive) return { state: frame.phase === 'cancel' ? 'failed' : 'idle' };
          if (frame.phase === 'cancel' && isWheel) return cancelOrFail(true);
          const result = buildResult(frame.phase === 'cancel' ? 'cancelled' : 'ended', ctx, frame, px, py, 0, 0, velocity.compute(frame.timeStamp), ptrs, mode);
          reset();
          return result;
        }
        if (isWheel) {
          if (frame.isMomentum && !cfg.acceptMomentum) return { state: isActive ? 'changed' : 'idle' };
          if (!isActive) {
            if (!frame.deltaX && !frame.deltaY) return { state: 'idle' };
            if (isAxisMismatch(axis, frame.deltaX, frame.deltaY)) return { state: 'failed' };
            lockedAxis = axis === 'lock' ? (Math.abs(frame.deltaX) >= Math.abs(frame.deltaY) ? 'x' : 'y') : axis;
          }
        }
        const [axisDx, axisDy] = projectAxis(frame.deltaX, frame.deltaY);
        const [dx, dy, yielded] = isWheel ? tryConsumeOrYield(ctx, axisDx, axisDy) : [axisDx, axisDy, false];
        if (yielded) {
          reset();
          return { state: 'cancelled', cancelReason: 'yielded' };
        }
        totalX += dx;
        totalY += dy;
        velocity.addSample(frame.timeStamp, totalX, totalY);
        activeModality = mode;
        phase = 'active';
        return buildResult(isActive ? 'changed' : 'began', ctx, frame, px, py, dx, dy, velocity.compute(frame.timeStamp), ptrs, mode);
      }

      if (frame.kind !== 'direct') return holdState();
      if (activeModality && activeModality !== 'direct') return { state: 'changed' };

      const minPtrs = cfg.pointers ?? 1;
      const maxPtrs = cfg.maxPointers ?? Infinity;

      if (frame.phase === 'down') {
        if (frame.active.length > maxPtrs) return cancelOrFail(phase === 'active');
        if (frame.active.length >= minPtrs) {
          updateCentroid(frame.active);
          deviceKind = frame.active[0]?.deviceKind ?? 'touch';
          if (phase === 'idle') {
            phase = 'possible';
            velocity.addSample(frame.timeStamp, rawX, rawY);
          }
        }
        return { state: phase === 'active' ? 'changed' : phase };
      }

      if (frame.phase === 'move' || frame.phase === 'chord') {
        if (phase === 'idle' || frame.active.length < minPtrs) return { state: phase === 'active' ? 'changed' : phase };
        const center = updateCentroid(frame.active);
        const samples = frame.coalesced.length > 0 ? frame.coalesced : frame.changed;
        if (frame.active.length === 1 && samples.length > 1) {
          for (let i = 0; i < samples.length - 1; i++) {
            const sample = samples[i];
            if (sample) velocity.addSample(sample.timeStamp, baseX + (sample.x - anchorX), baseY + (sample.y - anchorY));
          }
        }
        velocity.addSample(frame.timeStamp, rawX, rawY);

        const dist = Math.hypot(rawX, rawY);
        const isFirstActive = phase === 'possible';
        if (isFirstActive) {
          const slop = slopBypassed ? 0 : defaultSlop(deviceKind, ctx.metrics.visualScale, cfg.slopPx);
          if (dist < slop) return { state: 'possible' };
          const tanCone = Math.max(1, Math.tan(((cfg.lockAngleDeg ?? 30) * Math.PI) / 180));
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
          slopX = dist > 0 ? (rawX / dist) * slop : 0;
          slopY = dist > 0 ? (rawY / dist) * slop : 0;
          phase = 'active';
          activeModality = 'direct';
          const primary = frame.active[0];
          if (primary) ctx.requestCapture(primary.epoch);
        } else if (axis === 'lock' && lockedAxis !== 'both' && cfg.breakoutDistancePx !== undefined) {
          // Optional sticky-rail breakout when orthogonal travel exceeds breakoutDistancePx
          const orthogonal = lockedAxis === 'x' ? Math.abs(rawY - lockRawY) : Math.abs(rawX - lockRawX);
          if (orthogonal >= cfg.breakoutDistancePx) lockedAxis = 'both';
        }

        // Smoothstep slop catch-up smoothly blends out the initial slop offset over catchUpDistancePx
        const catchUp = cfg.catchUpDistancePx ?? 32;
        const t = catchUp > 0 ? Math.min(1, Math.max(0, (dist - slopDist) / catchUp)) : 0;
        const blend = t * t * (3 - 2 * t);
        const [targetX, targetY] = projectAxis(rawX - slopX * (1 - blend), rawY - slopY * (1 - blend));
        const [dx, dy, yielded] = tryConsumeOrYield(ctx, targetX - totalX, targetY - totalY);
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
        );
      }

      if (frame.phase === 'up') {
        if (frame.active.length >= minPtrs && phase === 'active') {
          updateCentroid(frame.active);
          return { state: 'changed' };
        }
        if (phase === 'active') {
          const isMouse = deviceKind === 'mouse';
          velocity.endSample(frame.timeStamp, isMouse);
          const up = frame.changed[0];
          const result = buildResult('ended', ctx, frame, up?.x ?? 0, up?.y ?? 0, 0, 0, velocity.compute(frame.timeStamp, isMouse), frame.active.length, 'direct');
          reset();
          return result;
        }
        return cancelOrFail(false);
      }

      if (frame.phase === 'cancel') return cancelOrFail(phase === 'active');
      return { state: phase === 'active' ? 'changed' : phase };
    },
    onCancel() {
      reset();
    },
    reset,
  };
}
