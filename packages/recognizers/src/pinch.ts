import type {
  CancelReason,
  DeviceKind,
  GestureEmitState,
  IndirectPinchFrame,
  ModifierMask,
  Recognizer,
} from '@gestures/core';
import { isDirectFrameTrusted, normalizeOptions, surfaceCenter } from './shared.js';
import { createTwoFingerRecognizer, type TwoFingerState } from './two-finger.js';

export interface PinchPayload {
  readonly scale: number;
  readonly deltaScale: number;
  readonly focalX: number;
  readonly focalY: number;
  readonly span: number;
  readonly pointers: number;
  readonly modality: 'direct' | 'indirect' | 'semantic';
  readonly deviceKind: DeviceKind | 'indirect' | 'semantic';
  readonly isDiscrete: boolean;
  readonly modifiers: ModifierMask;
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface PinchOptions {
  readonly id?: string;
  readonly enabled?: boolean;
  readonly minSpanPx?: number;
  readonly slopPx?: number;
  /** Minimum relative scale change `|scale - 1|` required to begin (default: 0.05). */
  readonly scaleSlop?: number;
  /** Intercept trackpad Ctrl+wheel pinch and Safari GestureEvent streams (default: true). */
  readonly acceptIndirect?: boolean;
  readonly acceptSemantic?: boolean;
  readonly onStart?: (payload: PinchPayload) => void;
  readonly onChange?: (payload: PinchPayload) => void;
  readonly onEnd?: (payload: PinchPayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSync?: (payload: PinchPayload, state: GestureEmitState) => void;
}

/** Direct RMS-span + indirect trackpad/Safari + semantic pinch recognizer with staggered 2F promotion. */
export function pinch(optionsOrOnChange?: PinchOptions | ((payload: PinchPayload) => void)): Recognizer<PinchPayload> {
  const initialCfg = normalizeOptions<PinchOptions, PinchPayload>(optionsOrOnChange, 'onChange');
  let startSpan = 0;
  let lastScale = 1;
  let emittedScale = 1;
  let semanticScale = 1;

  const makePayload = (
    state: TwoFingerState,
    p: {
      readonly scale: number;
      readonly deltaScale: number;
      readonly focalX: number;
      readonly focalY: number;
      readonly span: number;
      readonly pointers: number;
      readonly modality: PinchPayload['modality'];
      readonly isDiscrete: boolean;
      readonly timeStamp: number;
      readonly isTrusted: boolean;
    },
  ): PinchPayload => ({
    ...p,
    deviceKind: p.modality === 'direct' ? state.deviceKind : p.modality,
    modifiers: p.modality === 'semantic' ? 0 : state.lastModifiers,
  });

  return createTwoFingerRecognizer<PinchOptions, PinchPayload>({
    kind: 'pinch',
    initialCfg,
    policy: (cfg) => ({
      claimPinchZoom: true,
      suppressSelection: 'while-active',
      suppressNativeDrag: 'surface',
      requireTick1Wheel: cfg.acceptIndirect !== false,
      requireSafariGesture: cfg.acceptIndirect !== false,
      minContacts: 2,
    }),
    shouldInterceptWheel: (frame, cfg) =>
      cfg.acceptIndirect !== false && frame.modality === 'pinch' ? 'intercept' : 'passthrough',
    matchesIndirect: (frame, cfg, state) =>
      frame.modality === 'pinch' &&
      (cfg.acceptIndirect !== false || (state.source === 'indirect' && (frame.phase === 'end' || frame.phase === 'cancel'))),
    onReset: () => {
      startSpan = 0;
      lastScale = emittedScale = semanticScale = 1;
    },
    onSeed: (snap) => {
      lastScale = 1;
      startSpan = snap.span;
    },
    onSemantic: (frame, ctx, cfg, state, holdState) => {
      if (frame.action !== 'zoom' || cfg.acceptSemantic === false) return holdState();
      const factor = frame.scaleFactor > 0 ? frame.scaleFactor : 1;
      // Track cumulative scale across repeated semantic zoom actions and offset possible/active geometry streams
      lastScale *= factor;
      if (state.phase !== 'idle') {
        semanticScale *= factor;
        emittedScale *= factor;
      }
      const center = surfaceCenter(ctx.metrics);
      return {
        state: 'changed',
        payload: makePayload(state, {
          scale: lastScale,
          deltaScale: factor,
          focalX: frame.x ?? center.x,
          focalY: frame.y ?? center.y,
          span: 0,
          pointers: 0,
          modality: 'semantic',
          isDiscrete: true,
          timeStamp: frame.timeStamp,
          isTrusted: frame.isTrusted,
        }),
      };
    },
    onIndirect: (rawFrame, state, holdState, reset, cfg) => {
      const frame = rawFrame as IndirectPinchFrame;
      if (frame.phase === 'end') {
        const endScale =
          cfg.acceptIndirect === false
            ? lastScale
            : frame.scale > 0
              ? frame.scale * semanticScale
              : lastScale * (frame.deltaScale > 0 ? frame.deltaScale : 1);
        const dScale = emittedScale > 0 ? endScale / emittedScale : 1;
        const payload = makePayload(state, {
          scale: endScale,
          deltaScale: dScale,
          focalX: frame.x,
          focalY: frame.y,
          span: 0,
          pointers: 0,
          modality: 'indirect',
          isDiscrete: frame.isDiscrete,
          timeStamp: frame.timeStamp,
          isTrusted: state.streamTrusted && frame.isTrusted,
        });
        reset();
        return { state: 'ended', payload };
      }
      if (!(frame.deltaScale > 0) || !(frame.scale > 0)) return holdState();
      state.streamTrusted = state.streamTrusted && frame.isTrusted;
      const indirectActive = state.source === 'indirect' && state.phase === 'active';
      const hasScaleChange = Math.abs(frame.deltaScale - 1) > 1e-6 || Math.abs(frame.scale - 1) > 1e-6;
      if (!indirectActive && !hasScaleChange) {
        if (state.phase === 'idle') lastScale = 1;
        state.source = 'indirect';
        state.phase = 'possible';
        state.lastFocalX = frame.x;
        state.lastFocalY = frame.y;
        return { state: 'possible' };
      }
      const first = !indirectActive;
      state.source = 'indirect';
      state.phase = 'active';
      const effectiveScale = frame.scale * semanticScale;
      const dScale = emittedScale > 0 ? effectiveScale / emittedScale : frame.deltaScale;
      emittedScale = lastScale = effectiveScale;
      state.lastFocalX = frame.x;
      state.lastFocalY = frame.y;
      return {
        state: first ? 'began' : 'changed',
        payload: makePayload(state, {
          scale: effectiveScale,
          deltaScale: dScale,
          focalX: frame.x,
          focalY: frame.y,
          span: 0,
          pointers: 0,
          modality: 'indirect',
          isDiscrete: frame.isDiscrete,
          timeStamp: frame.timeStamp,
          isTrusted: state.streamTrusted,
        }),
      };
    },
    onDirectDown: (snap, state) => {
      if (state.phase !== 'active') {
        if (state.phase === 'idle') lastScale = 1;
        state.phase = 'possible';
        state.source = 'direct';
        startSpan = snap.span;
      }
    },
    onDirectMove: (frame, ctx, snap, first, cfg, state) => {
      const effectiveScale = snap.rmsScale * semanticScale;
      if (first) {
        const minSpan = cfg.minSpanPx ?? 16;
        if ((startSpan <= 0 || startSpan < minSpan) && snap.span > 0 && snap.span >= minSpan) startSpan = snap.span;
        const slop = (cfg.slopPx ?? 8) / Math.max(1, ctx.metrics.visualScale);
        const sSlop = cfg.scaleSlop ?? 0.05;
        // Require BOTH pixel span change >= slopPx AND scale ratio >= scaleSlop so close-together fingers don't misfire on 2px jitter
        if (Math.abs(snap.rmsScale - 1) <= 1e-6 || Math.abs(snap.span - startSpan) < slop || Math.abs(snap.rmsScale - 1) < sSlop) {
          return { state: 'possible' };
        }
        state.phase = 'active';
        for (const c of frame.active) ctx.requestCapture(c.epoch);
      }
      const deltaScale = emittedScale > 0 ? effectiveScale / emittedScale : snap.deltaRmsScale;
      emittedScale = lastScale = effectiveScale;
      return {
        state: first ? 'began' : 'changed',
        payload: makePayload(state, {
          scale: effectiveScale,
          deltaScale,
          focalX: snap.centroidX,
          focalY: snap.centroidY,
          span: snap.span,
          pointers: frame.active.length,
          modality: 'direct',
          isDiscrete: false,
          timeStamp: frame.timeStamp,
          isTrusted: state.streamTrusted,
        }),
      };
    },
    onDirectRemaining: (snap, state) => {
      if (state.phase === 'possible') startSpan = snap.span;
    },
    buildDirectEndPayload: (frame, state) =>
      makePayload(state, {
        scale: lastScale,
        deltaScale: 1,
        focalX: state.lastFocalX,
        focalY: state.lastFocalY,
        span: 0,
        pointers: frame.active.length,
        modality: 'direct',
        isDiscrete: false,
        timeStamp: frame.timeStamp,
        isTrusted: state.streamTrusted && isDirectFrameTrusted(frame),
      }),
  });
}
