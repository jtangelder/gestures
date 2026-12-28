import type {
  ActivationSeed,
  CancelReason,
  DeviceKind,
  DirectContact,
  DirectContactFrame,
  GestureEmitState,
  IndirectManipulationFrame,
  IndirectPinchFrame,
  IndirectScrollFrame,
  InputFrame,
  ModifierMask,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  SemanticActionFrame,
  SurfacePolicyRequirements,
  VelocityEstimate,
} from '@gestures/core';
import { MultiTouchGeometry } from '@gestures/core/geometry';
import {
  createMultiLiftVelocity,
  createVelocityEngine,
  defaultSlop,
  feedVelocity,
  filterIgnoredContacts,
  isDirectFrameTrusted,
  isIgnoredOnlyMove,
  isMouseBlocked,
  isMouseContactAllowed,
  makeRecognizerId,
  normalizeOptions,
  shouldIgnoreUpOrCancel,
  surfaceCenter,
} from './shared.js';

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
  readonly vx: number;
  readonly vy: number;
  readonly speed: number;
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
  /**
   * Minimum allowed cumulative scale. Scale is clamped incrementally per frame (forgetting overshoot past the
   * limit) so reversing away from the bound responds immediately without unwinding overshoot, unlike raw `pinch()`.
   */
  readonly minScale?: number;
  /**
   * Maximum allowed cumulative scale. Scale is clamped incrementally per frame (forgetting overshoot past the
   * limit) so reversing away from the bound responds immediately without unwinding overshoot, unlike raw `pinch()`.
   */
  readonly maxScale?: number;
  readonly allowRotate?: boolean;
  readonly allowSinglePointerPan?: boolean;
  readonly minSpanPx?: number;
  /** Direct-pointer activation slop in CSS px (default: per-device 4 mouse / 6 pen / 10 touch). */
  readonly slopPx?: number;
  readonly scaleSlop?: number;
  /** Allowed mouse button indices for single-pointer pan (default: [0] primary only). */
  readonly buttons?: readonly number[];
  /** Allow macOS Ctrl + Left-Drag to pan (default: false). */
  readonly allowCtrlPrimary?: boolean;
  /** Intercept plain wheel scroll frames for panning (default: true when `acceptIndirect` is enabled). */
  readonly acceptWheel?: boolean;
  /** Continue panning during trackpad momentum scroll inertia (default: false). */
  readonly acceptMomentum?: boolean;
  /** Intercept trackpad Ctrl+wheel pinch and Safari GestureEvent pinch/rotate streams (default: true). */
  readonly acceptIndirect?: boolean;
  readonly acceptSemantic?: boolean;
  readonly onStart?: (payload: TransformPayload) => void;
  readonly onChange?: (payload: TransformPayload) => void;
  readonly onEnd?: (payload: TransformPayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSync?: (payload: TransformPayload, state: GestureEmitState) => void;
}

const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;
const ZERO_VEL: VelocityEstimate = { vx: 0, vy: 0, speed: 0 };
const finiteOr = (v: number | undefined, fallback: number): number => (v !== undefined && Number.isFinite(v) ? v : fallback);
const resolveMinSpan = (v: number | undefined): number => (v !== undefined && Number.isFinite(v) && v >= 0 ? v : 16);

/**
 * Unified 2D affine pan+pinch+rotate camera manipulator with pre-clamped focal math (zero zoom-limit drift).
 * Scale clamping against `minScale`/`maxScale` is incremental per frame (forgetting overshoot) so reversing
 * away from a zoom limit responds immediately without unwinding overshoot, unlike raw `pinch()`.
 */
