import type {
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
  readonly velocityStrategy?: VelocityStrategy;
  readonly onRecognize?: (payload: SwipePayload) => void;
  readonly onSync?: (payload: SwipePayload, state: RecognizerState) => void;
}

/** 4-gate swipe recognizer (distance, velocity, duration, cone + velocity-displacement reversal abort). */
export function swipe(options: SwipeOptions = {}): Recognizer<SwipePayload> {
  const { id, explicitId } = makeRecognizerId('swipe', options.id);
  let cfg: SwipeOptions = { ...options };
  const vel = new VelocityEngine({ strategy: cfg.velocityStrategy ?? impulse(), minSpeed: 0 });

  let tracking = false;
  let moved = false;
  let startTime = 0;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastY = 0;
  let deviceKind = 'touch';

  const reset = () => {
    tracking = false;
    moved = false;
    startTime = startX = startY = lastX = lastY = 0;
    vel.reset();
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
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<SwipePayload> {
      if (frame.kind !== 'direct') return { state: tracking ? 'possible' : 'idle' };
      const targetPtrs = cfg.pointers ?? 1;

      if (frame.phase === 'down') {
        if (frame.active.length > targetPtrs) {
          reset();
          return { state: 'failed' };
        }
        if (frame.active.length === targetPtrs) {
          const pos = centroidOf(frame.active);
          tracking = true;
          moved = false;
          startTime = frame.timeStamp;
          startX = lastX = pos.x;
          startY = lastY = pos.y;
          deviceKind = frame.active[0]?.deviceKind ?? 'touch';
          vel.reset();
          vel.addSample(frame.timeStamp, pos.x, pos.y);
        }
        return { state: 'possible' };
      }

      if (frame.phase === 'move' || frame.phase === 'chord') {
        if (!tracking) return { state: 'idle' };
        const pos = centroidOf(frame.active);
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
        vel.endSample(frame.timeStamp, deviceKind === 'mouse');
        const v = vel.compute(frame.timeStamp, deviceKind === 'mouse');
        reset();

        const minDist = cfg.minDistancePx ?? 30;
        const minVel = cfg.minVelocityPxPerSec ?? 300;
        const maxDur = cfg.maxDurationMs ?? 500;
        const tanMax = Math.tan(((cfg.maxAngleDeg ?? 35) * Math.PI) / 180);
        const dirs = cfg.directions ?? ['left', 'right', 'up', 'down'];

        if (dur > maxDur || dist < minDist) return { state: 'failed' };

        const horiz = Math.abs(dx) >= Math.abs(dy);
        const primaryDisp = horiz ? dx : dy;
        const perpDisp = horiz ? dy : dx;
        const primaryVel = horiz ? v.vx : v.vy;

        // Cone gate + T26 velocity-displacement reversal abort + speed gate
        if (Math.abs(perpDisp) > Math.abs(primaryDisp) * tanMax) return { state: 'failed' };
        if (primaryVel * primaryDisp <= 0 || Math.abs(primaryVel) < minVel) return { state: 'failed' };

        const direction: SwipeDirection = horiz ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'down' : 'up';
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
