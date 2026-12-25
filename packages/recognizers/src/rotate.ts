import type {
  ActivationSeed,
  CancelReason,
  DirectContactFrame,
  GestureEmitState,
  InputFrame,
  ModifierMask,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  SurfacePolicyRequirements,
} from '@gestures/core';
import { MultiTouchGeometry } from '@gestures/core/geometry';
import { isDirectFrameTrusted, makeRecognizerId, surfaceCenter } from './shared.js';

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
  readonly modifiers: ModifierMask;
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface RotateOptions {
  readonly id?: string;
  readonly enabled?: boolean;
  readonly minSpanPx?: number;
  readonly arcSlopPx?: number;
  readonly minAngleDeg?: number;
  readonly maxAngleDeg?: number;
  readonly acceptIndirect?: boolean;
  readonly acceptSemantic?: boolean;
  readonly onStart?: (payload: RotatePayload) => void;
  readonly onChange?: (payload: RotatePayload) => void;
  readonly onEnd?: (payload: RotatePayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSync?: (payload: RotatePayload, state: GestureEmitState) => void;
}

/** Direct Procrustes rotate with [6deg, 45deg] clamped circumference arc slop + Safari/semantic rotation. */
export function rotate(options: RotateOptions = {}): Recognizer<RotatePayload> {
  const { id, explicitId } = makeRecognizerId('rotate', options.id);
  let cfg: RotateOptions = { ...options };
  const geom = new MultiTouchGeometry({ minSpanPx: cfg.minSpanPx ?? 16 });

  let phase: 'idle' | 'possible' | 'active' = 'idle';
  let source: null | 'direct' | 'indirect' = null;
  let lastRot = 0;
  let emittedRot = 0;
  let lastFocalX = 0;
  let lastFocalY = 0;
  let lastModifiers = 0;
  let streamTrusted = true;

  const makePayload = (p: {
    readonly rotationRad: number;
    readonly deltaRotationRad: number;
    readonly focalX: number;
    readonly focalY: number;
    readonly pointers: number;
    readonly modality: RotatePayload['modality'];
    readonly timeStamp: number;
    readonly isTrusted: boolean;
  }): RotatePayload => ({
    rotationRad: p.rotationRad,
    deltaRotationRad: p.deltaRotationRad,
    rotationDeg: p.rotationRad * RAD_TO_DEG,
    focalX: p.focalX,
    focalY: p.focalY,
    pointers: p.pointers,
    modality: p.modality,
    modifiers: p.modality === 'semantic' ? 0 : lastModifiers,
    timeStamp: p.timeStamp,
    isTrusted: p.isTrusted,
  });

  let semanticRot = 0;

  const reset = () => {
    geom.reset();
    phase = 'idle';
    source = null;
    lastRot = emittedRot = semanticRot = lastFocalX = lastFocalY = lastModifiers = 0;
    streamTrusted = true;
  };

  const holdState = (): RecognizerResult<RotatePayload> => ({ state: phase === 'active' ? 'unchanged' : phase });
  type IndirectRotateOrPinchFrame = Extract<InputFrame, { kind: 'indirect'; modality: 'rotate' | 'pinch' }>;

  const onSemanticRotate = (
    frame: Extract<InputFrame, { kind: 'semantic' }>,
    ctx: RecognizerContext,
  ): RecognizerResult<RotatePayload> => {
    if (frame.action !== 'rotate' || cfg.acceptSemantic === false) return holdState();
    const dRot = frame.deltaRotationRad;
    // Track cumulative angle across repeated semantic rotate actions and offset possible/active geometry streams
    lastRot += dRot;
    if (phase !== 'idle') {
      semanticRot += dRot;
      emittedRot += dRot;
    }
    const center = surfaceCenter(ctx.metrics);
    return {
      state: 'changed',
      payload: makePayload({
        rotationRad: lastRot,
        deltaRotationRad: dRot,
        focalX: frame.x ?? center.x,
        focalY: frame.y ?? center.y,
        pointers: 0,
        modality: 'semantic',
        timeStamp: frame.timeStamp,
        isTrusted: frame.isTrusted,
      }),
    };
  };

  const onIndirectRotate = (frame: IndirectRotateOrPinchFrame): RecognizerResult<RotatePayload> => {
    if (source === 'direct') return holdState();
    lastModifiers = frame.modifiers;
    const indirectActive = source === 'indirect' && phase === 'active';
    const dRot = frame.deltaRotationRad ?? 0;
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
      const finalRot = frame.modality === 'rotate' ? frame.rotationRad + semanticRot : lastRot + dRot;
      const payload = makePayload({
        rotationRad: finalRot,
        deltaRotationRad: finalRot - emittedRot,
        focalX: frame.x,
        focalY: frame.y,
        pointers: 0,
        modality: 'indirect',
        timeStamp: frame.timeStamp,
        isTrusted: streamTrusted && frame.isTrusted,
      });
      reset();
      return { state: 'ended', payload };
    }
    streamTrusted = streamTrusted && frame.isTrusted;
    const baseRot = indirectActive ? lastRot : semanticRot;
    const nextRot = frame.modality === 'rotate' ? frame.rotationRad + semanticRot : baseRot + dRot;
    const hasRotChange =
      Math.abs(dRot) > 1e-6 || (frame.modality === 'rotate' && Math.abs(frame.rotationRad) > 1e-6);
    if (!indirectActive && !hasRotChange) {
      if (phase === 'idle') lastRot = 0;
      source = 'indirect';
      phase = 'possible';
      lastFocalX = frame.x;
      lastFocalY = frame.y;
      return { state: 'possible' };
    }
    const first = !indirectActive;
    source = 'indirect';
    phase = 'active';
    const deltaRot = nextRot - emittedRot;
    emittedRot = lastRot = nextRot;
    lastFocalX = frame.x;
    lastFocalY = frame.y;
    return {
      state: first ? 'began' : 'changed',
      payload: makePayload({
        rotationRad: lastRot,
        deltaRotationRad: deltaRot,
        focalX: frame.x,
        focalY: frame.y,
        pointers: 0,
        modality: 'indirect',
        timeStamp: frame.timeStamp,
        isTrusted: streamTrusted,
      }),
    };
  };

  const onDirectDown = (frame: DirectContactFrame): RecognizerResult<RotatePayload> => {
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
      if (phase === 'idle') {
        phase = 'possible';
        source = 'direct';
        lastRot = 0;
      }
      lastFocalX = snap.centroidX;
      lastFocalY = snap.centroidY;
    }
    return holdState();
  };

  const onDirectMove = (frame: DirectContactFrame, ctx: RecognizerContext): RecognizerResult<RotatePayload> => {
    if (frame.active.length < 2) return holdState();
    streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
    const snap = geom.update(frame.active);
    lastFocalX = snap.centroidX;
    lastFocalY = snap.centroidY;
    const effectiveRot = snap.rotationRad + semanticRot;

    if (phase === 'idle') {
      phase = 'possible';
      source = 'direct';
      lastRot = 0;
      return { state: 'possible' };
    }
    const first = phase === 'possible';
    if (first) {
      const arc = (cfg.arcSlopPx ?? 12) / Math.max(1, ctx.metrics.visualScale);
      const minRad = (cfg.minAngleDeg ?? 6) * DEG_TO_RAD;
      const maxRad = (cfg.maxAngleDeg ?? 45) * DEG_TO_RAD;
      const radius = Math.max(snap.span * 0.5, 1);
      const limit = Math.min(maxRad, Math.max(minRad, arc / radius));
      if (Math.abs(snap.rotationRad) < limit) return { state: 'possible' };
      phase = 'active';
      for (const c of frame.active) ctx.requestCapture(c.epoch);
    }
    const deltaRot = effectiveRot - emittedRot;
    emittedRot = lastRot = effectiveRot;
    return {
      state: first ? 'began' : 'changed',
      payload: makePayload({
        rotationRad: effectiveRot,
        deltaRotationRad: deltaRot,
        focalX: snap.centroidX,
        focalY: snap.centroidY,
        pointers: frame.active.length,
        modality: 'direct',
        timeStamp: frame.timeStamp,
        isTrusted: streamTrusted,
      }),
    };
  };

  const onDirectUpOrCancel = (frame: DirectContactFrame): RecognizerResult<RotatePayload> => {
    if (frame.active.length >= 2 && phase !== 'idle') {
      const snap = geom.update(frame.active);
      lastFocalX = snap.centroidX;
      lastFocalY = snap.centroidY;
      streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
      return { state: phase === 'active' ? 'unchanged' : 'possible' };
    }
    const wasActive = phase === 'active';
    if (frame.phase === 'up' && wasActive) {
      const payload = makePayload({
        rotationRad: lastRot,
        deltaRotationRad: 0,
        focalX: lastFocalX,
        focalY: lastFocalY,
        pointers: frame.active.length,
        modality: 'direct',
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
    kind: 'rotate',
    get policy(): SurfacePolicyRequirements {
      return {
        claimPinchZoom: true,
        suppressSelection: 'while-active',
        suppressNativeDrag: 'surface',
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
      cfg = { ...(next as RotateOptions) };
      geom.setMinSpanPx(cfg.minSpanPx ?? 16);
    },
    onActivate(seed: ActivationSeed) {
      reset();
      if (seed.activeContacts.length >= 2) {
        const snap = geom.update(seed.activeContacts);
        phase = 'possible';
        source = 'direct';
        lastFocalX = snap.centroidX;
        lastFocalY = snap.centroidY;
        streamTrusted = seed.activeContacts.every((c) => c.isTrusted);
      }
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<RotatePayload> {
      if (frame.kind === 'semantic') return onSemanticRotate(frame, ctx);
      if (frame.kind === 'indirect') {
        const isClosing = source === 'indirect' && (frame.phase === 'end' || frame.phase === 'cancel');
        const matchesRotate =
          frame.modality === 'rotate' ||
          (frame.modality === 'pinch' && (frame.deltaRotationRad !== undefined || isClosing));
        if (matchesRotate && (cfg.acceptIndirect !== false || isClosing)) {
          return onIndirectRotate(frame);
        }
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
