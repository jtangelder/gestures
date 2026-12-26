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
  const tx = Math.max(-90, Math.min(90, tiltX));
  const ty = Math.max(-90, Math.min(90, tiltY));
  const absTx = Math.abs(tx);
  const absTy = Math.abs(ty);
  if (absTx >= 90 || absTy >= 90) {
    // tan(±90°) = ±∞ dominates any finite orthogonal tilt, aligning azimuth strictly along that axis
    const az =
      absTx >= 90 && absTy < 90
        ? tx > 0
          ? 0
          : Math.PI
        : absTy >= 90 && absTx < 90
          ? ty > 0
            ? Math.PI / 2
            : (Math.PI * 3) / 2
          : (Math.atan2(ty, tx) + twoPi) % twoPi;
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
  const alt = Math.max(0, Math.min(halfPi, altitudeAngle));
  if (alt >= halfPi - 1e-6) return { tiltX: 0, tiltY: 0 };
  const tanAlt = Math.tan(alt);
  const c = Math.cos(azimuthAngle);
  const s = Math.sin(azimuthAngle);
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
 * and `(altitudeAngle, azimuthAngle)` when a browser or OS driver supplies only one pair:
 * Windows Ink / WinPointer drivers often populate `(tiltX, tiltY)` while leaving `altitudeAngle === pi/2`,
 * whereas iPadOS WebKit Apple Pencil populates spherical `(altitudeAngle, azimuthAngle)` directly.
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
  /** Isotropic RMS span ratio sqrt(S_qq / S_pp) decoupled from angular finger jitter (used by pinch/transform). */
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

const safeMinSpan = (v: number | undefined): number => (v !== undefined && Number.isFinite(v) && v >= 0 ? v : 16);

/** Anchor-rebased multi-touch kinematics using O(N) 2D Procrustes + isotropic RMS span. */
export class MultiTouchGeometry {
  #minSpan: number;
  #anchors: Anchor[] = [];
  #scx = 0;
  #scy = 0;
  #sSpan = 0;
  #sSpp = 0;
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

  #computeStats(pts: readonly ContactPosition[]): void {
    const n = pts.length;
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < n; i++) {
      const p = pts[i] as ContactPosition;
      sx += p.x;
      sy += p.y;
    }
    const cx = n ? sx / n : 0;
    const cy = n ? sy / n : 0;
    let spp = 0;
    for (let i = 0; i < n; i++) {
      const p = pts[i] as ContactPosition;
      const dx = p.x - cx;
      const dy = p.y - cy;
      spp += dx * dx + dy * dy;
    }
    this.#scx = cx;
    this.#scy = cy;
    this.#sSpan = n >= 2 ? 2 * Math.sqrt(spp / n) : 0;
    this.#sSpp = spp;
  }

  #rebase(sorted: readonly ContactPosition[]): void {
    this.#bx = this.#lx;
    this.#by = this.#ly;
    this.#bs = this.#ls;
    this.#brms = this.#lrms;
    this.#br = this.#lr;
    this.#anchors = sorted.map((p) => ({ epoch: p.epoch, x: p.x, y: p.y, lx: p.x, ly: p.y }));
    this.#acx = this.#scx;
    this.#acy = this.#scy;
    this.#aSpan = this.#sSpan;
    this.#aSpp = this.#sSpp;
    this.#la = 0;
    this.#ua = 0;
  }

  update(contacts: readonly ContactPosition[]): GeometrySnapshot {
    const n = contacts.length;
    if (n === 0) return this.#snap(0, this.#acx, this.#acy, 0, 0, 0, 1, 1, 0);

    let isSorted = true;
    for (let i = 1; i < n; i++) {
      if ((contacts[i - 1] as ContactPosition).epoch > (contacts[i] as ContactPosition).epoch) {
        isSorted = false;
        break;
      }
    }
    const sorted = isSorted ? contacts : [...contacts].sort(byEpoch);

    let same = sorted.length === this.#anchors.length;
    for (let i = 0; same && i < n; i++) {
      if (sorted[i]?.epoch !== this.#anchors[i]?.epoch) same = false;
    }

    this.#computeStats(sorted);
    const cx = this.#scx;
    const cy = this.#scy;
    const span = this.#sSpan;
    const spp = this.#sSpp;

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
      this.#rebase(sorted);
      return this.#snap(n, cx, cy, survDx, survDy, span, 1, 1, 0);
    }

    const tx = this.#bx + (cx - this.#acx);
    const ty = this.#by + (cy - this.#acy);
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
    if (n >= 2 && (this.#aSpp <= 0 || this.#aSpp < minSpp) && spp > 0 && spp >= minSpp) {
      // Promote anchor once closely-landed or coinciding contacts spread apart instead of staying frozen forever
      this.#lx = tx;
      this.#ly = ty;
      this.#rebase(sorted);
      return this.#snap(n, cx, cy, dx, dy, span, 1, 1, 0);
    }

    if (n >= 2 && this.#aSpp >= minSpp && spp >= minSpp) {
      const rStep = this.#aSpan > 0 ? span / this.#aSpan : 1;
      if (rStep > 0) {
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
        const qx = pt.x - cx;
        const qy = pt.y - cy;
        dotSum += px * qx + py * qy;
        crossSum += px * qy - py * qx;
      }
      const norm = Math.hypot(dotSum, crossSum);
      if (norm > CROSS_EPS * this.#aSpp) {
        const nextScale = this.#bs * (norm / this.#aSpp);
        ds = this.#ls > 0 ? nextScale / this.#ls : 1;
        this.#ls = nextScale;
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
    return this.#snap(n, cx, cy, dx, dy, span, ds, drms, dr);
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
    this.#scx = 0;
    this.#scy = 0;
    this.#sSpan = 0;
    this.#sSpp = 0;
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
