import { solveFocalTranslation } from './camera.js';
import { projectDecay } from './decay.js';
import {
  applyBound,
  AXES,
  axisOverscroll,
  boundMax,
  boundMin,
  boundOut,
  clampFloor,
  clampToBounds,
  computeBoundaryImpact,
  createDefaultTicker,
  DECAY_STOP_VEL,
  invertBound,
  isOut,
  MAX_FLING_VEL,
  MIN_DECAY_LAUNCH_VEL,
  OVERSCROLL_RELEASE_DAMPING,
  resolveDecay,
  resolveRubberDim,
  resolveSnap,
  resolveSpring,
  sameAxisBounds,
  sampleCoastFrame,
  scaleFloorFor,
  WALL_IMPACT_DAMPING,
  type AxisBounds,
  type AxisKey,
  type MotionAbortSignal,
  type MotionBounds,
  type MotionBoundsOption,
  type MotionDecayOption,
  type MotionDelta,
  type MotionPhase,
  type MotionPose,
  type MotionSnap,
  type MotionSpringConfig,
  type MotionSpringOption,
  type MotionState,
  type MotionTicker,
  type MotionVelocity,
  type RubberBandConfig,
  type SnapAxis,
} from './motion-math.js';
import { finiteOr } from './shared.js';
import { compileSpring } from './spring.js';

export {
  type AxisBounds,
  type MotionAbortSignal,
  type MotionBounds,
  type MotionBoundsOption,
  type MotionDecayOption,
  type MotionDelta,
  type MotionPhase,
  type MotionPose,
  type MotionSnap,
  type MotionSpringConfig,
  type MotionSpringOption,
  type MotionState,
  type MotionTicker,
  type MotionVelocity,
  type RubberBandConfig,
  type SnapAxis,
};

export interface MotionOptions {
  readonly initial?: Partial<MotionPose>;
  /** Static bounds or a dynamic resolver evaluated against the current/target pose (e.g. zoom-dependent pan limits). */
  readonly bounds?: MotionBoundsOption;
  /** Overscroll damping past bounds: `true` (80 px), custom positive dimension for x/y, `false` (hard clamp), or per-axis overrides. Default: `true`. */
  readonly rubberBand?: RubberBandConfig;
  /** Release momentum: `true` / `'ios'` (0.998), `'fast'` (0.99), `{ rate }`, or `false`. Default: `'ios'`. */
  readonly decay?: MotionDecayOption;
  /** Spring curve for rebounds, snaps, and `animateTo()`: `'snappy'` | `'smooth'` | `'bouncy'` | `{ durationMs?, bounce?, precision?, velocityPrecision? }`. Default: `'snappy'`. */
  readonly spring?: MotionSpringOption;
  /** When decaying into a bound, hand off exact impact velocity into the spring via `decayHitBoundary()`. Default: `rubberBand > 0` for that axis. */
  readonly bounceOnBoundary?: boolean;
  /** Optional snap detents (array of stops or resolver callback) evaluated after decay projection on release. */
  readonly snap?: MotionSnap;
  /** Skip bounce/decay animations and jump straight to targets. Auto-synced from `GestureSession` inside `withPhysics()`. */
  readonly reducedMotion?: boolean;
  /** Optional AbortSignal to stop animations and dispose the controller with shared teardown. */
  readonly signal?: MotionAbortSignal;
  /** Optional custom frame ticker for deterministic headless Node / worker tests. */
  readonly ticker?: MotionTicker;
  /** Invoked on every drag frame, animation tick, and imperative jump/settle. */
  readonly onUpdate?: (state: MotionState) => void;
  /** Invoked once motion settles back to `'idle'`. */
  readonly onSettle?: (state: MotionState) => void;
}

export interface MotionFocalAnchor {
  readonly anchorX: number;
  readonly anchorY: number;
  readonly payloadX: number;
  readonly payloadY: number;
}

interface MotionInternalBridge {
  setAutoReducedMotion(value: boolean): void;
  replaceOptions(options: MotionOptions): void;
  moveWithFocal(delta: MotionDelta, focal: MotionFocalAnchor): void;
}

const MOTION_BRIDGES = /* @__PURE__ */ new WeakMap<MotionController, MotionInternalBridge>();

