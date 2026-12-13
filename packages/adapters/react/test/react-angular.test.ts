// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { pointerSensor } from '@gestures/dom';
import { pan, tap } from '@gestures/recognizers';

type EffectFn = () => (() => void) | undefined;

const reactState = {
  effects: [] as EffectFn[],
  cleanups: [] as (() => void)[],
  refs: [] as { current: unknown }[],
  refIdx: 0,
};

vi.mock('react', () => ({
  useRef: <T>(init: T) => {
    const i = reactState.refIdx++;
    if (!reactState.refs[i]) reactState.refs[i] = { current: init };
    return reactState.refs[i];
  },
  useEffect: (fn: EffectFn) => {
    reactState.effects.push(fn);
  },
  useCallback: <T>(fn: T) => fn,
}));

const angularState = {
  renderCbs: [] as (() => void)[],
  destroyCbs: [] as (() => void)[],
};

vi.mock('@angular/core', () => ({
  DestroyRef: Symbol('DestroyRef'),
  inject: () => ({
    onDestroy: (cb: () => void) => angularState.destroyCbs.push(cb),
  }),
  afterNextRender: (cb: () => void) => {
    angularState.renderCbs.push(cb);
  },
}));

import { useGestureRef, useGestures } from '../src/index.js';
import { injectGestures } from '../../angular/src/index.js';

describe('React & Angular adapters (Tasks 19–20: StrictMode, SSR, Zoneless)', () => {
  it('T53: React useGestures survives StrictMode double-mount and updates in place without teardown', () => {
    const el = document.createElement('div');
    el.style.touchAction = 'auto';
    document.body.appendChild(el);
    const elRef = { current: el };

    // Render 1
    reactState.refIdx = 0;
    reactState.effects = [];
    const hRef = useGestures(elRef, { sensors: [pointerSensor()], gestures: [pan({ axis: 'x' })] });
    const cleanups1 = reactState.effects.map((e) => e()).filter((c): c is () => void => typeof c === 'function');
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');

    // React StrictMode simulated unmount -> clean restore!
    for (const c of cleanups1) c();
    expect(el.style.getPropertyValue('touch-action')).toBe('auto');

    // React StrictMode simulated re-mount -> re-attaches cleanly!
    const cleanups2 = reactState.effects.map((e) => e()).filter((c): c is () => void => typeof c === 'function');
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');
    const activeHandle = hRef.current;
    expect(activeHandle?.isDisposed).toBe(false);

    // Render 2 with updated gestures -> updates same handle in-place!
    reactState.refIdx = 0;
    reactState.effects = [];
    useGestures(elRef, { sensors: [pointerSensor()], gestures: [pan({ axis: 'both' })] });
    reactState.effects[0]?.(); // update effect runs
    expect(hRef.current).toBe(activeHandle);
    expect(el.style.getPropertyValue('touch-action')).toBe('none');

    // Final unmount
    for (const c of cleanups2) c();
    expect(el.style.getPropertyValue('touch-action')).toBe('auto');

    // Callback ref variant
    reactState.refIdx = 10;
    reactState.effects = [];
    const cbRef = useGestureRef({ sensors: [pointerSensor()], gestures: [tap()] });
    cbRef(el);
    cbRef(null);
    el.remove();
  });

  it('Angular injectGestures defers DOM attach to afterNextRender (SSR-safe) and cleans up on DestroyRef', () => {
    angularState.renderCbs = [];
    angularState.destroyCbs = [];
    const el = document.createElement('div');
    document.body.appendChild(el);

    const binding = injectGestures({ nativeElement: el }, { sensors: [pointerSensor()], gestures: [pan({ axis: 'x' })] });
    // Before afterNextRender (SSR phase): ZERO DOM mutations!
    expect(binding.getHandle()).toBeNull();
    expect(el.style.getPropertyValue('touch-action')).toBe('');

    // Queued update before render applies cleanly on mount
    binding.update({ gestures: [pan({ axis: 'both' })] });
    for (const cb of angularState.renderCbs) cb();
    expect(binding.getHandle()?.isDisposed).toBe(false);
    expect(el.style.getPropertyValue('touch-action')).toBe('none');

    // DestroyRef tears down and restores styles
    for (const cb of angularState.destroyCbs) cb();
    expect(binding.getHandle()).toBeNull();
    expect(el.style.getPropertyValue('touch-action')).toBe('');
    el.remove();
  });
});
