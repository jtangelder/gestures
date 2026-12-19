import {
  createMotion,
  EXPLICIT_REDUCED_MOTION_TAG,
  isMotionController,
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
  onCancel(reason: never, ctx: never): void;
  reset(): void;
}

/** Structural combinator node shape matching `GestureCombinatorNode`. */
export interface PhysicsCombinatorLike {
  readonly combinator: string;
  readonly children: readonly PhysicsGestureNodeLike[];
}

export type PhysicsGestureNodeLike = PhysicsRecognizerLike | PhysicsCombinatorLike;

interface SharedPhysicsBinding {
  readonly motion: MotionController;
  readonly activeLeaves: Set<object>;
  hasExplicitReducedMotion: boolean;
  lastSyncedReducedMotion: boolean;
  lastVx: number;
  lastVy: number;
}

interface RecognizerResultLike {
  readonly state: string;
  readonly payload?: Record<string, unknown>;
  readonly cancelReason?: string;
}

interface RecognizerContextLike {
  readonly metrics?: { readonly reducedMotion?: boolean };
}

interface WrappedPhysicsConfig {
  readonly [PHYSICS_CONFIG_TAG]: true;
  readonly innerConfig?: Readonly<Record<string, unknown>> | undefined;
  readonly physicsOptions?: MotionOptions | undefined;
}

interface PhysicsHandlersLike {
  readonly onSync?: (payload: unknown, state: string) => void;
  readonly onCancel?: (payload: { readonly reason: string }) => void;
  readonly [key: string]: unknown;
}

function isCombinatorNode(node: PhysicsGestureNodeLike): node is PhysicsCombinatorLike {
  return 'combinator' in node && Array.isArray((node as PhysicsCombinatorLike).children);
}

