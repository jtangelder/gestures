import type { ContactEpoch, DirectContact, LogicalDeltas, TextDirection, WritingMode } from './types.js';
export type { ContactEpoch, DirectContact, LogicalDeltas, TextDirection, WritingMode };

const CROSS_EPS = 1e-6;
const byEpoch = (a: DirectContact, b: DirectContact) => (a.epoch as number) - (b.epoch as number);

/** Projects physical CSS-px deltas into all 10 CSS direction x writing-mode logical axes. */
export function projectLogicalAxes(
  dx: number,
  dy: number,
  writingMode: WritingMode,
  direction: TextDirection,
): LogicalDeltas {
  const v = writingMode[0] !== 'h';
  const inlineHandle = (v ? (writingMode === 'sideways-lr' ? -dy : dy) : dx) * (direction === 'rtl' ? -1 : 1);
  const blockHandle = v ? (writingMode.endsWith('rl') ? -dx : dx) : dy;
  return {
    inlineHandle,
    blockHandle,
    inlineAdvance: -inlineHandle,
    blockAdvance: -blockHandle,
    writingMode,
    direction,
  };
}

/** Branch-free shortest signed angular delta mapped into (-pi, pi]. */
export function shortestAngleDelta(deltaRad: number): number {
  const twoPi = Math.PI * 2;
  const r = (((deltaRad + Math.PI) % twoPi) + twoPi) % twoPi - Math.PI;
  return r === -Math.PI ? Math.PI : r;
}

/** Converts W3C Pointer Events Cartesian tiltX/tiltY (degrees in [-90, 90]) to spherical altitude/azimuth (radians). */
export function tiltToSpherical(
  tiltX: number,
  tiltY: number,
): { readonly altitudeAngle: number; readonly azimuthAngle: number } {
  const d2r = Math.PI / 180;
  const twoPi = Math.PI * 2;
  const tx = Number.isFinite(tiltX) ? Math.max(-90, Math.min(90, tiltX)) : 0;
  const ty = Number.isFinite(tiltY) ? Math.max(-90, Math.min(90, tiltY)) : 0;
  if (Math.abs(tx) >= 90 || Math.abs(ty) >= 90) {
    const az =
      tx === 0 && ty === 0 ? 0 : (Math.atan2(ty, tx) + twoPi) % twoPi;
    return { altitudeAngle: 0, azimuthAngle: az };
  }
  const tanX = Math.tan(tx * d2r);
  const tanY = Math.tan(ty * d2r);
  const altitudeAngle = Math.atan2(1, Math.hypot(tanX, tanY));
  const azimuthAngle = tanX === 0 && tanY === 0 ? 0 : (Math.atan2(tanY, tanX) + twoPi) % twoPi;
  return { altitudeAngle, azimuthAngle };
}

/** Converts W3C Pointer Events spherical altitudeAngle/azimuthAngle (radians) to Cartesian tiltX/tiltY (degrees in [-90, 90]). */
export function sphericalToTilt(
  altitudeAngle: number,
  azimuthAngle: number,
): { readonly tiltX: number; readonly tiltY: number } {
  const halfPi = Math.PI / 2;
  const r2d = 180 / Math.PI;
  const alt = Number.isFinite(altitudeAngle) ? Math.max(0, Math.min(halfPi, altitudeAngle)) : halfPi;
  const az = Number.isFinite(azimuthAngle) ? azimuthAngle : 0;
  if (alt >= halfPi - 1e-6) return { tiltX: 0, tiltY: 0 };
  const tanAlt = Math.tan(alt);
  const c = Math.cos(az);
  const s = Math.sin(az);
  const rawX = Math.abs(c) <= 1e-6 ? 0 : Math.round(Math.atan2(c, tanAlt) * r2d);
  const rawY = Math.abs(s) <= 1e-6 ? 0 : Math.round(Math.atan2(s, tanAlt) * r2d);
  const clamp = (v: number) => {
    const clamped = Math.max(-90, Math.min(90, v));
    return clamped === 0 ? 0 : clamped;
  };
  return { tiltX: clamp(rawX), tiltY: clamp(rawY) };
}

