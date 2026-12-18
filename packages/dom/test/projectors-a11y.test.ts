// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { SemanticActionFrame } from '@gestures/core';
import { projectLogicalAxes } from '@gestures/core/geometry';
import { pan, pinch, rotate, tap } from '@gestures/recognizers';
import { a11ySensor, attach, pointerSensor } from '../src/index.js';
import { elementProjector, planarHomographyProjector, viewportProjector } from '../src/projectors.js';

describe('Projectors (Task 16: T48, T49, T50)', () => {
  it('T48: PlanarHomographyProjector inverts 3D perspective + affine transforms accurately with zero move reflows', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    // 2x scale + (100, 50) translation + slight perspective m14 = 0.001
    // Column-major 4x4: x' = 2u + 100, y' = 2v + 50, w' = 0.001u + 1
    const mat = [
      2, 0, 0, 0.001,
      0, 2, 0, 0,
      0, 0, 1, 0,
      100, 50, 0, 1,
    ];
    const getMatrix = vi.fn(() => mat);
    const proj = planarHomographyProjector(el, { getMatrix, getZoom: () => 1 });
    expect(getMatrix).toHaveBeenCalledTimes(1);

    // Forward map local (40, 25): x' = 180, y' = 100, w' = 1.04 -> screen (180/1.04, 100/1.04)
    const sx = 180 / 1.04;
    const sy = 100 / 1.04;
    const inv = proj.projectPoint(sx, sy);
    expect(inv).not.toBeNull();
    expect(inv?.x).toBeCloseTo(40, 6);
    expect(inv?.y).toBeCloseTo(25, 6);

    // Endpoint-subtraction delta under perspective: zero hot-path matrix reads even after invalidate()
    proj.invalidate();
    const sx2 = 220 / 1.06;
    const sy2 = 120 / 1.06;
    const d = proj.projectDelta(sx, sy, sx2, sy2);
    expect(d.dx).toBeCloseTo(20, 5);
    expect(d.dy).toBeCloseTo(10, 5);
    expect(getMatrix).toHaveBeenCalledTimes(1);

    // Cold-boundary sync() refreshes matrix when dirty
    proj.sync?.();
    expect(getMatrix).toHaveBeenCalledTimes(2);

    el.remove();
  });

  it('T49: PlanarHomographyProjector returns null cleanly for singular rotateY(90deg), horizon, and behind-camera points', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    // Edge-on rotateY(90deg): m11 = 0, m12 = 0, m14 = 0 -> singular 3x3 det === 0!
    const singularMat = [
      0, 0, -1, 0,
      0, 1, 0, 0,
      1, 0, 0, 0,
      0, 0, 0, 1,
    ];
    const singularProj = planarHomographyProjector(el, { getMatrix: () => singularMat, getZoom: () => 1 });
    expect(singularProj.projectPoint(50, 50)).toBeNull();
    expect(singularProj.projectDelta(0, 0, 50, 50)).toEqual({ dx: 0, dy: 0 });

    // Perspective plane where point lies behind camera (w_fwd <= 0)
    const behindMat = [
      1, 0, 0, 0.01,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ];
    const perspProj = planarHomographyProjector(el, { getMatrix: () => behindMat, getZoom: () => 1 });
    // At sx = 100 (horizon: s = 1 - 0.01*100 = 0) -> null
    expect(perspProj.projectPoint(100, 0)).toBeNull();
    // Past horizon sx = 200 (behind camera: w_fwd < 0) -> null
    expect(perspProj.projectPoint(200, 0)).toBeNull();

    el.remove();
  });

  it('T50: PlanarHomographyProjector respects currentCSSZoom, elementProjector caches rect with zero move reflows, and projectLogicalAxes preserves right-handed coords', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    Object.defineProperty(el, 'currentCSSZoom', { value: 2, configurable: true });

    const proj = planarHomographyProjector(el, {
      getMatrix: () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    });
    expect(proj.projectPoint(200, 100)).toEqual({ x: 100, y: 50 });

    const vp = viewportProjector();
    expect(vp.projectDelta(10, 20, 35, 50)).toEqual({ dx: 25, dy: 30 });

    // elementProjector caches getBoundingClientRect at construction & cold sync(), never on projectPoint/projectDelta
    let rectLeft = 40;
    const rectSpy = vi.spyOn(el, 'getBoundingClientRect').mockImplementation(() => ({
      left: rectLeft,
      top: 20,
      width: 200,
      height: 100,
      right: rectLeft + 200,
      bottom: 120,
      x: rectLeft,
      y: 20,
      toJSON: () => ({}),
    }));
    const elProj = elementProjector(el);
    expect(rectSpy).toHaveBeenCalledTimes(1);
    expect(elProj.projectPoint(100, 50)).toEqual({ x: 60, y: 30 });
    expect(elProj.projectDelta(10, 20, 35, 50)).toEqual({ dx: 25, dy: 30 });

    rectLeft = 10;
    elProj.invalidate();
    // Still zero hot-path layout read until sync()
    expect(elProj.projectPoint(100, 50)).toEqual({ x: 60, y: 30 });
    expect(rectSpy).toHaveBeenCalledTimes(1);
    elProj.sync?.();
    expect(rectSpy).toHaveBeenCalledTimes(2);
    expect(elProj.projectPoint(100, 50)).toEqual({ x: 90, y: 30 });

    // RTL logical projection maps positive physical X to negative inlineHandle
    expect(projectLogicalAxes(10, 5, 'horizontal-tb', 'rtl').inlineHandle).toBe(-10);

    el.remove();
  });
});

