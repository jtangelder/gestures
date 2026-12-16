import type {
  CancelReason,
  DeviceKind,
  InputFrame,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  RecognizerState,
  SurfaceMetrics,
  SurfacePolicyRequirements,
} from '@gestures/core';
import { lsq2Restricted, VelocityEngine } from '@gestures/core/velocity';
import { defaultSlop, feedVelocity, isDirectFrameTrusted, isMouseBlocked, makeHandlers, makeRecognizerId } from './shared.js';

export type PhysicalEdgeSide = 'left' | 'right' | 'top' | 'bottom';
export type EdgeSide = PhysicalEdgeSide | 'inline-start' | 'inline-end' | 'block-start' | 'block-end';

export interface EdgePayload {
  readonly edge: EdgeSide;
  readonly x: number;
  readonly y: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly totalX: number;
  readonly totalY: number;
  readonly progress: number;
  readonly vx: number;
  readonly vy: number;
  readonly deviceKind: DeviceKind | 'semantic';
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface EdgeOptions {
  readonly id?: string;
  readonly edge: EdgeSide;
  readonly thresholdPx?: number;
  readonly slopPx?: number;
  readonly excludeSafeArea?: boolean;
  readonly onStart?: (payload: EdgePayload) => void;
  readonly onMove?: (payload: EdgePayload) => void;
  readonly onEnd?: (payload: EdgePayload) => void;
  readonly onCancel?: (payload: { readonly reason: CancelReason }) => void;
  readonly onSync?: (payload: EdgePayload, state: RecognizerState) => void;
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
export function edge(options: EdgeOptions): Recognizer<EdgePayload> {
  const { id, explicitId } = makeRecognizerId(`edge-${options.edge}`, options.id);
  let cfg: EdgeOptions = { ...options };
  const vel = new VelocityEngine({ strategy: lsq2Restricted(), mouseLiftGapToleranceMs: 80 });

  let phase: 'idle' | 'possible' | 'active' = 'idle';
  let startX = 0;
  let startY = 0;
  let originX = 0;
  let originY = 0;
  let lastX = 0;
  let lastY = 0;
  let deviceKind: DeviceKind = 'touch';
  let streamTrusted = true;

  const reset = () => {
    phase = 'idle';
    startX = startY = originX = originY = lastX = lastY = 0;
    streamTrusted = true;
    vel.reset();
  };

  const inZone = (x: number, y: number, phys: PhysicalEdgeSide, ctx: RecognizerContext): boolean => {
    const w = ctx.metrics.width;
    const h = ctx.metrics.height;
    if (w <= 0 || h <= 0) return false;
    const thr = cfg.thresholdPx ?? 24;
    const safe = ctx.metrics.safeInsets;
    const excl = cfg.excludeSafeArea !== false;
    switch (phys) {
      case 'left': {
        const inset = excl ? safe.left : 0;
        return x >= inset && x <= inset + thr;
      }
      case 'right': {
        const inset = excl ? safe.right : 0;
        return x <= w - inset && x >= w - inset - thr;
      }
      case 'top': {
        const inset = excl ? safe.top : 0;
        return y >= inset && y <= inset + thr;
      }
      case 'bottom': {
        const inset = excl ? safe.bottom : 0;
        return y <= h - inset && y >= h - inset - thr;
      }
    }
  };

  const inwardDelta = (phys: PhysicalEdgeSide, dx: number, dy: number): number => {
    switch (phys) {
      case 'left': return dx;
      case 'right': return -dx;
      case 'top': return dy;
      case 'bottom': return -dy;
    }
  };

  const makePayload = (
    phys: PhysicalEdgeSide,
    ctx: RecognizerContext,
    x: number,
    y: number,
    dx: number,
    dy: number,
    t: number,
    trusted: boolean,
  ): EdgePayload => {
    const tx = x - originX;
    const ty = y - originY;
    const span = phys === 'left' || phys === 'right' ? Math.max(1, ctx.metrics.width) : Math.max(1, ctx.metrics.height);
    const v = vel.compute(t, deviceKind === 'mouse');
    return {
      edge: cfg.edge,
      x,
      y,
      deltaX: dx,
      deltaY: dy,
      totalX: tx,
      totalY: ty,
      progress: Math.max(0, Math.min(1, inwardDelta(phys, tx, ty) / span)),
      vx: v.vx,
      vy: v.vy,
      deviceKind,
      timeStamp: t,
      isTrusted: trusted,
    };
  };

  const handlers = makeHandlers<EdgePayload>(() => cfg);

  return {
    id,
    explicitId,
    kind: 'edge',
    get policy(): SurfacePolicyRequirements {
      const s = cfg.edge;
      const horiz = s === 'left' || s === 'right' || s === 'inline-start' || s === 'inline-end';
      const vert = s === 'top' || s === 'bottom' || s === 'block-start' || s === 'block-end';
      return {
        claimPanX: horiz,
        claimPanY: vert,
        suppressSelection: 'while-active',
        suppressNativeDrag: 'surface',
        minContacts: 1,
      };
    },
    handlers,
    get config() {
      return cfg as unknown as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...cfg, ...(next as Partial<EdgeOptions>) };
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<EdgePayload> {
      const phys = resolvePhysicalEdge(cfg.edge, ctx.metrics);

      if (frame.kind === 'semantic') {
        if (frame.action === 'nudge' && inwardDelta(phys, frame.deltaX, frame.deltaY) > 0) {
          const span = phys === 'left' || phys === 'right' ? Math.max(1, ctx.metrics.width) : Math.max(1, ctx.metrics.height);
          const inward = inwardDelta(phys, frame.deltaX, frame.deltaY);
          return {
            state: 'changed',
            payload: {
              edge: cfg.edge,
              x: 0,
              y: 0,
              deltaX: frame.deltaX,
              deltaY: frame.deltaY,
              totalX: frame.deltaX,
              totalY: frame.deltaY,
              progress: Math.max(0, Math.min(1, inward / span)),
              vx: 0,
              vy: 0,
              deviceKind: 'semantic',
              timeStamp: frame.timeStamp,
              isTrusted: frame.isTrusted,
            },
          };
        }
        return { state: phase === 'active' ? 'changed' : phase };
      }

      if (frame.kind !== 'direct') return { state: phase === 'active' ? 'changed' : phase };

      if (frame.phase === 'down') {
        if (isMouseBlocked(frame)) return { state: phase === 'active' ? 'changed' : 'failed' };
        if (frame.active.length !== 1 || phase === 'active') {
          const was = phase === 'active';
          reset();
          return { state: was ? 'cancelled' : 'failed' };
        }
        const pt = frame.active[0];
        if (!pt || !inZone(pt.x, pt.y, phys, ctx)) return { state: 'failed' };
        phase = 'possible';
        startX = originX = lastX = pt.x;
        startY = originY = lastY = pt.y;
        deviceKind = pt.deviceKind;
        streamTrusted = isDirectFrameTrusted(frame);
        vel.reset();
        vel.addSample(frame.timeStamp, pt.x, pt.y);
        return { state: 'possible' };
      }

      if (frame.phase === 'move' || frame.phase === 'chord') {
        const pt = frame.active[0];
        if (!pt || phase === 'idle') return { state: 'idle' };
        streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
        feedVelocity(vel, frame, pt.x, pt.y);
        const dx = pt.x - lastX;
        const dy = pt.y - lastY;
        const tx = pt.x - startX;
        const ty = pt.y - startY;
        if (phase === 'possible') {
          const slop = defaultSlop(deviceKind, ctx.metrics.visualScale, cfg.slopPx);
          const dist = Math.hypot(tx, ty);
          if (dist < slop) return { state: 'possible' };
          const inward = inwardDelta(phys, tx, ty);
          const perp = phys === 'left' || phys === 'right' ? Math.abs(ty) : Math.abs(tx);
          if (inward <= 0 || perp > inward) {
            reset();
            return { state: 'failed' };
          }
          // Subtract slop along displacement vector for zero jump-cut at activation
          const ratio = dist > 0 ? slop / dist : 0;
          originX = startX + tx * ratio;
          originY = startY + ty * ratio;
          phase = 'active';
          ctx.requestCapture(pt.epoch);
          lastX = pt.x;
          lastY = pt.y;
          return {
            state: 'began',
            payload: makePayload(phys, ctx, pt.x, pt.y, pt.x - originX, pt.y - originY, frame.timeStamp, streamTrusted),
          };
        }
        lastX = pt.x;
        lastY = pt.y;
        return { state: 'changed', payload: makePayload(phys, ctx, pt.x, pt.y, dx, dy, frame.timeStamp, streamTrusted) };
      }

      if (frame.phase === 'up') {
        if (phase === 'active') {
          const pt = frame.changed[0];
          const x = pt?.x ?? lastX;
          const y = pt?.y ?? lastY;
          const trusted = streamTrusted && isDirectFrameTrusted(frame);
          vel.endSample(frame.timeStamp, deviceKind === 'mouse');
          const payload = makePayload(phys, ctx, x, y, 0, 0, frame.timeStamp, trusted);
          reset();
          return { state: 'ended', payload };
        }
        reset();
        return { state: 'failed' };
      }

      if (frame.phase === 'cancel') {
        if (phase !== 'idle' && frame.active.length > 0) {
          return { state: phase === 'active' ? 'changed' : 'possible' };
        }
        const was = phase === 'active';
        reset();
        return { state: was ? 'cancelled' : 'failed' };
      }

      return { state: phase === 'active' ? 'changed' : phase };
    },
    onCancel() {
      reset();
    },
    reset,
  };
}
