import type { CoordinateProjector, ProjectedDelta, ProjectedPoint } from '@gestures/core';

export interface PlanarHomographyOptions {
  /** Optional custom 4x4 column-major DOMMatrix values (m11..m44) for testing or external camera transforms. */
  readonly getMatrix?: () => readonly number[];
  /** Optional override for CSS zoom scale factor. */
  readonly getZoom?: () => number;
}

const DET_EPS = 1e-9;
const W_FWD_EPS = 1e-6;

function readEffectiveZoom(el: Element): number {
  const native = (el as Element & { readonly currentCSSZoom?: number }).currentCSSZoom;
  if (typeof native === 'number' && Number.isFinite(native) && native > 0) return native;

  // Flat-tree ancestor fallback when currentCSSZoom is unavailable
  const win = el.ownerDocument.defaultView;
  if (!win || typeof win.getComputedStyle !== 'function') return 1;
  let zoom = 1;
  let cur: Element | null = el;
  while (cur) {
    const raw = (win.getComputedStyle(cur) as CSSStyleDeclaration & { zoom?: string }).zoom;
    if (raw) {
      const z = raw.endsWith('%') ? Number.parseFloat(raw) / 100 : Number.parseFloat(raw);
      if (Number.isFinite(z) && z > 0) zoom *= z;
    }
    if (cur.parentElement) {
      cur = cur.parentElement;
    } else {
      const root = cur.getRootNode();
      cur = root instanceof ShadowRoot ? root.host : null;
    }
  }
  return zoom;
}

function readElementMatrix(el: Element): readonly number[] {
  const win = el.ownerDocument.defaultView;
  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  const tx = rect ? rect.left : 0;
  const ty = rect ? rect.top : 0;
  const DOMMat = (win as (Window & { DOMMatrix?: typeof DOMMatrix }) | null)?.DOMMatrix ?? globalThis.DOMMatrix;

  if (!win || typeof win.getComputedStyle !== 'function' || typeof DOMMat !== 'function') {
    return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, 0, 1];
  }

  // Walk flat tree to compose cumulative CSS transforms (identity when 'none')
  const chain: Element[] = [];
  let cur: Element | null = el;
  while (cur) {
    chain.push(cur);
    if (cur.parentElement) cur = cur.parentElement;
    else {
      const root = cur.getRootNode();
      cur = root instanceof ShadowRoot ? root.host : null;
    }
  }

  let acc = new DOMMat();
  for (let i = chain.length - 1; i >= 0; i--) {
    const node = chain[i];
    if (!node) continue;
    const t = win.getComputedStyle(node).transform;
    if (t && t !== 'none') {
      acc = acc.multiply(new DOMMat(t));
    }
  }
  return [
    acc.m11, acc.m12, acc.m13, acc.m14,
    acc.m21, acc.m22, acc.m23, acc.m24,
    acc.m31, acc.m32, acc.m33, acc.m34,
    acc.m41 || tx, acc.m42 || ty, acc.m43, acc.m44,
  ];
}

/**
 * Exact 3x3 planar homography projector via cached adjugate inversion (zero pointermove reflows).
 * Guards |det(H)| > 1e-9, |s| > 1e-9, and forward depth w_fwd > 1e-6, plus currentCSSZoom.
 */
export function planarHomographyProjector(
  el: Element,
  options: PlanarHomographyOptions = {},
): CoordinateProjector {
  const inv = new Float64Array(9);
  let h20 = 0;
  let h21 = 0;
  let h22 = 1;
  let zoom = 1;
  let singular = false;

  const recompute = () => {
    zoom = options.getZoom ? options.getZoom() : readEffectiveZoom(el);
    if (!Number.isFinite(zoom) || zoom <= 0) zoom = 1;
    const m = options.getMatrix ? options.getMatrix() : readElementMatrix(el);

    // Drop row 3 & column 3 of 4x4 column-major DOMMatrix into 3x3 planar homography H
    const h00 = m[0] ?? 1;  // m11
    const h10 = m[1] ?? 0;  // m12
    h20 = m[3] ?? 0;        // m14
    const h01 = m[4] ?? 0;  // m21
    const h11 = m[5] ?? 1;  // m22
    h21 = m[7] ?? 0;        // m24
    const h02 = m[12] ?? 0; // m41
    const h12 = m[13] ?? 0; // m42
    h22 = m[15] ?? 1;       // m44

    // Adjugate cofactors of 3x3 matrix H
    const a00 = h11 * h22 - h12 * h21;
    const a01 = h02 * h21 - h01 * h22;
    const a02 = h01 * h12 - h02 * h11;
    const a10 = h12 * h20 - h10 * h22;
    const a11 = h00 * h22 - h02 * h20;
    const a12 = h02 * h10 - h00 * h12;
    const a20 = h10 * h21 - h11 * h20;
    const a21 = h01 * h20 - h00 * h21;
    const a22 = h00 * h11 - h01 * h10;

    const det = h00 * a00 + h01 * a10 + h02 * a20;
    if (!Number.isFinite(det) || Math.abs(det) <= DET_EPS) {
      singular = true;
      return;
    }
    singular = false;
    const invDet = 1 / det;
    inv[0] = a00 * invDet;
    inv[1] = a01 * invDet;
    inv[2] = a02 * invDet;
    inv[3] = a10 * invDet;
    inv[4] = a11 * invDet;
    inv[5] = a12 * invDet;
    inv[6] = a20 * invDet;
    inv[7] = a21 * invDet;
    inv[8] = a22 * invDet;
  };

  recompute();

  const projectPoint = (clientX: number, clientY: number): ProjectedPoint | null => {
    if (singular || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
    const sx = clientX / zoom;
    const sy = clientY / zoom;
    const uH = (inv[0] as number) * sx + (inv[1] as number) * sy + (inv[2] as number);
    const vH = (inv[3] as number) * sx + (inv[4] as number) * sy + (inv[5] as number);
    const s = (inv[6] as number) * sx + (inv[7] as number) * sy + (inv[8] as number);
    if (!Number.isFinite(s) || Math.abs(s) <= DET_EPS) return null;
    const u = uH / s;
    const v = vH / s;
    const wFwd = h20 * u + h21 * v + h22;
    if (!Number.isFinite(wFwd) || wFwd <= W_FWD_EPS) return null;
    return { x: u, y: v };
  };

  return {
    id: 'planar-homography',
    invalidate: recompute,
    projectPoint,
    projectDelta(prevClientX: number, prevClientY: number, currClientX: number, currClientY: number): ProjectedDelta {
      const p0 = projectPoint(prevClientX, prevClientY);
      const p1 = projectPoint(currClientX, currClientY);
      if (!p0 || !p1) return { dx: 0, dy: 0 };
      return { dx: p1.x - p0.x, dy: p1.y - p0.y };
    },
  };
}