export function transform(optionsOrOnChange?: TransformOptions | ((payload: TransformPayload) => void)): Recognizer<TransformPayload> {
  let cfg: TransformOptions = normalizeOptions<TransformOptions, TransformPayload>(optionsOrOnChange, 'onChange');
  const { id, explicitId } = makeRecognizerId('transform', cfg.id);
  const geom = new MultiTouchGeometry({ minSpanPx: resolveMinSpan(cfg.minSpanPx) });
  const vel = createVelocityEngine();
  const multiLift = createMultiLiftVelocity();
  const ignoredEpochs = new Set<number>();

  const cam = {
    x: finiteOr(cfg.initial?.x, 0),
    y: finiteOr(cfg.initial?.y, 0),
    scale: cfg.initial?.scale !== undefined && Number.isFinite(cfg.initial.scale) && cfg.initial.scale > 0 ? cfg.initial.scale : 1,
    rot: finiteOr(cfg.initial?.rotationRad, 0),
  };

  const origin = { x: 0, y: 0 };

  const stroke: {
    mode: 'none' | 'direct' | 'indirect';
    indirectModality: 'none' | 'scroll' | 'pinch-rotate';
    indirectPossible: boolean;
    geomSeeded: boolean;
    slopBypassed: boolean;
    startSpan: number;
    indX: number;
    indY: number;
    lastWheelTime: number;
    lastFX: number;
    lastFY: number;
    deviceKind: DeviceKind;
    lastModifiers: number;
    trusted: boolean;
  } = {
    mode: 'none',
    indirectModality: 'none',
    indirectPossible: false,
    geomSeeded: false,
    slopBypassed: false,
    startSpan: 0,
    indX: 0,
    indY: 0,
    lastWheelTime: 0,
    lastFX: 0,
    lastFY: 0,
    deviceKind: 'touch',
    lastModifiers: 0,
    trusted: true,
  };

  const resolveOrigin = (ctx: RecognizerContext): void => {
    const ox = ctx.metrics.originX ?? 0;
    const oy = ctx.metrics.originY ?? 0;
    const o = cfg.origin;
    if (o === 'top-left') {
      origin.x = ox;
      origin.y = oy;
    } else if (typeof o === 'object' && o !== null) {
      origin.x = ox + finiteOr(o.x, 0);
      origin.y = oy + finiteOr(o.y, 0);
    } else {
      origin.x = ox + ctx.metrics.width * 0.5;
      origin.y = oy + ctx.metrics.height * 0.5;
    }
  };

  const syncExternalState = () => {
    const ext = cfg.getState?.();
    if (!ext) return;
    if (ext.x !== undefined && Number.isFinite(ext.x)) cam.x = ext.x;
    if (ext.y !== undefined && Number.isFinite(ext.y)) cam.y = ext.y;
    if (ext.scale !== undefined && Number.isFinite(ext.scale) && ext.scale > 0) cam.scale = ext.scale;
    if (ext.rotationRad !== undefined && Number.isFinite(ext.rotationRad)) cam.rot = ext.rotationRad;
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
    const nextScale = Math.min(maxS, Math.max(minS, cam.scale * dScale));
    const ratio = cam.scale > 0 ? nextScale / cam.scale : 1;
    const cos = Math.cos(dRot);
    const sin = Math.sin(dRot);
    // Solve focal-pinning around resting transform-origin (ox, oy): (ox + next) + r*R(dRot)*(p - (ox + cam)) keeps local point under f
    const vx = cam.x + ox - pFX;
    const vy = cam.y + oy - pFY;
    const nextX = fx - ox + (vx * cos - vy * sin) * ratio;
    const nextY = fy - oy + (vx * sin + vy * cos) * ratio;
    if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) {
      return { dx: 0, dy: 0, effScale: 1, effRot: 0 };
    }
    const dx = nextX - cam.x;
    const dy = nextY - cam.y;
    cam.x = nextX;
    cam.y = nextY;
    cam.scale = nextScale;
    cam.rot += dRot;
    return { dx, dy, effScale: ratio, effRot: dRot };
  };

  const resetGesture = () => {
    geom.reset();
    vel.reset();
    multiLift.clear();
    ignoredEpochs.clear();
    stroke.mode = 'none';
    stroke.indirectModality = 'none';
    stroke.indirectPossible = false;
    stroke.geomSeeded = false;
    stroke.slopBypassed = false;
    stroke.startSpan = stroke.indX = stroke.indY = stroke.lastWheelTime = 0;
    stroke.lastModifiers = 0;
    stroke.trusted = true;
  };

  const holdState = (): RecognizerResult<TransformPayload> => ({
    state: stroke.mode !== 'none' || stroke.geomSeeded || stroke.indirectPossible ? 'unchanged' : 'idle',
  });

  const makePayload = (p: {
    readonly dx: number;
    readonly dy: number;
    readonly dScale: number;
    readonly dRot: number;
    readonly fx: number;
    readonly fy: number;
    readonly pointers: number;
    readonly modality: TransformPayload['modality'];
    readonly timeStamp: number;
    readonly isTrusted: boolean;
    readonly v?: VelocityEstimate | undefined;
    readonly boundary?: 'min' | 'max' | undefined;
  }): TransformPayload => {
    const v = p.v ?? ZERO_VEL;
    return {
      x: cam.x,
      y: cam.y,
      scale: cam.scale,
      rotationRad: cam.rot,
      rotationDeg: cam.rot * RAD_TO_DEG,
      deltaX: p.dx,
      deltaY: p.dy,
      deltaScale: p.dScale,
      deltaRotationRad: p.dRot,
      vx: v.vx,
      vy: v.vy,
      speed: v.speed,
      focalX: p.fx,
      focalY: p.fy,
      pointers: p.pointers,
      modality: p.modality,
      deviceKind: p.modality === 'direct' ? stroke.deviceKind : p.modality,
      modifiers: p.modality === 'semantic' ? 0 : stroke.lastModifiers,
      ...(p.boundary !== undefined ? { boundary: p.boundary } : {}),
      timeStamp: p.timeStamp,
      isTrusted: p.isTrusted,
    };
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
        ...(cfg.buttons?.includes(1) ? { suppressMiddleClickAutoscroll: true } : {}),
        requireTick1Wheel: Boolean(cfg.acceptWheel) || cfg.acceptIndirect !== false,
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
      geom.setMinSpanPx(resolveMinSpan(cfg.minSpanPx));
    },
    shouldInterceptWheel(frame: IndirectScrollFrame | IndirectPinchFrame): 'intercept' | 'passthrough' {
      if (stroke.mode === 'direct' || stroke.geomSeeded) return 'passthrough';
      if (frame.modality === 'pinch' && cfg.acceptIndirect !== false) return 'intercept';
      const wheelAllowed = cfg.acceptWheel ?? cfg.acceptIndirect !== false;
      if (frame.modality === 'scroll' && wheelAllowed && (!frame.isMomentum || Boolean(cfg.acceptMomentum))) {
        if (stroke.mode !== 'indirect' && !frame.deltaX && !frame.deltaY) return 'passthrough';
        return 'intercept';
      }
      return 'passthrough';
    },
    onActivate(seed: ActivationSeed) {
      resetGesture();
      const allowed: DirectContact[] = [];
      for (const c of seed.activeContacts) {
        if (isMouseContactAllowed(c, cfg.buttons)) allowed.push(c);
        else ignoredEpochs.add(c.epoch);
      }
      const minPtrs = cfg.allowSinglePointerPan === false ? 2 : 1;
      if (allowed.length >= minPtrs) {
        stroke.slopBypassed = true;
        const snap = geom.update(allowed);
        stroke.geomSeeded = true;
        stroke.startSpan = snap.span;
        stroke.deviceKind = allowed[0]?.deviceKind ?? 'touch';
        vel.addSample(seed.timeStamp, snap.totalX, snap.totalY);
        stroke.trusted = allowed.every((c) => c.isTrusted);
      }
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<TransformPayload> {
      if (frame.kind === 'semantic') return onSemantic(frame, ctx);
      if (frame.kind === 'indirect') return onIndirect(frame, ctx);
      if (frame.kind === 'direct') return onDirect(frame, ctx);
      return holdState();
    },
    onCancel() {
      resetGesture();
    },
    reset: resetGesture,
  };

  function onSemantic(frame: SemanticActionFrame, ctx: RecognizerContext): RecognizerResult<TransformPayload> {
    if (cfg.acceptSemantic === false) return holdState();
    if (stroke.mode === 'none') syncExternalState();
    resolveOrigin(ctx);
    const center = surfaceCenter(ctx.metrics);
    const defaultFX = typeof cfg.origin === 'object' && cfg.origin !== null ? origin.x : center.x;
    const defaultFY = typeof cfg.origin === 'object' && cfg.origin !== null ? origin.y : center.y;
    if (frame.action === 'nudge') {
      const dx = finiteOr(frame.deltaX, 0);
      const dy = finiteOr(frame.deltaY, 0);
      if (dx === 0 && dy === 0 && frame.boundary === undefined) return holdState();
      cam.x += dx;
      cam.y += dy;
      return {
        state: 'changed',
        payload: makePayload({
          dx,
          dy,
          dScale: 1,
          dRot: 0,
          fx: defaultFX,
          fy: defaultFY,
          pointers: 0,
          modality: 'semantic',
          timeStamp: frame.timeStamp,
          isTrusted: frame.isTrusted,
          v: ZERO_VEL,
          boundary: frame.boundary,
        }),
      };
    }
    if (frame.action === 'zoom') {
      const fx = frame.x ?? defaultFX;
      const fy = frame.y ?? defaultFY;
      const s = applyStep(fx, fy, fx, fy, frame.scaleFactor, 0, origin.x, origin.y);
      return {
        state: 'changed',
        payload: makePayload({
          dx: s.dx,
          dy: s.dy,
          dScale: s.effScale,
          dRot: 0,
          fx,
          fy,
          pointers: 0,
          modality: 'semantic',
          timeStamp: frame.timeStamp,
          isTrusted: frame.isTrusted,
          v: ZERO_VEL,
          boundary: undefined,
        }),
      };
    }
    if (frame.action === 'rotate') {
      if (cfg.allowRotate === false) return holdState();
      const fx = frame.x ?? defaultFX;
      const fy = frame.y ?? defaultFY;
      const s = applyStep(fx, fy, fx, fy, 1, frame.deltaRotationRad, origin.x, origin.y);
      return {
        state: 'changed',
        payload: makePayload({
          dx: s.dx,
          dy: s.dy,
          dScale: 1,
          dRot: s.effRot,
          fx,
          fy,
          pointers: 0,
          modality: 'semantic',
          timeStamp: frame.timeStamp,
          isTrusted: frame.isTrusted,
          v: ZERO_VEL,
          boundary: undefined,
        }),
      };
    }
    return holdState();
  }

  function onIndirectEndOrCancel(
    frame: IndirectManipulationFrame,
    ctx: RecognizerContext,
  ): RecognizerResult<TransformPayload> {
    if (stroke.mode !== 'indirect') {
      const wasPossible = stroke.indirectPossible;
      if (wasPossible) resetGesture();
      return { state: wasPossible ? 'failed' : 'idle' };
    }
    if (frame.phase === 'cancel') {
      resetGesture();
      return { state: 'cancelled' };
    }
    const v = frame.modality === 'scroll' ? vel.compute(stroke.lastWheelTime) : ZERO_VEL;
    const fx = frame.x;
    const fy = frame.y;
    let dx = 0;
    let dy = 0;
    let dScale = 1;
    let dRot = 0;
    if (cfg.acceptIndirect !== false && (frame.modality === 'pinch' || frame.modality === 'rotate')) {
      const rawScale = frame.modality === 'pinch' ? frame.deltaScale : 1;
      const ds = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1;
      const rawRot = frame.deltaRotationRad ?? 0;
      const dr = cfg.allowRotate === false || !Number.isFinite(rawRot) ? 0 : rawRot;
      if (Math.abs(ds - 1) >= 1e-6 || Math.abs(dr) >= 1e-6) {
        resolveOrigin(ctx);
        const s = applyStep(fx, fy, fx, fy, ds, dr, origin.x, origin.y);
        dx = s.dx;
        dy = s.dy;
        dScale = s.effScale;
        dRot = s.effRot;
      }
    }
    const payload = makePayload({
      dx,
      dy,
      dScale,
      dRot,
      fx,
      fy,
      pointers: 0,
      modality: 'indirect',
      timeStamp: frame.timeStamp,
      isTrusted: stroke.trusted && frame.isTrusted,
      v,
    });
    resetGesture();
    return { state: 'ended', payload };
  }

  function onIndirectPinchRotate(
    frame: Extract<IndirectManipulationFrame, { modality: 'pinch' | 'rotate' }>,
    ctx: RecognizerContext,
    first: boolean,
  ): RecognizerResult<TransformPayload> {
    const rawScale = frame.modality === 'pinch' ? frame.deltaScale : 1;
    const dScale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1;
    const rawRot = frame.deltaRotationRad ?? 0;
    const dRot = cfg.allowRotate === false || !Number.isFinite(rawRot) ? 0 : rawRot;
    stroke.trusted = stroke.trusted && frame.isTrusted;
    if (first && Math.abs(dScale - 1) < 1e-6 && Math.abs(dRot) < 1e-6) {
      stroke.indirectPossible = true;
      stroke.indirectModality = 'pinch-rotate';
      return { state: 'possible' };
    }
    if (first) syncExternalState();
    stroke.indirectPossible = false;
    stroke.mode = 'indirect';
    stroke.indirectModality = 'pinch-rotate';
    resolveOrigin(ctx);
    const s = applyStep(frame.x, frame.y, frame.x, frame.y, dScale, dRot, origin.x, origin.y);
    return {
      state: first ? 'began' : 'changed',
      payload: makePayload({
        dx: s.dx,
        dy: s.dy,
        dScale: s.effScale,
        dRot: s.effRot,
        fx: frame.x,
        fy: frame.y,
        pointers: 0,
        modality: 'indirect',
        timeStamp: frame.timeStamp,
        isTrusted: stroke.trusted,
        v: ZERO_VEL,
      }),
    };
  }

  function onIndirectScroll(
    frame: Extract<IndirectManipulationFrame, { modality: 'scroll' }>,
    first: boolean,
  ): RecognizerResult<TransformPayload> {
    if (frame.isMomentum && !cfg.acceptMomentum) {
      if (stroke.mode === 'indirect') {
        const v = vel.compute(stroke.lastWheelTime);
        const payload = makePayload({
          dx: 0,
          dy: 0,
          dScale: 1,
          dRot: 0,
          fx: frame.x,
          fy: frame.y,
          pointers: 0,
          modality: 'indirect',
          timeStamp: frame.timeStamp,
          isTrusted: stroke.trusted && frame.isTrusted,
          v,
        });
        resetGesture();
        return { state: 'ended', payload };
      }
      return { state: 'idle' };
    }
    if (first && frame.deltaX === 0 && frame.deltaY === 0) return { state: 'idle' };
    if (first || frame.timeStamp - stroke.lastWheelTime > 160) {
      vel.reset();
      stroke.indX = stroke.indY = 0;
    }
    stroke.lastWheelTime = frame.timeStamp;
    if (first) syncExternalState();
    stroke.trusted = stroke.trusted && frame.isTrusted;
    stroke.mode = 'indirect';
    stroke.indirectModality = 'scroll';
    const dx = -finiteOr(frame.deltaX, 0);
    const dy = -finiteOr(frame.deltaY, 0);
    cam.x += dx;
    cam.y += dy;
    stroke.indX += dx;
    stroke.indY += dy;
    vel.addSample(frame.timeStamp, stroke.indX, stroke.indY);
    return {
      state: first ? 'began' : 'changed',
      payload: makePayload({
        dx,
        dy,
        dScale: 1,
        dRot: 0,
        fx: frame.x,
        fy: frame.y,
        pointers: 0,
        modality: 'indirect',
        timeStamp: frame.timeStamp,
        isTrusted: stroke.trusted,
        v: vel.compute(frame.timeStamp),
      }),
    };
  }

  function onIndirect(frame: IndirectManipulationFrame, ctx: RecognizerContext): RecognizerResult<TransformPayload> {
    const isClosing = frame.phase === 'cancel' || frame.phase === 'end';
    const ownsPinchRotate =
      stroke.indirectModality === 'pinch-rotate' && (stroke.mode === 'indirect' || stroke.indirectPossible);
    const ownsScroll = stroke.indirectModality === 'scroll' && stroke.mode === 'indirect';
    const isPinchRotate =
      (frame.modality === 'pinch' || (frame.modality === 'rotate' && (cfg.allowRotate !== false || (isClosing && ownsPinchRotate)))) &&
      (cfg.acceptIndirect !== false || (isClosing && ownsPinchRotate));
    const wheelAllowed = cfg.acceptWheel ?? cfg.acceptIndirect !== false;
    const isScroll = frame.modality === 'scroll' && (wheelAllowed || (isClosing && ownsScroll));
    if (!isPinchRotate && !isScroll) return holdState();
    if (stroke.mode === 'direct' || (stroke.mode === 'none' && stroke.geomSeeded)) return holdState();
    const group: 'scroll' | 'pinch-rotate' = isScroll ? 'scroll' : 'pinch-rotate';
    if (stroke.indirectModality !== 'none' && stroke.indirectModality !== group) return holdState();
    stroke.lastModifiers = frame.modifiers;

    if (isClosing) return onIndirectEndOrCancel(frame, ctx);
    const first = stroke.mode === 'none';
    if (frame.modality === 'pinch' || frame.modality === 'rotate') return onIndirectPinchRotate(frame, ctx, first);
    if (frame.modality === 'scroll') return onIndirectScroll(frame, first);
    return holdState();
  }

  function isDirectSlopMet(
    activeCount: number,
    ctx: RecognizerContext,
    snap: ReturnType<MultiTouchGeometry['update']>,
  ): boolean {
    // Gate 'possible' -> 'began' on pan/pinch/rotate slop so sub-slop touch jitter never steals sibling tap()/hold(),
    // then emit full accumulated delta from down on 'began' (no permanent pose subtraction) so deltas stay continuous across activation.
    if (stroke.slopBypassed || cfg.slopPx === 0) {
      return !(
        snap.totalX === 0 &&
        snap.totalY === 0 &&
        snap.rmsScale === 1 &&
        (cfg.allowRotate === false || snap.rotationRad === 0)
      );
    }
    const vis = Math.max(1, ctx.metrics.visualScale);
    const panSlop = defaultSlop(stroke.deviceKind, vis, cfg.slopPx);
    if (Math.hypot(snap.totalX, snap.totalY) >= panSlop) return true;
    if (activeCount < 2) return false;

    const pinchSlop = (cfg.slopPx ?? 8) / vis;
    const sSlop = cfg.scaleSlop ?? 0.05;
    if (
      snap.rmsScale !== 1 &&
      Math.abs(snap.span - stroke.startSpan) >= pinchSlop &&
      Math.abs(snap.rmsScale - 1) >= sSlop
    ) {
      return true;
    }
    const radius = Math.max(snap.span * 0.5, 1);
    const rotLimit = Math.min(45 * DEG_TO_RAD, Math.max(6 * DEG_TO_RAD, 12 / vis / radius));
    return cfg.allowRotate !== false && snap.rotationRad !== 0 && Math.abs(snap.rotationRad) >= rotLimit;
  }

  function onDirectDown(frame: DirectContactFrame, minPtrs: number): RecognizerResult<TransformPayload> {
    if (isMouseBlocked(frame, cfg.buttons, cfg.allowCtrlPrimary)) {
      for (const c of frame.changed) ignoredEpochs.add(c.epoch);
      if (stroke.mode === 'direct') return { state: 'unchanged' };
      const kept = filterIgnoredContacts(ignoredEpochs, frame.active);
      if (kept.length > 0) return { state: 'unchanged' };
      resetGesture();
      return { state: 'failed' };
    }
    for (const c of frame.active) {
      if (!isMouseContactAllowed(c, cfg.buttons)) ignoredEpochs.add(c.epoch);
    }
    const allowed = filterIgnoredContacts(ignoredEpochs, frame.active);
    if (allowed.length === frame.changed.length) {
      if (stroke.mode === 'direct') {
        resetGesture();
        return { state: 'cancelled' };
      }
      const liveIgnored = frame.active.filter((c) => ignoredEpochs.has(c.epoch)).map((c) => c.epoch);
      resetGesture();
      for (const epoch of liveIgnored) ignoredEpochs.add(epoch);
    }
    stroke.lastModifiers = frame.modifiers;
    if (allowed.length < minPtrs) return holdState();
    if (allowed.length >= 2) multiLift.clear();
    stroke.trusted = stroke.trusted && isDirectFrameTrusted(frame);
    stroke.deviceKind = allowed[0]?.deviceKind ?? 'touch';
    const snap = geom.update(allowed);
    if (!stroke.geomSeeded) {
      stroke.geomSeeded = true;
      stroke.startSpan = snap.span;
      vel.addSample(frame.timeStamp, snap.totalX, snap.totalY);
    } else if (stroke.mode === 'none' && allowed.length >= 2) {
      stroke.startSpan = snap.span;
    }
    return { state: stroke.mode === 'direct' ? 'unchanged' : 'possible' };
  }

  function onDirectMove(
    frame: DirectContactFrame,
    ctx: RecognizerContext,
    minPtrs: number,
  ): RecognizerResult<TransformPayload> {
    if (isIgnoredOnlyMove(ignoredEpochs, frame)) return holdState();
    const active = filterIgnoredContacts(ignoredEpochs, frame.active);
    if (active.length < minPtrs) return holdState();
    if (!stroke.geomSeeded && active.length < 2) return holdState();
    stroke.lastModifiers = frame.modifiers;
    stroke.trusted = stroke.trusted && isDirectFrameTrusted(frame);
    const snap = geom.update(active);
    const p0 = active[0];
    feedVelocity(vel, frame, snap.totalX, snap.totalY, p0 ? snap.totalX - p0.x : 0, p0 ? snap.totalY - p0.y : 0);
    if (!stroke.geomSeeded) {
      stroke.geomSeeded = true;
      stroke.startSpan = snap.span;
      stroke.deviceKind = p0?.deviceKind ?? 'touch';
      return { state: 'possible' };
    }
    const minSpan = resolveMinSpan(cfg.minSpanPx);
    if ((stroke.startSpan <= 0 || stroke.startSpan < minSpan) && snap.span > 0 && snap.span >= minSpan) {
      stroke.startSpan = snap.span;
    }

    const first = stroke.mode === 'none';
    if (first) {
      if (!isDirectSlopMet(active.length, ctx, snap)) return { state: 'possible' };
      syncExternalState();
    }
    // Derive previous focal from MultiTouchGeometry's rebase-safe total/delta so contact join/lift/chord never jumps centroid
    const pFX = first ? snap.centroidX - snap.totalX : snap.centroidX - snap.deltaX;
    const pFY = first ? snap.centroidY - snap.totalY : snap.centroidY - snap.deltaY;
    const dScale = first ? snap.rmsScale : snap.deltaRmsScale;
    const dRot = first ? snap.rotationRad : snap.deltaRotationRad;
    resolveOrigin(ctx);
    const s = applyStep(pFX, pFY, snap.centroidX, snap.centroidY, dScale, dRot, origin.x, origin.y);
    stroke.lastFX = snap.centroidX;
    stroke.lastFY = snap.centroidY;
    stroke.mode = 'direct';
    if (first) {
      for (const c of active) ctx.requestCapture(c.epoch);
    }
    const rawV = vel.compute(frame.timeStamp, stroke.deviceKind === 'mouse');
    const v = active.length === 1 ? multiLift.resolve(frame.timeStamp, rawV) : rawV;
    return {
      state: first ? 'began' : 'changed',
      payload: makePayload({
        dx: s.dx,
        dy: s.dy,
        dScale: s.effScale,
        dRot: s.effRot,
        fx: snap.centroidX,
        fy: snap.centroidY,
        pointers: active.length,
        modality: 'direct',
        timeStamp: frame.timeStamp,
        isTrusted: stroke.trusted,
        v,
      }),
    };
  }

  function onDirectUpOrCancel(frame: DirectContactFrame, minPtrs: number): RecognizerResult<TransformPayload> {
    if (shouldIgnoreUpOrCancel(ignoredEpochs, frame, minPtrs)) return holdState();
    const active = filterIgnoredContacts(ignoredEpochs, frame.active);
    if (stroke.mode !== 'direct' && !stroke.geomSeeded) return holdState();
    if (active.length >= minPtrs) {
      const changedAllowed = filterIgnoredContacts(ignoredEpochs, frame.changed);
      const prevCount = active.length + changedAllowed.length;
      if (frame.phase === 'up' && prevCount >= 2 && active.length < prevCount) {
        const heldVel =
          stroke.mode === 'direct'
            ? vel.compute(frame.timeStamp, stroke.deviceKind === 'mouse')
            : ZERO_VEL;
        multiLift.record(frame.timeStamp, heldVel);
      }
      stroke.trusted = stroke.trusted && isDirectFrameTrusted(frame);
      const snap = geom.update(active);
      if (stroke.mode === 'none') stroke.startSpan = snap.span;
      stroke.lastFX = snap.centroidX;
      stroke.lastFY = snap.centroidY;
      return { state: stroke.mode === 'direct' ? 'unchanged' : 'possible' };
    }
    const wasActive = stroke.mode === 'direct';
    if (frame.phase === 'up' && wasActive) {
      stroke.lastModifiers = frame.modifiers;
      const isMouse = stroke.deviceKind === 'mouse';
      vel.endSample(frame.timeStamp, isMouse);
      const v = multiLift.resolve(frame.timeStamp, vel.compute(frame.timeStamp, isMouse));
      const payload = makePayload({
        dx: 0,
        dy: 0,
        dScale: 1,
        dRot: 0,
        fx: stroke.lastFX,
        fy: stroke.lastFY,
        pointers: active.length,
        modality: 'direct',
        timeStamp: frame.timeStamp,
        isTrusted: stroke.trusted && isDirectFrameTrusted(frame),
        v,
      });
      resetGesture();
      return { state: 'ended', payload };
    }
    resetGesture();
    if (frame.phase === 'cancel') return { state: wasActive ? 'cancelled' : 'failed' };
    return { state: 'failed' };
  }

  function onDirect(frame: DirectContactFrame, ctx: RecognizerContext): RecognizerResult<TransformPayload> {
    if (frame.phase === 'hover') return holdState();
    if (stroke.mode === 'indirect' || stroke.indirectPossible) return { state: 'unchanged' };
    const minPtrs = cfg.allowSinglePointerPan === false ? 2 : 1;

    if (frame.phase === 'down') return onDirectDown(frame, minPtrs);
    if (frame.phase === 'move' || frame.phase === 'chord') return onDirectMove(frame, ctx, minPtrs);
    if (frame.phase === 'up' || frame.phase === 'cancel') return onDirectUpOrCancel(frame, minPtrs);
    return holdState();
  }
}

