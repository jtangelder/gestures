// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { computeContentRect, contentRectProjector } from '../../src/projectors.js';

describe('Coordinate projector and CSS transform browser quirks', () => {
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
});
