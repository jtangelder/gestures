import {
  createMotion,
  isMotionController,
  MOTION_INTERNAL_TAG,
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
  onFrame(frame: never, ctx: never): unknown;
  onTimer?(timerId: never, now: number, ctx: never): unknown;
  onActivate?(seed: never, ctx: never): void;
  updateOptions?(options: Readonly<Record<string, unknown>>): void;
  onMetricsChange?(metrics: { readonly reducedMotion?: boolean }): void;
  onCancel(reason: never, ctx: never): void;
  reset(): void;
  onDispose?(): void;
}

/** Structural combinator node shape matching `GestureCombinatorNode`. */
export interface PhysicsCombinatorLike {
  readonly combinator: string;
  readonly children: readonly PhysicsGestureNodeLike[];
}

export type PhysicsGestureNodeLike = PhysicsRecognizerLike | PhysicsCombinatorLike;

interface RecognizerContextLike {
  readonly metrics?: { readonly reducedMotion?: boolean };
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
 * Wraps any recognizer (`pan`, `pinch`, `rotate`, `transform`, `edge`, `quickScale`) or combinator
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
  let motion: MotionController = initExternal ? optionsOrMotion : createMotion(optionsOrMotion);
  // Present iff this wrapper owns `motion`; `undefined` when bound to a caller-managed MotionController
  let sharedOpts: WithPhysicsOptions | undefined = initExternal ? undefined : optionsOrMotion;
  const activeLeaves = new Set<object>();
  let liveLeaves = 0;
  let explicitRm = initExternal
    ? motion[MOTION_INTERNAL_TAG].hasExplicitReducedMotion()
    : optionsOrMotion.reducedMotion !== undefined;
  let syncedRm: boolean | undefined;
  let lastVx = 0;
  let lastVy = 0;
  let lastFrameTime = -Infinity;
  let lastVelTime = -Infinity;
  const VELOCITY_STALE_MS = 40;

  const motionGetState = Object.assign(() => motion.state, { [AUTO_GET_STATE_TAG]: true as const });

  const wrapLeaf = (inner: PhysicsRecognizerLike): PhysicsRecognizerLike => {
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
        motion.move({ deltaX, deltaY, deltaScale, deltaRotationRad });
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
          motion.grab();
        }
        applyPayload(payload);
      } else if (state === 'changed') {
        // One-shot semantic actions (keyboard nudge/zoom/rotate/Home/End) emit 'changed' without 'began'/'ended':
        // release out of 'dragging' into snap/bound settlement immediately when a non-zero delta actually moved motion.
        const oneShot = !activeLeaves.has(leafToken);
        const boundary = payload?.['boundary'];
        if (oneShot && (boundary === 'min' || boundary === 'max')) {
          const inf = boundary === 'min' ? -Infinity : Infinity;
          const axis = unwrapLeafConfig(inner.config)?.['axis'];
          motion.animateTo(axis === 'x' ? { x: inf } : axis === 'y' ? { y: inf } : { x: inf, y: inf });
        } else if (applyPayload(payload) && oneShot && activeLeaves.size === 0) {
          motion.release();
        }
      } else if (state === 'ended' && activeLeaves.delete(leafToken)) {
        applyPayload(payload);
        if (activeLeaves.size === 0) {
          const freshVel = lastFrameTime - lastVelTime <= VELOCITY_STALE_MS;
          motion.release(freshVel ? { vx: lastVx, vy: lastVy } : {});
        }
      }
      lastInnerH?.onSync?.(rawPayload, state);
    };

    const onCancelHandler = (cancelPayload: { readonly reason: string }) => {
      const wasLive = activeLeaves.delete(leafToken);
      if (cancelPayload?.reason === 'disposed') {
        motion.stop();
      } else if (wasLive && activeLeaves.size === 0) {
        motion.release();
      }
      lastInnerH?.onCancel?.(cancelPayload);
    };

    const syncReducedMotion = (rawRes: unknown, ctx?: RecognizerContextLike): unknown => {
      const metricRm = ctx?.metrics?.reducedMotion;
      if (metricRm !== undefined && metricRm !== syncedRm) {
        syncedRm = metricRm;
        if (!explicitRm) motion[MOTION_INTERNAL_TAG].setAutoReducedMotion(metricRm);
      }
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
        return {
          ...(inner.config && 'enabled' in inner.config ? { enabled: inner.config['enabled'] } : {}),
          [PHYSICS_CONFIG_TAG]: [inner.config, sharedOpts, sharedOpts ? undefined : motion] as WrappedTuple,
        } as unknown as Readonly<Record<string, unknown>>;
      },
      updateOptions(next) {
        const wrappedNext = next as unknown as WrappedPhysicsConfig;
        let nextInner: Readonly<Record<string, unknown>> | undefined = next;
        if (wrappedNext && PHYSICS_CONFIG_TAG in wrappedNext) {
          const [innerCfg, nextPhys, nextExtMotion] = wrappedNext[PHYSICS_CONFIG_TAG];
          nextInner = innerCfg;
          if (nextExtMotion) {
            if (nextExtMotion !== motion) {
              const prevMotion = motion;
              const wasOwned = sharedOpts !== undefined;
              if (wasOwned) prevMotion.dispose();
              else if (activeLeaves.size > 0) prevMotion.release();
              motion = nextExtMotion;
              sharedOpts = undefined;
              explicitRm = motion[MOTION_INTERNAL_TAG].hasExplicitReducedMotion();
              if (!explicitRm && syncedRm !== undefined) {
                motion[MOTION_INTERNAL_TAG].setAutoReducedMotion(syncedRm);
              }
              if (activeLeaves.size > 0) motion.grab();
            }
          } else if (nextPhys && nextPhys !== sharedOpts) {
            const wasOwned = sharedOpts !== undefined;
            const prevMotion = motion;
            sharedOpts = nextPhys;
            explicitRm = nextPhys.reducedMotion !== undefined;
            if (wasOwned) {
              motion[MOTION_INTERNAL_TAG].replaceOptions(nextPhys);
            } else {
              if (activeLeaves.size > 0) prevMotion.release();
              motion = createMotion(nextPhys);
              if (activeLeaves.size > 0) motion.grab();
            }
            if (!explicitRm && syncedRm !== undefined) {
              motion[MOTION_INTERNAL_TAG].setAutoReducedMotion(syncedRm);
            }
          }
        }
        if (nextInner !== undefined) {
          inner.updateOptions?.(nextInner);
          ensureTransformStateSync(nextInner);
        }
      },
      onMetricsChange(metrics) {
        syncReducedMotion(undefined, { metrics });
        inner.onMetricsChange?.(metrics);
      },
      onFrame(frame, ctx) {
        const ts = (frame as { readonly timeStamp?: number } | null | undefined)?.timeStamp;
        if (typeof ts === 'number' && Number.isFinite(ts)) lastFrameTime = ts;
        return syncReducedMotion(inner.onFrame(frame, ctx), ctx as unknown as RecognizerContextLike);
      },
      ...(inner.onTimer
        ? {
            onTimer(timerId, now, ctx) {
              if (Number.isFinite(now)) lastFrameTime = now;
              return syncReducedMotion(inner.onTimer?.(timerId, now, ctx), ctx as unknown as RecognizerContextLike);
            },
          }
        : {}),
      onCancel(reason, ctx) {
        inner.onCancel(reason, ctx);
      },
      reset() {
        inner.reset();
      },
      onDispose() {
        activeLeaves.delete(leafToken);
        inner.onDispose?.();
        if (--liveLeaves <= 0) {
          if (sharedOpts) motion.dispose();
          else motion.stop();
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
