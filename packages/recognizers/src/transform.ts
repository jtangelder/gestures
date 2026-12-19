import type {
  ActivationSeed,
  CancelReason,
  DeviceKind,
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
import { isDirectFrameTrusted, isMouseBlocked, makeRecognizerId } from './shared.js';

export interface TransformState {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
  readonly rotationRad: number;
}

export type TransformOrigin = 'center' | 'top-left' | { readonly x: number; readonly y: number };

export interface TransformPayload extends TransformState {
  readonly rotationDeg: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaScale: number;
  readonly deltaRotationRad: number;
  readonly focalX: number;
  readonly focalY: number;
  readonly pointers: number;
  readonly modality: 'direct' | 'indirect' | 'semantic';
  readonly deviceKind: DeviceKind | 'indirect' | 'semantic';
  readonly modifiers: ModifierMask;
  readonly boundary?: 'min' | 'max';
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface TransformOptions {
  readonly id?: string;
  readonly enabled?: boolean;
  readonly initial?: Partial<TransformState>;
  /**
   * Resting CSS `transform-origin` in projected surface coordinates (default: `'center'`, matching CSS default `50% 50%`).
   * Pass `'top-left'` for `transform-origin: 0 0` canvases, or `{ x, y }` for a custom element pivot.
   */
  readonly origin?: TransformOrigin;
  /**
   * Optional external pose reader synced when a gesture starts (or on semantic actions while idle),
   * keeping focal-pinning math aligned after external springs, bounds clamping, or reset buttons.
   */
  readonly getState?: () => Partial<TransformState>;
  readonly minScale?: number;
  readonly maxScale?: number;
  readonly allowRotate?: boolean;
  readonly allowSinglePointerPan?: boolean;
  readonly minSpanPx?: number;
  /** Allowed mouse button indices for single-pointer pan (default: [0] primary only). */
  readonly buttons?: readonly number[];
  /** Allow macOS Ctrl + Left-Drag to pan (default: false). */
  readonly allowCtrlPrimary?: boolean;
  readonly acceptWheel?: boolean;
  readonly acceptMomentum?: boolean;
  readonly acceptIndirect?: boolean;
  readonly acceptSemantic?: boolean;
  readonly onStart?: (payload: TransformPayload) => void;
  readonly onChange?: (payload: TransformPayload) => void;
  readonly onEnd?: (payload: TransformPayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSync?: (payload: TransformPayload, state: GestureEmitState) => void;
}

const RAD_TO_DEG = 180 / Math.PI;
const finiteOr = (v: number | undefined, fallback: number): number => (v !== undefined && Number.isFinite(v) ? v : fallback);

/** Unified 2D affine pan+pinch+rotate camera manipulator with pre-clamped focal math (zero zoom-limit drift). */
export function transform(options: TransformOptions = {}): Recognizer<TransformPayload> {
  const { id, explicitId } = makeRecognizerId('transform', options.id);
  let cfg: TransformOptions = { ...options };
  const geom = new MultiTouchGeometry({ minSpanPx: cfg.minSpanPx ?? 16 });

  let camX = finiteOr(cfg.initial?.x, 0);
  let camY = finiteOr(cfg.initial?.y, 0);
  let camScale = cfg.initial?.scale !== undefined && Number.isFinite(cfg.initial.scale) && cfg.initial.scale > 0 ? cfg.initial.scale : 1;
  let camRot = finiteOr(cfg.initial?.rotationRad, 0);

  let activeMode: 'none' | 'direct' | 'indirect' = 'none';
  let geomSeeded = false;
  let lastFX = 0;
  let lastFY = 0;
  let originX = 0;
  let originY = 0;
  let deviceKind: DeviceKind = 'touch';
  let lastModifiers = 0;
  let streamTrusted = true;

  const resolveOrigin = (ctx: RecognizerContext): void => {
    const ox = ctx.metrics.originX ?? 0;
    const oy = ctx.metrics.originY ?? 0;
    const o = cfg.origin;
    if (o === 'top-left') {
      originX = ox;
      originY = oy;
    } else if (typeof o === 'object' && o !== null) {
      originX = ox + finiteOr(o.x, 0);
      originY = oy + finiteOr(o.y, 0);
    } else {
      originX = ox + ctx.metrics.width * 0.5;
      originY = oy + ctx.metrics.height * 0.5;
    }
  };

  const syncExternalState = () => {
    const ext = cfg.getState?.();
    if (!ext) return;
    if (ext.x !== undefined && Number.isFinite(ext.x)) camX = ext.x;
    if (ext.y !== undefined && Number.isFinite(ext.y)) camY = ext.y;
    if (ext.scale !== undefined && Number.isFinite(ext.scale) && ext.scale > 0) camScale = ext.scale;
    if (ext.rotationRad !== undefined && Number.isFinite(ext.rotationRad)) camRot = ext.rotationRad;
  };

  const applyStep = (
    pFX: number,
    pFY: number,
    fx: number,
    fy: number,
    dScaleRaw: number,
    dRotRaw: number,
    ox: number,
    oy: number,
  ): { readonly dx: number; readonly dy: number; readonly effScale: number; readonly effRot: number } => {
    const minS = Math.max(1e-4, finiteOr(cfg.minScale, 1e-4));
    const maxS = cfg.maxScale !== undefined && Number.isFinite(cfg.maxScale) ? Math.max(minS, cfg.maxScale) : Infinity;
    const dScale = Number.isFinite(dScaleRaw) && dScaleRaw > 0 ? dScaleRaw : 1;
    const dRot = cfg.allowRotate === false || !Number.isFinite(dRotRaw) ? 0 : dRotRaw;
    const nextScale = Math.min(maxS, Math.max(minS, camScale * dScale));
    const ratio = camScale > 0 ? nextScale / camScale : 1;
    const cos = Math.cos(dRot);
    const sin = Math.sin(dRot);
    // Solve focal-pinning around resting transform-origin (ox, oy): (ox + next) + r*R(dRot)*(p - (ox + cam)) keeps local point under f
    const vx = camX + ox - pFX;
    const vy = camY + oy - pFY;
    const nextX = fx - ox + (vx * cos - vy * sin) * ratio;
    const nextY = fy - oy + (vx * sin + vy * cos) * ratio;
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
    geomSeeded = false;
    lastModifiers = 0;
    streamTrusted = true;
  };

  const holdState = (): RecognizerResult<TransformPayload> => ({ state: activeMode !== 'none' ? 'unchanged' : 'idle' });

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
    boundary?: 'min' | 'max',
  ): TransformPayload => ({
    x: camX,
    y: camY,
    scale: camScale,
    rotationRad: camRot,
    rotationDeg: camRot * RAD_TO_DEG,
    deltaX: dx,
    deltaY: dy,
    deltaScale: dScale,
    deltaRotationRad: dRot,
    focalX: fx,
    focalY: fy,
    pointers,
    modality,
    deviceKind: modality === 'direct' ? deviceKind : modality,
    modifiers: modality === 'semantic' ? 0 : lastModifiers,
    ...(boundary !== undefined ? { boundary } : {}),
    timeStamp,
    isTrusted,
  });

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
        ...(cfg.buttons?.includes(1) ? { suppressMiddleClickAutoscroll: true } : {}),
        requireTick1Wheel: cfg.acceptWheel ?? cfg.acceptIndirect !== false,
        requireSafariGesture: cfg.acceptIndirect !== false,
        minContacts: cfg.allowSinglePointerPan === false ? 2 : 1,
      };
    },
    get handlers() {
      return cfg;
    },
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...(next as TransformOptions) };
      geom.setMinSpanPx(cfg.minSpanPx ?? 16);
    },
    shouldInterceptWheel(frame: IndirectScrollFrame | IndirectPinchFrame): 'intercept' | 'passthrough' {
      if (frame.modality === 'pinch' && cfg.acceptIndirect !== false) return 'intercept';
      const wheelAllowed = cfg.acceptWheel ?? cfg.acceptIndirect !== false;
      if (frame.modality === 'scroll' && wheelAllowed && (!frame.isMomentum || Boolean(cfg.acceptMomentum))) {
        return 'intercept';
      }
      return 'passthrough';
    },
    onActivate(seed: ActivationSeed) {
      resetGesture();
      const minPtrs = cfg.allowSinglePointerPan === false ? 2 : 1;
      if (seed.activeContacts.length >= minPtrs) {
        geom.update(seed.activeContacts);
        geomSeeded = true;
        streamTrusted = seed.activeContacts.every((c) => c.isTrusted);
      }
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<TransformPayload> {
      if ('modifiers' in frame) lastModifiers = frame.modifiers;
      if (frame.kind === 'semantic') {
        if (cfg.acceptSemantic === false) return holdState();
        if (activeMode === 'none') syncExternalState();
        resolveOrigin(ctx);
        const cx = ctx.metrics.width * 0.5;
        const cy = ctx.metrics.height * 0.5;
        const defaultFX = typeof cfg.origin === 'object' && cfg.origin !== null ? originX : cx;
        const defaultFY = typeof cfg.origin === 'object' && cfg.origin !== null ? originY : cy;
        if (frame.action === 'nudge') {
          camX += frame.deltaX;
          camY += frame.deltaY;
          return {
            state: 'changed',
            payload: makePayload(frame.deltaX, frame.deltaY, 1, 0, defaultFX, defaultFY, 0, 'semantic', frame.timeStamp, frame.isTrusted, frame.boundary),
          };
        }
        if (frame.action === 'zoom') {
          const fx = frame.x ?? defaultFX;
          const fy = frame.y ?? defaultFY;
          const s = applyStep(fx, fy, fx, fy, frame.scaleFactor, 0, originX, originY);
          return { state: 'changed', payload: makePayload(s.dx, s.dy, s.effScale, 0, fx, fy, 0, 'semantic', frame.timeStamp, frame.isTrusted) };
        }
        if (frame.action === 'rotate') {
          const fx = frame.x ?? defaultFX;
          const fy = frame.y ?? defaultFY;
          const s = applyStep(fx, fy, fx, fy, 1, frame.deltaRotationRad, originX, originY);
          return { state: 'changed', payload: makePayload(s.dx, s.dy, 1, s.effRot, fx, fy, 0, 'semantic', frame.timeStamp, frame.isTrusted) };
        }
        return holdState();
      }

      if (frame.kind === 'indirect') {
        if (activeMode === 'direct') return { state: 'unchanged' };
        if (frame.phase === 'cancel' || frame.phase === 'end') {
          if (activeMode !== 'indirect') return { state: 'idle' };
          if (frame.phase === 'cancel') {
            resetGesture();
            return { state: 'cancelled' };
          }
          const fx = 'x' in frame ? frame.x : 0;
          const fy = 'y' in frame ? frame.y : 0;
          const payload = makePayload(0, 0, 1, 0, fx, fy, 0, 'indirect', frame.timeStamp, streamTrusted && frame.isTrusted);
          resetGesture();
          return { state: 'ended', payload };
        }
        const first = activeMode === 'none';
        if ((frame.modality === 'pinch' || frame.modality === 'rotate') && cfg.acceptIndirect !== false) {
          const dScale = frame.modality === 'pinch' ? frame.deltaScale : 1;
          const dRot = frame.deltaRotationRad ?? 0;
          streamTrusted = streamTrusted && frame.isTrusted;
          if (first && Math.abs(dScale - 1) < 1e-6 && Math.abs(dRot) < 1e-6) {
            return { state: 'possible' };
          }
          if (first) syncExternalState();
          activeMode = 'indirect';
          resolveOrigin(ctx);
          const s = applyStep(frame.x, frame.y, frame.x, frame.y, dScale, dRot, originX, originY);
          return {
            state: first ? 'began' : 'changed',
            payload: makePayload(s.dx, s.dy, s.effScale, s.effRot, frame.x, frame.y, 0, 'indirect', frame.timeStamp, streamTrusted),
          };
        }
        const wheelAllowed = cfg.acceptWheel ?? cfg.acceptIndirect !== false;
        if (frame.modality === 'scroll' && wheelAllowed) {
          if (frame.isMomentum && !cfg.acceptMomentum) {
            if (activeMode === 'indirect') {
              const payload = makePayload(0, 0, 1, 0, frame.x, frame.y, 0, 'indirect', frame.timeStamp, streamTrusted && frame.isTrusted);
              resetGesture();
              return { state: 'ended', payload };
            }
            return { state: 'idle' };
          }
          if (first && frame.deltaX === 0 && frame.deltaY === 0) return { state: 'idle' };
          if (first) syncExternalState();
          streamTrusted = streamTrusted && frame.isTrusted;
          activeMode = 'indirect';
          const dx = -frame.deltaX;
          const dy = -frame.deltaY;
          camX += dx;
          camY += dy;
          return {
            state: first ? 'began' : 'changed',
            payload: makePayload(dx, dy, 1, 0, frame.x, frame.y, 0, 'indirect', frame.timeStamp, streamTrusted),
          };
        }
        return holdState();
      }

      if (frame.kind !== 'direct') return holdState();
      if (activeMode === 'indirect') return { state: 'unchanged' };
      const minPtrs = cfg.allowSinglePointerPan === false ? 2 : 1;

      if (frame.phase === 'down') {
        if (isMouseBlocked(frame, cfg.buttons, cfg.allowCtrlPrimary)) {
          return { state: activeMode === 'direct' ? 'unchanged' : 'failed' };
        }
        if (frame.active.length >= minPtrs) {
          streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
          deviceKind = frame.active[0]?.deviceKind ?? 'touch';
          geom.update(frame.active);
          geomSeeded = true;
        }
        return { state: activeMode === 'direct' ? 'unchanged' : 'possible' };
      }

      if (frame.phase === 'move' || frame.phase === 'chord') {
        if (frame.active.length < minPtrs) return { state: activeMode === 'direct' ? 'unchanged' : 'possible' };
        streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
        const snap = geom.update(frame.active);
        if (!geomSeeded) {
          geomSeeded = true;
          return { state: 'possible' };
        }
        const first = activeMode === 'none';
        if (first) syncExternalState();
        // Derive previous focal from MultiTouchGeometry's rebase-safe delta so contact join/lift/chord never jumps centroid
        const pFX = snap.centroidX - snap.deltaX;
        const pFY = snap.centroidY - snap.deltaY;
        resolveOrigin(ctx);
        const s = applyStep(pFX, pFY, snap.centroidX, snap.centroidY, snap.deltaRmsScale, snap.deltaRotationRad, originX, originY);
        lastFX = snap.centroidX;
        lastFY = snap.centroidY;
        activeMode = 'direct';
        if (first) {
          for (const c of frame.active) ctx.requestCapture(c.epoch);
        }
        return {
          state: first ? 'began' : 'changed',
          payload: makePayload(s.dx, s.dy, s.effScale, s.effRot, snap.centroidX, snap.centroidY, frame.active.length, 'direct', frame.timeStamp, streamTrusted),
        };
      }

      if (frame.phase === 'up' || frame.phase === 'cancel') {
        if (frame.active.length >= minPtrs) {
          const snap = geom.update(frame.active);
          lastFX = snap.centroidX;
          lastFY = snap.centroidY;
          return { state: activeMode === 'direct' ? 'unchanged' : 'possible' };
        }
        const wasActive = activeMode === 'direct';
        if (frame.phase === 'up' && wasActive) {
          const payload = makePayload(
            0,
            0,
            1,
            0,
            lastFX,
            lastFY,
            frame.active.length,
            'direct',
            frame.timeStamp,
            streamTrusted && isDirectFrameTrusted(frame),
          );
          resetGesture();
          return { state: 'ended', payload };
        }
        resetGesture();
        if (frame.phase === 'cancel') return { state: wasActive ? 'cancelled' : 'failed' };
        return { state: frame.active.length > 0 ? 'idle' : 'failed' };
      }

      return holdState();
    },
    onCancel() {
      resetGesture();
    },
    reset: resetGesture,
  };
}
