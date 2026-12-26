// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { computeContentRect, contentRectProjector, planarHomographyProjector } from '../../src/projectors.js';

describe('Coordinate projector and CSS transform browser quirks', () => {
  it('unprojects CSS perspective(600px) rotateY(45deg) scaleZ(0) via 3x3 planar homography without NaN', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const d = 600;
    const theta = Math.PI / 4;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    const tx = 100;
    const ty = 50;

    // Column-major 4x4 matrix for T(tx, ty) * perspective(600px) * rotateY(45deg) * scaleZ(0):
    // column 2 is all zeros (det(M_4x4) === 0, so naive DOMMatrix.inverse() returns NaN),
    // while m14 = sin/d introduces true perspective foreshortening (w !== 1).
    const perspectiveMat = [
      cos + tx * (sin / d), ty * (sin / d), -sin, sin / d,
      0, 1, 0, 0,
      0, 0, 0, 0,
      tx, ty, 0, 1,
    ];
    const proj = planarHomographyProjector(el, {
      getMatrix: () => perspectiveMat,
      getZoom: () => 1,
    });

    // Forward-project known local point (120, 80) into perspective screen space and verify exact inverse
    const localU = 120;
    const localV = 80;
    const w = 1 + (localU * sin) / d;
    expect(w).not.toBeCloseTo(1, 2);
    const screenX = tx + (localU * cos) / w;
    const screenY = ty + localV / w;

    const mapped = proj.projectPoint(screenX, screenY, false);
    expect(mapped).not.toBeNull();
    expect(mapped?.x).toBeCloseTo(localU, 9);
    expect(mapped?.y).toBeCloseTo(localV, 9);

    // Truly singular 2D matrix (collapsed width) returns null cleanly rather than NaN/Infinity
    const singularMat = [
      0, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ];
    const singularProj = planarHomographyProjector(el, {
      getMatrix: () => singularMat,
      getZoom: () => 1,
    });
    expect(singularProj.projectPoint(10, 10, false)).toBeNull();
    el.remove();
  });

  it('divides zoom-scaled coordinates by currentCSSZoom so visual center maps to half of unscaled element width', () => {
    const el = document.createElement('div');
    el.getBoundingClientRect = () => ({ left: 200, top: 100, width: 400, height: 200, right: 600, bottom: 300, x: 200, y: 100, toJSON: () => ({}) }) as DOMRect;
    Object.defineProperty(el, 'currentCSSZoom', { value: 2, configurable: true });
    document.body.appendChild(el);

    const proj = planarHomographyProjector(el, {
      getMatrix: () => [
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        100, 50, 0, 1, // unscaled origin (200 / 2, 100 / 2)
      ],
    });
    // Visual center in viewport coords is (400, 200) -> divided by zoom 2 -> (200, 100) -> local (100, 50)
    const center = proj.projectPoint(400, 200, false);
    expect(center?.x).toBeCloseTo(100, 6);
    expect(center?.y).toBeCloseTo(50, 6);
    el.remove();
  });

  it('rejects letterbox gutter starts and clamps active drags inside object-fit: contain streaming video surfaces', () => {
    const video = document.createElement('div');
    video.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 400, right: 400, bottom: 400, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    document.body.appendChild(video);

    const rect = computeContentRect(400, 400, 1600, 800, 'contain');
    expect(rect.y).toBe(100);
    expect(rect.height).toBe(200);

    const proj = contentRectProjector(video, {
      fit: 'contain',
      intrinsicWidth: 1600,
      intrinsicHeight: 800,
    });

    // Press inside top black bar (y = 20 < 100) -> rejected when clamp=false
    expect(proj.projectPoint(200, 20, false)).toBeNull();
    // Active drag exiting into top black bar (clamp=true) -> clamped cleanly to y = 0
    const clamped = proj.projectPoint(200, 20, true);
    expect(clamped?.x).toBeCloseTo(800, 6);
    expect(clamped?.y).toBeCloseTo(0, 6);

    // Verify cover and fill modes + intrinsic videoWidth/videoHeight detection
    const cover = computeContentRect(400, 400, 1600, 800, 'cover');
    expect(cover.width).toBe(800);
    expect(cover.x).toBe(-200);
    const fill = computeContentRect(400, 400, 1600, 800, 'fill');
    expect(fill.scaleX).toBeCloseTo(0.25, 6);
    expect(fill.scaleY).toBeCloseTo(0.5, 6);

    const mediaEl = document.createElement('video');
    mediaEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 320, height: 180, right: 320, bottom: 180, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    Object.defineProperty(mediaEl, 'videoWidth', { value: 1920, configurable: true });
    Object.defineProperty(mediaEl, 'videoHeight', { value: 1080, configurable: true });
    const mediaProj = contentRectProjector(mediaEl, { fit: 'contain' });
    const mid = mediaProj.projectPoint(160, 90, false);
    expect(mid?.x).toBeCloseTo(960, 4);
    expect(mid?.y).toBeCloseTo(540, 4);

    video.remove();
  });

  it('falls back to multiplying ancestor computed CSS zoom when currentCSSZoom is unavailable (Safari < 26.4)', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    // Without currentCSSZoom, getBoundingClientRect is unscaled while clientX/Y are zoom-scaled
    child.getBoundingClientRect = () => ({ left: 50, top: 25, width: 200, height: 100, right: 250, bottom: 125, x: 50, y: 25, toJSON: () => ({}) }) as DOMRect;
    const origGetCS = window.getComputedStyle.bind(window);
    try {
      window.getComputedStyle = ((node: Element) => {
        const base = origGetCS(node);
        if (node === parent) {
          return new Proxy(base, {
            get(target, prop) {
              if (prop === 'zoom') return '200%';
              const v = Reflect.get(target, prop);
              return typeof v === 'function' ? v.bind(target) : v;
            },
          });
        }
        return base;
      }) as typeof window.getComputedStyle;
      const proj = planarHomographyProjector(child);
      // Viewport (300, 150) / zoom 2 = (150, 75), minus unscaled rect origin (50, 25) = local (100, 50)
      const pt = proj.projectPoint(300, 150, false);
      expect(pt?.x).toBeCloseTo(100, 4);
      expect(pt?.y).toBeCloseTo(50, 4);
    } finally {
      window.getComputedStyle = origGetCS;
      parent.remove();
    }
  });
});
