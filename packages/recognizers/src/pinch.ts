import type {
  ActivationSeed,
  CancelReason,
  DirectContactFrame,
  GestureEmitState,
  IndirectPinchFrame,
  IndirectScrollFrame,
  InputFrame,
  ModifierMask,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  SurfacePolicyRequirements,
} from '@gestures/core';
import { MultiTouchGeometry } from '@gestures/core/geometry';
import { isDirectFrameTrusted, makeRecognizerId, surfaceCenter } from './shared.js';

export interface PinchPayload {
  readonly scale: number;
  readonly deltaScale: number;
  readonly focalX: number;
  readonly focalY: number;
  readonly span: number;
  readonly pointers: number;
  readonly modality: 'direct' | 'indirect' | 'semantic';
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
  let source: null | 'direct' | 'indirect' = null;
  let startSpan = 0;
  let lastScale = 1;
  let emittedScale = 1;
  let lastFocalX = 0;
  let lastFocalY = 0;
  let lastModifiers = 0;
  let streamTrusted = true;

  const makePayload = (p: {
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
  }): PinchPayload => ({
    scale: p.scale,
    deltaScale: p.deltaScale,
    focalX: p.focalX,
    focalY: p.focalY,
    span: p.span,
    pointers: p.pointers,
    modality: p.modality,
    isDiscrete: p.isDiscrete,
    modifiers: p.modality === 'semantic' ? 0 : lastModifiers,
    timeStamp: p.timeStamp,
    isTrusted: p.isTrusted,
  });

  let semanticScale = 1;

  const reset = () => {
    geom.reset();
    phase = 'idle';
    source = null;
    startSpan = 0;
    lastScale = 1;
    emittedScale = 1;
    semanticScale = 1;
    lastFocalX = lastFocalY = lastModifiers = 0;
    streamTrusted = true;
  };

  const holdState = (): RecognizerResult<PinchPayload> => ({ state: phase === 'active' ? 'unchanged' : phase });