describe('A11ySensor (Task 17)', () => {
  it('deduplicates real pointer clicks vs AT synthetic clicks, drives pan/pinch/rotate/tap via keyboard, and preserves orthogonal scroll keys', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const log: string[] = [];
    const handle = attach(el, {
      sensors: [pointerSensor(), a11ySensor({ stepPx: 20, zoomFactor: 1.5, rotateStepDeg: 30 })],
      gestures: [
        tap({ onRecognize: (p) => log.push(`tap:${p.deviceKind}`) }),
        pan({ axis: 'both', onChange: (p) => log.push(`pan:${p.deltaX},${p.deltaY}`) }),
        pinch({ onChange: (p) => log.push(`pinch:${p.deltaScale.toFixed(1)}`) }),
        rotate({ onChange: (p) => log.push(`rot:${Math.round(p.rotationDeg)}`) }),
      ],
    });

    // Real pointer tap followed by browser click (detail=1) -> fires ONCE (pointer), NOT twice!
    const down = new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 10, clientY: 10, buttons: 1 });
    Object.defineProperty(down, 'timeStamp', { value: 100 });
    el.dispatchEvent(down);
    const up = new PointerEvent('pointerup', { bubbles: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 10, clientY: 10, buttons: 0 });
    Object.defineProperty(up, 'timeStamp', { value: 120 });
    document.dispatchEvent(up);
    const mouseClick = new MouseEvent('click', { bubbles: true, detail: 1 });
    Object.defineProperty(mouseClick, 'timeStamp', { value: 125 });
    el.dispatchEvent(mouseClick);
    expect(log).toEqual(['tap:mouse']);

    // Screen-reader / keyboard synthetic click (detail=0) -> fires semantic tap!
    const atClick = new MouseEvent('click', { bubbles: true, detail: 0 });
    Object.defineProperty(atClick, 'timeStamp', { value: 200 });
    el.dispatchEvent(atClick);
    expect(log).toEqual(['tap:mouse', 'tap:semantic']);

    // Keyboard ArrowRight, Shift+ArrowDown, '+', ']' drive pan, pinch, rotate!
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: ']', bubbles: true, cancelable: true }));

    expect(log).toEqual([
      'tap:mouse',
      'tap:semantic',
      'pan:20,0',
      'pan:0,80',
      'pinch:1.5',
      'rot:30',
    ]);

    // Horizontal-only pan MUST NOT preventDefault vertical ArrowDown (preserves native page scroll!)
    handle.update({ gestures: [pan({ axis: 'x' })] });
    const downKey = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
    const rightKey = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
    el.dispatchEvent(downKey);
    el.dispatchEvent(rightKey);
    expect(downKey.defaultPrevented).toBe(false);
    expect(rightKey.defaultPrevented).toBe(true);

    // Verify Escape emits cancel semantic action cleanly
    const seen: SemanticActionFrame[] = [];
    const ac = new AbortController();
    a11ySensor().connect(el, (f) => {
      if (f.kind === 'semantic') seen.push(f);
    }, ac.signal);
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(seen.at(-1)?.action).toBe('cancel');

    ac.abort();
    handle.dispose();
    el.remove();
  });

  it('accepts exact rendered border coordinates in contentRectProjector despite IEEE-754 rounding', async () => {
    const { computeContentRect, contentRectProjector } = await import('../src/projectors/content-rect.js');
    const el = document.createElement('div');
    el.getBoundingClientRect = () =>
      ({ left: 20, top: 30, width: 40, height: 40, right: 60, bottom: 70, x: 20, y: 30, toJSON: () => ({}) }) as DOMRect;
    const proj = contentRectProjector(el, { fit: 'contain', intrinsicWidth: 1062, intrinsicHeight: 40 });
    const rect = computeContentRect(40, 40, 1062, 40, 'contain');
    const bottomEdgeY = 30 + rect.y + rect.height;
    const hit = proj.projectPoint(20 + rect.x, bottomEdgeY, false);
    expect(hit).not.toBeNull();
    expect(hit?.x).toBeCloseTo(0, 5);
    expect(hit?.y).toBeCloseTo(40, 5);
  });
});
