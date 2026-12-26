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

function readEffectiveZoom(el: Element): readonly [zoom: number, rectIsZoomScaled: boolean] {
  const native = (el as Element & { readonly currentCSSZoom?: number }).currentCSSZoom;
  if (typeof native === 'number' && Number.isFinite(native) && native > 0) return [native, true];

  // Flat-tree ancestor fallback when currentCSSZoom is unavailable (e.g. Safari < 26.4):
  // engines without currentCSSZoom return UNSCALED getBoundingClientRect() coords while clientX/Y are zoom-scaled.
  const win = el.ownerDocument.defaultView;
  if (!win || typeof win.getComputedStyle !== 'function') return [1, false];
  let zoom = 1;
  let cur: Element | null = el;
  while (cur) {
    zoom *= parseCssZoom((win.getComputedStyle(cur) as CSSStyleDeclaration & { zoom?: string }).zoom);
    cur = flatParent(cur);
  }
  return [zoom, false];
}

const RAD_TO_DEG = 180 / Math.PI;
const GRAD_TO_DEG = 0.9;
const TURN_TO_DEG = 360;

function parseLengthOrPct(token: string | undefined, refPx: number): number {
  if (!token) return 0;
  if (token === 'left' || token === 'top') return 0;
  if (token === 'center') return 0.5 * refPx;
  if (token === 'right' || token === 'bottom') return refPx;
  if (token.endsWith('%')) return ((Number.parseFloat(token) || 0) / 100) * refPx;
  return Number.parseFloat(token) || 0;
}

function parseAngleDeg(token: string): number {
  const lower = token.toLowerCase();
  const value = Number.parseFloat(lower) || 0;
  if (lower.endsWith('rad')) return value * RAD_TO_DEG;
  if (lower.endsWith('grad')) return value * GRAD_TO_DEG;
  if (lower.endsWith('turn')) return value * TURN_TO_DEG;
  return value;
}

function parseScaleValue(token: string): number {
  const value = token.endsWith('%') ? Number.parseFloat(token) / 100 : Number.parseFloat(token);
  return Number.isFinite(value) ? value : 1;
}

function parseOrigin(raw: string | undefined, boxW: number, boxH: number): [number, number, number] {
  if (!raw) return [0, 0, 0];
  const parts = raw.trim().split(/\s+/);
  const p0 = parts[0]?.toLowerCase();
  const p1 = parts[1]?.toLowerCase();
  const oz = Number.parseFloat(parts[2] ?? '0') || 0;
  if (p1 === undefined) {
    if (p0 === 'top' || p0 === 'bottom') return [0.5 * boxW, parseLengthOrPct(p0, boxH), oz];
    return [parseLengthOrPct(p0, boxW), 0.5 * boxH, oz];
  }
  // CSS transform-origin allows vertical-first or horizontal-second keyword pairs (e.g. 'bottom left', 'center right')
  const swapped = p0 === 'top' || p0 === 'bottom' || p1 === 'left' || p1 === 'right';
  const xTok = swapped ? p1 : p0;
  const yTok = swapped ? p0 : p1;
  return [parseLengthOrPct(xTok, boxW), parseLengthOrPct(yTok, boxH), oz];
}

function applyIndividualRotate(mat: DOMMatrix, rawRotate: string): void {
  const tokens = rawRotate.trim().split(/\s+/);
  if (tokens.length === 1) {
    mat.rotateAxisAngleSelf(0, 0, 1, parseAngleDeg(tokens[0] as string));
    return;
  }
  if (tokens.length === 2) {
    const firstLower = (tokens[0] as string).toLowerCase();
    const secondLower = (tokens[1] as string).toLowerCase();
    const isFirstAxis = firstLower === 'x' || firstLower === 'y' || firstLower === 'z';
    const axis = isFirstAxis ? firstLower : secondLower;
    const angleToken = isFirstAxis ? (tokens[1] as string) : (tokens[0] as string);
    mat.rotateAxisAngleSelf(
      axis === 'x' ? 1 : 0,
      axis === 'y' ? 1 : 0,
      axis === 'z' ? 1 : 0,
      parseAngleDeg(angleToken),
    );
    return;
  }
  if (tokens.length >= 4) {
    const ax = Number.parseFloat(tokens[0] as string) || 0;
    const ay = Number.parseFloat(tokens[1] as string) || 0;
    const az = Number.parseFloat(tokens[2] as string) || 0;
    mat.rotateAxisAngleSelf(ax, ay, az, parseAngleDeg(tokens[3] as string));
  }
}

