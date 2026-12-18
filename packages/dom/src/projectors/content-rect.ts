import type { CoordinateProjector, ProjectedDelta, ProjectedPoint } from '@gestures/core';

export type ContentFitMode = 'contain' | 'cover' | 'fill';

export interface ContentRectGeometry {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly scaleX: number;
  readonly scaleY: number;
}

export interface ContentRectProjectorOptions {
  readonly fit?: ContentFitMode;
  readonly intrinsicWidth?: number;
  readonly intrinsicHeight?: number;
}

/**
 * Computes the active rendered content box inside a container for CSS `object-fit: contain | cover | fill` (T82).
 * Returns box-local offset `(x, y)`, rendered `(width, height)`, and `CSS px / intrinsic px` scale factors.
 */
export function computeContentRect(
  boxWidth: number,
  boxHeight: number,
  intrinsicWidth: number,
  intrinsicHeight: number,
  fit: ContentFitMode = 'contain',
): ContentRectGeometry {
  if (boxWidth <= 0 || boxHeight <= 0 || intrinsicWidth <= 0 || intrinsicHeight <= 0) {
    return { x: 0, y: 0, width: Math.max(0, boxWidth), height: Math.max(0, boxHeight), scaleX: 1, scaleY: 1 };
  }
  if (fit === 'fill') {
    return {
      x: 0,
      y: 0,
      width: boxWidth,
      height: boxHeight,
      scaleX: boxWidth / intrinsicWidth,
      scaleY: boxHeight / intrinsicHeight,
    };
  }
  const scale =
    fit === 'cover'
      ? Math.max(boxWidth / intrinsicWidth, boxHeight / intrinsicHeight)
      : Math.min(boxWidth / intrinsicWidth, boxHeight / intrinsicHeight);
  const width = intrinsicWidth * scale;
  const height = intrinsicHeight * scale;
  return {
    x: (boxWidth - width) * 0.5,
    y: (boxHeight - height) * 0.5,
    width,
    height,
    scaleX: scale,
    scaleY: scale,
  };
}

function readIntrinsicSize(
  el: Element,
  options: ContentRectProjectorOptions,
): readonly [width: number, height: number] {
  if (options.intrinsicWidth && options.intrinsicHeight) {
    return [options.intrinsicWidth, options.intrinsicHeight];
  }
  const media = el as Element & {
    readonly videoWidth?: number;
    readonly videoHeight?: number;
    readonly naturalWidth?: number;
    readonly naturalHeight?: number;
    readonly width?: number;
    readonly height?: number;
  };
  if (media.videoWidth && media.videoHeight) return [media.videoWidth, media.videoHeight];
  if (media.naturalWidth && media.naturalHeight) return [media.naturalWidth, media.naturalHeight];
  if (typeof media.width === 'number' && media.width > 0 && typeof media.height === 'number' && media.height > 0) {
    return [media.width, media.height];
  }
  return [0, 0];
}

/**
 * Zero-hot-path-reflow projector for letterboxed `<video>`, `<img>`, and `<canvas>` streaming surfaces (T82).
 * Maps viewport coordinates into intrinsic stream coordinates `[0, intrinsicWidth] x [0, intrinsicHeight]`,
 * rejecting letterbox gutter hits when `clamp` is falsy and clamping active drags cleanly when `clamp === true`.
 */
export function contentRectProjector(
  target: Element,
  options: ContentRectProjectorOptions = {},
): CoordinateProjector {
  const fit = options.fit ?? 'contain';
  let dirty = true;
  let boxLeft = 0;
  let boxTop = 0;
  let intrinsicW = 0;
  let intrinsicH = 0;
  let geom: ContentRectGeometry = { x: 0, y: 0, width: 0, height: 0, scaleX: 1, scaleY: 1 };

  const sync = () => {
    if (!dirty) return;
    dirty = false;
    const rect = typeof target.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : null;
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      geom = { x: 0, y: 0, width: 0, height: 0, scaleX: 1, scaleY: 1 };
      intrinsicW = 0;
      intrinsicH = 0;
      return;
    }
    boxLeft = rect.left;
    boxTop = rect.top;
    const [iw, ih] = readIntrinsicSize(target, options);
    intrinsicW = iw > 0 ? iw : rect.width;
    intrinsicH = ih > 0 ? ih : rect.height;
    geom = computeContentRect(rect.width, rect.height, intrinsicW, intrinsicH, fit);
  };

  sync();

  return {
    id: 'content-rect',
    invalidate() {
      dirty = true;
    },
    sync,
    projectPoint(clientX: number, clientY: number, clamp = false): ProjectedPoint | null {
      if (geom.width <= 0 || geom.height <= 0 || geom.scaleX <= 0 || geom.scaleY <= 0) return null;
      const localX = clientX - (boxLeft + geom.x);
      const localY = clientY - (boxTop + geom.y);
      const ix = localX / geom.scaleX;
      const iy = localY / geom.scaleY;
      const eps = 1e-9;
      const inside = ix >= -eps && ix <= intrinsicW + eps && iy >= -eps && iy <= intrinsicH + eps;
      if (!inside && !clamp) return null;
      return {
        x: Math.min(intrinsicW, Math.max(0, ix)),
        y: Math.min(intrinsicH, Math.max(0, iy)),
      };
    },
    projectDelta(prevClientX: number, prevClientY: number, currClientX: number, currClientY: number): ProjectedDelta {
      return {
        dx: geom.scaleX > 0 ? (currClientX - prevClientX) / geom.scaleX : 0,
        dy: geom.scaleY > 0 ? (currClientY - prevClientY) / geom.scaleY : 0,
      };
    },
  };
}
