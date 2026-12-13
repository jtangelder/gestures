// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { pointerSensor } from '@gestures/dom';
import { pan } from '@gestures/recognizers';

const solidState = {
  effects: [] as (() => void)[],
  cleanups: [] as (() => void)[],
};

vi.mock('solid-js', () => ({
  createEffect: (fn: () => void) => {
    solidState.effects.push(fn);
    fn();
  },
  onCleanup: (fn: () => void) => {
    solidState.cleanups.push(fn);
  },
}));

import { createGestures, gestureDirective } from '../src/index.js';

describe('@gestures/solid adapter (Task 20)', () => {
  it('attaches reactively, updates in place without teardown, and cleans up via onCleanup', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    solidState.effects = [];
    solidState.cleanups = [];

    let axis: 'x' | 'y' = 'x';
    const getH = createGestures(
      () => el,
      () => ({ sensors: [pointerSensor()], gestures: [pan({ axis })] }),
    );
    const first = getH();
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');
    expect(first?.isDisposed).toBe(false);

    // Re-run reactive effect with new axis -> updates SAME handle in place!
    axis = 'y';
    solidState.effects[0]?.();
    expect(getH()).toBe(first);
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-x');

    for (const c of solidState.cleanups) c();
    expect(first?.isDisposed).toBe(true);
    expect(el.style.getPropertyValue('touch-action')).toBe('');

    solidState.effects = [];
    solidState.cleanups = [];
    gestureDirective(el, () => ({ sensors: [pointerSensor()], gestures: [pan({ axis: 'x' })] }));
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');
    for (const c of solidState.cleanups) c();
    expect(el.style.getPropertyValue('touch-action')).toBe('');

    el.remove();
  });
});
