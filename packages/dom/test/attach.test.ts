// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { pan, tap } from '@gestures/recognizers';
import { attach, pointerSensor, rafSchedulePlugin, scrubAnimation, releaseAnimation, regrabAnimation } from '../src/index.js';

function pe(type: string, x: number, y: number, t: number, id = 1): PointerEvent {
  const ev = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: id,
    pointerType: 'touch',
    isPrimary: true,
    clientX: x,
    clientY: y,
    buttons: type === 'pointerup' ? 0 : 1,
  });
  Object.defineProperty(ev, 'timeStamp', { value: t });
  return ev;
}

describe('attach(), GestureHandle, rAF scheduling, and WAAPI motion (Task 15)', () => {
  it('handles pre-aborted AbortSignal with zero DOM mutations and zero listeners', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    ac.abort();

    const handle = attach(el, {
      sensors: [pointerSensor()],
      gestures: [pan({ axis: 'x' })],
      signal: ac.signal,
    });

    expect(handle.isDisposed).toBe(true);
    expect(el.style.getPropertyValue('touch-action')).toBe('');
    el.remove();
  });

  it('supports handle.update() mid-drag without tearing down active drag, handle.trigger(), and clean dispose()', () => {
    const el = document.createElement('div');
    el.style.touchAction = 'auto';
    document.body.appendChild(el);

    const log: string[] = [];
    const handle = attach(el, {
      sensors: [pointerSensor()],
      gestures: [
        pan({ axis: 'x', slopPx: 5, catchUpDistancePx: 0, onStart: () => log.push('v1-start'), onMove: () => log.push('v1-move') }),
        tap({ onRecognize: () => log.push('tap') }),
      ],
    });
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');

    // Start dragging
    el.dispatchEvent(pe('pointerdown', 0, 0, 0));
    document.dispatchEvent(pe('pointermove', 20, 0, 16));
    expect(log).toEqual(['v1-start']);

    // React/Vue style in-place callback update MID-DRAG (must NOT cancel or drop drag!)
    handle.update({
      gestures: [
        pan({ axis: 'x', slopPx: 5, catchUpDistancePx: 0, onStart: () => log.push('v2-start'), onMove: () => log.push('v2-move') }),
        tap({ onRecognize: () => log.push('tap-v2') }),
      ],
    });
    document.dispatchEvent(pe('pointermove', 45, 0, 32));
    expect(log).toEqual(['v1-start', 'v2-move']);
    document.dispatchEvent(pe('pointerup', 45, 0, 48));

    // Programmatic semantic trigger
    handle.trigger({ kind: 'semantic', action: 'tap', timeStamp: 100, isTrusted: false });
    expect(log).toContain('tap-v2');

    // Dispose restores exact prior style
    handle.dispose();
    expect(handle.isDisposed).toBe(true);
    expect(el.style.getPropertyValue('touch-action')).toBe('auto');
    el.remove();
  });

  it('coalesces ONLY continuous onMove under schedule: raf while keeping onStart/onEnd/onSync synchronous', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    const origCaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    window.cancelAnimationFrame = () => {};

    const events: string[] = [];
    const handle = attach(el, {
      sensors: [pointerSensor()],
      plugins: [rafSchedulePlugin()],
      gestures: [
        pan({
          axis: 'x',
          slopPx: 5,
          catchUpDistancePx: 0,
          onSync: (_p, s) => events.push(`sync:${s}`),
          onStart: () => events.push('start'),
          onMove: (p) => events.push(`move:${Math.round(p.totalX)}`),
          onEnd: () => events.push('end'),
        }),
      ],
    });

    el.dispatchEvent(pe('pointerdown', 0, 0, 0));
    document.dispatchEvent(pe('pointermove', 15, 0, 16)); // began -> sync!
    expect(events).toEqual(['sync:began', 'start']);

    // 3 rapid high-Hz moves in same frame -> coalesced into ONE rAF onMove!
    document.dispatchEvent(pe('pointermove', 25, 0, 20));
    document.dispatchEvent(pe('pointermove', 35, 0, 24));
    document.dispatchEvent(pe('pointermove', 50, 0, 28));
    expect(events.filter((e) => e.startsWith('move:'))).toHaveLength(0);
    expect(rafQueue).toHaveLength(1);

    // Flush rAF -> delivers ONLY latest coalesced move!
    rafQueue[0]?.(32);
    expect(events.filter((e) => e.startsWith('move:'))).toEqual(['move:45']);

    // End fires synchronously
    document.dispatchEvent(pe('pointerup', 50, 0, 40));
    expect(events.at(-1)).toBe('end');

    handle.dispose();
    window.requestAnimationFrame = origRaf;
    window.cancelAnimationFrame = origCaf;
    el.remove();
  });

  it('scrubs, releases, and re-grabs WAAPI animations cleanly', () => {
    const fakeAnim = {
      currentTime: 0,
      playbackRate: 1,
      pause: vi.fn(),
      play: vi.fn(),
      effect: { getTiming: () => ({ duration: 400 }) },
    } as unknown as Animation;

    scrubAnimation(fakeAnim, 0.5);
    expect(fakeAnim.pause).toHaveBeenCalledTimes(1);
    expect(fakeAnim.currentTime).toBe(200);

    releaseAnimation(fakeAnim, -1);
    expect(fakeAnim.playbackRate).toBe(-1);
    expect(fakeAnim.play).toHaveBeenCalledTimes(1);

    const prog = regrabAnimation(fakeAnim);
    expect(prog).toBeCloseTo(0.5, 5);
    expect(fakeAnim.pause).toHaveBeenCalledTimes(2);
  });
});
