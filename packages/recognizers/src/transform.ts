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

export interface TransformState {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
  readonly rotationRad: number;
}

export interface TransformPayload extends TransformState {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaScale: number;
  readonly deltaRotationRad: number;
  readonly focalX: number;
  readonly focalY: number;
  readonly pointers: number;
  readonly modality: 'direct' | 'indirect' | 'semantic';
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface TransformOptions {
  readonly id?: string;
  readonly initial?: Partial<TransformState>;
  readonly minScale?: number;
  readonly maxScale?: number;
  readonly allowRotate?: boolean;
  readonly allowSinglePointerPan?: boolean;
  readonly minSpanPx?: number;
  readonly onStart?: (payload: TransformPayload) => void;
  readonly onMove?: (payload: TransformPayload) => void;
  readonly onEnd?: (payload: TransformPayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSync?: (payload: TransformPayload, state: RecognizerState) => void;
}

/** Unified 2D affine pan+pinch+rotate camera manipulator with pre-clamped focal math (zero zoom-limit drift). */
export function transform(options: TransformOptions = {}): Recognizer<TransformPayload> {
  const { id, explicitId } = makeRecognizerId('transform', options.id);
  let cfg: TransformOptions = { ...options };
  const geom = new MultiTouchGeometry({ minSpanPx: cfg.minSpanPx ?? 16 });

  let camX = cfg.initial?.x ?? 0;
  let camY = cfg.initial?.y ?? 0;
  let camScale = cfg.initial?.scale ?? 1;
  let camRot = cfg.initial?.rotationRad ?? 0;

  let activeMode: 'none' | 'direct' | 'indirect' = 'none';
  let hasPrevFocal = false;
  let prevFX = 0;
  let prevFY = 0;

  const applyStep = (
    pFX: number,
    pFY: number,
    fx: number,
    fy: number,
    dScale: number,
    dRotRaw: number,
  ): { readonly dx: number; readonly dy: number; readonly effScale: number; readonly effRot: number } => {
    const minS = cfg.minScale ?? 1e-4;
    const maxS = cfg.maxScale ?? Infinity;
    const dRot = cfg.allowRotate === false ? 0 : dRotRaw;
    const nextScale = Math.min(maxS, Math.max(minS, camScale * dScale));
    const ratio = camScale > 0 ? nextScale / camScale : 1;
    const cos = Math.cos(dRot);
    const sin = Math.sin(dRot);
    const vx = camX - pFX;
    const vy = camY - pFY;
    const nextX = fx + (vx * cos - vy * sin) * ratio;
    const nextY = fy + (vx * sin + vy * cos) * ratio;
    const dx = nextX - camX;
    const dy = nextY - camY;
    camX = nextX;
    camY = nextY;
    camScale = nextScale;
    camRot += dRot;
    return { dx, dy, effScale: ratio, effRot: dRot };
  };

  const resetGesture = () => {
    geom.reset();
    activeMode = 'none';
    hasPrevFocal = false;
  };

  const makePayload = (
    dx: number,
    dy: number,
    dScale: number,
    dRot: number,
    fx: number,
    fy: number,
    pointers: number,
    modality: TransformPayload['modality'],
    timeStamp: number,
    isTrusted: boolean,
  ): TransformPayload => ({
    x: camX,
    y: camY,
    scale: camScale,
    rotationRad: camRot,
    deltaX: dx,
    deltaY: dy,
    deltaScale: dScale,
    deltaRotationRad: dRot,
    focalX: fx,
    focalY: fy,
    pointers,
    modality,
    timeStamp,
    isTrusted,
  });

  const handlers: GestureHandlers<TransformPayload> = {
    onStart: (p) => cfg.onStart?.(p),
    onMove: (p) => cfg.onMove?.(p),
    onEnd: (p) => cfg.onEnd?.(p),
    onCancel: (p) => cfg.onCancel?.(p),
    onSync: (p, s) => cfg.onSync?.(p, s),
  };

  return {
    id,
    explicitId,
    kind: 'transform',
    get policy(): SurfacePolicyRequirements {
      return {
        claimPanX: true,
        claimPanY: true,
        claimPinchZoom: true,
        suppressSelection: 'while-active',
        suppressNativeDrag: 'surface',
        requireTick1Wheel: true,
        requireSafariGesture: true,
        minContacts: cfg.allowSinglePointerPan === false ? 2 : 1,
      };
    },
    handlers,
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...cfg, ...(next as TransformOptions) };
    },
    shouldInterceptWheel(frame: IndirectScrollFrame | IndirectPinchFrame): 'intercept' | 'passthrough' {
      return frame.modality === 'pinch' || (frame.modality === 'scroll' && !frame.isMomentum) ? 'intercept' : 'passthrough';
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<TransformPayload> {
      const isActive = activeMode !== 'none';
      if (frame.kind === 'semantic') {
        const cx = ctx.metrics.width * 0.5;
        const cy = ctx.metrics.height * 0.5;
        if (frame.action === 'nudge') {
          camX += frame.deltaX;
          camY += frame.deltaY;
          return { state: 'changed', payload: makePayload(frame.deltaX, frame.deltaY, 1, 0, cx, cy, 0, 'semantic', frame.timeStamp, frame.isTrusted) };
        }
        if (frame.action === 'zoom') {
          const fx = frame.x ?? cx;
          const fy = frame.y ?? cy;
          const s = applyStep(fx, fy, fx, fy, frame.scaleFactor, 0);
          return { state: 'changed', payload: makePayload(s.dx, s.dy, s.effScale, 0, fx, fy, 0, 'semantic', frame.timeStamp, frame.isTrusted) };
        }
        if (frame.action === 'rotate') {
          const s = applyStep(cx, cy, cx, cy, 1, frame.deltaRotationRad);
          return { state: 'changed', payload: makePayload(s.dx, s.dy, 1, s.effRot, cx, cy, 0, 'semantic', frame.timeStamp, frame.isTrusted) };
        }
        return { state: isActive ? 'changed' : 'idle' };
      }

      if (frame.kind === 'indirect') {
        if (activeMode === 'direct') return { state: 'changed' };
        if (frame.phase === 'cancel' || frame.phase === 'end') {
          if (activeMode !== 'indirect') return { state: 'idle' };
          const fx = 'x' in frame ? frame.x : 0;
          const fy = 'y' in frame ? frame.y : 0;
          const payload = makePayload(0, 0, 1, 0, fx, fy, 0, 'indirect', frame.timeStamp, frame.isTrusted);
          resetGesture();
          return { state: frame.phase === 'cancel' ? 'cancelled' : 'ended', payload };
        }
        const first = activeMode === 'none';
        if (frame.modality === 'pinch') {
          activeMode = 'indirect';
          const s = applyStep(frame.x, frame.y, frame.x, frame.y, frame.deltaScale, frame.deltaRotationRad ?? 0);
          return {
            state: first ? 'began' : 'changed',
            payload: makePayload(s.dx, s.dy, s.effScale, s.effRot, frame.x, frame.y, 0, 'indirect', frame.timeStamp, frame.isTrusted),
          };
        }
        if (frame.modality === 'rotate') {
          activeMode = 'indirect';
          const s = applyStep(frame.x, frame.y, frame.x, frame.y, 1, frame.deltaRotationRad);
          return {
            state: first ? 'began' : 'changed',
            payload: makePayload(s.dx, s.dy, 1, s.effRot, frame.x, frame.y, 0, 'indirect', frame.timeStamp, frame.isTrusted),
          };
        }
        if (frame.modality === 'scroll') {
          if (first && frame.deltaX === 0 && frame.deltaY === 0) return { state: 'idle' };
          activeMode = 'indirect';
          camX += frame.deltaX;
          camY += frame.deltaY;
          return {
            state: first ? 'began' : 'changed',
            payload: makePayload(frame.deltaX, frame.deltaY, 1, 0, frame.x, frame.y, 0, 'indirect', frame.timeStamp, frame.isTrusted),
          };
        }
        return { state: isActive ? 'changed' : 'idle' };
      }

      if (frame.kind !== 'direct') return { state: isActive ? 'changed' : 'idle' };
      if (activeMode === 'indirect') return { state: 'changed' };
      const minPtrs = cfg.allowSinglePointerPan === false ? 2 : 1;

      if (frame.phase === 'down') {
        if (frame.active.length >= minPtrs) {
          const snap = geom.update(frame.active);
          prevFX = snap.centroidX;
          prevFY = snap.centroidY;
          hasPrevFocal = true;
        }
        return { state: activeMode === 'direct' ? 'changed' : 'possible' };
      }

      if (frame.phase === 'move' || frame.phase === 'chord') {
        if (frame.active.length < minPtrs) return { state: activeMode === 'direct' ? 'changed' : 'possible' };
        const snap = geom.update(frame.active);
        if (!hasPrevFocal) {
          prevFX = snap.centroidX;
          prevFY = snap.centroidY;
          hasPrevFocal = true;
          return { state: 'possible' };
        }
        const s = applyStep(prevFX, prevFY, snap.centroidX, snap.centroidY, snap.deltaRmsScale, snap.deltaRotationRad);
        prevFX = snap.centroidX;
        prevFY = snap.centroidY;
        const first = activeMode === 'none';
        activeMode = 'direct';
        if (first) {
          for (const c of frame.active) ctx.requestCapture(c.epoch);
        }
        return {
          state: first ? 'began' : 'changed',
          payload: makePayload(s.dx, s.dy, s.effScale, s.effRot, snap.centroidX, snap.centroidY, frame.active.length, 'direct', frame.timeStamp, frame.isTrusted),
        };
      }

      if (frame.phase === 'up') {
        if (frame.active.length >= minPtrs && activeMode === 'direct') {
          const snap = geom.update(frame.active);
          prevFX = snap.centroidX;
          prevFY = snap.centroidY;
          return { state: 'changed' };
        }
        if (activeMode === 'direct') {
          const payload = makePayload(0, 0, 1, 0, prevFX, prevFY, frame.active.length, 'direct', frame.timeStamp, frame.isTrusted);
          resetGesture();
          return { state: 'ended', payload };
        }
        resetGesture();
        return { state: 'failed' };
      }

      if (frame.phase === 'cancel') {
        const was = activeMode === 'direct';
        resetGesture();
        return { state: was ? 'cancelled' : 'failed' };
      }

      return { state: activeMode === 'direct' ? 'changed' : 'idle' };
    },
    onCancel() {
      resetGesture();
    },
    reset: resetGesture,
  };
}
