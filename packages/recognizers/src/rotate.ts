import type { CancelReason, DeviceKind, GestureEmitState, ModifierMask, Recognizer } from '@gestures/core';
import { isDirectFrameTrusted, normalizeOptions, surfaceCenter } from './shared.js';
import { createTwoFingerRecognizer, type TwoFingerState } from './two-finger.js';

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
  readonly deviceKind: DeviceKind | 'indirect' | 'semantic';
  readonly modifiers: ModifierMask;
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface RotateOptions {
  readonly id?: string;
  readonly enabled?: boolean;
  readonly minSpanPx?: number;
  /** Circumference arc-length slop in CSS px before rotation begins (default: 12px). */
  readonly arcSlopPx?: number;
  readonly minAngleDeg?: number;
  readonly maxAngleDeg?: number;
  /** Intercept Safari GestureEvent rotation streams (default: true). */
  readonly acceptIndirect?: boolean;
  readonly acceptSemantic?: boolean;
  readonly onStart?: (payload: RotatePayload) => void;
  readonly onChange?: (payload: RotatePayload) => void;
  readonly onEnd?: (payload: RotatePayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSync?: (payload: RotatePayload, state: GestureEmitState) => void;
}

/** Direct Procrustes rotate with [6deg, 45deg] clamped circumference arc slop + Safari/semantic rotation. */
export function rotate(optionsOrOnChange?: RotateOptions | ((payload: RotatePayload) => void)): Recognizer<RotatePayload> {
  const initialCfg = normalizeOptions<RotateOptions, RotatePayload>(optionsOrOnChange, 'onChange');
  let lastRot = 0;
  let emittedRot = 0;
  let semanticRot = 0;
  let indirectModality: null | 'pinch' | 'rotate' = null;

  const makePayload = (
    state: TwoFingerState,
    p: {
      readonly rotationRad: number;
      readonly deltaRotationRad: number;
      readonly focalX: number;
      readonly focalY: number;
      readonly pointers: number;
      readonly modality: RotatePayload['modality'];
      readonly timeStamp: number;
      readonly isTrusted: boolean;
    },
  ): RotatePayload => ({
    ...p,
    deviceKind: p.modality === 'direct' ? state.deviceKind : p.modality,
    rotationDeg: p.rotationRad * RAD_TO_DEG,
    modifiers: p.modality === 'semantic' ? 0 : state.lastModifiers,
  });

  return createTwoFingerRecognizer<RotateOptions, RotatePayload>({
    kind: 'rotate',
    initialCfg,
    policy: (cfg) => ({
      claimPinchZoom: true,
      suppressSelection: 'while-active',
      suppressNativeDrag: 'surface',
      requireSafariGesture: cfg.acceptIndirect !== false,
      minContacts: 2,
    }),
    matchesIndirect: (frame, cfg, state) => {
      if (state.source === 'indirect' && state.phase === 'active' && indirectModality !== null && indirectModality !== frame.modality) {
        return false;
      }
      const isClosing = state.source === 'indirect' && (frame.phase === 'end' || frame.phase === 'cancel');
      const matchesRotate = isClosing
        ? indirectModality === frame.modality
        : frame.modality === 'rotate' ||
          (frame.modality === 'pinch' && 'deltaRotationRad' in frame && frame.deltaRotationRad !== undefined);
      return matchesRotate && (cfg.acceptIndirect !== false || isClosing);
    },
    onReset: () => {
      lastRot = emittedRot = semanticRot = 0;
      indirectModality = null;
    },
    onSeed: () => {
      lastRot = 0;
    },
    onSemantic: (frame, ctx, cfg, state, holdState) => {
      if (frame.action !== 'rotate' || cfg.acceptSemantic === false) return holdState();
      const dRot = frame.deltaRotationRad;
      // Track cumulative angle across repeated semantic rotate actions and offset possible/active geometry streams
      lastRot += dRot;
      if (state.phase !== 'idle') {
        semanticRot += dRot;
        emittedRot += dRot;
      }
      const center = surfaceCenter(ctx.metrics);
      return {
        state: 'changed',
        payload: makePayload(state, {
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
    },
    onIndirect: (frame, state, _holdState, reset, cfg) => {
      const dRot = frame.deltaRotationRad ?? 0;
      if (frame.phase === 'end') {
        const finalRot =
          cfg.acceptIndirect === false
            ? lastRot
            : frame.modality === 'rotate'
              ? frame.rotationRad + semanticRot
              : lastRot + dRot;
        const payload = makePayload(state, {
          rotationRad: finalRot,
          deltaRotationRad: finalRot - emittedRot,
          focalX: frame.x,
          focalY: frame.y,
          pointers: 0,
          modality: 'indirect',
          timeStamp: frame.timeStamp,
          isTrusted: state.streamTrusted && frame.isTrusted,
        });
        reset();
        return { state: 'ended', payload };
      }
      indirectModality = frame.modality;
      state.streamTrusted = state.streamTrusted && frame.isTrusted;
      const indirectActive = state.source === 'indirect' && state.phase === 'active';
      const baseRot = indirectActive ? lastRot : semanticRot;
      const nextRot = frame.modality === 'rotate' ? frame.rotationRad + semanticRot : baseRot + dRot;
      const hasRotChange =
        Math.abs(dRot) > 1e-6 || (frame.modality === 'rotate' && Math.abs(frame.rotationRad) > 1e-6);
      if (!indirectActive && !hasRotChange) {
        if (state.phase === 'idle') lastRot = 0;
        state.source = 'indirect';
        state.phase = 'possible';
        state.lastFocalX = frame.x;
        state.lastFocalY = frame.y;
        return { state: 'possible' };
      }
      const first = !indirectActive;
      state.source = 'indirect';
      state.phase = 'active';
      const deltaRot = nextRot - emittedRot;
      emittedRot = lastRot = nextRot;
      state.lastFocalX = frame.x;
      state.lastFocalY = frame.y;
      return {
        state: first ? 'began' : 'changed',
        payload: makePayload(state, {
          rotationRad: lastRot,
          deltaRotationRad: deltaRot,
          focalX: frame.x,
          focalY: frame.y,
          pointers: 0,
          modality: 'indirect',
          timeStamp: frame.timeStamp,
          isTrusted: state.streamTrusted,
        }),
      };
    },
    onDirectDown: (_snap, state) => {
      if (state.phase === 'idle') {
        state.phase = 'possible';
        state.source = 'direct';
        lastRot = 0;
      }
    },
    onDirectMove: (frame, ctx, snap, first, cfg, state) => {
      const effectiveRot = snap.rotationRad + semanticRot;
      if (first) {
        const arc = (cfg.arcSlopPx ?? 12) / Math.max(1, ctx.metrics.visualScale);
        const minDeg = cfg.minAngleDeg ?? 6;
        const minRad = minDeg * DEG_TO_RAD;
        const maxRad = (cfg.maxAngleDeg ?? Math.max(45, minDeg)) * DEG_TO_RAD;
        const radius = Math.max(snap.span * 0.5, 1);
        const limit = Math.min(maxRad, Math.max(minRad, arc / radius));
        if (Math.abs(snap.rotationRad) <= 1e-6 || Math.abs(snap.rotationRad) < limit) return { state: 'possible' };
        state.phase = 'active';
        for (const c of frame.active) ctx.requestCapture(c.epoch);
      }
      const deltaRot = effectiveRot - emittedRot;
      emittedRot = lastRot = effectiveRot;
      return {
        state: first ? 'began' : 'changed',
        payload: makePayload(state, {
          rotationRad: effectiveRot,
          deltaRotationRad: deltaRot,
          focalX: snap.centroidX,
          focalY: snap.centroidY,
          pointers: frame.active.length,
          modality: 'direct',
          timeStamp: frame.timeStamp,
          isTrusted: state.streamTrusted,
        }),
      };
    },
    buildDirectEndPayload: (frame, state) =>
      makePayload(state, {
        rotationRad: lastRot,
        deltaRotationRad: 0,
        focalX: state.lastFocalX,
        focalY: state.lastFocalY,
        pointers: frame.active.length,
        modality: 'direct',
        timeStamp: frame.timeStamp,
        isTrusted: state.streamTrusted && isDirectFrameTrusted(frame),
      }),
  });
}
