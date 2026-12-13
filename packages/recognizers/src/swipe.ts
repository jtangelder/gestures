import type {
  ActivationSeed,
  DirectContact,
  GestureHandlers,
  InputFrame,
  LogicalDeltas,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  RecognizerState,
  SurfacePolicyRequirements,
  VelocityStrategy,
} from '@gestures/core';
import { impulse, VelocityEngine } from '@gestures/core/velocity';
import { centroidOf, makeRecognizerId } from './shared.js';

export type SwipeDirection = 'left' | 'right' | 'up' | 'down';

export interface SwipePayload {
  readonly direction: SwipeDirection;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly vx: number;
  readonly vy: number;
  readonly speed: number;
  readonly durationMs: number;
  readonly logical: LogicalDeltas;
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface SwipeOptions {
  readonly id?: string;
  readonly directions?: readonly SwipeDirection[];
  readonly pointers?: number;
  readonly minDistancePx?: number;
  readonly minVelocityPxPerSec?: number;
  readonly maxDurationMs?: number;
  readonly maxAngleDeg?: number;
  /**
   * When `true` (default), enforces 4-gate start-to-end displacement alignment and T26 reversal abort.
   * Set to `false` when composing `simultaneous(pan, swipe)` so a fast release at the end of a curved
   * or direction-changing pan still recognizes in the release velocity direction.
   */
  readonly requireDisplacementAlignment?: boolean;
  readonly velocityStrategy?: VelocityStrategy;
  readonly onRecognize?: (payload: SwipePayload) => void;
  readonly onSync?: (payload: SwipePayload, state: RecognizerState) => void;
}

/** 4-gate swipe recognizer (distance, velocity, duration, cone + velocity-displacement reversal abort). */
export function swipe(options: SwipeOptions = {}): Recognizer<SwipePayload> {
  const { id, explicitId } = makeRecognizerId('swipe', options.id);
  let cfg: SwipeOptions = { ...options };
  // Align mouse button release gap tolerance with pan's 80ms window while keeping crisp 40ms touch stop detection
  const vel = new VelocityEngine({
    strategy: cfg.velocityStrategy ?? impulse(),
    minSpeed: 0,
    mouseLiftGapToleranceMs: 80,
  });

  let tracking = false;
  let moved = false;
  let startTime = 0;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastY = 0;
  let pathDist = 0;
  let deviceKind = 'touch';

  const reset = () => {
    tracking = false;
    moved = false;
    startTime = startX = startY = lastX = lastY = pathDist = 0;
    vel.reset();
  };

  const startTracking = (contacts: readonly DirectContact[], timeStamp: number) => {
    const pos = centroidOf(contacts);
    tracking = true;
    moved = false;
    startTime = timeStamp;
    startX = lastX = pos.x;
    startY = lastY = pos.y;
    pathDist = 0;
    deviceKind = contacts[0]?.deviceKind ?? 'touch';
    vel.reset();
    vel.addSample(timeStamp, pos.x, pos.y);
  };

  const handlers: GestureHandlers<SwipePayload> = {
    onRecognize: (p) => cfg.onRecognize?.(p),
    onSync: (p, s) => cfg.onSync?.(p, s),
  };

  return {
    id,
    explicitId,
    kind: 'swipe',
    get policy(): SurfacePolicyRequirements {
      const dirs = cfg.directions ?? ['left', 'right', 'up', 'down'];
      const hasX = dirs.includes('left') || dirs.includes('right');
      const hasY = dirs.includes('up') || dirs.includes('down');
      return {
        claimPanX: hasX,
        claimPanY: hasY,
        minContacts: cfg.pointers ?? 1,
      };
    },
    handlers,
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...cfg, ...(next as SwipeOptions) };
    },
    onActivate(seed: ActivationSeed) {
      reset();
      if (seed.activeContacts.length === (cfg.pointers ?? 1)) {
        startTracking(seed.activeContacts, seed.timeStamp);
      }
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<SwipePayload> {
      if (frame.kind !== 'direct') return { state: tracking ? 'possible' : 'idle' };
      const targetPtrs = cfg.pointers ?? 1;

      if (frame.phase === 'down') {
        if (frame.active.length > targetPtrs) {
          reset();
          return { state: 'failed' };
        }
        if (frame.active.length === targetPtrs) {
          startTracking(frame.active, frame.timeStamp);
        }
        return { state: 'possible' };
      }

      if (frame.phase === 'move' || frame.phase === 'chord') {
        if (!tracking) return { state: 'idle' };
        const pos = centroidOf(frame.active);
        pathDist += Math.hypot(pos.x - lastX, pos.y - lastY);
        lastX = pos.x;
        lastY = pos.y;
        moved = true;
        if (frame.active.length === 1 && frame.coalesced.length > 0) {
          let lastSampleT = -Infinity;
          for (let i = 0; i < frame.coalesced.length; i++) {
            const s = frame.coalesced[i];
            if (s) {
              vel.addSample(s.timeStamp, s.x, s.y);
              lastSampleT = s.timeStamp;
            }
          }
          if (frame.timeStamp > lastSampleT) {
            vel.addSample(frame.timeStamp, pos.x, pos.y);
          }
        } else {
          vel.addSample(frame.timeStamp, pos.x, pos.y);
        }
        if (frame.timeStamp - startTime > (cfg.maxDurationMs ?? 500)) {
          reset();
          return { state: 'failed' };
        }
        return { state: 'possible' };
      }

      if (frame.phase === 'up') {
        if (!tracking) return { state: 'idle' };
        const up = frame.changed[0];
        if (up) {
          pathDist += Math.hypot(up.x - lastX, up.y - lastY);
          lastX = up.x;
          lastY = up.y;
          // Discard capacitive lift-off peel on pointerup when move samples exist (T31)
          if (!moved) vel.addSample(frame.timeStamp, up.x, up.y);
        }
        if (frame.active.length > 0) return { state: 'possible' };

        const dur = frame.timeStamp - startTime;
        const dx = lastX - startX;
        const dy = lastY - startY;
        const dist = Math.hypot(dx, dy);
        const travelled = pathDist;
        vel.endSample(frame.timeStamp, deviceKind === 'mouse');
        const v = vel.compute(frame.timeStamp, deviceKind === 'mouse');
        reset();

        const minDist = cfg.minDistancePx ?? 30;
        const minVel = cfg.minVelocityPxPerSec ?? 300;
        const maxDur = cfg.maxDurationMs ?? 500;
        const maxDeg = cfg.maxAngleDeg ?? 35;
        const tanMax = maxDeg >= 45 ? Infinity : Math.tan((maxDeg * Math.PI) / 180);
        const dirs = cfg.directions ?? ['left', 'right', 'up', 'down'];
        const alignDisplacement = cfg.requireDisplacementAlignment ?? true;

        if (dur > maxDur || (alignDisplacement ? dist : travelled) < minDist) return { state: 'failed' };

        let direction: SwipeDirection;
        if (alignDisplacement) {
          const horiz = Math.abs(dx) >= Math.abs(dy);
          const primaryDisp = horiz ? dx : dy;
          const perpDisp = horiz ? dy : dx;
          const primaryVel = horiz ? v.vx : v.vy;

          // Cone gate + T26 velocity-displacement reversal abort + speed gate
          if (Math.abs(perpDisp) > Math.abs(primaryDisp) * tanMax) return { state: 'failed' };
          if (primaryVel * primaryDisp <= 0 || Math.abs(primaryVel) < minVel) return { state: 'failed' };
          direction = horiz ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'down' : 'up';
        } else {
          // Release-velocity evaluation: allows a swipe/fling at the end of any freeform or curved pan
          const horiz = Math.abs(v.vx) >= Math.abs(v.vy);
          const primaryVel = horiz ? v.vx : v.vy;
          const perpVel = horiz ? v.vy : v.vx;
          if (v.speed < minVel || Math.abs(perpVel) > Math.abs(primaryVel) * tanMax) return { state: 'failed' };
          direction = horiz ? (v.vx > 0 ? 'right' : 'left') : v.vy > 0 ? 'down' : 'up';
        }
        if (!dirs.includes(direction)) return { state: 'failed' };

        return {
          state: 'ended',
          payload: {
            direction,
            deltaX: dx,
            deltaY: dy,
            vx: v.vx,
            vy: v.vy,
            speed: v.speed,
            durationMs: dur,
            logical: ctx.projectLogical(dx, dy),
            timeStamp: frame.timeStamp,
            isTrusted: frame.isTrusted,
          },
        };
      }

      if (frame.phase === 'cancel') {
        reset();
        return { state: 'failed' };
      }

      return { state: tracking ? 'possible' : 'idle' };
    },
    onCancel() {
      reset();
    },
    reset,
  };
}
