import { describe, expect, it } from 'vitest';
import { applyFocalTransform, rubberBand, rubberBandInverse } from '../../src/index.js';

describe('Physics camera clamping and overscroll math quirks', () => {
  it('round-trips rubberBandInverse(rubberBand(x)) to avoid jumps on mid-overscroll re-grab', () => {
    const dim = 320;
    for (const overscroll of [0, 12, 48, 120, 300]) {
      const clamped = rubberBand(overscroll, dim);
      const inverted = rubberBandInverse(clamped, dim);
      expect(inverted).toBeCloseTo(overscroll, 8);
    }
  });

  it('prevents focal-point camera translation drift when pinching past maxScale or minScale', () => {
    // 1. Pinching past maxScale = 3.0 around focal point (300, 200)
    const startMax = { x: 100, y: 50, scale: 2.5, rotationRad: 0 };
    const atMax = applyFocalTransform(
      startMax,
      { deltaScale: 4 / 2.5, focalX: 300, focalY: 200 },
      { minScale: 0.5, maxScale: 3 },
    );
    const pastMax = applyFocalTransform(
      atMax,
      { deltaScale: 2, focalX: 300, focalY: 200 },
      { minScale: 0.5, maxScale: 3 },
    );
    expect(atMax.scale).toBe(3);
    expect(pastMax.scale).toBe(3);
    expect(pastMax.x).toBeCloseTo(atMax.x, 10);
    expect(pastMax.y).toBeCloseTo(atMax.y, 10);

    // 2. Pinching past minScale = 0.5 around focal point (300, 200)
    const startMin = { x: 100, y: 50, scale: 0.6, rotationRad: 0 };
    const atMin = applyFocalTransform(
      startMin,
      { deltaScale: 0.25 / 0.6, focalX: 300, focalY: 200 },
      { minScale: 0.5, maxScale: 3 },
    );
    const pastMin = applyFocalTransform(
      atMin,
      { deltaScale: 0.5, focalX: 300, focalY: 200 },
      { minScale: 0.5, maxScale: 3 },
    );
    expect(atMin.scale).toBe(0.5);
    expect(pastMin.scale).toBe(0.5);
    expect(pastMin.x).toBeCloseTo(atMin.x, 10);
    expect(pastMin.y).toBeCloseTo(atMin.y, 10);
  });
});