export interface GeometrySnapshot {
  readonly contactCount: number;
  readonly centroidX: number;
  readonly centroidY: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly totalX: number;
  readonly totalY: number;
  readonly span: number;
  readonly scale: number;
  readonly deltaScale: number;
  readonly rmsScale: number;
  readonly deltaRmsScale: number;
  readonly rotationRad: number;
  readonly deltaRotationRad: number;
}

export interface MultiTouchGeometryOptions {
  readonly minSpanPx?: number;
}

interface Anchor {
  readonly epoch: ContactEpoch;
  readonly x: number;
  readonly y: number;
  lx: number;
  ly: number;
}

function stats(pts: readonly { readonly x: number; readonly y: number }[]) {
  const n = pts.length;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    const p = pts[i] as { readonly x: number; readonly y: number };
    sx += p.x;
    sy += p.y;
  }
  const cx = n ? sx / n : 0;
  const cy = n ? sy / n : 0;
  let spp = 0;
  for (let i = 0; i < n; i++) {
    const p = pts[i] as { readonly x: number; readonly y: number };
    const dx = p.x - cx;
    const dy = p.y - cy;
    spp += dx * dx + dy * dy;
  }
  return { cx, cy, span: n >= 2 ? 2 * Math.sqrt(spp / n) : 0, spp };
}

/** Anchor-rebased multi-touch kinematics using O(N) 2D Procrustes + isotropic RMS span. */
export class MultiTouchGeometry {
  #minSpan: number;
  #anchors: Anchor[] = [];
  #acx = 0;
  #acy = 0;
  #aSpan = 0;
  #aSpp = 0;
  #bx = 0;
  #by = 0;
  #bs = 1;
  #brms = 1;
  #br = 0;
  #lx = 0;
  #ly = 0;
  #ls = 1;
  #lrms = 1;
  #lr = 0;
  #la = 0;
  #ua = 0;

  constructor(options: MultiTouchGeometryOptions = {}) {
    this.#minSpan = options.minSpanPx ?? 16;
  }

  setMinSpan(minSpanPx: number): void {
    this.#minSpan = minSpanPx;
  }

