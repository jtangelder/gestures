import type {
  ActivationSeed,
  CancelReason,
  GestureEmitState,
  IndirectPinchFrame,
  IndirectScrollFrame,
  InputFrame,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  SurfacePolicyRequirements,
} from '@gestures/core';
import { MultiTouchGeometry } from '@gestures/core/geometry';
import { isDirectFrameTrusted, makeRecognizerId } from './shared.js';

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
  /** Minimum relative scale change `|scale - 1|` required to begin (default: 0.05). */
  readonly scaleSlop?: number;
  readonly acceptIndirect?: boolean;
  readonly acceptSemantic?: boolean;
  readonly onStart?: (payload: PinchPayload) => void;
  readonly onChange?: (payload: PinchPayload) => void;
  readonly onEnd?: (payload: PinchPayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSync?: (payload: PinchPayload, state: GestureEmitState) => void;
}

/** Direct RMS-span + indirect trackpad/Safari + semantic pinch recognizer with staggered 2F promotion. */
export function pinch(options: PinchOptions = {}): Recognizer<PinchPayload> {
  const { id, explicitId } = makeRecognizerId('pinch', options.id);
  let cfg: PinchOptions = { ...options };
  const geom = new MultiTouchGeometry({ minSpanPx: cfg.minSpanPx ?? 16 });

  let phase: 'idle' | 'possible' | 'active' = 'idle';
  let startSpan = 0;
  let lastScale = 1;
  let emittedScale = 1;
  let lastFocalX = 0;
  let lastFocalY = 0;
  let indirectActive = false;
  let indirectPossible = false;
  let streamTrusted = true;

  const reset = () => {
    geom.reset();
    phase = 'idle';
    startSpan = 0;
    lastScale = 1;
    emittedScale = 1;
    lastFocalX = lastFocalY = 0;
    indirectActive = false;
    indirectPossible = false;
    streamTrusted = true;
  };

  return {
    id,
    explicitId,
    kind: 'pinch',
    get policy(): SurfacePolicyRequirements {
      return {
        claimPinchZoom: true,
        suppressSelection: 'while-active',
        suppressNativeDrag: 'surface',
        requireTick1Wheel: cfg.acceptIndirect !== false,
        requireSafariGesture: cfg.acceptIndirect !== false,
        minContacts: 2,
      };
    },
    get handlers() {
      return cfg;
    },
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...(next as PinchOptions) };
      geom.setMinSpanPx(cfg.minSpanPx ?? 16);
    },
    shouldInterceptWheel(frame: IndirectScrollFrame | IndirectPinchFrame): 'intercept' | 'passthrough' {
      return cfg.acceptIndirect !== false && frame.modality === 'pinch' ? 'intercept' : 'passthrough';
    },
    onActivate(seed: ActivationSeed) {
      reset();
      if (seed.activeContacts.length >= 2) {
        const snap = geom.update(seed.activeContacts);
        phase = 'possible';
        startSpan = snap.span;
        lastFocalX = snap.centroidX;
        lastFocalY = snap.centroidY;
        streamTrusted = seed.activeContacts.every((c) => c.isTrusted);
      }
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<PinchPayload> {
      const holdState = (): RecognizerResult<PinchPayload> => ({ state: phase === 'active' ? 'unchanged' : phase });

      if (frame.kind === 'semantic') {
        if (frame.action === 'zoom' && cfg.acceptSemantic !== false) {
          const factor = Number.isFinite(frame.scaleFactor) && frame.scaleFactor > 0 ? frame.scaleFactor : 1;
          lastScale *= factor;
          if (phase === 'active') emittedScale *= factor;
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
        return holdState();
      }

      if (frame.kind === 'indirect' && frame.modality === 'pinch' && cfg.acceptIndirect !== false) {
        if (phase === 'active' && !indirectActive) return { state: 'unchanged' };
        if (frame.phase === 'cancel') {
          if (!indirectActive && !indirectPossible) return holdState();
          const was = indirectActive;
          reset();
          return { state: was ? 'cancelled' : 'failed' };
        }
        if (frame.phase === 'end') {
          if (!indirectActive) {
            const wasPossible = indirectPossible;
            indirectPossible = false;
            if (phase === 'possible') phase = 'idle';
            return { state: wasPossible ? 'failed' : 'idle' };
          }
          const rawDScale = Number.isFinite(frame.deltaScale) && frame.deltaScale > 0 ? frame.deltaScale : 1;
          const endScale = Number.isFinite(frame.scale) && frame.scale > 0 ? frame.scale : lastScale * rawDScale;
          const dScale = emittedScale > 0 ? endScale / emittedScale : 1;
          const trusted = streamTrusted && frame.isTrusted;
          const payload: PinchPayload = {
            scale: endScale,
            deltaScale: dScale,
            focalX: frame.x,
            focalY: frame.y,
            span: 0,
            pointers: 0,
            modality: 'indirect',
            isDiscrete: frame.isDiscrete,
            timeStamp: frame.timeStamp,
            isTrusted: trusted,
          };
          reset();
          return { state: 'ended', payload };
        }
        if (
          !Number.isFinite(frame.deltaScale) ||
          !(frame.deltaScale > 0) ||
          !Number.isFinite(frame.scale) ||
          !(frame.scale > 0)
        ) {
          return holdState();
        }
        streamTrusted = streamTrusted && frame.isTrusted;
        const hasScaleChange = Math.abs(frame.deltaScale - 1) > 1e-6 || Math.abs(frame.scale - 1) > 1e-6;
        if (!indirectActive && !hasScaleChange) {
          indirectPossible = true;
          phase = 'possible';
          lastFocalX = frame.x;
          lastFocalY = frame.y;
          return { state: 'possible' };
        }
        const first = !indirectActive;
        indirectActive = true;
        indirectPossible = false;
        phase = 'active';
        const dScale = emittedScale > 0 ? frame.scale / emittedScale : frame.deltaScale;
        emittedScale = frame.scale;
        lastScale = frame.scale;
        lastFocalX = frame.x;
        lastFocalY = frame.y;
        return {
          state: first ? 'began' : 'changed',
          payload: {
            scale: frame.scale,
            deltaScale: dScale,
            focalX: frame.x,
            focalY: frame.y,
            span: 0,
            pointers: 0,
            modality: 'indirect',
            isDiscrete: frame.isDiscrete,
            timeStamp: frame.timeStamp,
            isTrusted: streamTrusted,
          },
        };
      }

      if (frame.kind !== 'direct') return holdState();
      if (indirectActive) return { state: 'unchanged' };

      if (frame.phase === 'down') {
        if (frame.active.length >= 2) {
          streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
          const snap = geom.update(frame.active);
          if (phase !== 'active') {
            phase = 'possible';
            startSpan = snap.span;
          }
          lastFocalX = snap.centroidX;
          lastFocalY = snap.centroidY;
        }
        return holdState();
      }

      if (frame.phase === 'move' || frame.phase === 'chord') {
        if (frame.active.length < 2) return holdState();
        streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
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
          const sSlop = cfg.scaleSlop ?? 0.05;
          if (Math.abs(snap.span - startSpan) < slop && Math.abs(snap.rmsScale - 1) < sSlop) {
            return { state: 'possible' };
          }
          phase = 'active';
          for (const c of frame.active) ctx.requestCapture(c.epoch);
          const deltaScale = emittedScale > 0 ? snap.rmsScale / emittedScale : snap.rmsScale;
          emittedScale = snap.rmsScale;
          return {
            state: 'began',
            payload: {
              scale: snap.rmsScale,
              deltaScale,
              focalX: snap.centroidX,
              focalY: snap.centroidY,
              span: snap.span,
              pointers: frame.active.length,
              modality: 'direct',
              isDiscrete: false,
              timeStamp: frame.timeStamp,
              isTrusted: streamTrusted,
            },
          };
        }
        const deltaScale = emittedScale > 0 ? snap.rmsScale / emittedScale : snap.deltaRmsScale;
        emittedScale = snap.rmsScale;
        return {
          state: 'changed',
          payload: {
            scale: snap.rmsScale,
            deltaScale,
            focalX: snap.centroidX,
            focalY: snap.centroidY,
            span: snap.span,
            pointers: frame.active.length,
            modality: 'direct',
            isDiscrete: false,
            timeStamp: frame.timeStamp,
            isTrusted: streamTrusted,
          },
        };
      }

      if (frame.phase === 'up') {
        if (frame.active.length >= 2) {
          const snap = geom.update(frame.active);
          if (phase === 'possible') startSpan = snap.span;
          return { state: phase === 'active' ? 'unchanged' : 'possible' };
        }
        if (phase === 'active') {
          const trusted = streamTrusted && isDirectFrameTrusted(frame);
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
            isTrusted: trusted,
          };
          reset();
          return { state: 'ended', payload };
        }
        reset();
        return { state: frame.active.length > 0 ? 'idle' : 'failed' };
      }

      if (frame.phase === 'cancel') {
        if (frame.active.length >= 2) {
          const snap = geom.update(frame.active);
          if (phase === 'possible') startSpan = snap.span;
          return { state: phase === 'active' ? 'unchanged' : 'possible' };
        }
        const was = phase === 'active';
        reset();
        return { state: was ? 'cancelled' : 'failed' };
      }

      return holdState();
    },
    onCancel() {
      reset();
    },
    reset,
  };
}