function offsetToDocument(el: HTMLElement): readonly [number, number] {
  let x = 0;
  let y = 0;
  let cur: HTMLElement | null = el;
  while (cur) {
    x += cur.offsetLeft || 0;
    y += cur.offsetTop || 0;
    const op = cur.offsetParent as HTMLElement | null;
    if (op) {
      x += op.clientLeft || 0;
      y += op.clientTop || 0;
      cur = op;
      continue;
    }
    const root: Node = cur.getRootNode();
    // Guard nodeType === 11 (DOCUMENT_FRAGMENT_NODE) because HTMLAnchorElement/HTMLAreaElement also expose a string .host property.
    const host: HTMLElement | undefined =
      root.nodeType === 11 ? ((root as ShadowRoot).host as HTMLElement | undefined) : undefined;
    if (!host) break;
    x += host.clientLeft || 0;
    y += host.clientTop || 0;
    cur = host;
  }
  return [x, y];
}

const FIXED_CB_CONTAIN_RE = /(?:^|\s)(?:layout|paint|strict|content)(?:\s|$)/i;
const FIXED_CB_WILL_CHANGE = new Set([
  'transform',
  'translate',
  'rotate',
  'scale',
  'perspective',
  'transform-style',
  'filter',
  'backdrop-filter',
  '-webkit-backdrop-filter',
  'contain',
]);

type ChainEntry = { readonly node: Element; readonly cs: TransformStyleDeclaration };

function establishesFixedContainingBlock(cs: TransformStyleDeclaration, hasTransform: boolean): boolean {
  if (hasTransform || (cs.perspective && cs.perspective !== 'none') || cs.transformStyle === 'preserve-3d') {
    return true;
  }
  if (cs.filter && cs.filter !== 'none') return true;
  const ext = cs as CSSStyleDeclaration & {
    backdropFilter?: string;
    webkitBackdropFilter?: string;
    contain?: string;
    contentVisibility?: string;
  };
  if (ext.backdropFilter && ext.backdropFilter !== 'none') return true;
  if (ext.webkitBackdropFilter && ext.webkitBackdropFilter !== 'none') return true;
  if (ext.contain && FIXED_CB_CONTAIN_RE.test(ext.contain)) return true;
  if (ext.contentVisibility === 'auto' || ext.contentVisibility === 'hidden') return true;
  if (cs.willChange && cs.willChange !== 'auto') {
    for (const token of cs.willChange.split(',')) {
      if (FIXED_CB_WILL_CHANGE.has(token.trim().toLowerCase())) return true;
    }
  }
  return false;
}

function flattenZ(acc: DOMMatrix): void {
  acc.m13 = acc.m23 = acc.m31 = acc.m32 = acc.m34 = acc.m43 = 0;
  acc.m33 = 1;
}

function layoutOffsetBetween(
  chain: readonly ChainEntry[],
  childIdx: number,
  anchorIdx: number,
  fixedCb: Element | null,
): readonly [number, number] {
  const chEntry = chain[childIdx];
  const ancEntry = chain[anchorIdx];
  if (!chEntry || !ancEntry) return [0, 0];
  const ch = chEntry.node as HTMLElement;
  const anc = ancEntry.node as HTMLElement;
  const childPos = chEntry.cs.position;
  const ancPos = ancEntry.cs.position;
  let x = 0;
  let y = 0;
  const chOp = (ch.offsetParent ?? (childPos === 'fixed' ? fixedCb : null)) as HTMLElement | null;
  const ancOp = (anc.offsetParent ?? (ancPos === 'fixed' ? fixedCb : null)) as HTMLElement | null;
  if (chOp === anc) {
    x = (ch.offsetLeft || 0) + (anc.clientLeft || 0);
    y = (ch.offsetTop || 0) + (anc.clientTop || 0);
  } else if (chOp && chOp === ancOp) {
    x = (ch.offsetLeft || 0) - (anc.offsetLeft || 0);
    y = (ch.offsetTop || 0) - (anc.offsetTop || 0);
  } else {
    const [cx, cy] = offsetToDocument(ch);
    const [ax, ay] = offsetToDocument(anc);
    x = cx - ax;
    y = cy - ay;
  }
  // Subtract scroll offsets along chain[childIdx .. anchorIdx], stopping at fixed elements
  // and jumping over intermediate static scrollers that do not scroll an absolute descendant.
  let k = childIdx;
  while (k < anchorIdx) {
    const cur = chain[k];
    if (!cur) break;
    const pos = cur.cs.position;
    if (pos === 'fixed') break;
    if (pos === 'absolute') {
      const op = (cur.node as HTMLElement).offsetParent;
      let nextIdx = -1;
      for (let j = k + 1; j <= anchorIdx; j++) {
        if (chain[j]?.node === op) {
          nextIdx = j;
          break;
        }
      }
      if (nextIdx === -1) break;
      const cb = chain[nextIdx]?.node;
      if (cb) {
        x -= cb.scrollLeft || 0;
        y -= cb.scrollTop || 0;
      }
      k = nextIdx;
    } else {
      const parent = chain[++k]?.node;
      if (parent) {
        x -= parent.scrollLeft || 0;
        y -= parent.scrollTop || 0;
      }
    }
  }
  return [x, y];
}

