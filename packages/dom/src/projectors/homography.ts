import type { CoordinateProjector, ProjectedDelta, ProjectedPoint } from '@gestures/core';
import { flatParent } from '../sensor-state.js';

export interface PlanarHomographyProjectorOptions {
  /** Optional custom 4x4 column-major DOMMatrix values (m11..m44) for testing or external camera transforms. */
  readonly getMatrix?: () => readonly number[];
  /** Optional override for CSS zoom scale factor. */
  readonly getZoom?: () => number;
}

const DET_EPS = 1e-9;
const W_FWD_EPS = 1e-6;

function parseCssZoom(raw: string | undefined): number {
  if (!raw) return 1;
  const z = raw.endsWith('%') ? Number.parseFloat(raw) / 100 : Number.parseFloat(raw);
  return Number.isFinite(z) && z > 0 ? z : 1;
}

function readEffectiveZoom(el: Element): number {
  const native = (el as Element & { readonly currentCSSZoom?: number }).currentCSSZoom;
  if (typeof native === 'number' && Number.isFinite(native) && native > 0) return native;

  // Flat-tree ancestor fallback when currentCSSZoom is unavailable
  const win = el.ownerDocument.defaultView;
  if (!win || typeof win.getComputedStyle !== 'function') return 1;
  let zoom = 1;
  let cur: Element | null = el;
  while (cur) {
    zoom *= parseCssZoom((win.getComputedStyle(cur) as CSSStyleDeclaration & { zoom?: string }).zoom);
    cur = flatParent(cur);
  }
  return zoom;
}

function parseOrigin(raw: string | undefined): [number, number, number] {
  if (!raw) return [0, 0, 0];
  const parts = raw.trim().split(/\s+/);
  const ox = Number.parseFloat(parts[0] ?? '0') || 0;
  const oy = Number.parseFloat(parts[1] ?? '0') || 0;
  const oz = Number.parseFloat(parts[2] ?? '0') || 0;
  return [ox, oy, oz];
}

