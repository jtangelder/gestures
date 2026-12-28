// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { SemanticActionFrame } from '@gestures/core';
import { pan, pinch, rotate, tap } from '@gestures/recognizers';
import { a11ySensor, attach, elementProjector, pointerSensor, viewportProjector, webkitGestureSensor } from '../src/index.js';

describe('Projectors', () => {
  it('elementProjector caches rect with zero move reflows', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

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

    el.remove();
  });

  it('refreshes elementProjector on initial press of an idle session after off-event element motion with zero move reflows', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    let left = 0;
    const rectSpy = vi.spyOn(el, 'getBoundingClientRect').mockImplementation(() => ({
      left,
      top: 0,
      width: 200,
      height: 100,
      right: left + 200,
      bottom: 100,
      x: left,
      y: 0,
      toJSON: () => ({}),
    }));

    const taps: number[] = [];
    const handle = attach(el, {
      projector: elementProjector(el),
      gestures: [tap({ onRecognize: (p) => taps.push(p.x) }), pan()],
    });

    // Element moves via rAF spring or ancestor drawer slide (no scroll/resize/transitionend)
    left = 199;
    rectSpy.mockClear();
    const down = new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 239, clientY: 20, buttons: 1 });
    el.dispatchEvent(down);
    expect(rectSpy).toHaveBeenCalledTimes(1);

    // Moves during the active stroke incur zero extra layout reads
    const move = new PointerEvent('pointermove', { bubbles: true, pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 240, clientY: 20, buttons: 1 });
    document.dispatchEvent(move);
    expect(rectSpy).toHaveBeenCalledTimes(1);

    const up = new PointerEvent('pointerup', { bubbles: true, pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 240, clientY: 20, buttons: 0 });
    document.dispatchEvent(up);
    expect(taps).toEqual([41]);

    handle.dispose();
    rectSpy.mockRestore();
    el.remove();

    // Safari webkitGestureSensor must also refresh cached elementProjector on idle gesturestart
    const origGestureEvent = (window as unknown as Record<string, unknown>)['GestureEvent'];
    (window as unknown as Record<string, unknown>)['GestureEvent'] = class MockGestureEvent extends Event {};
    const el2 = document.createElement('div');
    document.body.appendChild(el2);
    let left2 = 0;
    const rectSpy2 = vi.spyOn(el2, 'getBoundingClientRect').mockImplementation(() => ({
      left: left2,
      top: 0,
      width: 200,
      height: 200,
      right: left2 + 200,
      bottom: 200,
      x: left2,
      y: 0,
      toJSON: () => ({}),
    }));
    const pinchXs: number[] = [];
    const h2 = attach(el2, {
      sensors: [webkitGestureSensor()],
      projector: elementProjector,
      onFrame: (f) => {
        if (f.kind === 'indirect') pinchXs.push(f.x);
      },
      gestures: pinch(),
    });
    try {
      left2 = 100;
      const gs = new Event('gesturestart', { bubbles: true, cancelable: true });
      Object.assign(gs, { scale: 1, rotation: 0, clientX: 150, clientY: 50 });
      el2.dispatchEvent(gs);
      expect(pinchXs).toEqual([50]);
    } finally {
      h2.dispose();
      rectSpy2.mockRestore();
      el2.remove();
      if (origGestureEvent === undefined) delete (window as unknown as Record<string, unknown>)['GestureEvent'];
      else (window as unknown as Record<string, unknown>)['GestureEvent'] = origGestureEvent;
    }
  });
});

describe('A11ySensor', () => {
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

    // Real pointer tap followed by browser click (detail=1) -> fires ONCE (pointer), not twice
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

    // Screen-reader / keyboard synthetic click (detail=0) -> fires semantic tap
    const atClick = new MouseEvent('click', { bubbles: true, detail: 0 });
    Object.defineProperty(atClick, 'timeStamp', { value: 200 });
    el.dispatchEvent(atClick);
    expect(log).toEqual(['tap:mouse', 'tap:semantic']);

    // Keyboard ArrowRight, Shift+ArrowDown, '+', ']' drive pan, pinch, rotate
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

    // Horizontal-only pan must not preventDefault vertical ArrowDown (preserves native page scroll)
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
});
