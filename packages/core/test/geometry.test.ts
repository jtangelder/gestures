import { describe, expect, it } from 'vitest';
import { asContactEpoch, type DirectContact } from '../src/index.js';
import { MultiTouchGeometry, normalizeStylusContact, shortestAngleDelta } from '../src/geometry.js';

function makeContact(epoch: number, x: number, y: number, t = 0): DirectContact {
  return {
    epoch: asContactEpoch(epoch),
    pointerId: epoch,
    deviceKind: 'touch',
    isPrimary: epoch === 1,
    x,
    y,
    width: 10,
    height: 10,
    pressure: 0.5,
    hasPressure: false,
    altitudeAngle: Math.PI / 2,
    azimuthAngle: 0,
    tiltX: 0,
    tiltY: 0,
    twist: 0,
    tangentialPressure: 0,
    button: 0,
    buttons: 1,
    isEraser: false,
    timeStamp: t,
    isTrusted: true,
  };
}

describe('MultiTouchGeometry', () => {
  it('wraps shortest angle deltas cleanly across ±pi in both directions', () => {
    expect(shortestAngleDelta(Math.PI * 1.9)).toBeCloseTo(-Math.PI * 0.1, 10);
    expect(shortestAngleDelta(-Math.PI * 1.9)).toBeCloseTo(Math.PI * 0.1, 10);
    expect(shortestAngleDelta(-Math.PI)).toBeCloseTo(Math.PI, 10);
  });

  it('produces zero centroid, scale, or rotation jump when adding or removing fingers', () => {
    const geom = new MultiTouchGeometry();
    geom.update([makeContact(1, 100, 100, 0)]);
    const moved1 = geom.update([makeContact(1, 140, 120, 16)]);
    expect(moved1.totalX).toBeCloseTo(40, 10);
    expect(moved1.totalY).toBeCloseTo(20, 10);

    // Add 2nd finger far away (300, 300): zero jump on add frame
    const added2 = geom.update([makeContact(1, 140, 120, 32), makeContact(2, 300, 300, 32)]);
    expect(added2.deltaX).toBeCloseTo(0, 10);
    expect(added2.deltaY).toBeCloseTo(0, 10);
    expect(added2.totalX).toBeCloseTo(40, 10);
    expect(added2.totalY).toBeCloseTo(20, 10);
    expect(added2.scale).toBeCloseTo(1, 10);

    // Zoom 2x around midpoint (220, 210)
    const zoomed = geom.update([makeContact(1, 60, 30, 48), makeContact(2, 380, 390, 48)]);
    expect(zoomed.scale).toBeCloseTo(2, 6);

    // Lift finger 2: zero jump in translation, scale, or rotation
    const lifted2 = geom.update([makeContact(1, 60, 30, 64)]);
    expect(lifted2.deltaX).toBeCloseTo(0, 10);
    expect(lifted2.deltaY).toBeCloseTo(0, 10);
    expect(lifted2.scale).toBeCloseTo(2, 6);
    expect(lifted2.deltaScale).toBeCloseTo(1, 10);
  });

  it('unwraps continuous rotation across ±180 deg branch cut in CW and CCW directions', () => {
    const geom = new MultiTouchGeometry();
    const r = 100;
    const steps = 72; // 5 deg per step -> full 360 deg + extra
    for (let i = 0; i <= steps + 10; i++) {
      const a = (i * 5 * Math.PI) / 180;
      const snap = geom.update([
        makeContact(1, Math.cos(a) * r, Math.sin(a) * r, i * 16),
        makeContact(2, -Math.cos(a) * r, -Math.sin(a) * r, i * 16),
      ]);
      expect(snap.rotationRad).toBeCloseTo(a, 5);
    }

    geom.reset();
    for (let i = 0; i <= steps + 10; i++) {
      const a = -(i * 5 * Math.PI) / 180;
      const snap = geom.update([
        makeContact(1, Math.cos(a) * r, Math.sin(a) * r, i * 16),
        makeContact(2, -Math.cos(a) * r, -Math.sin(a) * r, i * 16),
      ]);
      expect(snap.rotationRad).toBeCloseTo(a, 5);
    }
  });

  it('guards overlapping / coincident fingers (span === 0) without NaN or Infinity', () => {
    const geom = new MultiTouchGeometry();
    geom.update([makeContact(1, 50, 50, 0), makeContact(2, 150, 50, 0)]);
    const collapsed = geom.update([makeContact(1, 100, 50, 16), makeContact(2, 100, 50, 16)]);
    expect(Number.isFinite(collapsed.scale)).toBe(true);
    expect(Number.isFinite(collapsed.deltaScale)).toBe(true);
    expect(Number.isFinite(collapsed.rotationRad)).toBe(true);
    expect(collapsed.deltaScale).toBe(1);
    expect(collapsed.deltaRotationRad).toBe(0);
  });

  it('rotating equilateral triangle (N=3) or square (N=4) yields scale === 1.000 (immune to MAD error)', () => {
    for (const n of [3, 4]) {
      const geom = new MultiTouchGeometry();
      const radius = 100;
      const build = (angle: number, t: number): DirectContact[] =>
        Array.from({ length: n }, (_, i) => {
          const theta = angle + (i * 2 * Math.PI) / n;
          return makeContact(i + 1, 200 + Math.cos(theta) * radius, 200 + Math.sin(theta) * radius, t);
        });
      geom.update(build(0, 0));
      const rot = geom.update(build(Math.PI / 4, 16)); // 45 deg maximizes Android MAD +41.42% error
      expect(rot.rmsScale).toBeCloseTo(1.0, 10);
      expect(rot.scale).toBeCloseTo(1.0, 10);
      expect(rot.rotationRad).toBeCloseTo(Math.PI / 4, 6);
    }
  });

  it('maintains zero cumulative IEEE-754 drift over 1,000 fixed-topology frames', () => {
    const geom = new MultiTouchGeometry();
    geom.update([makeContact(1, 0, 0, 0), makeContact(2, 100, 0, 0)]);
    let snap = geom.update([makeContact(1, 0, 0, 1), makeContact(2, 100, 0, 1)]);
    for (let i = 1; i <= 1000; i++) {
      const offset = (i % 2 === 0 ? 0 : 0.3);
      snap = geom.update([makeContact(1, offset, 0, i * 8), makeContact(2, 100 + offset, 0, i * 8)]);
    }
    expect(snap.totalX).toBeCloseTo(0, 12);
    expect(snap.scale).toBeCloseTo(1, 12);
    expect(snap.rotationRad).toBeCloseTo(0, 12);
  });

  it('promotes anchor once contacts spread past minSpanPx instead of freezing scale/rotation forever', () => {
    const geom = new MultiTouchGeometry({ minSpanPx: 16 });
    geom.update([makeContact(1, 100, 100, 0), makeContact(2, 110, 100, 0)]); // span = 10 < 16
    const promoted = geom.update([makeContact(1, 80, 100, 16), makeContact(2, 130, 100, 16)]); // span = 50
    expect(promoted.scale).toBeCloseTo(1, 6);
    const scaled = geom.update([makeContact(1, 105, 0, 32), makeContact(2, 105, 200, 32)]); // 4x + 90 deg
    expect(scaled.scale).toBeCloseTo(4, 5);
    expect(scaled.rmsScale).toBeCloseTo(4, 5);
    expect(scaled.rotationRad).toBeCloseTo(Math.PI / 2, 5);
  });

  it('updates minSpanPx dynamically and tracks continuous translation across spread', () => {
    const geom = new MultiTouchGeometry({ minSpanPx: 60 });
    geom.update([makeContact(1, 100, 100, 0), makeContact(2, 130, 100, 0)]);
    const held = geom.update([makeContact(1, 105, 100, 16), makeContact(2, 145, 100, 16)]);
    expect(held.scale).toBe(1);
    geom.setMinSpanPx(20);
    const active = geom.update([makeContact(1, 105, 100, 32), makeContact(2, 185, 100, 32)]);
    expect(active.scale).toBeCloseTo(80 / 30, 5);
    const zoomed = geom.update([makeContact(1, 65, 100, 48), makeContact(2, 225, 100, 48)]);
    expect(zoomed.scale).toBeCloseTo(160 / 30, 5);
  });

  it('computes rmsScale independently of Procrustes norm under 3-finger reflection', () => {
    const geom = new MultiTouchGeometry();
    const r0 = 50;
    const r1 = 100;
    const tri = (r: number, mirror: boolean, t: number): DirectContact[] =>
      [0, 1, 2].map((i) => {
        const a = (i * 2 * Math.PI) / 3;
        const x = Math.cos(a) * r;
        const y = Math.sin(a) * r * (mirror ? -1 : 1);
        return makeContact(i + 1, 200 + x, 200 + y, t);
      });
    geom.update(tri(r0, false, 0));
    const reflected = geom.update(tri(r1, true, 16));
    expect(reflected.rmsScale).toBeCloseTo(2, 5);
    expect(reflected.deltaRmsScale).toBeCloseTo(2, 5);
  });

  it('preserves surviving-finger motion when another finger joins on the same frame', () => {
    const geom = new MultiTouchGeometry();
    geom.update([makeContact(1, 100, 100, 0)]);
    geom.update([makeContact(1, 120, 100, 16)]);
    const joined = geom.update([makeContact(1, 140, 100, 32), makeContact(2, 300, 300, 32)]);
    expect(joined.deltaX).toBeCloseTo(20, 6);
    expect(joined.totalX).toBeCloseTo(40, 6);
  });

  it('roundtrips W3C PE L3 tiltToSpherical and sphericalToTilt cleanly across quadrants and poles', async () => {
    const { tiltToSpherical, sphericalToTilt } = await import('../src/geometry.js');
    for (const [tx, ty] of [
      [0, 0],
      [30, 45],
      [-30, -45],
      [45, -20],
      [-15, 60],
      [90, 0],
      [0, -90],
    ] as const) {
      const sph = tiltToSpherical(tx, ty);
      expect(Number.isFinite(sph.altitudeAngle)).toBe(true);
      expect(Number.isFinite(sph.azimuthAngle)).toBe(true);
      expect(sph.altitudeAngle).toBeGreaterThanOrEqual(0);
      expect(sph.altitudeAngle).toBeLessThanOrEqual(Math.PI / 2 + 1e-9);
      const back = sphericalToTilt(sph.altitudeAngle, sph.azimuthAngle);
      expect(Math.abs(back.tiltX - tx)).toBeLessThanOrEqual(1);
      expect(Math.abs(back.tiltY - ty)).toBeLessThanOrEqual(1);
      expect(Object.is(back.tiltX, -0)).toBe(false);
      expect(Object.is(back.tiltY, -0)).toBe(false);
    }
    const flat = sphericalToTilt(0, Math.PI / 4);
    expect(flat).toEqual({ tiltX: 90, tiltY: 90 });
    const perp = tiltToSpherical(0, 0);
    expect(perp.altitudeAngle).toBeCloseTo(Math.PI / 2, 6);
    expect(perp.azimuthAngle).toBe(0);

    // Flat stylus with exactly one axis at ±90° must align azimuth strictly along that axis
    expect(tiltToSpherical(90, 45)).toEqual({ altitudeAngle: 0, azimuthAngle: 0 });
    expect(tiltToSpherical(-90, 45).azimuthAngle).toBeCloseTo(Math.PI, 6);
    expect(tiltToSpherical(30, 90).azimuthAngle).toBeCloseTo(Math.PI / 2, 6);
    expect(tiltToSpherical(30, -90).azimuthAngle).toBeCloseTo((Math.PI * 3) / 2, 6);
  });

  it('holds rigid scale steady under N>=3 anti-correlated reflection/shear with tiny floating-point asymmetry', () => {
    const geom = new MultiTouchGeometry();
    geom.update([
      { epoch: asContactEpoch(1), x: -100, y: -100 },
      { epoch: asContactEpoch(2), x: 100, y: -100 },
      { epoch: asContactEpoch(3), x: -100, y: 100 },
      { epoch: asContactEpoch(4), x: 100, y: 100 },
    ]);
    const reflected = geom.update([
      { epoch: asContactEpoch(1), x: 100, y: -100 },
      { epoch: asContactEpoch(2), x: -100, y: -100 },
      { epoch: asContactEpoch(3), x: 100, y: 100 },
      { epoch: asContactEpoch(4), x: -100 + 1e-6, y: 100 },
    ]);
    expect(reflected.scale).toBeCloseTo(1, 6);
    expect(reflected.deltaScale).toBeCloseTo(1, 6);
    const restored = geom.update([
      { epoch: asContactEpoch(1), x: -100, y: -100 },
      { epoch: asContactEpoch(2), x: 100, y: -100 },
      { epoch: asContactEpoch(3), x: -100, y: 100 },
      { epoch: asContactEpoch(4), x: 100, y: 100 },
    ]);
    expect(restored.deltaScale).toBeCloseTo(1, 6);
  });

  it('promotes coinciding initial contacts when minSpanPx is 0 once contacts spread apart', () => {
    const geom = new MultiTouchGeometry({ minSpanPx: 0 });
    geom.update([
      { epoch: asContactEpoch(1), x: 100, y: 100 },
      { epoch: asContactEpoch(2), x: 100, y: 100 },
    ]);
    geom.update([
      { epoch: asContactEpoch(1), x: 50, y: 100 },
      { epoch: asContactEpoch(2), x: 150, y: 100 },
    ]);
    const rotated = geom.update([
      { epoch: asContactEpoch(1), x: 100, y: 0 },
      { epoch: asContactEpoch(2), x: 100, y: 200 },
    ]);
    expect(rotated.scale).toBeCloseTo(2, 5);
    expect(rotated.rmsScale).toBeCloseTo(2, 5);
    expect(Math.abs(rotated.rotationRad)).toBeCloseTo(Math.PI / 2, 5);
  });

  it('ignores non-finite minSpanPx (Infinity) instead of freezing scale and rotation', () => {
    const geom = new MultiTouchGeometry({ minSpanPx: Infinity });
    geom.update([
      { epoch: asContactEpoch(1), x: 0, y: 0 },
      { epoch: asContactEpoch(2), x: 100, y: 0 },
    ]);
    const scaled = geom.update([
      { epoch: asContactEpoch(1), x: 0, y: 0 },
      { epoch: asContactEpoch(2), x: 200, y: 0 },
    ]);
    expect(scaled.scale).toBeCloseTo(2, 5);
  });

  it('normalizes stylus tilt and spherical angles bidirectionally via normalizeStylusContact', () => {
    const baseContact: DirectContact = {
      epoch: asContactEpoch(1),
      pointerId: 1,
      deviceKind: 'pen',
      isPrimary: true,
      isEraser: false,
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      pressure: 0.5,
      hasPressure: true,
      altitudeAngle: Math.PI / 2,
      azimuthAngle: 0,
      tiltX: 0,
      tiltY: 0,
      twist: 0,
      tangentialPressure: 0,
      button: 0,
      buttons: 1,
      timeStamp: 0,
      isTrusted: true,
    };
    const fromTilt = normalizeStylusContact({ ...baseContact, tiltX: 30, tiltY: 0, pressure: 0.5 });
    expect(fromTilt.altitudeAngle).toBeCloseTo((60 * Math.PI) / 180, 5);
    expect(fromTilt.azimuthAngle).toBeCloseTo(0, 5);

    const fromSpherical = normalizeStylusContact({
      ...baseContact,
      altitudeAngle: Math.PI / 4,
      azimuthAngle: Math.PI / 2,
      pressure: 0.75,
    });
    expect(fromSpherical.tiltX).toBeCloseTo(0, 4);
    expect(fromSpherical.tiltY).toBeCloseTo(45, 4);

    const neutral = normalizeStylusContact(baseContact);
    expect(neutral).toBe(baseContact);
    expect(neutral.altitudeAngle).toBeCloseTo(Math.PI / 2, 5);
    expect(neutral.azimuthAngle).toBe(0);
    expect(neutral.tiltX).toBe(0);
    expect(neutral.tiltY).toBe(0);
  });
});