function readElementMatrix(el: Element, zoom: number): readonly number[] {
  const win = el.ownerDocument.defaultView;
  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  const rLeft = rect ? rect.left / zoom : 0;
  const rTop = rect ? rect.top / zoom : 0;
  const DOMMat = (win as (Window & { DOMMatrix?: typeof DOMMatrix }) | null)?.DOMMatrix ?? globalThis.DOMMatrix;

  if (!win || typeof win.getComputedStyle !== 'function' || typeof DOMMat !== 'function') {
    return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, rLeft, rTop, 0, 1];
  }

  // Walk flat tree to compose CSS Transforms L2 (translate/rotate/scale/transform), perspective, and preserve-3d flattening
  const chain: Element[] = [];
  let cur: Element | null = el;
  while (cur) {
    chain.push(cur);
    cur = flatParent(cur);
  }

  let acc = new DOMMat();
  for (let i = chain.length - 1; i >= 0; i--) {
    const node = chain[i];
    if (!node) continue;
    const cs = win.getComputedStyle(node) as CSSStyleDeclaration & {
      translate?: string;
      rotate?: string;
      scale?: string;
      perspective?: string;
      perspectiveOrigin?: string;
    };

    const parts: string[] = [];
    if (cs.translate && cs.translate !== 'none') parts.push(`translate(${cs.translate.trim().replace(/\s+/g, ',')})`);
    if (cs.rotate && cs.rotate !== 'none') parts.push(`rotate(${cs.rotate.trim()})`);
    if (cs.scale && cs.scale !== 'none') parts.push(`scale(${cs.scale.trim().replace(/\s+/g, ',')})`);
    if (cs.transform && cs.transform !== 'none') parts.push(cs.transform);

    if (parts.length > 0) {
      const [ox, oy, oz] = parseOrigin(cs.transformOrigin);
      const local = new DOMMat()
        .translate(ox, oy, oz)
        .multiply(new DOMMat(parts.join(' ')))
        .translate(-ox, -oy, -oz);
      acc = acc.multiply(local);
    }

    // Apply ancestor perspective matrix for descendants
    if (i > 0) {
      if (cs.transformStyle && cs.transformStyle !== 'preserve-3d') {
        acc.m13 = acc.m23 = acc.m31 = acc.m32 = acc.m34 = acc.m43 = 0;
        acc.m33 = 1;
      }
      if (cs.perspective && cs.perspective !== 'none') {
        const p = Number.parseFloat(cs.perspective);
        if (Number.isFinite(p) && p > 0) {
          const [px, py] = parseOrigin(cs.perspectiveOrigin);
          const pMat = new DOMMat();
          pMat.m34 = -1 / p;
          acc = acc.multiply(new DOMMat().translate(px, py, 0).multiply(pMat).translate(-px, -py, 0));
        }
      }
    }
  }

  // Anchor the transformed local box's screen-space bounding box to getBoundingClientRect() (zero zoom double-scaling)
  const localW = (el as HTMLElement).offsetWidth || (rect ? rect.width / zoom : 0);
  const localH = (el as HTMLElement).offsetHeight || (rect ? rect.height / zoom : 0);
  let tx = rLeft;
  let ty = rTop;
  if (rect && (localW > 0 || localH > 0)) {
    const corners: readonly (readonly [number, number])[] = [
      [0, 0],
      [localW, 0],
      [0, localH],
      [localW, localH],
    ];
    let minX = Infinity;
    let minY = Infinity;
    for (const [u, v] of corners) {
      const w = acc.m14 * u + acc.m24 * v + acc.m44;
      if (Math.abs(w) > W_FWD_EPS) {
        const sx = (acc.m11 * u + acc.m21 * v + acc.m41) / w;
        const sy = (acc.m12 * u + acc.m22 * v + acc.m42) / w;
        if (sx < minX) minX = sx;
        if (sy < minY) minY = sy;
      }
    }
    if (Number.isFinite(minX) && Number.isFinite(minY)) {
      tx = acc.m41 + (rLeft - minX);
      ty = acc.m42 + (rTop - minY);
    }
  }

  return [
    acc.m11, acc.m12, acc.m13, acc.m14,
    acc.m21, acc.m22, acc.m23, acc.m24,
    acc.m31, acc.m32, acc.m33, acc.m34,
    tx, ty, acc.m43, acc.m44,
  ];
}

/**
 * Exact 3x3 planar homography projector via cached adjugate inversion (zero pointermove reflows).
 * Guards |det(H)| > 1e-9, |s| > 1e-9, and forward depth w_fwd > 1e-6, plus currentCSSZoom.
 */
export function planarHomographyProjector(
  el: Element,
  options: PlanarHomographyProjectorOptions = {},
): CoordinateProjector {
  const inv = new Float64Array(9);
  let h20 = 0;
  let h21 = 0;
  let h22 = 1;
  let zoom = 1;
  let singular = false;
  let dirty = true;

  const sync = () => {
    if (!dirty) return;
    dirty = false;
    zoom = options.getZoom ? options.getZoom() : readEffectiveZoom(el);
    if (!Number.isFinite(zoom) || zoom <= 0) zoom = 1;
    const m = options.getMatrix ? options.getMatrix() : readElementMatrix(el, zoom);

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

  sync();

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
    invalidate() {
      dirty = true;
    },
    sync,
    projectPoint,
    projectDelta(prevClientX: number, prevClientY: number, currClientX: number, currClientY: number): ProjectedDelta {
      const p0 = projectPoint(prevClientX, prevClientY);
      const p1 = projectPoint(currClientX, currClientY);
      if (!p0 || !p1) return { dx: 0, dy: 0 };
      return { dx: p1.x - p0.x, dy: p1.y - p0.y };
    },
  };
}
