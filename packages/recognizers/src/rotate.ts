import type {
  CancelReason,
  GestureHandlers,
  InputFrame,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  RecognizerState,
  SurfacePolicyRequirements,
} from '@gestures/core';
import { MultiTouchGeometry } from '@gestures/core/geometry';
import { makeRecognizerId } from './shared.js';

const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

export interface RotatePayload {
  readonly rotationRad: number;
  readonly deltaRotationRad: number;
  readonly rotationDeg: number;
  readonly focalX: number;
  readonly focalY: number;
  readonly pointers: number;
  readonly modality: 'direct' | 'indirect' | 'semantic';
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface RotateOptions {
  readonly id?: string;
  readonly minSpanPx?: number;
  readonly arcSlopPx?: number;
  readonly minAngleDeg?: number;
  readonly maxAngleDeg?: number;
  readonly acceptIndirect?: boolean;
  readonly acceptSemantic?: boolean;
  readonly onStart?: (payload: RotatePayload) => void;
  readonly onMove?: (payload: RotatePayload) => void;
  readonly onEnd?: (payload: RotatePayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSync?: (payload: RotatePayload, state: RecognizerState) => void;
}

/** Direct Procrustes rotate with [6deg, 45deg] clamped circumference arc threshold + Safari/semantic rotation. */
export function rotate(options: RotateOptions = {}): Recognizer<RotatePayload> {
  const { id, explicitId } = makeRecognizerId('rotate', options.id);
  let cfg: RotateOptions = { ...options };
  const geom = new MultiTouchGeometry({ minSpanPx: cfg.minSpanPx ?? 16 });

  let phase: 'idle' | 'possible' | 'active' = 'idle';
  let lastRot = 0;
  let lastFocalX = 0;
  let lastFocalY = 0;
  let indirectActive = false;

  const reset = () => {
    geom.reset();
    phase = 'idle';
    lastRot = lastFocalX = lastFocalY = 0;
    indirectActive = false;
  };

  const handlers: GestureHandlers<RotatePayload> = {
    onStart: (p) => cfg.onStart?.(p),
    onMove: (p) => cfg.onMove?.(p),
    onEnd: (p) => cfg.onEnd?.(p),
    onCancel: (p) => cfg.onCancel?.(p),
    onSync: (p, s) => cfg.onSync?.(p, s),
  };

  return {
    id,
    explicitId,
    kind: 'rotate',
    get policy(): SurfacePolicyRequirements {
      return {
        claimPinchZoom: true,
        requireSafariGesture: cfg.acceptIndirect !== false,
        minContacts: 2,
      };
    },
    handlers,
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...cfg, ...(next as RotateOptions) };
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<RotatePayload> {
      if (frame.kind === 'semantic') {
        if (frame.action === 'rotate' && cfg.acceptSemantic !== false) {
          lastRot += frame.deltaRotationRad;
          return {
            state: 'changed',
            payload: {
              rotationRad: lastRot,
              deltaRotationRad: frame.deltaRotationRad,
              rotationDeg: lastRot * RAD_TO_DEG,
              focalX: ctx.metrics.width * 0.5,
              focalY: ctx.metrics.height * 0.5,
              pointers: 0,
              modality: 'semantic',
              timeStamp: frame.timeStamp,
              isTrusted: frame.isTrusted,
            },
          };
        }
        return { state: phase === 'active' ? 'changed' : 'idle' };
      }

      if (
        frame.kind === 'indirect' &&
        cfg.acceptIndirect !== false &&
        (frame.modality === 'rotate' || (frame.modality === 'pinch' && frame.deltaRotationRad !== undefined))
      ) {
        if (phase === 'active' && !indirectActive) return { state: 'changed' };
        const dRot = frame.modality === 'rotate' ? frame.deltaRotationRad : (frame.deltaRotationRad ?? 0);
        if (frame.phase === 'cancel') {
          const was = indirectActive;
          reset();
          return { state: was ? 'cancelled' : 'failed' };
        }
        if (frame.phase === 'end') {
          if (!indirectActive) return { state: 'idle' };
          const payload: RotatePayload = {
            rotationRad: lastRot,
            deltaRotationRad: 0,
            rotationDeg: lastRot * RAD_TO_DEG,
            focalX: frame.x,
            focalY: frame.y,
            pointers: 0,
            modality: 'indirect',
            timeStamp: frame.timeStamp,
            isTrusted: frame.isTrusted,
          };
          reset();
          return { state: 'ended', payload };
        }
        const first = !indirectActive;
        indirectActive = true;
        phase = 'active';
        lastRot = frame.modality === 'rotate' ? frame.rotationRad : lastRot + dRot;
        lastFocalX = frame.x;
        lastFocalY = frame.y;
        return {
          state: first ? 'began' : 'changed',
          payload: {
            rotationRad: lastRot,
            deltaRotationRad: dRot,
            rotationDeg: lastRot * RAD_TO_DEG,
            focalX: frame.x,
            focalY: frame.y,
            pointers: 0,
            modality: 'indirect',
            timeStamp: frame.timeStamp,
            isTrusted: frame.isTrusted,
          },
        };
      }

      if (frame.kind !== 'direct') return { state: phase === 'active' ? 'changed' : 'idle' };
      if (indirectActive) return { state: 'changed' };

      if (frame.phase === 'down') {
        if (frame.active.length >= 2) {
          const snap = geom.update(frame.active);
          if (phase === 'idle') phase = 'possible';
          lastFocalX = snap.centroidX;
          lastFocalY = snap.centroidY;
        }
        return { state: phase === 'active' ? 'changed' : phase };
      }

      if (frame.phase === 'move') {
        if (frame.active.length < 2) return { state: phase === 'active' ? 'changed' : phase };
        const snap = geom.update(frame.active);
        lastFocalX = snap.centroidX;
        lastFocalY = snap.centroidY;
        lastRot = snap.rotationRad;

        if (phase === 'idle') {
          phase = 'possible';
          return { state: 'possible' };
        }
        if (phase === 'possible') {
          const arc = (cfg.arcSlopPx ?? 12) / Math.max(1, ctx.metrics.visualScale);
          const minRad = (cfg.minAngleDeg ?? 6) * DEG_TO_RAD;
          const maxRad = (cfg.maxAngleDeg ?? 45) * DEG_TO_RAD;
          const radius = Math.max(snap.span * 0.5, 1);
          const threshold = Math.min(maxRad, Math.max(minRad, arc / radius));
          if (Math.abs(snap.rotationRad) < threshold) return { state: 'possible' };
          phase = 'active';
          for (const c of frame.active) ctx.requestCapture(c.epoch);
          return {
            state: 'began',
            payload: {
              rotationRad: snap.rotationRad,
              deltaRotationRad: snap.deltaRotationRad,
              rotationDeg: snap.rotationRad * RAD_TO_DEG,
              focalX: snap.centroidX,
              focalY: snap.centroidY,
              pointers: frame.active.length,
              modality: 'direct',
              timeStamp: frame.timeStamp,
              isTrusted: frame.isTrusted,
            },
          };
        }
        return {
          state: 'changed',
          payload: {
            rotationRad: snap.rotationRad,
            deltaRotationRad: snap.deltaRotationRad,
            rotationDeg: snap.rotationRad * RAD_TO_DEG,
            focalX: snap.centroidX,
            focalY: snap.centroidY,
            pointers: frame.active.length,
            modality: 'direct',
            timeStamp: frame.timeStamp,
            isTrusted: frame.isTrusted,
          },
        };
      }

      if (frame.phase === 'up') {
        if (frame.active.length >= 2) {
          geom.update(frame.active);
          return { state: phase === 'active' ? 'changed' : 'possible' };
        }
        if (phase === 'active') {
          const payload: RotatePayload = {
            rotationRad: lastRot,
            deltaRotationRad: 0,
            rotationDeg: lastRot * RAD_TO_DEG,
            focalX: lastFocalX,
            focalY: lastFocalY,
            pointers: frame.active.length,
            modality: 'direct',
            timeStamp: frame.timeStamp,
            isTrusted: frame.isTrusted,
          };
          reset();
          return { state: 'ended', payload };
        }
        reset();
        return { state: 'failed' };
      }

      if (frame.phase === 'cancel') {
        const was = phase === 'active';
        reset();
        return { state: was ? 'cancelled' : 'failed' };
      }

      return { state: phase === 'active' ? 'changed' : phase };
    },
    onCancel() {
      reset();
    },
    reset,
  };
}