export interface MotionController {
  readonly state: MotionState;
  /** Cancels active animations and marks the controller as actively held by the user. */
  grab(): void;
  /** Applies an incremental gesture delta with rubber-band overscroll resistance. */
  move(delta: MotionDelta): void;
  /** Ends a hold and settles via snap detents, exponential decay, or rubber-band spring return. */
  release(velocity?: MotionVelocity): void;
  /** Alias for `release(velocity)` for imperative fling gestures. */
  fling(velocity: MotionVelocity): void;
  /** Springs the given pose axes to target values within bounds. */
  animateTo(target: Partial<MotionPose>, velocity?: MotionVelocity): void;
  /** Animates to `scale` while keeping `focal` stationary relative to `origin` (default `{ x: 0, y: 0 }`). */
  zoomTo(
    scale: number,
    focal?: { readonly x: number; readonly y: number },
    origin?: { readonly x: number; readonly y: number },
  ): void;
  /** Immediately moves the given pose axes without animation. */
  jumpTo(target: Partial<MotionPose>): void;
  /** Updates motion options in place (excluding `initial`, which applies only at creation). */
  updateOptions(options: Omit<MotionOptions, 'initial'>): void;
  /** Cancels any running decay or spring animation and transitions to `'idle'`. */
  stop(): void;
  /** Stops animations, detaches the AbortSignal, and ignores subsequent calls. */
  dispose(): void;
}

interface AxisAnimRecord {
  readonly isDecay: boolean;
  readonly target: number;
  readonly bounds?: AxisBounds | undefined;
  readonly step: (now: number) => boolean;
}
type AxisAnim = AxisAnimRecord | null;

export function isMotionController(v: unknown): v is MotionController {
  return typeof v === 'object' && v !== null && MOTION_BRIDGES.has(v as MotionController);
}

export function setMotionAutoReducedMotion(controller: MotionController, value: boolean): void {
  MOTION_BRIDGES.get(controller)?.setAutoReducedMotion(value);
}

export function replaceMotionOptions(controller: MotionController, options: MotionOptions): void {
  MOTION_BRIDGES.get(controller)?.replaceOptions(options);
}

export function moveMotionWithFocal(
  controller: MotionController,
  delta: MotionDelta,
  focal: MotionFocalAnchor,
): void {
  MOTION_BRIDGES.get(controller)?.moveWithFocal(delta, focal);
}

function resolveAxisPrecision(raw: number | undefined, fine: boolean, fineCap: number, coarseDefault: number): number {
  return fine
    ? raw !== undefined && Number.isFinite(raw) && raw >= 0
      ? Math.min(raw, fineCap)
      : fineCap
    : (raw ?? coarseDefault);
}

/**
 * Stateful, zero-DOM physics motion controller combining rubber-band bounds, exponential fling decay,
 * analytical boundary impact handoffs (`decayHitBoundary`), snap detents, and WWDC23 springs.
 */
