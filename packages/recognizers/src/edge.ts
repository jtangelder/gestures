import type {
  CancelReason,
  ContactEpoch,
  DeviceKind,
  DirectContactFrame,
  GestureEmitState,
  InputFrame,
  LogicalDeltas,
  ModifierMask,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  SurfaceMetrics,
  SurfacePolicyRequirements,
  VelocityStrategy,
} from '@gestures/core';
import {
  createVelocityEngine,
  defaultSlop,
  feedVelocity,
  isDirectFrameTrusted,
  isMouseBlocked,
  isTrackedContactEnded,
  makeRecognizerId,
} from './shared.js';

export type PhysicalEdgeSide = 'left' | 'right' | 'top' | 'bottom';
export type EdgeSide = PhysicalEdgeSide | 'inline-start' | 'inline-end' | 'block-start' | 'block-end';

export interface EdgePayload {
  readonly edge: EdgeSide;
  readonly resolvedEdge: PhysicalEdgeSide;
  readonly x: number;
  readonly y: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly totalX: number;
  readonly totalY: number;
  readonly progress: number;
  readonly vx: number;
  readonly vy: number;
  readonly speed: number;
  readonly logical: LogicalDeltas;
  readonly deviceKind: DeviceKind | 'semantic';
  readonly modifiers: ModifierMask;
  readonly boundary?: 'min' | 'max';
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface EdgeOptions {
  readonly id?: string;
  readonly enabled?: boolean;
  readonly edge: EdgeSide;
  /** Width of the edge activation zone in CSS px (default: 24). */
  readonly edgeWidthPx?: number;
  readonly slopPx?: number;
  readonly excludeSafeArea?: boolean;
  readonly buttons?: readonly number[];
  readonly allowCtrlPrimary?: boolean;
  readonly acceptSemantic?: boolean;
  readonly velocityStrategy?: VelocityStrategy;
  readonly onStart?: (payload: EdgePayload) => void;
  readonly onChange?: (payload: EdgePayload) => void;
  readonly onEnd?: (payload: EdgePayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSync?: (payload: EdgePayload, state: GestureEmitState) => void;
}

/** Resolves logical edge names (`inline-start`, `block-end`, etc.) against writing-mode and direction. */
function resolvePhysicalEdge(side: EdgeSide, metrics: SurfaceMetrics): PhysicalEdgeSide {
  if (side === 'left' || side === 'right' || side === 'top' || side === 'bottom') return side;
  const { writingMode, direction } = metrics;
  const rtl = direction === 'rtl';
  if (writingMode === 'horizontal-tb') {
    if (side === 'inline-start') return rtl ? 'right' : 'left';
    if (side === 'inline-end') return rtl ? 'left' : 'right';
    return side === 'block-start' ? 'top' : 'bottom';
  }
  const inlineTopToBottom = writingMode !== 'sideways-lr';
  if (side === 'inline-start') return (inlineTopToBottom ? !rtl : rtl) ? 'top' : 'bottom';
  if (side === 'inline-end') return (inlineTopToBottom ? !rtl : rtl) ? 'bottom' : 'top';
  const blockRightToLeft = writingMode.endsWith('rl');
  return side === 'block-start' ? (blockRightToLeft ? 'right' : 'left') : blockRightToLeft ? 'left' : 'right';
}

/** Safe-area-aware edge-swipe recognizer supporting physical and logical edges. */
export function edge(options: EdgeOptions): Recognizer<EdgePayload>;
export function edge(
  side: EdgeSide,
  optionsOrOnChange?: Omit<EdgeOptions, 'edge'> | ((payload: EdgePayload) => void),
): Recognizer<EdgePayload>;
export function edge(
  optionsOrSide: EdgeOptions | EdgeSide,
  optionsOrOnChange?: Omit<EdgeOptions, 'edge'> | ((payload: EdgePayload) => void),
): Recognizer<EdgePayload> {
  const resolved: EdgeOptions =
    typeof optionsOrSide === 'string'
      ? typeof optionsOrOnChange === 'function'
        ? { edge: optionsOrSide, onChange: optionsOrOnChange }
        : { ...(optionsOrOnChange ?? {}), edge: optionsOrSide }
      : { ...optionsOrSide };
  let cfg: EdgeOptions = resolved;
  const { id, explicitId } = makeRecognizerId(`edge-${cfg.edge}`, cfg.id);
  let vel = createVelocityEngine(cfg.velocityStrategy);

  let phase: 'idle' | 'possible' | 'active' = 'idle';
  let trackedEpoch: ContactEpoch | undefined;
  let startX = 0;
  let startY = 0;
  let originX = 0;
  let originY = 0;
  let lastX = 0;
  let lastY = 0;
  let deviceKind: DeviceKind = 'touch';
  let modifiers = 0;
  let streamTrusted = true;
  let activePhys: PhysicalEdgeSide | null = null;
  let activeEdge: EdgeSide = cfg.edge;
  let lastWritingMode: string = 'horizontal-tb';

  const reset = () => {
    phase = 'idle';
    trackedEpoch = undefined;
    startX = startY = originX = originY = lastX = lastY = modifiers = 0;
    streamTrusted = true;
    activePhys = null;
    activeEdge = cfg.edge;
    vel.reset();
  };

  const inZone = (x: number, y: number, phys: PhysicalEdgeSide, ctx: RecognizerContext): boolean => {
    const { width: w, height: h, safeInsets, originX: ox = 0, originY: oy = 0 } = ctx.metrics;
    if (w <= 0 || h <= 0) return false;
    const zone = Math.max(0, cfg.edgeWidthPx ?? 24);
    const inset = cfg.excludeSafeArea !== false ? safeInsets[phys] : 0;
    const isHorizEdge = phys === 'left' || phys === 'right';
    const coord = isHorizEdge ? x - ox : y - oy;
    const cross = isHorizEdge ? y - oy : x - ox;
    const crossSpan = isHorizEdge ? h : w;
    if (cross < 0 || cross > crossSpan) return false;
    const distFromEdge = phys === 'left' || phys === 'top' ? coord : (phys === 'right' ? w : h) - coord;
    return distFromEdge >= inset && distFromEdge <= inset + zone;
  };

  const cancelOrFail = (): RecognizerResult<EdgePayload> => {
    const wasActive = phase === 'active';
    reset();
    return { state: wasActive ? 'cancelled' : 'failed' };
  };

  const inwardDelta = (phys: PhysicalEdgeSide, dx: number, dy: number): number => {
    switch (phys) {
      case 'left': return dx;
      case 'right': return -dx;
      case 'top': return dy;
      case 'bottom': return -dy;
    }
  };

  const makePayload = (p: {
    readonly phys: PhysicalEdgeSide;
    readonly ctx: RecognizerContext;
    readonly x: number;
    readonly y: number;
    readonly dx: number;
    readonly dy: number;
    readonly timeStamp: number;
    readonly trusted: boolean;
  }): EdgePayload => {
    const tx = p.x - originX;
    const ty = p.y - originY;
    const span = p.phys === 'left' || p.phys === 'right' ? Math.max(1, p.ctx.metrics.width) : Math.max(1, p.ctx.metrics.height);
    const v = vel.compute(p.timeStamp, deviceKind === 'mouse');
    return {
      edge: activeEdge,
      resolvedEdge: p.phys,
      x: p.x,
      y: p.y,
      deltaX: p.dx,
      deltaY: p.dy,
      totalX: tx,
      totalY: ty,
      progress: Math.max(0, Math.min(1, inwardDelta(p.phys, tx, ty) / span)),
      vx: v.vx,
      vy: v.vy,
      speed: v.speed,
      logical: p.ctx.projectLogical(p.dx, p.dy),
      deviceKind,
      modifiers,
      timeStamp: p.timeStamp,
      isTrusted: p.trusted,
    };
  };

  const holdState = (): RecognizerResult<EdgePayload> => ({ state: phase === 'active' ? 'unchanged' : phase });

  const onSemanticEdge = (
    frame: Extract<InputFrame, { kind: 'semantic' }>,
    ctx: RecognizerContext,
    phys: PhysicalEdgeSide,
  ): RecognizerResult<EdgePayload> => {
    if (frame.action !== 'nudge' || cfg.acceptSemantic === false) return holdState();
    const inward = inwardDelta(phys, frame.deltaX, frame.deltaY);
    if (inward <= 0 && frame.boundary === undefined) return holdState();

    const span = phys === 'left' || phys === 'right' ? Math.max(1, ctx.metrics.width) : Math.max(1, ctx.metrics.height);
    let progress: number;
    if (frame.boundary === 'max') progress = 1;
    else if (frame.boundary === 'min') progress = 0;
    else progress = Math.max(0, Math.min(1, inward / span));

    return {
      state: 'changed',
      payload: {
        edge: cfg.edge,
        resolvedEdge: phys,
        x: 0,
        y: 0,
        deltaX: frame.deltaX,
        deltaY: frame.deltaY,
        totalX: frame.deltaX,
        totalY: frame.deltaY,
        progress,
        vx: 0,
        vy: 0,
        speed: 0,
        logical: ctx.projectLogical(frame.deltaX, frame.deltaY),
        deviceKind: 'semantic',
        modifiers: 0,
        ...(frame.boundary !== undefined ? { boundary: frame.boundary } : {}),
        timeStamp: frame.timeStamp,
        isTrusted: frame.isTrusted,
      },
    };
  };

  const onDown = (frame: DirectContactFrame, ctx: RecognizerContext): RecognizerResult<EdgePayload> => {
    if (isMouseBlocked(frame, cfg.buttons, cfg.allowCtrlPrimary)) {
      if (phase === 'active') return { state: 'unchanged' };
      reset();
      return { state: 'failed' };
    }
    if (frame.active.length !== 1 || phase === 'active') return cancelOrFail();
    const pt = frame.active[0];
    const downPhys = resolvePhysicalEdge(cfg.edge, ctx.metrics);
    if (!pt || !inZone(pt.x, pt.y, downPhys, ctx)) {
      reset();
      return { state: 'failed' };
    }
    modifiers = frame.modifiers;
    trackedEpoch = pt.epoch;
    activePhys = downPhys;
    activeEdge = cfg.edge;
    phase = 'possible';
    startX = originX = lastX = pt.x;
    startY = originY = lastY = pt.y;
    deviceKind = pt.deviceKind;
    streamTrusted = isDirectFrameTrusted(frame);
    vel.reset();
    vel.addSample(frame.timeStamp, pt.x, pt.y);
    return { state: 'possible' };
  };

  const onMove = (frame: DirectContactFrame, ctx: RecognizerContext, phys: PhysicalEdgeSide): RecognizerResult<EdgePayload> => {
    if (phase === 'idle') return { state: 'idle' };
    const pt = frame.active.find((c) => c.epoch === trackedEpoch);
    if (!pt || (phase === 'possible' && frame.active.length !== 1)) return cancelOrFail();
    if (frame.changed.every((c) => c.epoch !== trackedEpoch)) return holdState();

    modifiers = frame.modifiers;
    streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
    feedVelocity(vel, frame, pt.x, pt.y);
    const dx = pt.x - lastX;
    const dy = pt.y - lastY;
    const tx = pt.x - startX;
    const ty = pt.y - startY;

    if (phase === 'possible') {
      const slop = defaultSlop(deviceKind, ctx.metrics.visualScale, cfg.slopPx);
      const dist = Math.hypot(tx, ty);
      if (dist === 0 || dist < slop) return { state: 'possible' };
      const inward = inwardDelta(phys, tx, ty);
      const perp = phys === 'left' || phys === 'right' ? Math.abs(ty) : Math.abs(tx);
      if (inward <= 0 || perp > inward) {
        reset();
        return { state: 'failed' };
      }
      const ratio = dist > 0 ? slop / dist : 0;
      originX = startX + tx * ratio;
      originY = startY + ty * ratio;
      phase = 'active';
      ctx.requestCapture(pt.epoch);
      lastX = pt.x;
      lastY = pt.y;
      return {
        state: 'began',
        payload: makePayload({
          phys,
          ctx,
          x: pt.x,
          y: pt.y,
          dx: pt.x - originX,
          dy: pt.y - originY,
          timeStamp: frame.timeStamp,
          trusted: streamTrusted,
        }),
      };
    }

    lastX = pt.x;
    lastY = pt.y;
    return {
      state: 'changed',
      payload: makePayload({ phys, ctx, x: pt.x, y: pt.y, dx, dy, timeStamp: frame.timeStamp, trusted: streamTrusted }),
    };
  };

  const onUp = (frame: DirectContactFrame, ctx: RecognizerContext, phys: PhysicalEdgeSide): RecognizerResult<EdgePayload> => {
    if (phase === 'idle') return { state: 'idle' };
    if (!isTrackedContactEnded(frame, trackedEpoch)) return holdState();
    if (phase === 'active') {
      modifiers = frame.modifiers;
      const trusted = streamTrusted && isDirectFrameTrusted(frame);
      vel.endSample(frame.timeStamp, deviceKind === 'mouse');
      const payload = makePayload({ phys, ctx, x: lastX, y: lastY, dx: 0, dy: 0, timeStamp: frame.timeStamp, trusted });
      reset();
      return { state: 'ended', payload };
    }
    reset();
    return { state: 'failed' };
  };

  return {
    id,
    explicitId,
    kind: 'edge',
    get policy(): SurfacePolicyRequirements {
      const s = cfg.edge;
      const isVerticalMode = lastWritingMode !== 'horizontal-tb';
      const isLogicalInline = s === 'inline-start' || s === 'inline-end';
      const isLogicalBlock = s === 'block-start' || s === 'block-end';
      const horiz =
        s === 'left' || s === 'right' || (isLogicalInline && !isVerticalMode) || (isLogicalBlock && isVerticalMode);
      const vert =
        s === 'top' || s === 'bottom' || (isLogicalBlock && !isVerticalMode) || (isLogicalInline && isVerticalMode);
      return {
        claimPanX: horiz,
        claimPanY: vert,
        suppressSelection: 'while-active',
        suppressNativeDrag: 'surface',
        suppressMiddleClickAutoscroll: Boolean(cfg.buttons?.includes(1)),
        minContacts: 1,
      };
    },
    get handlers() {
      return cfg;
    },
    get config() {
      return cfg as unknown as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      const raw = next as Partial<EdgeOptions>;
      const nextCfg: EdgeOptions = { ...raw, edge: raw.edge ?? cfg.edge };
      if (nextCfg.velocityStrategy !== cfg.velocityStrategy) vel = createVelocityEngine(nextCfg.velocityStrategy);
      cfg = nextCfg;
    },
    onMetricsChange(metrics: SurfaceMetrics) {
      lastWritingMode = metrics.writingMode;
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<EdgePayload> {
      if (ctx.metrics.writingMode !== lastWritingMode) {
        lastWritingMode = ctx.metrics.writingMode;
        if (cfg.edge === 'inline-start' || cfg.edge === 'inline-end' || cfg.edge === 'block-start' || cfg.edge === 'block-end') {
          ctx.syncPolicy?.();
        }
      }
      const phys = activePhys ?? resolvePhysicalEdge(cfg.edge, ctx.metrics);

      if (frame.kind === 'semantic') return onSemanticEdge(frame, ctx, phys);
      if (frame.kind !== 'direct' || frame.phase === 'hover') return holdState();
      if (frame.phase === 'down') return onDown(frame, ctx);
      if (frame.phase === 'move' || frame.phase === 'chord') return onMove(frame, ctx, phys);
      if (frame.phase === 'up') return onUp(frame, ctx, phys);
      if (frame.phase === 'cancel') {
        if (phase === 'idle') return { state: 'idle' };
        if (!isTrackedContactEnded(frame, trackedEpoch)) return holdState();
        return cancelOrFail();
      }
      return holdState();
    },
    onCancel() {
      reset();
    },
    reset,
  };
}