  #rebase(sorted: readonly DirectContact[], c: { cx: number; cy: number; span: number; spp: number }): void {
    this.#bx = this.#lx;
    this.#by = this.#ly;
    this.#bs = this.#ls;
    this.#brms = this.#lrms;
    this.#br = this.#lr;
    this.#anchors = sorted.map((p) => ({ epoch: p.epoch, x: p.x, y: p.y, lx: p.x, ly: p.y }));
    this.#acx = c.cx;
    this.#acy = c.cy;
    this.#aSpan = c.span;
    this.#aSpp = c.spp;
    this.#la = 0;
    this.#ua = 0;
  }

  update(contacts: readonly DirectContact[]): GeometrySnapshot {
    const n = contacts.length;
    if (n === 0) return this.#snap(0, this.#acx, this.#acy, 0, 0, 0, 1, 1, 0);

    const sorted = n === 1 ? [contacts[0] as DirectContact] : [...contacts].sort(byEpoch);

    let same = sorted.length === this.#anchors.length;
    for (let i = 0; same && i < n; i++) {
      if (sorted[i]?.epoch !== this.#anchors[i]?.epoch) same = false;
    }

    const c = stats(sorted);
    if (!Number.isFinite(c.cx + c.cy + c.spp)) {
      return this.#snap(n, this.#acx, this.#acy, 0, 0, this.#aSpan, 1, 1, 0);
    }

    if (!same) {
      // Preserve true translation of surviving contacts on batched finger join/lift before rebasing (zero centroid jump)
      let survDx = 0;
      let survDy = 0;
      let survCount = 0;
      for (let i = 0; i < n; i++) {
        const pt = sorted[i] as DirectContact;
        for (let j = 0; j < this.#anchors.length; j++) {
          const an = this.#anchors[j] as Anchor;
          if (an.epoch === pt.epoch) {
            survDx += pt.x - an.lx;
            survDy += pt.y - an.ly;
            survCount++;
            break;
          }
        }
      }
      if (survCount > 0) {
        survDx /= survCount;
        survDy /= survCount;
        this.#lx += survDx;
        this.#ly += survDy;
      }
      this.#rebase(sorted, c);
      return this.#snap(n, c.cx, c.cy, survDx, survDy, c.span, 1, 1, 0);
    }

    const tx = this.#bx + (c.cx - this.#acx);
    const ty = this.#by + (c.cy - this.#acy);
    const dx = tx - this.#lx;
    const dy = ty - this.#ly;
    let ds = 1;
    let drms = 1;
    let dr = 0;

    // Update last-frame positions for surviving-finger tracking
    for (let i = 0; i < n; i++) {
      const an = this.#anchors[i] as Anchor;
      const pt = sorted[i] as DirectContact;
      an.lx = pt.x;
      an.ly = pt.y;
    }

    // Closed-form O(N) 2D Procrustes similarity fit against the current contact anchor set
    const minSpp = n * (this.#minSpan * 0.5) ** 2;
    if (n >= 2 && this.#aSpp < minSpp && c.spp >= minSpp) {
      // Promote anchor once closely-landed contacts spread past minSpanPx instead of staying frozen forever
      this.#lx = tx;
      this.#ly = ty;
      this.#rebase(sorted, c);
      return this.#snap(n, c.cx, c.cy, dx, dy, c.span, 1, 1, 0);
    }

    if (n >= 2 && this.#aSpp >= minSpp && c.spp >= minSpp) {
      const rStep = this.#aSpan > 0 ? c.span / this.#aSpan : 1;
      if (Number.isFinite(rStep) && rStep > 0) {
        const next = this.#brms * rStep;
        drms = this.#lrms > 0 ? next / this.#lrms : 1;
        this.#lrms = next;
      }

      let dotSum = 0;
      let crossSum = 0;
      for (let i = 0; i < n; i++) {
        const an = this.#anchors[i] as Anchor;
        const pt = sorted[i] as DirectContact;
        const px = an.x - this.#acx;
        const py = an.y - this.#acy;
        const qx = pt.x - c.cx;
        const qy = pt.y - c.cy;
        dotSum += px * qx + py * qy;
        crossSum += px * qy - py * qx;
      }
      const norm = Math.hypot(dotSum, crossSum);
      if (norm > CROSS_EPS * this.#aSpp) {
        const sStep = norm / this.#aSpp;
        if (Number.isFinite(sStep) && sStep > 0) {
          const next = this.#bs * sStep;
          ds = this.#ls > 0 ? next / this.#ls : 1;
          this.#ls = next;
        }
        // Unwrap angle smoothly across the +/-pi branch cut
        const ang = Math.atan2(crossSum, dotSum);
        this.#ua += shortestAngleDelta(ang - this.#la);
        this.#la = ang;
        const nextR = this.#br + this.#ua;
        dr = nextR - this.#lr;
        this.#lr = nextR;
      }
    }

    this.#lx = tx;
    this.#ly = ty;
    return this.#snap(n, c.cx, c.cy, dx, dy, c.span, ds, drms, dr);
  }

  reset(): void {
    this.#anchors = [];
    this.#acx = this.#acy = this.#aSpan = this.#aSpp = 0;
    this.#bx = this.#by = this.#br = this.#lx = this.#ly = this.#lr = this.#la = this.#ua = 0;
    this.#bs = this.#brms = this.#ls = this.#lrms = 1;
  }

  #snap(
    contactCount: number,
    centroidX: number,
    centroidY: number,
    deltaX: number,
    deltaY: number,
    span: number,
    deltaScale: number,
    deltaRmsScale: number,
    deltaRotationRad: number,
  ): GeometrySnapshot {
    return {
      contactCount,
      centroidX,
      centroidY,
      deltaX,
      deltaY,
      totalX: this.#lx,
      totalY: this.#ly,
      span,
      scale: this.#ls,
      deltaScale,
      rmsScale: this.#lrms,
      deltaRmsScale,
      rotationRad: this.#lr,
      deltaRotationRad,
    };
  }
}
