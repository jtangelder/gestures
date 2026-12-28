import {
  createMotion,
  isMotionController,
  moveMotionWithFocal,
  replaceMotionOptions,
  setMotionAutoReducedMotion,
  type MotionController,
  type MotionOptions,
} from './motion-controller.js';

export type WithPhysicsOptions = MotionOptions;

const PHYSICS_CONFIG_TAG: unique symbol = Symbol('gestures.physicsConfig');
const AUTO_GET_STATE_TAG: unique symbol = Symbol('gestures.autoMotionGetState');

/** Structural recognizer shape so @gestures/physics stays standalone with zero @gestures/core imports. */
export interface PhysicsRecognizerLike {
  readonly id: string;
  readonly explicitId?: boolean;
  readonly kind: string;
  readonly policy: object;
  readonly handlers?: object;
  readonly config?: Readonly<Record<string, unknown>>;
  shouldInterceptWheel?(frame: never, ctx: never): 'intercept' | 'passthrough';
  onFrame(frame: never, ctx: never): unknown;
  onTimer?(timerId: never, now: number, ctx: never): unknown;
  onActivate?(seed: never, ctx: never): void;
  isFreshStroke?(frame: never): boolean;
  updateOptions?(options: Readonly<Record<string, unknown>>): void;
  onMetricsChange?(metrics: PhysicsMetricsLike): void;
  onCancel(reason: never, ctx: never): void;
  reset(): void;
  onDispose?(): void;
}

interface PhysicsMetricsLike {
  readonly width?: number;
  readonly height?: number;
  readonly originX?: number;
  readonly originY?: number;
  readonly reducedMotion?: boolean;
}

/** Structural combinator node shape matching `GestureCombinatorNode`. */
export interface PhysicsCombinatorLike {
  readonly combinator: string;
  readonly children: readonly PhysicsGestureNodeLike[];
}

export type PhysicsGestureNodeLike = PhysicsRecognizerLike | PhysicsCombinatorLike;

interface RecognizerContextLike {
  readonly metrics?: PhysicsMetricsLike;
}

type WrappedTuple = readonly [
  innerConfig: Readonly<Record<string, unknown>> | undefined,
  physicsOptions: MotionOptions | undefined,
  externalMotion: MotionController | undefined,
];

interface WrappedPhysicsConfig {
  readonly [PHYSICS_CONFIG_TAG]: WrappedTuple;
}

interface PhysicsHandlersLike {
  readonly onSync?: (payload: unknown, state: string) => void;
  readonly onCancel?: (payload: { readonly reason: string }) => void;
  readonly [key: string]: unknown;
}

function isCombinatorNode(node: PhysicsGestureNodeLike): node is PhysicsCombinatorLike {
  return 'combinator' in node && Array.isArray((node as PhysicsCombinatorLike).children);
}

const numOr = (v: unknown, fb = 0): number => (typeof v === 'number' ? v : fb);