  const onSemanticZoom = (
    frame: Extract<InputFrame, { kind: 'semantic' }>,
    ctx: RecognizerContext,
  ): RecognizerResult<PinchPayload> => {
    if (frame.action !== 'zoom' || cfg.acceptSemantic === false) return holdState();
    const factor = frame.scaleFactor > 0 ? frame.scaleFactor : 1;
    // Track cumulative scale across repeated semantic zoom actions and offset possible/active geometry streams
    lastScale *= factor;
    if (phase !== 'idle') {
      semanticScale *= factor;
      emittedScale *= factor;
    }
    const center = surfaceCenter(ctx.metrics);
    return {
      state: 'changed',
      payload: makePayload({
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
  };

  const onIndirectPinch = (frame: IndirectPinchFrame): RecognizerResult<PinchPayload> => {
    if (source === 'direct') return holdState();
    lastModifiers = frame.modifiers;
    const indirectActive = source === 'indirect' && phase === 'active';
    if (frame.phase === 'cancel') {
      if (source !== 'indirect') return holdState();
      reset();
      return { state: indirectActive ? 'cancelled' : 'failed' };
    }
    if (frame.phase === 'end') {
      if (!indirectActive) {
        const wasPossible = source === 'indirect';
        if (wasPossible) reset();
        return { state: wasPossible ? 'failed' : 'idle' };
      }
      const endScale =
        frame.scale > 0 ? frame.scale * semanticScale : lastScale * (frame.deltaScale > 0 ? frame.deltaScale : 1);
      const dScale = emittedScale > 0 ? endScale / emittedScale : 1;
      const payload = makePayload({
        scale: endScale,
        deltaScale: dScale,
        focalX: frame.x,
        focalY: frame.y,
        span: 0,
        pointers: 0,
        modality: 'indirect',
        isDiscrete: frame.isDiscrete,
        timeStamp: frame.timeStamp,
        isTrusted: streamTrusted && frame.isTrusted,
      });
      reset();
      return { state: 'ended', payload };
    }
    if (!(frame.deltaScale > 0) || !(frame.scale > 0)) return holdState();
    streamTrusted = streamTrusted && frame.isTrusted;
    const hasScaleChange = Math.abs(frame.deltaScale - 1) > 1e-6 || Math.abs(frame.scale - 1) > 1e-6;
    if (!indirectActive && !hasScaleChange) {
      if (phase === 'idle') lastScale = 1;
      source = 'indirect';
      phase = 'possible';
      lastFocalX = frame.x;
      lastFocalY = frame.y;
      return { state: 'possible' };
    }
    const first = !indirectActive;
    source = 'indirect';
    phase = 'active';
    const effectiveScale = frame.scale * semanticScale;
    const dScale = emittedScale > 0 ? effectiveScale / emittedScale : frame.deltaScale;
    emittedScale = lastScale = effectiveScale;
    lastFocalX = frame.x;
    lastFocalY = frame.y;
    return {
      state: first ? 'began' : 'changed',
      payload: makePayload({
        scale: effectiveScale,
        deltaScale: dScale,
        focalX: frame.x,
        focalY: frame.y,
        span: 0,
        pointers: 0,
        modality: 'indirect',
        isDiscrete: frame.isDiscrete,
        timeStamp: frame.timeStamp,
        isTrusted: streamTrusted,
      }),
    };
  };

  const onDirectDown = (frame: DirectContactFrame): RecognizerResult<PinchPayload> => {
    if (frame.active.length === frame.changed.length) {
      if (phase === 'active') {
        reset();
        return { state: 'cancelled' };
      }
      if (phase === 'possible') reset();
    }
    if (frame.active.length >= 2) {
      streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
      const snap = geom.update(frame.active);
      if (phase !== 'active') {
        if (phase === 'idle') lastScale = 1;
        phase = 'possible';
        source = 'direct';
        startSpan = snap.span;
      }
      lastFocalX = snap.centroidX;
      lastFocalY = snap.centroidY;
    }
    return holdState();
  };

  const onDirectMove = (frame: DirectContactFrame, ctx: RecognizerContext): RecognizerResult<PinchPayload> => {
    if (frame.active.length < 2) return holdState();
    streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
    const snap = geom.update(frame.active);
    lastFocalX = snap.centroidX;
    lastFocalY = snap.centroidY;
    const effectiveScale = snap.rmsScale * semanticScale;

    if (phase === 'idle') {
      phase = 'possible';
      source = 'direct';
      lastScale = 1;
      startSpan = snap.span;
      return { state: 'possible' };
    }
    const first = phase === 'possible';
    if (first) {
      const minSpan = cfg.minSpanPx ?? 16;
      if (startSpan < minSpan && snap.span >= minSpan) startSpan = snap.span;
      const slop = (cfg.slopPx ?? 8) / Math.max(1, ctx.metrics.visualScale);
      const sSlop = cfg.scaleSlop ?? 0.05;
      // Require BOTH pixel span change >= slopPx AND scale ratio >= scaleSlop so close-together fingers don't misfire on 2px jitter
      if (Math.abs(snap.span - startSpan) < slop || Math.abs(snap.rmsScale - 1) < sSlop) {
        return { state: 'possible' };
      }
      phase = 'active';
      for (const c of frame.active) ctx.requestCapture(c.epoch);
    }
    const deltaScale = emittedScale > 0 ? effectiveScale / emittedScale : snap.deltaRmsScale;
    emittedScale = lastScale = effectiveScale;
    return {
      state: first ? 'began' : 'changed',
      payload: makePayload({
        scale: effectiveScale,
        deltaScale,
        focalX: snap.centroidX,
        focalY: snap.centroidY,
        span: snap.span,
        pointers: frame.active.length,
        modality: 'direct',
        isDiscrete: false,
        timeStamp: frame.timeStamp,
        isTrusted: streamTrusted,
      }),
    };
  };

  const onDirectUpOrCancel = (frame: DirectContactFrame): RecognizerResult<PinchPayload> => {
    if (frame.active.length >= 2 && phase !== 'idle') {
      const snap = geom.update(frame.active);
      lastFocalX = snap.centroidX;
      lastFocalY = snap.centroidY;
      streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
      if (phase === 'possible') startSpan = snap.span;
      return { state: phase === 'active' ? 'unchanged' : 'possible' };
    }
    const wasActive = phase === 'active';
    if (frame.phase === 'up' && wasActive) {
      const payload = makePayload({
        scale: lastScale,
        deltaScale: 1,
        focalX: lastFocalX,
        focalY: lastFocalY,
        span: 0,
        pointers: frame.active.length,
        modality: 'direct',
        isDiscrete: false,
        timeStamp: frame.timeStamp,
        isTrusted: streamTrusted && isDirectFrameTrusted(frame),
      });
      reset();
      return { state: 'ended', payload };
    }
    reset();
    if (frame.phase === 'cancel') return { state: wasActive ? 'cancelled' : 'failed' };
    return { state: frame.active.length > 0 ? 'idle' : 'failed' };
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
        source = 'direct';
        startSpan = snap.span;
        lastFocalX = snap.centroidX;
        lastFocalY = snap.centroidY;
        streamTrusted = seed.activeContacts.every((c) => c.isTrusted);
      }
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<PinchPayload> {
      if (frame.kind === 'semantic') return onSemanticZoom(frame, ctx);
      if (
        frame.kind === 'indirect' &&
        frame.modality === 'pinch' &&
        (cfg.acceptIndirect !== false || (source === 'indirect' && (frame.phase === 'end' || frame.phase === 'cancel')))
      ) {
        return onIndirectPinch(frame);
      }
      if (frame.kind !== 'direct' || frame.phase === 'hover' || source === 'indirect') return holdState();
      lastModifiers = frame.modifiers;

      if (frame.phase === 'down') return onDirectDown(frame);
      if (frame.phase === 'move' || frame.phase === 'chord') return onDirectMove(frame, ctx);
      if (frame.phase === 'up' || frame.phase === 'cancel') return onDirectUpOrCancel(frame);
      return holdState();
    },
    onCancel() {
      reset();
    },
    reset,
  };
}
