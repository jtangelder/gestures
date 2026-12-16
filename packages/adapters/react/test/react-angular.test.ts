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

const { angularState, NG_ZONE_TOKEN, DESTROY_REF_TOKEN } = vi.hoisted(() => ({
  angularState: {
    renderCbs: [] as (() => void)[],
    renderDestroyed: 0,
    destroyCbs: [] as (() => void)[],
    ranOutsideAngular: 0,
  },
  NG_ZONE_TOKEN: Symbol('NgZone'),
  DESTROY_REF_TOKEN: Symbol('DestroyRef'),
}));

vi.mock('@angular/core', () => ({
  DestroyRef: DESTROY_REF_TOKEN,
  NgZone: NG_ZONE_TOKEN,
  inject: (token: unknown) => {
    if (token === NG_ZONE_TOKEN) {
      return {
        runOutsideAngular: <T>(fn: () => T): T => {
          angularState.ranOutsideAngular++;
          return fn();
        },
      };
    }
    return {
      onDestroy: (cb: () => void) => angularState.destroyCbs.push(cb),
    };
  },
  afterNextRender: (cb: () => void) => {
    angularState.renderCbs.push(cb);
    return {
      destroy: () => {
        angularState.renderDestroyed++;
      },
    };
  },
}));

import { useGestureRef, useGestures } from '../src/index.js';
import { injectGestures } from '../../angular/src/index.js';

describe('React & Angular adapters (Tasks 19–20: StrictMode, SSR, Zoneless)', () => {
  it('T53: React useGestures survives StrictMode double-mount, handles conditional refs, updates projector in place, and useGestureRef is idempotent with cleanup', () => {
    const el = document.createElement('div');
    el.style.touchAction = 'auto';
    document.body.appendChild(el);
    const elRef: { current: HTMLDivElement | null } = { current: null };

    // Render 1 with conditional null ref -> no DOM attach yet
    reactState.refs = [];
    reactState.refIdx = 0;
    reactState.effects = [];
    const hRef = useGestures(elRef, { sensors: [pointerSensor()], gestures: [pan({ axis: 'x' })] });
    const cleanups1 = reactState.effects.map((e) => e()).filter((c): c is () => void => typeof c === 'function');
    expect(hRef.current).toBeNull();
    expect(el.style.getPropertyValue('touch-action')).toBe('auto');

    // Render 2: conditional element mounts onto the SAME ref object -> MUST attach!
    elRef.current = el;
    reactState.refIdx = 0;
    reactState.effects = [];
    useGestures(elRef, { sensors: [pointerSensor()], gestures: [pan({ axis: 'x' })] });
    reactState.effects[0]?.();
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');
    expect(hRef.current?.isDisposed).toBe(false);

    // React StrictMode simulated unmount -> clean restore!
    for (const c of cleanups1) c();
    expect(el.style.getPropertyValue('touch-action')).toBe('auto');
    expect(hRef.current).toBeNull();

    // React StrictMode simulated re-mount -> re-attaches cleanly!
    const cleanups2 = reactState.effects.map((e) => e()).filter((c): c is () => void => typeof c === 'function');
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');
    const activeHandle = hRef.current;
    expect(activeHandle?.isDisposed).toBe(false);

    // Render 3 with updated gestures & projector -> updates SAME handle in-place (no teardown!)
    const proj = { id: 'p', invalidate() {}, projectPoint: (x: number, y: number) => ({ x, y }), projectDelta: (dx: number, dy: number) => ({ dx, dy }) };
    reactState.refIdx = 0;
    reactState.effects = [];
    useGestures(elRef, { sensors: [pointerSensor()], gestures: [pan({ axis: 'both' })], projector: proj });
    reactState.effects[0]?.();
    expect(hRef.current).toBe(activeHandle);
    expect(el.style.getPropertyValue('touch-action')).toBe('none');

    // Final unmount
    for (const c of cleanups2) c();
    expect(el.style.getPropertyValue('touch-action')).toBe('auto');

    // Callback ref variant: idempotent on repeated same-element invocation + React 19 cleanup function
    reactState.refs = [];
    reactState.refIdx = 0;
    reactState.effects = [];
    const cbRef = useGestureRef({ sensors: [pointerSensor()], gestures: [tap()] });
    const cleanupA = cbRef(el);
    expect(typeof cleanupA).toBe('function');
    const handleAfterFirst = reactState.refs[0]?.current;
    const cleanupB = cbRef(el);
    expect(reactState.refs[0]?.current).toBe(handleAfterFirst);
    if (typeof cleanupB === 'function') cleanupB();
    expect((handleAfterFirst as { isDisposed?: boolean } | null)?.isDisposed).toBe(true);

    // useGestureRef re-attaches when AbortSignal changes (W120)
    reactState.refs = [];
    reactState.refIdx = 0;
    reactState.effects = [];
    const sig1 = new AbortController();
    const sig2 = new AbortController();
    const cbRefSig = useGestureRef({ sensors: [pointerSensor()], gestures: [pan({ axis: 'x' })], signal: sig1.signal });
    cbRefSig(el);
    reactState.effects[0]?.();
    const hSig1 = reactState.refs[0]?.current as { isDisposed?: boolean } | null;
    reactState.refIdx = 0;
    reactState.effects = [];
    useGestureRef({ sensors: [pointerSensor()], gestures: [pan({ axis: 'both' })], signal: sig2.signal });
    reactState.effects[0]?.();
    expect(hSig1?.isDisposed).toBe(true);
    sig1.abort();
    expect(el.style.getPropertyValue('touch-action')).toBe('none');
    sig2.abort();
    expect(el.style.getPropertyValue('touch-action')).toBe('auto');
    el.remove();
  });

  it('Angular injectGestures runs attach outside NgZone, merges consecutive pendingPatches, destroys AfterRenderRef on early dispose, and cleans up on DestroyRef', () => {
    angularState.renderCbs = [];
    angularState.renderDestroyed = 0;
    angularState.destroyCbs = [];
    angularState.ranOutsideAngular = 0;
    const el = document.createElement('div');
    document.body.appendChild(el);

    const binding = injectGestures({ nativeElement: el }, { sensors: [pointerSensor()], gestures: [pan({ axis: 'x' })] });
    // Before afterNextRender (SSR phase): ZERO DOM mutations!
    expect(binding.getHandle()).toBeNull();
    expect(el.style.getPropertyValue('touch-action')).toBe('');

    // Two consecutive queued updates before render MUST MERGE (neither clobbers the other!)
    binding.update({ gestures: [pan({ axis: 'both' })] });
    binding.update({ touchActionMode: 'manual' });
    for (const cb of angularState.renderCbs) cb();
    expect(angularState.ranOutsideAngular).toBeGreaterThan(0);
    expect(binding.getHandle()?.isDisposed).toBe(false);
    expect(binding.getHandle()?.session.policy.claimPanY).toBe(true);
    expect(el.style.getPropertyValue('touch-action')).toBe('');

    // DestroyRef tears down and restores styles
    for (const cb of angularState.destroyCbs) cb();
    expect(binding.getHandle()).toBeNull();

    // Early dispose before afterNextRender MUST destroy the AfterRenderRef!
    angularState.renderCbs = [];
    angularState.renderDestroyed = 0;
    const early = injectGestures({ nativeElement: el }, { sensors: [pointerSensor()], gestures: [tap()] });
    early.dispose();
    expect(angularState.renderDestroyed).toBe(1);
    el.remove();
  });
});
