import type {
  ActivationSeed,
  CancelReason,
  DeviceKind,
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
  createVelocityEngine,
  defaultSlop,
  feedVelocity,
  isDirectFrameTrusted,
  isMouseBlocked,
  makeRecognizerId,
  normalizeOptions,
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
  readonly minScale?: number;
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

/** Unified 2D affine pan+pinch+rotate camera manipulator with pre-clamped focal math (zero zoom-limit drift). */
export function transform(optionsOrOnChange?: TransformOptions | ((payload: TransformPayload) => void)): Recognizer<TransformPayload> {
  let cfg: TransformOptions = normalizeOptions<TransformOptions, TransformPayload>(optionsOrOnChange, 'onChange');
  const { id, explicitId } = makeRecognizerId('transform', cfg.id);
  const geom = new MultiTouchGeometry({ minSpanPx: cfg.minSpanPx ?? 16 });
  const vel = createVelocityEngine();

  let camX = finiteOr(cfg.initial?.x, 0);
  let camY = finiteOr(cfg.initial?.y, 0);
  let camScale = cfg.initial?.scale !== undefined && Number.isFinite(cfg.initial.scale) && cfg.initial.scale > 0 ? cfg.initial.scale : 1;
  let camRot = finiteOr(cfg.initial?.rotationRad, 0);

  let activeMode: 'none' | 'direct' | 'indirect' = 'none';
  let activeIndirectModality: 'none' | 'scroll' | 'pinch-rotate' = 'none';
  let indirectPossible = false;
  let geomSeeded = false;
  let slopBypassed = false;
  let startSpan = 0;
  let indX = 0;
  let indY = 0;
  let lastWheelTime = 0;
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
    if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) {
      return { dx: 0, dy: 0, effScale: 1, effRot: 0 };
    }
    const dx = nextX - camX;
    const dy = nextY - camY;
    camX = nextX;
    camY = nextY;
    camScale = nextScale;
    camRot += dRot;
    return { dx, dy, effScale: ratio, effRot: dRot };
  };

  const ignoredEpochs = new Set<number>();
  const filterIgnored = (contacts: DirectContactFrame['active']) =>
    ignoredEpochs.size === 0 ? contacts : contacts.filter((c) => !ignoredEpochs.has(c.epoch));

  const resetGesture = () => {
    geom.reset();
    vel.reset();
    ignoredEpochs.clear();
    activeMode = 'none';
    activeIndirectModality = 'none';
    indirectPossible = false;
    geomSeeded = false;
    slopBypassed = false;
    startSpan = indX = indY = lastWheelTime = 0;
    lastModifiers = 0;
    streamTrusted = true;
  };

  const holdState = (): RecognizerResult<TransformPayload> => ({
    state: activeMode !== 'none' ? 'unchanged' : geomSeeded || indirectPossible ? 'possible' : 'idle',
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
      x: camX,
      y: camY,
      scale: camScale,
      rotationRad: camRot,
      rotationDeg: camRot * RAD_TO_DEG,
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
      deviceKind: p.modality === 'direct' ? deviceKind : p.modality,
      modifiers: p.modality === 'semantic' ? 0 : lastModifiers,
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
        slopBypassed = true;
        const snap = geom.update(seed.activeContacts);
        geomSeeded = true;
        startSpan = snap.span;
        deviceKind = seed.activeContacts[0]?.deviceKind ?? 'touch';
        vel.addSample(seed.timeStamp, snap.totalX, snap.totalY);
        streamTrusted = seed.activeContacts.every((c) => c.isTrusted);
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
    if (activeMode === 'none') syncExternalState();
    resolveOrigin(ctx);
    const center = surfaceCenter(ctx.metrics);
    const defaultFX = typeof cfg.origin === 'object' && cfg.origin !== null ? originX : center.x;
    const defaultFY = typeof cfg.origin === 'object' && cfg.origin !== null ? originY : center.y;
    if (frame.action === 'nudge') {
      const dx = finiteOr(frame.deltaX, 0);
      const dy = finiteOr(frame.deltaY, 0);
      if (dx === 0 && dy === 0 && frame.boundary === undefined) return holdState();
      camX += dx;
      camY += dy;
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
      const s = applyStep(fx, fy, fx, fy, frame.scaleFactor, 0, originX, originY);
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
      const s = applyStep(fx, fy, fx, fy, 1, frame.deltaRotationRad, originX, originY);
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

  function onIndirectEndOrCancel(frame: IndirectManipulationFrame): RecognizerResult<TransformPayload> {
    if (activeMode !== 'indirect') {
      const wasPossible = indirectPossible;
      if (wasPossible) resetGesture();
      return { state: wasPossible ? 'failed' : 'idle' };
    }
    if (frame.phase === 'cancel') {
      resetGesture();
      return { state: 'cancelled' };
    }
    const v = frame.modality === 'scroll' ? vel.compute(lastWheelTime) : ZERO_VEL;
    const fx = frame.x;
    const fy = frame.y;
    let dx = 0;
    let dy = 0;
    let dScale = 1;
    let dRot = 0;
    if (frame.modality === 'pinch' || frame.modality === 'rotate') {
      const rawScale = frame.modality === 'pinch' ? frame.deltaScale : 1;
      const ds = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1;
      const rawRot = frame.deltaRotationRad ?? 0;
      const dr = cfg.allowRotate === false || !Number.isFinite(rawRot) ? 0 : rawRot;
      if (Math.abs(ds - 1) >= 1e-6 || Math.abs(dr) >= 1e-6) {
        const s = applyStep(fx, fy, fx, fy, ds, dr, originX, originY);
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
      isTrusted: streamTrusted && frame.isTrusted,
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
    streamTrusted = streamTrusted && frame.isTrusted;
    if (first && Math.abs(dScale - 1) < 1e-6 && Math.abs(dRot) < 1e-6) {
      indirectPossible = true;
      activeIndirectModality = 'pinch-rotate';
      return { state: 'possible' };
    }
    if (first) syncExternalState();
    indirectPossible = false;
    activeMode = 'indirect';
    activeIndirectModality = 'pinch-rotate';
    resolveOrigin(ctx);
    const s = applyStep(frame.x, frame.y, frame.x, frame.y, dScale, dRot, originX, originY);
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
        isTrusted: streamTrusted,
        v: ZERO_VEL,
      }),
    };
  }

  function onIndirectScroll(
    frame: Extract<IndirectManipulationFrame, { modality: 'scroll' }>,
    first: boolean,
  ): RecognizerResult<TransformPayload> {
    if (frame.isMomentum && !cfg.acceptMomentum) {
      if (activeMode === 'indirect') {
        const v = vel.compute(lastWheelTime);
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
          isTrusted: streamTrusted && frame.isTrusted,
          v,
        });
        resetGesture();
        return { state: 'ended', payload };
      }
      return { state: 'idle' };
    }
    if (first && frame.deltaX === 0 && frame.deltaY === 0) return { state: 'idle' };
    if (first || frame.timeStamp - lastWheelTime > 160) {
      vel.reset();
      indX = indY = 0;
    }
    lastWheelTime = frame.timeStamp;
    if (first) syncExternalState();
    streamTrusted = streamTrusted && frame.isTrusted;
    activeMode = 'indirect';
    activeIndirectModality = 'scroll';
    const dx = -finiteOr(frame.deltaX, 0);
    const dy = -finiteOr(frame.deltaY, 0);
    camX += dx;
    camY += dy;
    indX += dx;
    indY += dy;
    vel.addSample(frame.timeStamp, indX, indY);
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
        isTrusted: streamTrusted,
        v: vel.compute(frame.timeStamp),
      }),
    };
  }

  function onIndirect(frame: IndirectManipulationFrame, ctx: RecognizerContext): RecognizerResult<TransformPayload> {
    const isClosing = frame.phase === 'cancel' || frame.phase === 'end';
    const ownsPinchRotate = activeIndirectModality === 'pinch-rotate' && (activeMode === 'indirect' || indirectPossible);
    const ownsScroll = activeIndirectModality === 'scroll' && activeMode === 'indirect';
    const isPinchRotate =
      (frame.modality === 'pinch' || (frame.modality === 'rotate' && (cfg.allowRotate !== false || (isClosing && ownsPinchRotate)))) &&
      (cfg.acceptIndirect !== false || (isClosing && ownsPinchRotate));
    const wheelAllowed = cfg.acceptWheel ?? cfg.acceptIndirect !== false;
    const isScroll = frame.modality === 'scroll' && (wheelAllowed || (isClosing && ownsScroll));
    if (!isPinchRotate && !isScroll) return holdState();
    if (activeMode === 'direct' || (activeMode === 'none' && geomSeeded)) return holdState();
    const group: 'scroll' | 'pinch-rotate' = isScroll ? 'scroll' : 'pinch-rotate';
    if (activeIndirectModality !== 'none' && activeIndirectModality !== group) return holdState();
    lastModifiers = frame.modifiers;

    if (isClosing) return onIndirectEndOrCancel(frame);
    const first = activeMode === 'none';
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
    if (slopBypassed || cfg.slopPx === 0) {
      return !(
        snap.totalX === 0 &&
        snap.totalY === 0 &&
        snap.rmsScale === 1 &&
        (cfg.allowRotate === false || snap.rotationRad === 0)
      );
    }
    const vis = Math.max(1, ctx.metrics.visualScale);
    const panSlop = defaultSlop(deviceKind, vis, cfg.slopPx);
    if (Math.hypot(snap.totalX, snap.totalY) >= panSlop) return true;
    if (activeCount < 2) return false;

    const pinchSlop = (cfg.slopPx ?? 8) / vis;
    const sSlop = cfg.scaleSlop ?? 0.05;
    if (
      snap.rmsScale !== 1 &&
      Math.abs(snap.span - startSpan) >= pinchSlop &&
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
      if (activeMode === 'direct') return { state: 'unchanged' };
      const kept = filterIgnored(frame.active);
      if (kept.length > 0) return holdState();
      resetGesture();
      return { state: 'failed' };
    }
    const active = filterIgnored(frame.active);
    if (active.length === frame.changed.length) {
      if (activeMode === 'direct') {
        resetGesture();
        return { state: 'cancelled' };
      }
      resetGesture();
    }
    lastModifiers = frame.modifiers;
    if (active.length < minPtrs) return holdState();
    streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
    deviceKind = active[0]?.deviceKind ?? 'touch';
    const snap = geom.update(active);
    if (!geomSeeded) {
      geomSeeded = true;
      startSpan = snap.span;
      vel.addSample(frame.timeStamp, snap.totalX, snap.totalY);
    } else if (activeMode === 'none' && active.length >= 2) {
      startSpan = snap.span;
    }
    return { state: activeMode === 'direct' ? 'unchanged' : 'possible' };
  }

  function onDirectMove(
    frame: DirectContactFrame,
    ctx: RecognizerContext,
    minPtrs: number,
  ): RecognizerResult<TransformPayload> {
    if (ignoredEpochs.size > 0 && frame.changed.length > 0 && frame.changed.every((c) => ignoredEpochs.has(c.epoch))) {
      return holdState();
    }
    const active = filterIgnored(frame.active);
    if (active.length < minPtrs) return holdState();
    if (!geomSeeded && active.length < 2) return holdState();
    lastModifiers = frame.modifiers;
    streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
    const snap = geom.update(active);
    const p0 = active[0];
    feedVelocity(vel, frame, snap.totalX, snap.totalY, p0 ? snap.totalX - p0.x : 0, p0 ? snap.totalY - p0.y : 0);
    if (!geomSeeded) {
      geomSeeded = true;
      startSpan = snap.span;
      deviceKind = p0?.deviceKind ?? 'touch';
      return { state: 'possible' };
    }
    const minSpan = cfg.minSpanPx ?? 16;
    if (startSpan < minSpan && snap.span >= minSpan) startSpan = snap.span;

    const first = activeMode === 'none';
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
    const s = applyStep(pFX, pFY, snap.centroidX, snap.centroidY, dScale, dRot, originX, originY);
    lastFX = snap.centroidX;
    lastFY = snap.centroidY;
    activeMode = 'direct';
    if (first) {
      for (const c of active) ctx.requestCapture(c.epoch);
    }
    const v = vel.compute(frame.timeStamp, deviceKind === 'mouse');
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
        isTrusted: streamTrusted,
        v,
      }),
    };
  }

  function onDirectUpOrCancel(frame: DirectContactFrame, minPtrs: number): RecognizerResult<TransformPayload> {
    if (ignoredEpochs.size > 0) {
      let droppedCount = 0;
      for (const c of frame.changed) {
        if (ignoredEpochs.delete(c.epoch)) droppedCount++;
      }
      if (droppedCount > 0 && droppedCount === frame.changed.length) {
        const activeAfter = filterIgnored(frame.active);
        if (activeAfter.length >= minPtrs) return holdState();
      }
    }
    const active = filterIgnored(frame.active);
    if (activeMode !== 'direct' && !geomSeeded) return holdState();
    if (active.length >= minPtrs) {
      streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
      const snap = geom.update(active);
      if (activeMode === 'none') startSpan = snap.span;
      lastFX = snap.centroidX;
      lastFY = snap.centroidY;
      return { state: activeMode === 'direct' ? 'unchanged' : 'possible' };
    }
    const wasActive = activeMode === 'direct';
    if (frame.phase === 'up' && wasActive) {
      lastModifiers = frame.modifiers;
      const isMouse = deviceKind === 'mouse';
      vel.endSample(frame.timeStamp, isMouse);
      const v = vel.compute(frame.timeStamp, isMouse);
      const payload = makePayload({
        dx: 0,
        dy: 0,
        dScale: 1,
        dRot: 0,
        fx: lastFX,
        fy: lastFY,
        pointers: active.length,
        modality: 'direct',
        timeStamp: frame.timeStamp,
        isTrusted: streamTrusted && isDirectFrameTrusted(frame),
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
    if (activeMode === 'indirect') return { state: 'unchanged' };
    const minPtrs = cfg.allowSinglePointerPan === false ? 2 : 1;

    if (frame.phase === 'down') return onDirectDown(frame, minPtrs);
    if (frame.phase === 'move' || frame.phase === 'chord') return onDirectMove(frame, ctx, minPtrs);
    if (frame.phase === 'up' || frame.phase === 'cancel') return onDirectUpOrCancel(frame, minPtrs);
    return holdState();
  }
}