function wrapPhysicsLeaf(
  inner: PhysicsRecognizerLike,
  shared: SharedPhysicsBinding,
  physicsOptions?: MotionOptions,
): PhysicsRecognizerLike {
  const leafToken = {};
  const isQuickScale = inner.kind.endsWith('quick-scale');
  const isTransform = inner.kind === 'transform';
  const motionGetState = Object.assign(() => shared.motion.state, { [AUTO_GET_STATE_TAG]: true as const });
  const ensureTransformStateSync = (cfg?: Readonly<Record<string, unknown>>) => {
    if (!isTransform) return;
    const gs = cfg?.['getState'];
    if (gs === undefined || (typeof gs === 'function' && AUTO_GET_STATE_TAG in gs)) {
      inner.updateOptions?.({ ...(cfg ?? {}), getState: motionGetState });
    }
  };
  ensureTransformStateSync(inner.config);

  let leafState = 'idle';
  let expectIdleReset = false;
  let optsSnapshot = physicsOptions;
  let lastInnerH: PhysicsHandlersLike | undefined;
  let cachedHandlers: PhysicsHandlersLike | undefined;

  const applyPayload = (payload: Record<string, unknown> | undefined) => {
    if (!payload) return;
    const hasSpatial =
      'deltaX' in payload ||
      'deltaY' in payload ||
      'deltaScale' in payload ||
      'deltaRotationRad' in payload;
    if (!hasSpatial) return;

    const deltaX = !isQuickScale && typeof payload['deltaX'] === 'number' ? payload['deltaX'] : 0;
    const deltaY = !isQuickScale && typeof payload['deltaY'] === 'number' ? payload['deltaY'] : 0;
    const deltaScale = typeof payload['deltaScale'] === 'number' ? payload['deltaScale'] : 1;
    const deltaRotationRad = typeof payload['deltaRotationRad'] === 'number' ? payload['deltaRotationRad'] : 0;

    if (typeof payload['vx'] === 'number') shared.lastVx = payload['vx'];
    if (typeof payload['vy'] === 'number') shared.lastVy = payload['vy'];

    if (deltaX !== 0 || deltaY !== 0 || deltaScale !== 1 || deltaRotationRad !== 0) {
      shared.motion.move({ deltaX, deltaY, deltaScale, deltaRotationRad });
    }
  };

  const onSync = (rawPayload: unknown, state: string) => {
    const payload = rawPayload && typeof rawPayload === 'object' ? (rawPayload as Record<string, unknown>) : undefined;
    if (state === 'began') {
      const firstActive = shared.activeLeaves.size === 0;
      shared.activeLeaves.add(leafToken);
      if (firstActive) {
        shared.lastVx = 0;
        shared.lastVy = 0;
        shared.motion.grab();
      }
      applyPayload(payload);
    } else if (state === 'changed') {
      applyPayload(payload);
    } else if (state === 'ended' && shared.activeLeaves.delete(leafToken)) {
      applyPayload(payload);
      if (shared.activeLeaves.size === 0) {
        shared.motion.release({ vx: shared.lastVx, vy: shared.lastVy });
      }
    }
    lastInnerH?.onSync?.(rawPayload, state);
  };

  const onCancelHandler = (cancelPayload: { readonly reason: string }) => {
    const wasLive = shared.activeLeaves.delete(leafToken);
    if (cancelPayload?.reason === 'disposed') {
      shared.motion.stop();
    } else if (wasLive && shared.activeLeaves.size === 0) {
      shared.motion.release({ vx: 0, vy: 0 });
    }
    lastInnerH?.onCancel?.(cancelPayload);
  };

  const trackLifecycle = (rawRes: unknown, ctx?: RecognizerContextLike): unknown => {
    const res = rawRes as RecognizerResultLike | null | undefined;
    if (!res || typeof res !== 'object') return rawRes;

    const metricRm = ctx?.metrics?.reducedMotion;
    if (!shared.hasExplicitReducedMotion && metricRm !== undefined && metricRm !== shared.lastSyncedReducedMotion) {
      shared.lastSyncedReducedMotion = metricRm;
      shared.motion.updateOptions({ reducedMotion: metricRm });
    }

    const st = res.state;
    const wasPossible = leafState === 'possible';
    if (st !== 'unchanged') leafState = st;
    if (st === 'possible' || st === 'began' || st === 'changed') {
      expectIdleReset = false;
    } else if (st === 'ended' || st === 'cancelled' || ((st === 'failed' || st === 'idle') && wasPossible)) {
      expectIdleReset = true;
    }
    return rawRes;
  };

  const wrapped: PhysicsRecognizerLike = {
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
        [PHYSICS_CONFIG_TAG]: true,
        innerConfig: inner.config,
        physicsOptions: optsSnapshot,
      } as unknown as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      const wrappedNext = next as unknown as WrappedPhysicsConfig;
      if (wrappedNext && PHYSICS_CONFIG_TAG in wrappedNext) {
        if (wrappedNext.physicsOptions) {
          optsSnapshot = wrappedNext.physicsOptions;
          shared.hasExplicitReducedMotion = wrappedNext.physicsOptions.reducedMotion !== undefined;
          shared.motion.updateOptions(wrappedNext.physicsOptions);
        }
        if (wrappedNext.innerConfig !== undefined) {
          inner.updateOptions?.(wrappedNext.innerConfig);
          ensureTransformStateSync(wrappedNext.innerConfig);
        }
      } else {
        inner.updateOptions?.(next);
        ensureTransformStateSync(next);
      }
    },
    onFrame(frame, ctx) {
      return trackLifecycle(inner.onFrame(frame, ctx), ctx as unknown as RecognizerContextLike);
    },
    ...(inner.onTimer
      ? {
          onTimer(timerId, now, ctx) {
            return trackLifecycle(inner.onTimer?.(timerId, now, ctx), ctx as unknown as RecognizerContextLike);
          },
        }
      : {}),
    onCancel(reason, ctx) {
      leafState = 'idle';
      inner.onCancel(reason, ctx);
      if ((reason as unknown as string) === 'disposed') {
        expectIdleReset = false;
        shared.activeLeaves.delete(leafToken);
        shared.motion.stop();
      } else {
        expectIdleReset = true;
      }
    },
    reset() {
      leafState = 'idle';
      inner.reset();
      if (expectIdleReset) {
        expectIdleReset = false;
        return;
      }
      // Reset outside a gesture termination cycle indicates session dispose/reconfiguration: stop running ticks
      shared.activeLeaves.delete(leafToken);
      shared.motion.stop();
    },
  };

  return wrapped;
}

function wrapPhysicsNode<N extends PhysicsGestureNodeLike>(
  node: N,
  shared: SharedPhysicsBinding,
  physicsOptions?: MotionOptions,
): N {
  if (isCombinatorNode(node)) {
    return {
      ...node,
      children: node.children.map((child) => wrapPhysicsNode(child, shared, physicsOptions)),
    };
  }
  return wrapPhysicsLeaf(node, shared, physicsOptions) as N;
}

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
  const external = isMotionController(optionsOrMotion);
  const motion = external ? optionsOrMotion : createMotion(optionsOrMotion);
  const physicsOptions = external ? undefined : optionsOrMotion;
  const shared: SharedPhysicsBinding = {
    motion,
    activeLeaves: new Set(),
    hasExplicitReducedMotion: external
      ? Boolean(motion[EXPLICIT_REDUCED_MOTION_TAG])
      : optionsOrMotion.reducedMotion !== undefined,
    lastSyncedReducedMotion: false,
    lastVx: 0,
    lastVy: 0,
  };
  return wrapPhysicsNode(node, shared, physicsOptions);
}
