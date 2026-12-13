import type {
  CancelReason,
  GestureHandlers,
  InputFrame,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  RecognizerState,
  SurfacePolicyRequirements,
} from '@gestures/core';
import { lsq2Restricted, VelocityEngine } from '@gestures/core/velocity';
import { defaultSlop, makeRecognizerId } from './shared.js';

export type EdgeSide = 'left' | 'right' | 'top' | 'bottom';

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

/** Safe-area-aware edge-swipe recognizer that excludes OS edge-navigation deadzones. */
export function edge(options: EdgeOptions): Recognizer<EdgePayload> {
  const { id, explicitId } = makeRecognizerId(`edge-${options.edge}`, options.id);
  let cfg: EdgeOptions = { ...options };
  const vel = new VelocityEngine({ strategy: lsq2Restricted() });

  let phase: 'idle' | 'possible' | 'active' = 'idle';
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastY = 0;
  let deviceKind = 'touch';

  const reset = () => {
    phase = 'idle';
    startX = startY = lastX = lastY = 0;
    vel.reset();
  };

  const inZone = (x: number, y: number, ctx: RecognizerContext): boolean => {
    const thr = cfg.thresholdPx ?? 24;
    const safe = ctx.metrics.safeInsets;
    const excl = cfg.excludeSafeArea !== false;
    const w = ctx.metrics.width;
    const h = ctx.metrics.height;
    switch (cfg.edge) {
      case 'left': {
        const min = excl ? safe.left : 0;
        return x >= min && x <= safe.left + thr;
      }
      case 'right': {
        const max = w - (excl ? safe.right : 0);
        return x <= max && x >= w - safe.right - thr;
      }
      case 'top': {
        const min = excl ? safe.top : 0;
        return y >= min && y <= safe.top + thr;
      }
      case 'bottom': {
        const max = h - (excl ? safe.bottom : 0);
        return y <= max && y >= h - safe.bottom - thr;
      }
    }
  };

  const inwardDelta = (dx: number, dy: number): number => {
    switch (cfg.edge) {
      case 'left': return dx;
      case 'right': return -dx;
      case 'top': return dy;
      case 'bottom': return -dy;
    }
  };

  const makePayload = (ctx: RecognizerContext, x: number, y: number, dx: number, dy: number, t: number, trusted: boolean): EdgePayload => {
    const tx = x - startX;
    const ty = y - startY;
    const span = cfg.edge === 'left' || cfg.edge === 'right' ? Math.max(1, ctx.metrics.width) : Math.max(1, ctx.metrics.height);
    const v = vel.compute(t, deviceKind === 'mouse');
    return {
      edge: cfg.edge,
      x,
      y,
      deltaX: dx,
      deltaY: dy,
      totalX: tx,
      totalY: ty,
      progress: Math.max(0, Math.min(1, inwardDelta(tx, ty) / span)),
      vx: v.vx,
      vy: v.vy,
      timeStamp: t,
      isTrusted: trusted,
    };
  };

  const handlers: GestureHandlers<EdgePayload> = {
    onStart: (p) => cfg.onStart?.(p),
    onMove: (p) => cfg.onMove?.(p),
    onEnd: (p) => cfg.onEnd?.(p),
    onCancel: (p) => cfg.onCancel?.(p),
    onSync: (p, s) => cfg.onSync?.(p, s),
  };

  return {
    id,
    explicitId,
    kind: 'edge',
    get policy(): SurfacePolicyRequirements {
      const horiz = cfg.edge === 'left' || cfg.edge === 'right';
      return { claimPanX: horiz, claimPanY: !horiz, suppressSelection: 'while-active', minContacts: 1 };
    },
    handlers,
    get config() {
      return cfg as unknown as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...cfg, ...(next as Partial<EdgeOptions>) };
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<EdgePayload> {
      if (frame.kind !== 'direct') return { state: phase === 'active' ? 'changed' : phase };

      if (frame.phase === 'down') {
        if (frame.active.length !== 1 || phase === 'active') {
          const was = phase === 'active';
          reset();
          return { state: was ? 'cancelled' : 'failed' };
        }
        const pt = frame.active[0];
        if (!pt || !inZone(pt.x, pt.y, ctx)) return { state: 'failed' };
        phase = 'possible';
        startX = lastX = pt.x;
        startY = lastY = pt.y;
        deviceKind = pt.deviceKind;
        vel.reset();
        vel.addSample(frame.timeStamp, pt.x, pt.y);
        return { state: 'possible' };
      }

      if (frame.phase === 'move') {
        const pt = frame.active[0];
        if (!pt || phase === 'idle') return { state: 'idle' };
        vel.addSample(frame.timeStamp, pt.x, pt.y);
        const dx = pt.x - lastX;
        const dy = pt.y - lastY;
        const tx = pt.x - startX;
        const ty = pt.y - startY;
        if (phase === 'possible') {
          const slop = defaultSlop(deviceKind, ctx.metrics.visualScale, cfg.slopPx);
          const dist = Math.hypot(tx, ty);
          if (dist < slop) return { state: 'possible' };
          const inward = inwardDelta(tx, ty);
          const perp = cfg.edge === 'left' || cfg.edge === 'right' ? Math.abs(ty) : Math.abs(tx);
          if (inward <= 0 || perp > inward) {
            reset();
            return { state: 'failed' };
          }
          phase = 'active';
          ctx.requestCapture(pt.epoch);
          lastX = pt.x;
          lastY = pt.y;
          return { state: 'began', payload: makePayload(ctx, pt.x, pt.y, tx, ty, frame.timeStamp, frame.isTrusted) };
        }
        lastX = pt.x;
        lastY = pt.y;
        return { state: 'changed', payload: makePayload(ctx, pt.x, pt.y, dx, dy, frame.timeStamp, frame.isTrusted) };
      }

      if (frame.phase === 'up') {
        if (phase === 'active') {
          const pt = frame.changed[0];
          const x = pt?.x ?? lastX;
          const y = pt?.y ?? lastY;
          vel.endSample(frame.timeStamp, deviceKind === 'mouse');
          const payload = makePayload(ctx, x, y, 0, 0, frame.timeStamp, frame.isTrusted);
          reset();
          return { state: 'ended', payload };
        }
        reset();
        return { state: 'failed' };
      }

      if (frame.phase === 'cancel') {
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