export function createMotion(options: MotionOptions = {}): MotionController {
  let opts: MotionOptions = { ...options };
  let ticker: MotionTicker = opts.ticker ?? createDefaultTicker();
  let clockShift = 0;
  const curTime = () => ticker.now() + clockShift;

  const init = opts.initial;
  const probeScale = Math.max(1e-4, finiteOr(init?.scale, 1));
  const raw: Record<AxisKey, number> = {
    x: finiteOr(init?.x, 0),
    y: finiteOr(init?.y, 0),
    scale: probeScale,
    rotationRad: finiteOr(init?.rotationRad, 0),
  };
  const pos: Record<AxisKey, number> = { ...raw };
  const vel: Record<AxisKey, number> = { x: 0, y: 0, scale: 0, rotationRad: 0 };
  const over: Record<'x' | 'y' | 'scale', number> = { x: 0, y: 0, scale: 0 };
  const anims: Record<AxisKey, AxisAnim> = { x: null, y: null, scale: null, rotationRad: null };

  let phase: MotionPhase = 'idle';
  let frameId: number | null = null;
  let disposed = false;
  let activeSignal: MotionAbortSignal | undefined;

  const snapshot = (): MotionState => ({
    x: pos.x,
    y: pos.y,
    scale: pos.scale,
    rotationRad: pos.rotationRad,
    vx: vel.x,
    vy: vel.y,
    overscrollX: over.x,
    overscrollY: over.y,
    overscrollScale: over.scale,
    phase,
  });

  const emitUpdate = () => {
    opts.onUpdate?.(snapshot());
  };

  const setAxisRest = (axis: AxisKey, value: number) => {
    pos[axis] = value;
    raw[axis] = value;
    vel[axis] = 0;
    anims[axis] = null;
  };

  const resolveBounds = (pose: MotionPose = pos): MotionBounds | undefined =>
    typeof opts.bounds === 'function' ? opts.bounds(pose) : opts.bounds;

  let autoReducedMotion = false;
  const isReducedMotion = () => opts.reducedMotion ?? autoReducedMotion;

  const startSpring = (
    axis: AxisKey,
    from: number,
    to: number,
    velocity: number,
    startMs: number,
    bounceOverride?: number,
  ) => {
    const sp = resolveSpring(opts.spring);
    const fine = axis === 'scale' || axis === 'rotationRad';
    const evaluate = compileSpring({
      ...sp,
      ...(bounceOverride !== undefined ? { bounce: bounceOverride } : {}),
      from,
      to,
      velocity,
      reducedMotion: Boolean(isReducedMotion()),
      precision: resolveAxisPrecision(sp.precision, fine, 1e-3, 0.1),
      velocityPrecision: resolveAxisPrecision(sp.velocityPrecision, fine, 1e-2, 0.5),
    });
    if (evaluate(0).done) {
      setAxisRest(axis, to);
      return;
    }
    vel[axis] = finiteOr(velocity, 0);
    anims[axis] = {
      isDecay: false,
      target: to,
      bounds: undefined,
      step: (now) => {
        const sample = evaluate(Math.max(0, now - startMs));
        if (sample.done) {
          setAxisRest(axis, to);
          return false;
        }
        const mayHardClamp =
          bounceOverride === undefined && opts.rubberBand !== true && opts.rubberBand !== undefined;
        const b = axis === 'scale' || mayHardClamp ? resolveBounds() : undefined;
        let val = axis === 'scale' ? Math.max(scaleFloorFor(b), sample.value) : sample.value;
        let v = sample.velocity;
        if (mayHardClamp) {
          const axisBound = b?.[axis];
          if (axisBound !== undefined && resolveRubberDim(opts.rubberBand, axis, axisBound) <= 0) {
            // Allow smooth inward return when `from` started outside bounds (e.g. shrunk bounds), while hard-clamping overshoot
            const clampLo = Math.min(boundMin(axisBound), from);
            const clampHi = Math.max(boundMax(axisBound), from);
            const clamped = val < clampLo ? clampLo : val > clampHi ? clampHi : val;
            if (clamped !== val) {
              if (clamped === to) {
                setAxisRest(axis, to);
                return false;
              }
              val = clamped;
              v = 0;
            }
          }
        }
        pos[axis] = raw[axis] = val;
        vel[axis] = v;
        return true;
      },
    };
  };

  const settleAxisTo = (axis: AxisKey, target: number, velocity: number, now: number) => {
    if (isReducedMotion()) setAxisRest(axis, target);
    else startSpring(axis, pos[axis], target, velocity, now);
  };

  const axisFloor = (axis: AxisKey, b?: MotionBounds) => (axis === 'scale' ? scaleFloorFor(b) : undefined);

  const syncOverscroll = (b = resolveBounds()) => {
    over.x = axisOverscroll(pos.x, b?.x);
    over.y = axisOverscroll(pos.y, b?.y);
    over.scale = axisOverscroll(pos.scale, b?.scale);
  };
  const initBounds = resolveBounds();
  raw.scale = pos.scale = Math.max(scaleFloorFor(initBounds), probeScale);
  syncOverscroll(pos.scale === probeScale ? initBounds : undefined);

  let animGen = 0;

  const clearAnims = () => {
    animGen++;
    if (frameId !== null) {
      ticker.cancelFrame(frameId);
      frameId = null;
    }
    for (const axis of AXES) {
      anims[axis] = null;
      vel[axis] = 0;
    }
  };

  const computeAnimPhase = (): MotionPhase => {
    let hasSpring = false;
    for (const axis of AXES) {
      const a = anims[axis];
      if (a) {
        if (a.isDecay) return 'decaying';
        hasSpring = true;
      }
    }
    return hasSpring ? 'settling' : 'idle';
  };

  const tick = (now: number) => {
    frameId = null;
    if (disposed) return;
    const gen = animGen;
    const t = now + clockShift;

    let anyActive = false;
    for (const axis of AXES) {
      if (anims[axis]?.step(t)) anyActive = true;
    }

    syncOverscroll();
    phase = anyActive ? computeAnimPhase() : 'idle';
    emitUpdate();

    // Bail if onUpdate() called stop(), grab(), move(), dispose(), or started a new animation re-entrantly
    if (disposed || animGen !== gen) return;
    if (anyActive) frameId = ticker.requestFrame(tick);
    else opts.onSettle?.(snapshot());
  };

  const ensureRunning = () => {
    const nextPhase = computeAnimPhase();
    if (nextPhase === 'idle') {
      if (frameId !== null) {
        ticker.cancelFrame(frameId);
        frameId = null;
      }
      const gen = animGen;
      phase = 'idle';
      for (const axis of AXES) vel[axis] = 0;
      syncOverscroll();
      emitUpdate();
      if (!disposed && animGen === gen) opts.onSettle?.(snapshot());
      return;
    }
    phase = nextPhase;
    if (frameId === null) frameId = ticker.requestFrame(tick);
  };

  const planAxisRelease = (
    axis: AxisKey,
    rawV: number,
    startMs: number,
    resolvedBounds?: MotionBounds,
    skipLaunchThreshold = false,
  ): number => {
    const v = finiteOr(rawV, 0);
    const bounds = resolvedBounds?.[axis];
    const rawSnap = opts.snap?.[axis];
    const snap = Array.isArray(rawSnap) && rawSnap.length === 0 ? undefined : rawSnap;
    const current = pos[axis];
    const isSpatial = axis === 'x' || axis === 'y';
    const rate = isSpatial ? resolveDecay(opts.decay) : 0;
    const project = () => (rate > 0 ? projectDecay(current, v, rate) : current);

    // 1. Overscrolled past a bound: rebound directly via Spring (never coast further outside)
    if (isOut(current, bounds)) {
      const clampedEdge = clampTarget(axis, current, resolvedBounds);
      const target = snap ? clampTarget(axis, resolveSnap(snap, clampedEdge, current, v), resolvedBounds) : clampedEdge;
      settleAxisTo(axis, target, v * OVERSCROLL_RELEASE_DAMPING, startMs);
      return target;
    }

    // 2. Snap detents configured: project landing (when decay enabled) then spring to resolved detent
    if (snap) {
      const target = clampTarget(axis, resolveSnap(snap, project(), current, v), resolvedBounds);
      if (Math.abs(target - current) < 1e-4 && Math.abs(v) < 1) setAxisRest(axis, target);
      else settleAxisTo(axis, target, v, startMs);
      return target;
    }

    // 3. Free coasting with iOS exponential decay (x / y only)
    const minLaunchVel = skipLaunchThreshold ? DECAY_STOP_VEL : MIN_DECAY_LAUNCH_VEL;
    if (!rate || Math.abs(v) < minLaunchVel) {
      vel[axis] = 0;
      anims[axis] = null;
      return current;
    }

    const projected = project();
    if (isReducedMotion()) {
      const rest = clampToBounds(projected, bounds);
      setAxisRest(axis, rest);
      return rest;
    }

    const impact = bounds ? computeBoundaryImpact(current, v, bounds, rate) : null;
    const bounce = opts.bounceOnBoundary ?? resolveRubberDim(opts.rubberBand, axis, bounds) > 0;
    if (impact && impact.timeMs === 0) {
      if (bounce) {
        startSpring(axis, impact.bound, impact.bound, impact.velocity * WALL_IMPACT_DAMPING, startMs, 0);
      } else {
        setAxisRest(axis, impact.bound);
      }
      return impact.bound;
    }
    vel[axis] = v;
    anims[axis] = {
      isDecay: true,
      target: projected,
      bounds,
      step: (now) => {
        const elapsedMs = Math.max(0, now - startMs);
        if (impact && elapsedMs >= impact.timeMs) {
          if (bounce) {
            // Critically damped (bounce: 0) wall absorption starting at exact impact time (startMs + impact.timeMs)
            // so the axis overshoots smoothly past impact.bound and returns monotonically without oscillating back inside.
            startSpring(axis, impact.bound, impact.bound, impact.velocity * WALL_IMPACT_DAMPING, startMs + impact.timeMs, 0);
            return Boolean(anims[axis]?.step(now));
          }
          setAxisRest(axis, impact.bound);
          return false;
        }
        const frame = sampleCoastFrame(current, v, elapsedMs, rate);
        if (frame.done) {
          setAxisRest(axis, frame.value);
          return false;
        }
        pos[axis] = raw[axis] = frame.value;
        vel[axis] = frame.velocity;
        return true;
      },
    };
    return clampToBounds(projected, bounds);
  };

  const syncRawFromPos = () => {
    const b = resolveBounds();
    for (const axis of AXES) {
      const bounds = b?.[axis];
      raw[axis] = invertBound(pos[axis], bounds, resolveRubberDim(opts.rubberBand, axis, bounds), axisFloor(axis, b));
    }
  };

  const clampTarget = (axis: AxisKey, value: number, resolvedBounds?: MotionBounds) =>
    clampToBounds(axis === 'scale' ? clampFloor(value, scaleFloorFor(resolvedBounds)) : value, resolvedBounds?.[axis]);

  const resolveAxisTarget = (axis: AxisKey, target: Partial<MotionPose>, b?: MotionBounds): number | undefined => {
    const next = target[axis];
    const rawTarget = next !== undefined ? next : isOut(pos[axis], b?.[axis]) ? pos[axis] : undefined;
    if (rawTarget === undefined || Number.isNaN(rawTarget)) return undefined;
    const clamped = clampTarget(axis, rawTarget, b);
    return Number.isFinite(clamped) ? clamped : undefined;
  };

  const targetBoundsFor = (target: Partial<MotionPose>, baseBounds?: MotionBounds): MotionBounds | undefined => {
    const base = baseBounds ?? resolveBounds();
    if (typeof opts.bounds !== 'function') return base;
    const nextScale = resolveAxisTarget('scale', target, base) ?? pos.scale;
    const nextRot = resolveAxisTarget('rotationRad', target, base) ?? pos.rotationRad;
    return opts.bounds({
      x: finiteOr(target.x, pos.x),
      y: finiteOr(target.y, pos.y),
      scale: nextScale,
      rotationRad: nextRot,
    });
  };

  const reconcileAxis = (axis: AxisKey, b: MotionBounds | undefined, now: number): boolean => {
    const nextBound = b?.[axis];
    const anim = anims[axis];
    if (anim?.isDecay) {
      const boundsChanged = !sameAxisBounds(anim.bounds, nextBound);
      if (boundsChanged && (isOut(pos[axis], nextBound) || isOut(anim.target, nextBound) || anim.bounds !== undefined)) {
        planAxisRelease(axis, vel[axis], now, b, true);
        return true;
      }
      return false;
    }
    if (anim) {
      if (isOut(anim.target, nextBound)) {
        settleAxisTo(axis, clampTarget(axis, anim.target, b), vel[axis], now);
        return true;
      }
      return false;
    }
    if (isOut(pos[axis], nextBound)) {
      settleAxisTo(axis, clampTarget(axis, pos[axis], b), 0, now);
      return true;
    }
    return false;
  };

  const reconcileAxisBounds = (curBounds: MotionBounds | undefined): void => {
    const now = curTime();
    let changed = false;
    // Reconcile scale and rotation first so dynamic bounds(pose) for x/y uses their planned resting targets
    const scaleChanged = reconcileAxis('scale', curBounds, now);
    const rotChanged = reconcileAxis('rotationRad', curBounds, now);
    if (scaleChanged || rotChanged) changed = true;
    const spatialBounds =
      typeof opts.bounds === 'function' &&
      (scaleChanged || rotChanged || anims.scale !== null || anims.rotationRad !== null)
        ? targetBoundsFor(
            {
              scale: anims.scale?.target ?? pos.scale,
              rotationRad: anims.rotationRad?.target ?? pos.rotationRad,
            },
            curBounds,
          )
        : curBounds;
    if (reconcileAxis('x', spatialBounds, now)) changed = true;
    if (reconcileAxis('y', spatialBounds, now)) changed = true;
    if (changed) {
      animGen++;
      ensureRunning();
    }
  };

  const onAbort = () => {
    controller.dispose();
  };

  const bindSignal = (signal?: MotionAbortSignal) => {
    if (activeSignal === signal) return;
    activeSignal?.removeEventListener('abort', onAbort);
    activeSignal = signal;
    if (!signal) return;
    if (signal.aborted) {
      controller.dispose();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  };

  const applyOptionsUpdate = (next: MotionOptions, replace: boolean) => {
    if (disposed) return;
    if (next.ticker && next.ticker !== ticker) {
      // Rebase clock whenever an animation is running — including inside tick() where frameId is temporarily null
      if (frameId !== null || computeAnimPhase() !== 'idle') {
        clockShift += ticker.now() - next.ticker.now();
      } else {
        clockShift = 0;
      }
      if (frameId !== null) ticker.cancelFrame(frameId);
      ticker = next.ticker;
      if (frameId !== null) frameId = ticker.requestFrame(tick);
    }
    opts = replace ? { ...next } : { ...opts, ...next };
    if (replace || 'signal' in next) {
      bindSignal(next.signal);
      if (disposed) return;
    }
    if ((replace || 'bounds' in next) && phase !== 'dragging') {
      const b = resolveBounds();
      syncOverscroll(b);
      reconcileAxisBounds(b);
    }
  };

  const applyAxisBound = (axis: AxisKey, resolved: MotionBounds | undefined): void => {
    const bounds = resolved?.[axis];
    const dim = resolveRubberDim(opts.rubberBand, axis, bounds);
    applyBound(raw[axis], bounds, dim, axisFloor(axis, resolved));
    pos[axis] = boundOut.value;
    // Under hard clamping (rubberBand: false), keep raw pinned to the bound so reversing moves immediately
    if (dim <= 0) raw[axis] = boundOut.value;
    if (axis !== 'rotationRad') over[axis] = boundOut.over;
  };

  const applyMove = (delta: MotionDelta, focal?: MotionFocalAnchor): void => {
    if (disposed) return;
    if (phase !== 'dragging') {
      clearAnims();
      syncRawFromPos();
    }
    phase = 'dragging';

    const dx = finiteOr(delta.deltaX, 0);
    const dy = finiteOr(delta.deltaY, 0);
    const ds = finiteOr(delta.deltaScale, 1);
    const dRot = finiteOr(delta.deltaRotationRad, 0);
    const prevPosX = pos.x;
    const prevPosY = pos.y;
    const prevScale = pos.scale;
    const prevRot = pos.rotationRad;

    let resolved = resolveBounds();
    if (ds > 0 && ds !== 1) raw.scale = Math.max(scaleFloorFor(resolved), raw.scale * ds);
    raw.rotationRad += dRot;

    applyAxisBound('scale', resolved);
    applyAxisBound('rotationRad', resolved);
    // Re-resolve dynamic bounds once after scale/rotation if either changed, preserving 1x bounds() on pan-only moves
    if (pos.scale !== prevScale || pos.rotationRad !== prevRot) {
      resolved = resolveBounds();
    }

    let effDx = dx;
    let effDy = dy;
    if (focal && ds > 0 && prevScale > 0) {
      const actualRatio = pos.scale / prevScale;
      const actualDRot = pos.rotationRad - prevRot;
      const camPrevX = focal.payloadX - dx;
      const camPrevY = focal.payloadY - dy;
      if (
        actualRatio !== ds ||
        actualDRot !== dRot ||
        ((actualRatio !== 1 || actualDRot !== 0) && (camPrevX !== prevPosX || camPrevY !== prevPosY))
      ) {
        const ux = focal.payloadX - focal.anchorX;
        const uy = focal.payloadY - focal.anchorY;
        const invCos = Math.cos(dRot);
        const invSin = Math.sin(dRot);
        const pDx = (ux * invCos + uy * invSin) / ds;
        const pDy = (-ux * invSin + uy * invCos) / ds;
        const [nextX, nextY] = solveFocalTranslation(
          prevPosX,
          prevPosY,
          camPrevX - pDx,
          camPrevY - pDy,
          focal.anchorX,
          focal.anchorY,
          actualRatio,
          actualDRot,
        );
        if (Number.isFinite(nextX) && Number.isFinite(nextY)) {
          effDx = nextX - prevPosX;
          effDy = nextY - prevPosY;
        }
      }
    }

    raw.x += effDx;
    raw.y += effDy;
    applyAxisBound('x', resolved);
    applyAxisBound('y', resolved);
    emitUpdate();
  };

  const controller: MotionController = {
    get state() {
      return snapshot();
    },
    grab() {
      if (disposed) return;
      clearAnims();
      syncRawFromPos();
      phase = 'dragging';
    },
    move(delta) {
      applyMove(delta);
    },
    release(velocity = {}) {
      if (disposed) return;
      clearAnims();
      let vx = finiteOr(velocity.vx, 0);
      let vy = finiteOr(velocity.vy, 0);
      // Clamp 2D fling speed Euclideanly so diagonal flings preserve their exact heading angle
      const speed = Math.hypot(vx, vy);
      if (speed > MAX_FLING_VEL) {
        const scale = MAX_FLING_VEL / speed;
        vx *= scale;
        vy *= scale;
      }
      const now = curTime();
      const curBounds = resolveBounds();
      const settledScale = planAxisRelease('scale', 0, now, curBounds);
      const settledRot = planAxisRelease('rotationRad', 0, now, curBounds);
      // Evaluate dynamic spatial bounds at the planned resting scale & rotation (including snaps)
      const spatialBounds = targetBoundsFor({ scale: settledScale, rotationRad: settledRot }, curBounds);
      planAxisRelease('x', vx, now, spatialBounds);
      planAxisRelease('y', vy, now, spatialBounds);
      ensureRunning();
    },
    fling(velocity) {
      controller.release(velocity);
    },
    animateTo(target, velocity = {}) {
      if (disposed) return;
      const now = curTime();
      const b = targetBoundsFor({
        ...target,
        scale: target.scale ?? anims.scale?.target ?? pos.scale,
        rotationRad: target.rotationRad ?? anims.rotationRad?.target ?? pos.rotationRad,
      });
      let changed = false;

      for (const axis of AXES) {
        if (target[axis] !== undefined) {
          const clamped = resolveAxisTarget(axis, target, b);
          if (clamped === undefined) continue;
          const rawV = axis === 'x' ? (velocity.vx ?? vel.x) : axis === 'y' ? (velocity.vy ?? vel.y) : vel[axis];
          settleAxisTo(axis, clamped, finiteOr(rawV, 0), now);
          changed = true;
        } else if (reconcileAxis(axis, b, now)) {
          changed = true;
        }
      }
      if (changed || phase === 'dragging') {
        animGen++;
        ensureRunning();
      }
    },
    zoomTo(scale, focal, origin) {
      if (disposed || Number.isNaN(scale)) return;
      const b = resolveBounds();
      const s = clampTarget('scale', scale, b);
      if (!Number.isFinite(s)) return;
      if (!focal || !Number.isFinite(focal.x + focal.y)) return controller.animateTo({ scale: s });
      const ratio = s / Math.max(scaleFloorFor(b), pos.scale);
      const fx = focal.x - (origin?.x ?? 0);
      const fy = focal.y - (origin?.y ?? 0);
      controller.animateTo({ x: (pos.x - fx) * ratio + fx, y: (pos.y - fy) * ratio + fy, scale: s });
    },
    jumpTo(target) {
      if (disposed) return;
      clearAnims();
      const prevScale = pos.scale;
      const prevRot = pos.rotationRad;
      const b = targetBoundsFor(target);
      for (const axis of AXES) {
        const clamped = resolveAxisTarget(axis, target, b);
        if (clamped !== undefined) setAxisRest(axis, clamped);
      }
      syncOverscroll(pos.scale === prevScale && pos.rotationRad === prevRot ? b : undefined);
      phase = 'idle';
      emitUpdate();
    },
    updateOptions(next) {
      applyOptionsUpdate(next, false);
    },
    stop() {
      clearAnims();
      phase = 'idle';
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      activeSignal?.removeEventListener('abort', onAbort);
      activeSignal = undefined;
      controller.stop();
      opts = {};
    },
  };

  bindSignal(opts.signal);

  MOTION_BRIDGES.set(controller, {
    setAutoReducedMotion: (value: boolean) => {
      autoReducedMotion = value;
    },
    replaceOptions: (next: MotionOptions) => {
      applyOptionsUpdate(next, true);
    },
    moveWithFocal: (delta: MotionDelta, focal: MotionFocalAnchor) => {
      applyMove(delta, focal);
    },
  });

  return controller;
}