type TransformStyleDeclaration = CSSStyleDeclaration & {
  translate?: string;
  rotate?: string;
  scale?: string;
  perspective?: string;
  perspectiveOrigin?: string;
};

/** Composes CSS Transforms L2 individual properties (`translate`/`rotate`/`scale`) + `transform` around `transform-origin`. */
function composeNodeTransform(
  DOMMat: typeof DOMMatrix,
  cs: TransformStyleDeclaration,
  nodeW: number,
  nodeH: number,
): DOMMatrix | null {
  // Never pass CSS Transforms Level 2 individual properties (`translate`, `rotate`, `scale`) as raw strings to
  // `new DOMMatrix(...)`: real browsers throw `SyntaxError` on 3D forms like `translate: 10px 20px 30px`,
  // `rotate: y 45deg`, or `scale: 2 1.5 0.5` because `DOMMatrix` only parses CSS `transform` functions.
  const hasTranslate = Boolean(cs.translate && cs.translate !== 'none');
  const hasRotate = Boolean(cs.rotate && cs.rotate !== 'none');
  const hasScale = Boolean(cs.scale && cs.scale !== 'none');
  const hasTransform = Boolean(cs.transform && cs.transform !== 'none');
  if (!hasTranslate && !hasRotate && !hasScale && !hasTransform) return null;

  const localTransform = new DOMMat();
  if (hasTranslate && cs.translate) {
    const parts = cs.translate.trim().split(/\s+/);
    localTransform.translateSelf(
      parseLengthOrPct(parts[0], nodeW),
      parts[1] !== undefined ? parseLengthOrPct(parts[1], nodeH) : 0,
      Number.parseFloat(parts[2] ?? '0') || 0,
    );
  }
  if (hasRotate && cs.rotate) {
    applyIndividualRotate(localTransform, cs.rotate);
  }
  if (hasScale && cs.scale) {
    const parts = cs.scale.trim().split(/\s+/);
    const sx = parseScaleValue(parts[0] as string);
    const sy = parts[1] !== undefined ? parseScaleValue(parts[1]) : sx;
    const sz = parts[2] !== undefined ? parseScaleValue(parts[2]) : 1;
    localTransform.scaleSelf(sx, sy, sz);
  }
  if (hasTransform && cs.transform) {
    try {
      localTransform.multiplySelf(new DOMMat(cs.transform));
    } catch {
      // Ignore unparseable non-matrix computed transform strings in mock DOM environments
    }
  }
  const [ox, oy, oz] = parseOrigin(cs.transformOrigin, nodeW, nodeH);
  return new DOMMat().translate(ox, oy, oz).multiply(localTransform).translate(-ox, -oy, -oz);
}

/**
 * Anchors the transformed local box's screen-space bounding box to `getBoundingClientRect()` (zero zoom double-scaling).
 * Under 3D perspective (`m14 != 0` or `m24 != 0`), a post-projection screen translation `(dx, dy)` must pre-multiply
 * `T(dx, dy, 0) * acc` so `(x/w + dx, y/w + dy) = ((x + dx*w)/w, (y + dy*w)/w)` — shifting only `m41`/`m42`
 * divides `(dx, dy)` by perspective depth `w(u, v)` and warps off-origin points by 100+ px.
 */
function anchorMatrixToBoundingRect(
  el: Element,
  acc: DOMMatrix,
  rect: DOMRect | null,
  rectZoomDivisor: number,
  rLeft: number,
  rTop: number,
): readonly number[] {
  const localW = (el as HTMLElement).offsetWidth || (rect ? rect.width / rectZoomDivisor : 0);
  const localH = (el as HTMLElement).offsetHeight || (rect ? rect.height / rectZoomDivisor : 0);
  let shiftX = rLeft;
  let shiftY = rTop;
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
      // Ignore behind-the-camera corners (w <= W_FWD_EPS) whose inverted projection would corrupt minX/minY
      if (w > W_FWD_EPS) {
        const sx = (acc.m11 * u + acc.m21 * v + acc.m41) / w;
        const sy = (acc.m12 * u + acc.m22 * v + acc.m42) / w;
        if (sx < minX) minX = sx;
        if (sy < minY) minY = sy;
      }
    }
    if (Number.isFinite(minX) && Number.isFinite(minY)) {
      shiftX = rLeft - minX;
      shiftY = rTop - minY;
    }
  } else {
    shiftX = rLeft - acc.m41;
    shiftY = rTop - acc.m42;
  }

  return [
    acc.m11 + shiftX * acc.m14, acc.m12 + shiftY * acc.m14, acc.m13, acc.m14,
    acc.m21 + shiftX * acc.m24, acc.m22 + shiftY * acc.m24, acc.m23, acc.m24,
    acc.m31 + shiftX * acc.m34, acc.m32 + shiftY * acc.m34, acc.m33, acc.m34,
    acc.m41 + shiftX * acc.m44, acc.m42 + shiftY * acc.m44, acc.m43, acc.m44,
  ];
}

