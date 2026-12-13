import type {
  CancelReason,
  GestureHandlers,
  IndirectPinchFrame,
  IndirectScrollFrame,
  InputFrame,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  RecognizerState,
  SurfacePolicyRequirements,
} from '@gestures/core';
import { MultiTouchGeometry } from '@gestures/core/geometry';
import { makeRecognizerId } from './shared.js';

export interface PinchPayload {
  readonly scale: number;
  readonly deltaScale: number;
  readonly focalX: number;
  readonly focalY: number;
  readonly span: number;
  readonly pointers: number;
  readonly modality: 'direct' | 'indirect' | 'semantic';
  readonly isDiscrete: boolean;
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface PinchOptions {
  readonly id?: string;
  readonly minSpanPx?: number;
  readonly slopPx?: number;
  readonly scaleThreshold?: number;
  readonly acceptIndirect?: boolean;
  readonly acceptSemantic?: boolean;
  readonly onStart?: (payload: PinchPayload) => void;
  readonly onMove?: (payload: PinchPayload) => void;
  readonly onEnd?: (payload: PinchPayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSync?: (payload: PinchPayload, state: RecognizerState) => void;
}

/** Direct RMS-span + indirect trackpad/Safari + semantic pinch recognizer with staggered 2F promotion. */
export function pinch(options: PinchOptions = {}): Recognizer<PinchPayload> {
  const { id, explicitId } = makeRecognizerId('pinch', options.id);
  let cfg: PinchOptions = { ...options };
  const geom = new MultiTouchGeometry({ minSpanPx: cfg.minSpanPx ?? 16 });

  let phase: 'idle' | 'possible' | 'active' = 'idle';
  let startSpan = 0;
  let lastScale = 1;
  let lastFocalX = 0;
  let lastFocalY = 0;
  let indirectActive = false;

  const reset = () => {
    geom.reset();
    phase = 'idle';
    startSpan = 0;
    lastScale = 1;
    lastFocalX = lastFocalY = 0;
    indirectActive = false;
  };

  const handlers: GestureHandlers<PinchPayload> = {
    onStart: (p) => cfg.onStart?.(p),
    onMove: (p) => cfg.onMove?.(p),
    onEnd: (p) => cfg.onEnd?.(p),
    onCancel: (p) => cfg.onCancel?.(p),
    onSync: (p, s) => cfg.onSync?.(p, s),
  };

  return {
    id,
    explicitId,
    kind: 'pinch',
    get policy(): SurfacePolicyRequirements {
      return {
        claimPinchZoom: true,
        requireTick1Wheel: cfg.acceptIndirect !== false,
        requireSafariGesture: cfg.acceptIndirect !== false,
        minContacts: 2,
      };
    },
    handlers,
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...cfg, ...(next as PinchOptions) };
    },
    shouldInterceptWheel(frame: IndirectScrollFrame | IndirectPinchFrame): 'intercept' | 'passthrough' {
      return cfg.acceptIndirect !== false && frame.modality === 'pinch' ? 'intercept' : 'passthrough';
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<PinchPayload> {
      if (frame.kind === 'semantic') {
        if (frame.action === 'zoom' && cfg.acceptSemantic !== false) {
          const factor = frame.scaleFactor > 0 ? frame.scaleFactor : 1;
          lastScale *= factor;
          return {
            state: 'changed',
            payload: {
              scale: lastScale,
              deltaScale: factor,
              focalX: frame.x ?? ctx.metrics.width * 0.5,
              focalY: frame.y ?? ctx.metrics.height * 0.5,
              span: 0,
              pointers: 0,
              modality: 'semantic',
              isDiscrete: true,
              timeStamp: frame.timeStamp,
              isTrusted: frame.isTrusted,
            },
          };
        }
        return { state: phase === 'active' ? 'changed' : 'idle' };
      }

      if (frame.kind === 'indirect' && frame.modality === 'pinch' && cfg.acceptIndirect !== false) {
        if (phase === 'active' && !indirectActive) return { state: 'changed' };
        if (frame.phase === 'cancel') {
          const was = indirectActive;
          reset();
          return { state: was ? 'cancelled' : 'failed' };
        }
        if (frame.phase === 'end') {
          if (!indirectActive) return { state: 'idle' };
          const payload: PinchPayload = {
            scale: frame.scale,
            deltaScale: 1,
            focalX: frame.x,
            focalY: frame.y,
            span: 0,
            pointers: 0,
            modality: 'indirect',
            isDiscrete: frame.isDiscrete,
            timeStamp: frame.timeStamp,
            isTrusted: frame.isTrusted,
          };
          reset();
          return { state: 'ended', payload };
        }
        const first = !indirectActive;
        indirectActive = true;
        phase = 'active';
        lastScale = frame.scale;
        lastFocalX = frame.x;
        lastFocalY = frame.y;
        return {
          state: first ? 'began' : 'changed',
          payload: {
            scale: frame.scale,
            deltaScale: frame.deltaScale,
            focalX: frame.x,
            focalY: frame.y,
            span: 0,
            pointers: 0,
            modality: 'indirect',
            isDiscrete: frame.isDiscrete,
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
          if (phase === 'idle') {
            phase = 'possible';
            startSpan = snap.span;
          }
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
        lastScale = snap.rmsScale;

        if (phase === 'idle') {
          phase = 'possible';
          startSpan = snap.span;
          return { state: 'possible' };
        }
        if (phase === 'possible') {
          const slop = (cfg.slopPx ?? 8) / Math.max(1, ctx.metrics.visualScale);
          const sThr = cfg.scaleThreshold ?? 0.05;
          if (Math.abs(snap.span - startSpan) < slop && Math.abs(snap.rmsScale - 1) < sThr) {
            return { state: 'possible' };
          }
          phase = 'active';
          for (const c of frame.active) ctx.requestCapture(c.epoch);
          return {
            state: 'began',
            payload: {
              scale: snap.rmsScale,
              deltaScale: snap.deltaRmsScale,
              focalX: snap.centroidX,
              focalY: snap.centroidY,
              span: snap.span,
              pointers: frame.active.length,
              modality: 'direct',
              isDiscrete: false,
              timeStamp: frame.timeStamp,
              isTrusted: frame.isTrusted,
            },
          };
        }
        return {
          state: 'changed',
          payload: {
            scale: snap.rmsScale,
            deltaScale: snap.deltaRmsScale,
            focalX: snap.centroidX,
            focalY: snap.centroidY,
            span: snap.span,
            pointers: frame.active.length,
            modality: 'direct',
            isDiscrete: false,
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
          const payload: PinchPayload = {
            scale: lastScale,
            deltaScale: 1,
            focalX: lastFocalX,
            focalY: lastFocalY,
            span: 0,
            pointers: frame.active.length,
            modality: 'direct',
            isDiscrete: false,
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
