import type { ContactEpoch, DirectContact, LogicalDeltas, TextDirection, WritingMode } from './types.js';
export type { ContactEpoch, DirectContact, LogicalDeltas, TextDirection, WritingMode };

const CROSS_EPS = 1e-6;
const ANGLE_EPS = 1e-6;

export type ContactPosition = Pick<DirectContact, 'epoch' | 'x' | 'y'>;

const byEpoch = (a: ContactPosition, b: ContactPosition) => (a.epoch as number) - (b.epoch as number);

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

/** Branch-free shortest signed angular delta mapped into (-pi, pi]; returns 0 for non-finite input. */
export function shortestAngleDelta(deltaRad: number): number {
  if (!Number.isFinite(deltaRad)) return 0;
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
    const az = tx === 0 && ty === 0 ? 0 : (Math.atan2(ty, tx) + twoPi) % twoPi;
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

/**
 * Pure ES2022 W3C Pointer Events L3 stylus contact normalizer cross-deriving `(tiltX, tiltY)`
 * and `(altitudeAngle, azimuthAngle)` when a browser or driver supplies only one pair.
 */
export function normalizeStylusContact(contact: DirectContact): DirectContact {
  const hasTilt = Math.abs(contact.tiltX) > ANGLE_EPS || Math.abs(contact.tiltY) > ANGLE_EPS;
  const hasSpherical = Math.abs(contact.altitudeAngle - Math.PI / 2) > ANGLE_EPS || Math.abs(contact.azimuthAngle) > ANGLE_EPS;
  if (hasTilt && !hasSpherical) {
    const derived = tiltToSpherical(contact.tiltX, contact.tiltY);
    return { ...contact, altitudeAngle: derived.altitudeAngle, azimuthAngle: derived.azimuthAngle };
  }
  if (!hasTilt && hasSpherical) {
    const derived = sphericalToTilt(contact.altitudeAngle, contact.azimuthAngle);
    return { ...contact, tiltX: derived.tiltX, tiltY: derived.tiltY };
  }
  return contact;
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
  /** Procrustes optimal similarity scale (coupled with rotation fit). */
  readonly scale: number;
  readonly deltaScale: number;
  /** Isotropic RMS span ratio (decoupled from angular noise; used by pinch/transform recognizers). */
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

const safeMinSpan = (v: number | undefined): number => (v !== undefined && Number.isFinite(v) && v >= 0 ? v : 16);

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
    this.#minSpan = safeMinSpan(options.minSpanPx);
  }

  setMinSpanPx(minSpanPx: number): void {
    this.#minSpan = safeMinSpan(minSpanPx);
  }

  #rebase(sorted: readonly ContactPosition[], c: { cx: number; cy: number; span: number; spp: number }): void {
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

  update(contacts: readonly ContactPosition[]): GeometrySnapshot {
    const n = contacts.length;
    if (n === 0) return this.#snap(0, this.#acx, this.#acy, 0, 0, 0, 1, 1, 0);

    const sorted = n === 1 ? [contacts[0] as ContactPosition] : [...contacts].sort(byEpoch);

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
        const pt = sorted[i] as ContactPosition;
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
      const pt = sorted[i] as ContactPosition;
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
        const pt = sorted[i] as ContactPosition;
        const px = an.x - this.#acx;
        const py = an.y - this.#acy;
        const qx = pt.x - c.cx;
        const qy = pt.y - c.cy;
        dotSum += px * qx + py * qy;
        crossSum += px * qy - py * qx;
      }
      const norm = Math.hypot(dotSum, crossSum);
      const stepScale = norm / this.#aSpp;
      if (Number.isFinite(stepScale) && stepScale > 0) {
        const nextScale = this.#bs * stepScale;
        ds = this.#ls > 0 ? nextScale / this.#ls : 1;
        this.#ls = nextScale;
      }
      if (norm > CROSS_EPS * this.#aSpp) {
        const rawAngle = Math.atan2(crossSum, dotSum);
        const unwrappedDelta = shortestAngleDelta(rawAngle - this.#la);
        this.#la = rawAngle;
        this.#ua += unwrappedDelta;
        const nextRot = this.#br + this.#ua;
        dr = nextRot - this.#lr;
        this.#lr = nextRot;
      }
    }

    this.#lx = tx;
    this.#ly = ty;
    return this.#snap(n, c.cx, c.cy, dx, dy, c.span, ds, drms, dr);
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

  reset(): void {
    this.#anchors = [];
    this.#acx = 0;
    this.#acy = 0;
    this.#aSpan = 0;
    this.#aSpp = 0;
    this.#bx = 0;
    this.#by = 0;
    this.#bs = 1;
    this.#brms = 1;
    this.#br = 0;
    this.#lx = 0;
    this.#ly = 0;
    this.#ls = 1;
    this.#lrms = 1;
    this.#lr = 0;
    this.#la = 0;
    this.#ua = 0;
  }
}