function readElementMatrix(el: Element, rectZoomDivisor: number): readonly number[] {
  const win = el.ownerDocument.defaultView;
  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  const rLeft = rect ? rect.left / rectZoomDivisor : 0;
  const rTop = rect ? rect.top / rectZoomDivisor : 0;
  const DOMMat = (win as (Window & { DOMMatrix?: typeof DOMMatrix }) | null)?.DOMMatrix ?? globalThis.DOMMatrix;

  if (!win || typeof win.getComputedStyle !== 'function' || typeof DOMMat !== 'function') {
    return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, rLeft, rTop, 0, 1];
  }

  // Walk flat tree and skip display:contents ancestors (e.g. default <slot>) that generate no CSS layout box.
  const chain: ChainEntry[] = [];
  for (let cur: Element | null = el; cur; cur = flatParent(cur)) {
    const cs = win.getComputedStyle(cur) as TransformStyleDeclaration;
    if (cur !== el && cs.display === 'contents') continue;
    chain.push({ node: cur, cs });
  }

  let acc = new DOMMat();
  let fixedCb: Element | null = null;
  let anchorIdx = -1;
  for (let i = chain.length - 1; i >= 0; i--) {
    const entry = chain[i];
    if (!entry) continue;
    const { node, cs } = entry;
    const nodeW = (node as HTMLElement).offsetWidth || 0;
    const nodeH = (node as HTMLElement).offsetHeight || 0;
    const local = composeNodeTransform(DOMMat, cs, nodeW, nodeH);
    const hasPersp = i > 0 && Boolean(cs.perspective && cs.perspective !== 'none');
    const isFixedCb = i > 0 && establishesFixedContainingBlock(cs, local !== null);
    const needsBoundary = i === 0 || local !== null || hasPersp || isFixedCb || cs.position === 'fixed';

    // When a node has no local transform, flattenZ commutes with 2D layout translations:
    // flatten(M * T(lx, ly, 0)) === flatten(M) * T(lx, ly, 0), avoiding redundant offset reads
    // when an ancestor's perspective flattens back to affine 2D.
    if (!local && i > 0 && cs.transformStyle && cs.transformStyle !== 'preserve-3d') {
      flattenZ(acc);
    }

    if (needsBoundary && anchorIdx !== -1 && (acc.m14 !== 0 || acc.m24 !== 0 || acc.m34 !== 0)) {
      const [lx, ly] = layoutOffsetBetween(chain, i, anchorIdx, fixedCb);
      if (lx !== 0 || ly !== 0) acc = acc.multiply(new DOMMat().translate(lx, ly, 0));
      anchorIdx = i;
    }

    if (local) {
      acc = acc.multiply(local);
      anchorIdx = i;
    }

    if (i > 0) {
      if (local && cs.transformStyle && cs.transformStyle !== 'preserve-3d') {
        flattenZ(acc);
      }
      if (hasPersp && cs.perspective) {
        const p = Number.parseFloat(cs.perspective);
        if (Number.isFinite(p) && p > 0) {
          const [px, py] = parseOrigin(cs.perspectiveOrigin, nodeW, nodeH);
          const pMat = new DOMMat();
          pMat.m34 = -1 / p;
          acc = acc.multiply(new DOMMat().translate(px, py, 0).multiply(pMat).translate(-px, -py, 0));
          anchorIdx = i;
        }
      }
      if (isFixedCb) fixedCb = node;
    }
  }

  return anchorMatrixToBoundingRect(el, acc, rect, rectZoomDivisor, rLeft, rTop);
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
    let rectZoomDivisor = 1;
    if (options.getZoom) {
      zoom = options.getZoom();
      rectZoomDivisor = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
    } else {
      const [z, rectIsZoomScaled] = readEffectiveZoom(el);
      zoom = z;
      rectZoomDivisor = rectIsZoomScaled && Number.isFinite(z) && z > 0 ? z : 1;
    }
    if (!Number.isFinite(zoom) || zoom <= 0) zoom = 1;
    const m = options.getMatrix ? options.getMatrix() : readElementMatrix(el, rectZoomDivisor);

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
