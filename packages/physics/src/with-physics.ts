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

interface RecognizerResultLike {
  readonly state: string;
  readonly payload?: Record<string, unknown>;
  readonly cancelReason?: string;
}

interface RecognizerContextLike {
  readonly metrics?: { readonly reducedMotion?: boolean };
}

type WrappedTuple = readonly [
  innerConfig: Readonly<Record<string, unknown>> | undefined,
  physicsOptions: MotionOptions | undefined,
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
  const initPhysicsOpts = external ? undefined : optionsOrMotion;
  const activeLeaves = new Set<object>();
  const leaves = new Set<object>();
  const preserveReset = new Set<object>();
  let explicitRm = external ? Boolean(motion[EXPLICIT_REDUCED_MOTION_TAG]) : optionsOrMotion.reducedMotion !== undefined;
  let syncedRm = false;
  let lastVx = 0;
  let lastVy = 0;

  // Arm all sibling leaves in the subtree so GestureSession's post-cycle maybeResetIdle() does not stop settling animations
  const armIdleReset = () => {
    for (const token of leaves) preserveReset.add(token);
  };

  const motionGetState = Object.assign(() => motion.state, { [AUTO_GET_STATE_TAG]: true as const });

  const wrapLeaf = (inner: PhysicsRecognizerLike): PhysicsRecognizerLike => {
    const leafToken = {};
    leaves.add(leafToken);
    const isQuickScale = inner.kind.endsWith('quick-scale');
    const isTransform = inner.kind === 'transform';
    const ensureTransformStateSync = (cfg?: Readonly<Record<string, unknown>>) => {
      if (!isTransform) return;
      const gs = cfg?.['getState'];
      if (gs === undefined || (typeof gs === 'function' && AUTO_GET_STATE_TAG in gs)) {
        inner.updateOptions?.({ ...(cfg ?? {}), getState: motionGetState });
      }
    };
    ensureTransformStateSync(inner.config);

    let leafState = 'idle';
    let optsSnapshot = initPhysicsOpts;
    let lastInnerH: PhysicsHandlersLike | undefined;
    let cachedHandlers: PhysicsHandlersLike | undefined;

    const applyPayload = (payload?: Record<string, unknown>) => {
      if (!payload) return;
      const deltaX = isQuickScale ? 0 : numOr(payload['deltaX']);
      const deltaY = isQuickScale ? 0 : numOr(payload['deltaY']);
      const deltaScale = numOr(payload['deltaScale'], 1);
      const deltaRotationRad = numOr(payload['deltaRotationRad']);
      if (typeof payload['vx'] === 'number') lastVx = payload['vx'];
      if (typeof payload['vy'] === 'number') lastVy = payload['vy'];
      if (deltaX || deltaY || deltaScale !== 1 || deltaRotationRad) {
        motion.move({ deltaX, deltaY, deltaScale, deltaRotationRad });
      }
    };

    const onSync = (rawPayload: unknown, state: string) => {
      const payload = rawPayload && typeof rawPayload === 'object' ? (rawPayload as Record<string, unknown>) : undefined;
      if (state === 'began') {
        const firstActive = activeLeaves.size === 0;
        activeLeaves.add(leafToken);
        if (firstActive) {
          lastVx = lastVy = 0;
          motion.grab();
        }
        applyPayload(payload);
      } else if (state === 'changed') {
        // One-shot semantic actions (keyboard nudge/zoom/rotate/Home/End) emit 'changed' without 'began'/'ended':
        // preserve running springs across the post-dispatch idle reset and release out of 'dragging' into snap/bound settlement.
        const oneShot = !activeLeaves.has(leafToken);
        if (oneShot) armIdleReset();
        const boundary = payload?.['boundary'];
        if (oneShot && (boundary === 'min' || boundary === 'max')) {
          const inf = boundary === 'min' ? -Infinity : Infinity;
          const axis = inner.config?.['axis'];
          motion.animateTo(axis === 'x' ? { x: inf } : axis === 'y' ? { y: inf } : { x: inf, y: inf });
        } else {
          applyPayload(payload);
          if (oneShot && activeLeaves.size === 0) motion.release();
        }
      } else if (state === 'ended' && activeLeaves.delete(leafToken)) {
        armIdleReset();
        applyPayload(payload);
        if (activeLeaves.size === 0) motion.release({ vx: lastVx, vy: lastVy });
      }
      lastInnerH?.onSync?.(rawPayload, state);
    };

    const onCancelHandler = (cancelPayload: { readonly reason: string }) => {
      const wasLive = activeLeaves.delete(leafToken);
      if (cancelPayload?.reason === 'disposed') {
        preserveReset.clear();
        motion.stop();
      } else if (wasLive && activeLeaves.size === 0) {
        motion.release();
      }
      lastInnerH?.onCancel?.(cancelPayload);
    };

    const trackLifecycle = (rawRes: unknown, ctx?: RecognizerContextLike): unknown => {
      const res = rawRes as RecognizerResultLike | null | undefined;
      if (!res || typeof res !== 'object') return rawRes;

      const metricRm = ctx?.metrics?.reducedMotion;
      if (!explicitRm && metricRm !== undefined && metricRm !== syncedRm) {
        syncedRm = metricRm;
        motion.updateOptions({ reducedMotion: metricRm });
      }

      const st = res.state;
      const wasPossible = leafState === 'possible';
      if (st !== 'unchanged') leafState = st;
      if (st === 'possible' || st === 'began' || (st === 'changed' && activeLeaves.has(leafToken))) {
        preserveReset.delete(leafToken);
      } else if (st === 'ended' || st === 'cancelled' || ((st === 'failed' || st === 'idle') && wasPossible)) {
        armIdleReset();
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
          [PHYSICS_CONFIG_TAG]: [inner.config, optsSnapshot] as WrappedTuple,
        } as unknown as Readonly<Record<string, unknown>>;
      },
      updateOptions(next) {
        const wrappedNext = next as unknown as WrappedPhysicsConfig;
        if (wrappedNext && PHYSICS_CONFIG_TAG in wrappedNext) {
          const [nextInner, nextPhys] = wrappedNext[PHYSICS_CONFIG_TAG];
          if (nextPhys) {
            optsSnapshot = nextPhys;
            explicitRm = nextPhys.reducedMotion !== undefined;
            motion.updateOptions(nextPhys);
          }
          if (nextInner !== undefined) {
            inner.updateOptions?.(nextInner);
            ensureTransformStateSync(nextInner);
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
          preserveReset.clear();
          activeLeaves.delete(leafToken);
          motion.stop();
        } else {
          armIdleReset();
        }
      },
      reset() {
        leafState = 'idle';
        inner.reset();
        if (preserveReset.delete(leafToken)) return;
        // Reset outside a gesture termination cycle indicates session dispose/reconfiguration: stop running ticks
        activeLeaves.delete(leafToken);
        motion.stop();
      },
    };
  };

  const wrapNode = <T extends PhysicsGestureNodeLike>(cur: T): T =>
    isCombinatorNode(cur)
      ? ({ ...cur, children: cur.children.map((child) => wrapNode(child)) } as T)
      : (wrapLeaf(cur) as T);

  return wrapNode(node);
}