const unwrapLeafConfig = (cfg?: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> | undefined =>
  cfg && 'palmGuard' in cfg && cfg['innerConfig'] && typeof cfg['innerConfig'] === 'object'
    ? (cfg['innerConfig'] as Readonly<Record<string, unknown>>)
    : cfg;

/**
 * Composable physics wrapper matching `withPalmGuard()` and the gesture combinators.
 * Wraps any recognizer (`pan`, `pinch`, `rotate`, `transform`, `quickScale`) or combinator
 * subtree (`simultaneous`, `sequence`, `exclusive`, `race`) with rubber-band bounds, fling decay,
 * snap detents, and spring settlement.
 *
 * Pass either inline `MotionOptions` (auto-managed) or a shared `MotionController` from `createMotion()`
 * when buttons or sibling gestures also need imperative `animateTo()` / `fling()` control.
 */
export function withPhysics<N extends PhysicsGestureNodeLike>(
  node: N,
  optionsOrMotion: WithPhysicsOptions | MotionController = {},
): N {
  const initExternal = isMotionController(optionsOrMotion);
  let motion: MotionController | undefined = initExternal ? optionsOrMotion : undefined;
  // Present iff this wrapper owns `motion`; `undefined` when bound to a caller-managed MotionController
  let sharedOpts: WithPhysicsOptions | undefined = initExternal ? undefined : optionsOrMotion;
  const activeLeaves = new Set<object>();
  let totalLeaves = 0;
  let liveLeaves = 0;
  let lastPose: { readonly x: number; readonly y: number; readonly scale: number; readonly rotationRad: number } | undefined;
  let swapGen = 0;
  let syncedRm: boolean | undefined;
  let metricW = 0;
  let metricH = 0;
  let metricOriginX = 0;
  let metricOriginY = 0;
  let lastVx = 0;
  let lastVy = 0;
  let lastFrameTime = -Infinity;
  let lastVelTime = -Infinity;
  const VELOCITY_STALE_MS = 40;

  const getMotion = (): MotionController => {
    if (!motion) {
      const baseOpts = sharedOpts ?? {};
      motion = createMotion(lastPose ? { ...baseOpts, initial: lastPose } : baseOpts);
      liveLeaves = totalLeaves;
      if (syncedRm !== undefined) setMotionAutoReducedMotion(motion, syncedRm);
    }
    return motion;
  };

  const motionGetState = Object.assign(() => getMotion().state, { [AUTO_GET_STATE_TAG]: true as const });

  const captureMetrics = (metrics?: PhysicsMetricsLike): void => {
    if (!metrics) return;
    if (metrics.width !== undefined) metricW = metrics.width;
    if (metrics.height !== undefined) metricH = metrics.height;
    metricOriginX = metrics.originX ?? 0;
    metricOriginY = metrics.originY ?? 0;
    const metricRm = metrics.reducedMotion;
    if (metricRm !== undefined && metricRm !== syncedRm) {
      syncedRm = metricRm;
      if (motion) setMotionAutoReducedMotion(motion, metricRm);
    }
  };

  const wrapLeaf = (inner: PhysicsRecognizerLike): PhysicsRecognizerLike => {
    totalLeaves++;
    liveLeaves++;
    const leafToken = {};
    const isQuickScale = inner.kind.endsWith('quick-scale');
    const isTransform = inner.kind.endsWith('transform');
    const ensureTransformStateSync = (cfg?: Readonly<Record<string, unknown>>) => {
      if (!isTransform) return;
      const leafCfg = unwrapLeafConfig(cfg);
      const gs = leafCfg?.['getState'];
      if (gs === undefined || (typeof gs === 'function' && AUTO_GET_STATE_TAG in gs)) {
        const patched = { ...(leafCfg ?? {}), getState: motionGetState };
        inner.updateOptions?.(cfg && 'palmGuard' in cfg ? { ...cfg, innerConfig: patched } : patched);
      }
    };
    ensureTransformStateSync(inner.config);

    let lastInnerH: PhysicsHandlersLike | undefined;
    let cachedHandlers: PhysicsHandlersLike | undefined;
    let cachedCfg: Readonly<Record<string, unknown>> | undefined;
    let lastCfgInner: Readonly<Record<string, unknown>> | undefined;
    let lastCfgOpts: WithPhysicsOptions | undefined;
    let lastCfgMotion: MotionController | undefined;

    const resolveTransformOrigin = (): { readonly ox: number; readonly oy: number } => {
      const origin = unwrapLeafConfig(inner.config)?.['origin'];
      if (origin === 'top-left') return { ox: metricOriginX, oy: metricOriginY };
      if (typeof origin === 'object' && origin !== null) {
        const o = origin as { readonly x?: unknown; readonly y?: unknown };
        return { ox: metricOriginX + numOr(o.x), oy: metricOriginY + numOr(o.y) };
      }
      return { ox: metricOriginX + metricW * 0.5, oy: metricOriginY + metricH * 0.5 };
    };

    const applyPayload = (payload?: Record<string, unknown>): boolean => {
      if (!payload) return false;
      const deltaX = isQuickScale ? 0 : numOr(payload['deltaX']);
      const deltaY = isQuickScale ? 0 : numOr(payload['deltaY']);
      const deltaScale = numOr(payload['deltaScale'], 1);
      const deltaRotationRad = numOr(payload['deltaRotationRad']);
      const vx = payload['vx'];
      const vy = payload['vy'];
      if (typeof vx === 'number') {
        lastVx = vx;
        lastVelTime = lastFrameTime;
      }
      if (typeof vy === 'number') {
        lastVy = vy;
        lastVelTime = lastFrameTime;
      }
      if (deltaX || deltaY || deltaScale !== 1 || deltaRotationRad) {
        const delta = { deltaX, deltaY, deltaScale, deltaRotationRad };
        const focalX = payload['focalX'];
        const focalY = payload['focalY'];
        const payloadX = payload['x'];
        const payloadY = payload['y'];
        if (
          isTransform &&
          (deltaScale !== 1 || deltaRotationRad !== 0) &&
          typeof focalX === 'number' &&
          typeof focalY === 'number' &&
          typeof payloadX === 'number' &&
          typeof payloadY === 'number'
        ) {
          const { ox, oy } = resolveTransformOrigin();
          moveMotionWithFocal(getMotion(), delta, {
            anchorX: focalX - ox,
            anchorY: focalY - oy,
            payloadX,
            payloadY,
          });
        } else {
          getMotion().move(delta);
        }
        return true;
      }
      return false;
    };

    const onSync = (rawPayload: unknown, state: string) => {
      const payload = rawPayload && typeof rawPayload === 'object' ? (rawPayload as Record<string, unknown>) : undefined;
      if (state === 'began') {
        const firstActive = activeLeaves.size === 0;
        activeLeaves.add(leafToken);
        if (firstActive) {
          lastVx = lastVy = 0;
          lastVelTime = -Infinity;
          getMotion().grab();
        }
        applyPayload(payload);
      } else if (state === 'changed') {
        // One-shot semantic actions (keyboard nudge/zoom/rotate/Home/End) emit 'changed' without 'began'/'ended':
        // release out of 'dragging' into snap/bound settlement immediately when a non-zero delta actually moved motion.
        const oneShot = !activeLeaves.has(leafToken);
        const boundary = payload?.['boundary'];
        if (oneShot && (boundary === 'min' || boundary === 'max') && activeLeaves.size === 0) {
          const inf = boundary === 'min' ? -Infinity : Infinity;
          const axis = unwrapLeafConfig(inner.config)?.['axis'];
          getMotion().animateTo(axis === 'x' ? { x: inf } : axis === 'y' ? { y: inf } : { x: inf, y: inf });
        } else if (applyPayload(payload) && oneShot && activeLeaves.size === 0) {
          getMotion().release();
        }
      } else if (state === 'ended' && activeLeaves.delete(leafToken)) {
        applyPayload(payload);
        if (activeLeaves.size === 0) {
          const freshVel = lastFrameTime - lastVelTime <= VELOCITY_STALE_MS;
          getMotion().release(freshVel ? { vx: lastVx, vy: lastVy } : {});
        }
      }
      lastInnerH?.onSync?.(rawPayload, state);
    };

    const onCancelHandler = (cancelPayload: { readonly reason: string }) => {
      const wasLive = activeLeaves.delete(leafToken);
      if (cancelPayload?.reason === 'disposed') {
        if (sharedOpts) motion?.stop();
        else if (wasLive && activeLeaves.size === 0) motion?.release();
      } else if (wasLive && activeLeaves.size === 0) {
        motion?.release();
      }
      lastInnerH?.onCancel?.(cancelPayload);
    };

    const syncMetrics = (rawRes: unknown, ctx?: RecognizerContextLike): unknown => {
      captureMetrics(ctx?.metrics);
      return rawRes;
    };

    return {
      ...inner,
      kind: `physics:${inner.kind}`,
      get policy() {
        return inner.policy;
      },
      get handlers() {
        const innerH = inner.handlers as PhysicsHandlersLike | undefined;
        if (!cachedHandlers || innerH !== lastInnerH) {
          lastInnerH = innerH;
          cachedHandlers = { ...innerH, onSync, onCancel: onCancelHandler };
        }
        return cachedHandlers;
      },
      get config() {
        const innerCfg = inner.config;
        const extMotion = sharedOpts ? undefined : motion;
        if (!cachedCfg || innerCfg !== lastCfgInner || sharedOpts !== lastCfgOpts || extMotion !== lastCfgMotion) {
          lastCfgInner = innerCfg;
          lastCfgOpts = sharedOpts;
          lastCfgMotion = extMotion;
          cachedCfg = {
            ...(innerCfg && 'enabled' in innerCfg ? { enabled: innerCfg['enabled'] } : {}),
            [PHYSICS_CONFIG_TAG]: [innerCfg, sharedOpts, extMotion] as WrappedTuple,
          } as unknown as Readonly<Record<string, unknown>>;
        }
        return cachedCfg;
      },
      updateOptions(next) {
        const gen = ++swapGen;
        const wrappedNext = next as unknown as WrappedPhysicsConfig;
        let nextInner: Readonly<Record<string, unknown>> | undefined = next;
        if (wrappedNext && PHYSICS_CONFIG_TAG in wrappedNext) {
          const [innerCfg, nextPhys, nextExtMotion] = wrappedNext[PHYSICS_CONFIG_TAG];
          nextInner = innerCfg;
          if (nextExtMotion) {
            if (nextExtMotion !== motion) {
              const prevMotion = motion;
              const wasOwned = sharedOpts !== undefined;
              const wasActive = activeLeaves.size > 0;
              motion = undefined;
              sharedOpts = undefined;
              lastPose = undefined;
              if (wasOwned) prevMotion?.dispose();
              else if (wasActive) prevMotion?.release();
              if (swapGen !== gen) return;
              motion = nextExtMotion;
              if (syncedRm !== undefined) setMotionAutoReducedMotion(motion, syncedRm);
              if (activeLeaves.size > 0) motion.grab();
            }
          } else if (nextPhys && nextPhys !== sharedOpts) {
            const wasOwned = sharedOpts !== undefined;
            if (wasOwned) {
              sharedOpts = nextPhys;
              if (motion) {
                if (syncedRm !== undefined) setMotionAutoReducedMotion(motion, syncedRm);
                replaceMotionOptions(motion, nextPhys);
                if (swapGen !== gen) return;
              }
            } else {
              const prevMotion = motion;
              const wasActive = activeLeaves.size > 0;
              motion = undefined;
              sharedOpts = undefined;
              if (wasActive) prevMotion?.release();
              if (swapGen !== gen) return;
              sharedOpts = nextPhys;
              if (activeLeaves.size > 0) getMotion().grab();
            }
          }
        }
        if (nextInner !== undefined) {
          inner.updateOptions?.(nextInner);
          ensureTransformStateSync(nextInner);
        }
        cachedCfg = undefined;
      },
      ...(inner.shouldInterceptWheel
        ? {
            shouldInterceptWheel(frame, ctx) {
              return inner.shouldInterceptWheel ? inner.shouldInterceptWheel(frame, ctx) : 'passthrough';
            },
          }
        : {}),
      ...(inner.onActivate
        ? {
            onActivate(seed, ctx) {
              captureMetrics((ctx as unknown as RecognizerContextLike | undefined)?.metrics);
              inner.onActivate?.(seed, ctx);
            },
          }
        : {}),
      onMetricsChange(metrics) {
        captureMetrics(metrics);
        inner.onMetricsChange?.(metrics);
      },
      onFrame(frame, ctx) {
        const ts = (frame as { readonly timeStamp?: number } | null | undefined)?.timeStamp;
        if (typeof ts === 'number' && Number.isFinite(ts)) lastFrameTime = ts;
        return syncMetrics(inner.onFrame(frame, ctx), ctx as unknown as RecognizerContextLike);
      },
      ...(inner.onTimer
        ? {
            onTimer(timerId, now, ctx) {
              if (Number.isFinite(now)) lastFrameTime = now;
              return syncMetrics(inner.onTimer?.(timerId, now, ctx), ctx as unknown as RecognizerContextLike);
            },
          }
        : {}),
      onCancel(reason, ctx) {
        inner.onCancel(reason, ctx);
      },
      reset() {
        const wasLive = activeLeaves.delete(leafToken);
        inner.reset();
        if (wasLive && activeLeaves.size === 0) motion?.release();
      },
      onDispose() {
        const wasActive = activeLeaves.delete(leafToken);
        inner.onDispose?.();
        if (liveLeaves > 0) liveLeaves--;
        if (liveLeaves <= 0 && sharedOpts) {
          if (motion) {
            const s = motion.state;
            lastPose = { x: s.x, y: s.y, scale: s.scale, rotationRad: s.rotationRad };
            const prev = motion;
            motion = undefined;
            prev.dispose();
          }
        } else if (!sharedOpts && wasActive && activeLeaves.size === 0) {
          motion?.release();
        }
      },
    };
  };

  // Mirror @gestures/core's mapGestureTree DFS cycle guard while keeping @gestures/physics standalone
  const visiting = new Set<PhysicsCombinatorLike>();
  const wrapNode = <T extends PhysicsGestureNodeLike>(cur: T): T => {
    if (!isCombinatorNode(cur)) return wrapLeaf(cur) as T;
    if (visiting.has(cur)) {
      throw new Error(`Cycle detected in gesture combinator graph at "${cur.combinator}"`);
    }
    visiting.add(cur);
    try {
      return { ...cur, children: cur.children.map((child) => wrapNode(child)) } as T;
    } finally {
      visiting.delete(cur);
    }
  };

  return wrapNode(node);
}
