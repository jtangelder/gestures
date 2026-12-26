// @vitest-environment happy-dom
import { createElement, createRef, StrictMode, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  elementProjector as domElementProjector,
  exclusive as domExclusive,
  race as domRace,
  sequence as domSequence,
  simultaneous as domSimultaneous,
  viewportProjector as domViewportProjector,
  type GestureHandle,
} from '@gestures/dom';
import { withPhysics as physWithPhysics, type MotionController, type MotionTicker } from '@gestures/physics';
import { pan, tap } from '@gestures/recognizers';
import {
  elementProjector,
  exclusive,
  GestureSurface,
  race,
  sequence,
  simultaneous,
  useMotion,
  useSurface,
  viewportProjector,
  withPhysics,
} from '@gestures/react';
import { cleanupMountedTrees, makePointer, mountReact } from './react-test-helpers.js';

afterEach(() => {
  cleanupMountedTrees();
});

describe('@gestures/react — useSurface and <GestureSurface>', () => {
  it('attaches via callback ref, preserves live gesture across re-renders, and disposes on unmount', () => {
    const log: string[] = [];
    const latest: {
      trigger: GestureHandle['trigger'] | null;
      handleRef: { readonly current: GestureHandle | null } | null;
    } = { trigger: null, handleRef: null };

    function Box({ label }: { readonly label: string }) {
      const { ref, handleRef, trigger } = useSurface<HTMLDivElement>({
        gestures: [
          pan({
            axis: 'x',
            slopPx: 4,
            onStart: () => log.push(`start:${label}`),
            onChange: (e) => log.push(`change:${label}:${Math.round(e.totalX)}`),
            onEnd: () => log.push(`end:${label}`),
          }),
        ],
      });
      latest.trigger = trigger;
      latest.handleRef = handleRef;
      return createElement('div', { ref, 'data-testid': 'box' });
    }

    const tree = mountReact(createElement(Box, { label: 'v1' }));
    const el = tree.container.querySelector('[data-testid="box"]') as HTMLDivElement;
    expect(latest.handleRef?.current).not.toBeNull();
    expect(el.style.touchAction).toBe('pan-y');

    // Start dragging under v1
    el.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 10 }));
    el.dispatchEvent(makePointer('pointermove', { clientX: 20, clientY: 0, timeStamp: 20 }));
    expect(log).toContain('start:v1');

    // Re-render mid-drag with new label — must update callbacks in place without tearing down the live drag
    const handleBefore = latest.handleRef?.current;
    tree.rerender(createElement(Box, { label: 'v2' }));
    expect(latest.handleRef?.current).toBe(handleBefore);

    el.dispatchEvent(makePointer('pointermove', { clientX: 40, clientY: 0, timeStamp: 30 }));
    el.dispatchEvent(makePointer('pointerup', { clientX: 40, clientY: 0, timeStamp: 40 }));
    expect(log).toContain('change:v2:40');
    expect(log).toContain('end:v2');

    // Semantic trigger works on attached surface
    expect(latest.trigger?.({ action: 'nudge', deltaX: 12 })).toBe(true);
    expect(log).toContain('change:v2:12');

    // Unmount disposes handle and restores touch-action
    tree.unmount();
    expect(handleBefore?.isDisposed).toBe(true);
    expect(latest.handleRef?.current).toBeNull();
    expect(el.style.touchAction).toBe('');
  });

  it('survives React StrictMode double-mount cleanly', () => {
    const onTap = vi.fn();

    function TapBox() {
      const { ref } = useSurface<HTMLDivElement>({
        gestures: [tap({ onRecognize: onTap })],
      });
      return createElement('div', { ref, 'data-testid': 'strict-box' });
    }

    const tree = mountReact(createElement(StrictMode, null, createElement(TapBox)));
    const el = tree.container.querySelector('[data-testid="strict-box"]') as HTMLDivElement;

    el.dispatchEvent(makePointer('pointerdown', { clientX: 10, clientY: 10, timeStamp: 10 }));
    el.dispatchEvent(makePointer('pointerup', { clientX: 10, clientY: 10, timeStamp: 40 }));
    expect(onTap).toHaveBeenCalledTimes(1);

    tree.unmount();
  });

  it('supports external target ref and enabled toggle', () => {
    const onTap = vi.fn();

    function TargetBox({ enabled }: { readonly enabled: boolean }) {
      const targetRef = useRef<HTMLDivElement | null>(null);
      useSurface({
        target: targetRef,
        enabled,
        gestures: [tap({ onRecognize: onTap })],
      });
      return createElement('div', { ref: targetRef, 'data-testid': 'target-box' });
    }

    const tree = mountReact(createElement(TargetBox, { enabled: true }));
    const el = tree.container.querySelector('[data-testid="target-box"]') as HTMLDivElement;

    el.dispatchEvent(makePointer('pointerdown', { clientX: 10, clientY: 10, timeStamp: 10 }));
    el.dispatchEvent(makePointer('pointerup', { clientX: 10, clientY: 10, timeStamp: 40 }));
    expect(onTap).toHaveBeenCalledTimes(1);

    // Disable surface -> no longer responds
    tree.rerender(createElement(TargetBox, { enabled: false }));
    el.dispatchEvent(makePointer('pointerdown', { clientX: 10, clientY: 10, timeStamp: 100 }));
    el.dispatchEvent(makePointer('pointerup', { clientX: 10, clientY: 10, timeStamp: 130 }));
    expect(onTap).toHaveBeenCalledTimes(1);

    // Re-enable -> responds again
    tree.rerender(createElement(TargetBox, { enabled: true }));
    el.dispatchEvent(makePointer('pointerdown', { clientX: 10, clientY: 10, timeStamp: 200 }));
    el.dispatchEvent(makePointer('pointerup', { clientX: 10, clientY: 10, timeStamp: 230 }));
    expect(onTap).toHaveBeenCalledTimes(2);

    tree.unmount();
  });

  it('<GestureSurface> renders wrapper element, forwards ref & handleRef, and supports polymorphic as prop', () => {
    const onTap = vi.fn();
    const domRef = createRef<HTMLElement>();
    const handleRef = createRef<GestureHandle | null>();

    const tree = mountReact(
      createElement(
        GestureSurface,
        {
          as: 'section',
          ref: domRef,
          handleRef,
          className: 'surface-card',
          'data-testid': 'surface-comp',
          gestures: [tap({ onRecognize: onTap })],
        },
        createElement('span', null, 'Hello'),
      ),
    );

    const el = tree.container.querySelector('[data-testid="surface-comp"]') as HTMLElement;
    expect(el.tagName).toBe('SECTION');
    expect(el.className).toBe('surface-card');
    expect(el.textContent).toBe('Hello');
    expect(domRef.current).toBe(el);
    expect(handleRef.current).not.toBeNull();

    el.dispatchEvent(makePointer('pointerdown', { clientX: 5, clientY: 5, timeStamp: 10 }));
    el.dispatchEvent(makePointer('pointerup', { clientX: 5, clientY: 5, timeStamp: 30 }));
    expect(onTap).toHaveBeenCalledTimes(1);

    const handle = handleRef.current;
    tree.unmount();
    expect(handle?.isDisposed).toBe(true);
    expect(handleRef.current).toBeNull();
  });

  it('<GestureSurface> does not churn handleRef on re-renders (safe with state setter) and runs React 19 ref cleanup', () => {
    const handleHistory: Array<GestureHandle | null> = [];
    const onRefCleanup = vi.fn();
    let renderCount = 0;

    function Host({ tick }: { readonly tick: number }) {
      renderCount++;
      const [handle, setHandle] = useState<GestureHandle | null>(null);
      const stableRef = useCallback(() => onRefCleanup, []);
      return createElement(
        GestureSurface,
        {
          'data-testid': 'stable-surface',
          'data-tick': String(tick),
          'data-has-handle': String(handle !== null),
          gestures: [tap()],
          ref: stableRef,
          handleRef: (next) => {
            handleHistory.push(next);
            setHandle(next);
          },
        },
        null,
      );
    }

    const tree = mountReact(createElement(Host, { tick: 1 }));
    expect(renderCount).toBeLessThanOrEqual(3);
    expect(handleHistory).toHaveLength(1);
    expect(handleHistory[0]).not.toBeNull();

    // Parent re-renders must not null out handleRef or re-invoke it when handle is unchanged
    tree.rerender(createElement(Host, { tick: 2 }));
    tree.rerender(createElement(Host, { tick: 3 }));
    expect(handleHistory).toHaveLength(1);
    expect(onRefCleanup).not.toHaveBeenCalled();

    tree.unmount();
    expect(handleHistory).toHaveLength(2);
    expect(handleHistory[1]).toBeNull();
    expect(onRefCleanup).toHaveBeenCalledTimes(1);
  });

  it('syncs swapped or conditionally attached forwarded ref on <GestureSurface> and resets touchActionMode on clear', () => {
    const refA = createRef<HTMLDivElement>();
    const refB = createRef<HTMLDivElement>();
    const handleCbs: Array<GestureHandle | null> = [];
    const handleObjRef = createRef<GestureHandle>();

    function Host({
      targetRef,
      hRef,
      mode,
    }: {
      readonly targetRef?: typeof refA;
      readonly hRef?: typeof handleObjRef | ((h: GestureHandle | null) => void);
      readonly mode?: 'manual' | 'auto';
    }) {
      return createElement(GestureSurface, {
        ...(targetRef !== undefined ? { ref: targetRef } : {}),
        ...(hRef !== undefined ? { handleRef: hRef } : {}),
        gestures: [pan({ axis: 'x' })],
        ...(mode !== undefined ? { touchActionMode: mode } : {}),
      });
    }

    const tree = mountReact(createElement(Host, { targetRef: refA, hRef: handleObjRef, mode: 'manual' }));
    const node = refA.current;
    expect(node).toBeInstanceOf(HTMLDivElement);
    if (!node) throw new Error('expected mounted div');
    expect(node.style.getPropertyValue('touch-action')).toBe('');
    expect(handleObjRef.current).not.toBeNull();

    // Swap forwarded ref from refA -> refB, handleRef from RefObject -> callback, and clear touchActionMode ('manual' -> undefined)
    tree.rerender(createElement(Host, { targetRef: refB, hRef: (h) => handleCbs.push(h) }));
    expect(refA.current).toBeNull();
    expect(refB.current).toBe(node);
    expect(handleObjRef.current).toBeNull();
    expect(handleCbs).toHaveLength(1);
    expect(handleCbs[0]).not.toBeNull();
    expect(node.style.getPropertyValue('touch-action')).toBe('pan-y');

    // Swap handleRef from callback -> RefObject: old callback must be detached with null and new RefObject populated
    const handleObjRef2 = createRef<GestureHandle | null>();
    tree.rerender(createElement(Host, { targetRef: refB, hRef: handleObjRef2 }));
    expect(handleCbs).toHaveLength(2);
    expect(handleCbs[1]).toBeNull();
    expect(handleObjRef2.current).not.toBeNull();

    tree.unmount();
    expect(refB.current).toBeNull();
    expect(handleObjRef2.current).toBeNull();
  });

  it('preserves pluginOptions.surfacePolicy.touchActionMode across mount and re-render when top-level touchActionMode is omitted', () => {
    const ref = createRef<HTMLDivElement | null>();
    function Host({ tick }: { readonly tick: number }) {
      return createElement(GestureSurface, {
        ref,
        gestures: [pan({ axis: 'both' })],
        pluginOptions: { surfacePolicy: { touchActionMode: 'manual' } },
        'data-tick': tick,
      });
    }
    const tree = mountReact(createElement(Host, { tick: 1 }));
    expect(ref.current?.style.getPropertyValue('touch-action')).toBe('');
    tree.rerender(createElement(Host, { tick: 2 }));
    expect(ref.current?.style.getPropertyValue('touch-action')).toBe('');
    tree.unmount();
  });

  it('preserves polymorphic <GestureSurface as="canvas"> props, custom surfacePolicyPlugin({ touchActionMode }), and React 19 handleRef cleanup', async () => {
    const { surfacePolicyPlugin } = await import('@gestures/dom');

    // 1. Polymorphic <GestureSurface as="canvas" width={300} height={150}> + React 18 RefObject handleRef
    const canvasRef = createRef<HTMLCanvasElement>();
    const handleObjRef = createRef<GestureHandle>();
    const tree1 = mountReact(
      createElement(GestureSurface<'canvas'>, {
        as: 'canvas',
        ref: canvasRef,
        handleRef: handleObjRef,
        width: 300,
        height: 150,
        gestures: [pan()],
      }),
    );
    expect(canvasRef.current?.tagName).toBe('CANVAS');
    expect(canvasRef.current?.width).toBe(300);
    expect(handleObjRef.current).not.toBeNull();
    tree1.unmount();

    // 2. useSurface preserves custom plugins: [surfacePolicyPlugin({ touchActionMode: 'manual' })] across mount and re-render
    const divRef = createRef<HTMLDivElement>();
    function CustomPluginHost({ tick }: { readonly tick: number }) {
      const { ref } = useSurface<HTMLDivElement>({
        gestures: [pan({ axis: 'both' })],
        plugins: [surfacePolicyPlugin({ touchActionMode: 'manual' })],
      });
      return createElement('div', {
        ref: (el: HTMLDivElement | null) => {
          (divRef as { current: HTMLDivElement | null }).current = el;
          ref(el);
        },
        'data-tick': tick,
      });
    }
    const tree2 = mountReact(createElement(CustomPluginHost, { tick: 1 }));
    expect(divRef.current?.style.getPropertyValue('touch-action')).toBe('');
    tree2.rerender(createElement(CustomPluginHost, { tick: 2 }));
    expect(divRef.current?.style.getPropertyValue('touch-action')).toBe('');
    tree2.unmount();

    // 3. React 19 handleRef cleanup callback fires on `as` tag swap and unmount
    const cleanups: GestureHandle[] = [];
    const attached: GestureHandle[] = [];
    function SwapHost({ tag }: { readonly tag: 'div' | 'section' }) {
      return createElement(GestureSurface, {
        as: tag,
        gestures: [pan()],
        handleRef: (h: GestureHandle | null) => {
          if (!h) return;
          attached.push(h);
          return () => {
            cleanups.push(h);
          };
        },
      });
    }
    const tree4 = mountReact(createElement(SwapHost, { tag: 'div' }));
    expect(attached).toHaveLength(1);
    expect(cleanups).toHaveLength(0);
    tree4.rerender(createElement(SwapHost, { tag: 'section' }));
    expect(attached).toHaveLength(2);
    expect(cleanups).toEqual([attached[0]]);
    tree4.unmount();
    expect(cleanups).toEqual([attached[0], attached[1]]);
  });

  it('renders cleanly via react-dom/server renderToString (SSR) and mounts cleanly under <StrictMode>', async () => {
    const { StrictMode } = await import('react');
    const { renderToString } = await import('react-dom/server');

    const html = renderToString(
      createElement(GestureSurface, { gestures: [pan()], 'data-ssr': 'ok' }, 'SSR Content'),
    );
    expect(html).toContain('data-ssr="ok"');
    expect(html).toContain('SSR Content');

    const strictHandleRef = createRef<GestureHandle>();
    const tree = mountReact(
      createElement(
        StrictMode,
        null,
        createElement(GestureSurface<'svg'>, {
          as: 'svg',
          handleRef: strictHandleRef,
          gestures: [pan({ axis: 'x' })],
        }),
      ),
    );
    expect(strictHandleRef.current).not.toBeNull();
    expect(strictHandleRef.current?.isDisposed).toBe(false);
    tree.unmount();
    expect(strictHandleRef.current).toBeNull();
  });

  it('detaches cleanly on an aborted signal without re-attaching or looping with handleRef={setState}', async () => {
    const { act } = await import('react');
    const controller = new AbortController();
    let renders = 0;
    const seenHandles: Array<GestureHandle | null> = [];

    function Host({ tick }: { readonly tick: number }) {
      renders++;
      const [, setHandle] = useState<GestureHandle | null>(null);
      return createElement(GestureSurface, {
        'data-tick': String(tick),
        signal: controller.signal,
        handleRef: (h) => {
          seenHandles.push(h);
          setHandle(h);
        },
        gestures: [pan({ axis: 'x' })],
      });
    }

    const tree = mountReact(createElement(Host, { tick: 0 }));
    expect(seenHandles.at(-1)?.isDisposed).toBe(false);

    act(() => {
      controller.abort();
    });
    const rendersBefore = renders;
    tree.rerender(createElement(Host, { tick: 1 }));
    tree.rerender(createElement(Host, { tick: 2 }));
    // Must not trigger an infinite render loop or allocate new disposed handles
    expect(renders - rendersBefore).toBeLessThan(6);
    expect(seenHandles.at(-1)).toBeNull();
    tree.unmount();
  });

  it('gives HTML tag names precedence over overlapping SVG tag names in GestureSurface ref typing', () => {
    function AnchorHost() {
      const anchorRef = useRef<HTMLAnchorElement>(null);
      return createElement(GestureSurface<'a'>, {
        as: 'a',
        ref: anchorRef,
        href: '#top',
        gestures: [tap()],
      });
    }
    const tree = mountReact(createElement(AnchorHost));
    const anchor = tree.container.querySelector('a');
    expect(anchor?.tagName).toBe('A');
    expect(anchor?.getAttribute('href')).toBe('#top');
    tree.unmount();
  });

  it('re-attaches on signal swap, clears handleRef synchronously on external abort, and skips no-op inline option updates', async () => {
    const { act } = await import('react');
    const gestures = [tap()];
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const handleRef = createRef<GestureHandle>();
    const seen: Array<GestureHandle | null> = [];

    function Host({ signal, tick }: { readonly signal: AbortSignal; readonly tick: number }) {
      return createElement(GestureSurface, {
        'data-tick': String(tick),
        signal,
        gestures,
        handleRef: (h) => {
          handleRef.current = h;
          seen.push(h);
        },
      });
    }

    const tree = mountReact(createElement(Host, { signal: ac1.signal, tick: 0 }));
    const h1 = handleRef.current;
    expect(h1).not.toBeNull();
    expect(h1?.isDisposed).toBe(false);

    // Inline options object with identical 5 updatable fields must skip handle.update()
    const updateSpy = vi.spyOn(h1 as GestureHandle, 'update');
    tree.rerender(createElement(Host, { signal: ac1.signal, tick: 1 }));
    expect(updateSpy).not.toHaveBeenCalled();

    // Swapping signal must dispose the old handle and re-attach a new handle
    tree.rerender(createElement(Host, { signal: ac2.signal, tick: 2 }));
    const h2 = handleRef.current;
    expect(h1?.isDisposed).toBe(true);
    expect(h2).not.toBeNull();
    expect(h2).not.toBe(h1);
    expect(h2?.isDisposed).toBe(false);

    // Aborting the active signal externally must dispose and clear handleRef synchronously without waiting for a rerender
    act(() => {
      ac2.abort();
    });
    expect(h2?.isDisposed).toBe(true);
    expect(handleRef.current).toBeNull();
    expect(seen.at(-1)).toBeNull();
    tree.unmount();
  });

  it('detaches prev.ref rather than nextRef when the underlying DOM element changes', () => {
    let refADetached = 0;
    let refBSpuriousNull = 0;
    const refA = (el: HTMLDivElement | null) => {
      if (el === null) refADetached++;
    };
    const refB = (el: HTMLDivElement | null) => {
      if (el === null) refBSpuriousNull++;
    };

    const tree = mountReact(createElement(GestureSurface, { as: 'div', ref: refA, gestures: [pan()] }));
    tree.rerender(createElement(GestureSurface, { as: 'section', ref: refB, gestures: [pan()] }));
    expect(refADetached).toBe(1);
    expect(refBSpuriousNull).toBe(0);
    tree.unmount();
  });

  it('supports options objects on useSurface() with enabled toggling and contextual onFrame typing', () => {
    const log: string[] = [];
    let frames = 0;
    function EnabledToggle({ enabled }: { readonly enabled: boolean }) {
      const { ref } = useSurface<HTMLDivElement>({
        gestures: tap(() => log.push('opts:toggle')),
        enabled,
        onFrame: (frame) => {
          if (frame.kind === 'direct') frames++;
        },
      });
      return createElement('div', { ref, 'data-testid': 'toggle' });
    }
    const t3 = mountReact(createElement(EnabledToggle, { enabled: true }));
    const el3 = t3.container.querySelector('[data-testid="toggle"]') as HTMLDivElement;
    el3.dispatchEvent(makePointer('pointerdown', { clientX: 5, clientY: 5, timeStamp: 100 }));
    el3.dispatchEvent(makePointer('pointerup', { clientX: 5, clientY: 5, timeStamp: 120 }));
    expect(frames).toBeGreaterThanOrEqual(2);
    expect(log).toEqual(['opts:toggle']);

    log.length = 0;
    t3.rerender(createElement(EnabledToggle, { enabled: false }));
    el3.dispatchEvent(makePointer('pointerdown', { clientX: 5, clientY: 5, timeStamp: 140 }));
    el3.dispatchEvent(makePointer('pointerup', { clientX: 5, clientY: 5, timeStamp: 160 }));
    expect(log).toEqual([]);
    t3.unmount();

    // Options object with onFrame still works cleanly
    let optFrames = 0;
    log.length = 0;
    function OptsWithFrame() {
      const { ref } = useSurface<HTMLDivElement>({
        gestures: tap(() => log.push('opts:tap')),
        onFrame: (frame) => {
          if (frame.kind === 'direct') optFrames++;
        },
      });
      return createElement('div', { ref, 'data-testid': 'opts' });
    }
    const t4 = mountReact(createElement(OptsWithFrame));
    const el4 = t4.container.querySelector('[data-testid="opts"]') as HTMLDivElement;
    el4.dispatchEvent(makePointer('pointerdown', { clientX: 5, clientY: 5, timeStamp: 180 }));
    el4.dispatchEvent(makePointer('pointerup', { clientX: 5, clientY: 5, timeStamp: 200 }));
    expect(optFrames).toBeGreaterThanOrEqual(2);
    expect(log).toEqual(['opts:tap']);
    t4.unmount();
  });

  const createTestTicker = () => {
    let time = 0;
    let nextId = 1;
    const queue = new Map<number, FrameRequestCallback>();
    const ticker: MotionTicker = {
      now: () => time,
      requestFrame: (cb) => {
        const id = nextId++;
        queue.set(id, cb);
        return id;
      },
      cancelFrame: (id) => {
        queue.delete(id);
      },
    };
    return {
      ticker,
      pendingCount: () => queue.size,
      step: (dt: number) => {
        time += dt;
        const entries = [...queue.entries()];
        queue.clear();
        for (const [, cb] of entries) cb(time);
      },
    };
  };

  it('useMotion() keeps a stable ref, syncs/clears options live, survives StrictMode, stops synchronously on unmount, and composes with withPhysics/bindTransform', async () => {
    const t = createTestTicker();
    const updates: string[] = [];
    let captured: MotionController | null = null;
    const ac = new AbortController();

    function Mover({
      label,
      bounded,
      signal,
    }: {
      readonly label: string;
      readonly bounded: boolean;
      readonly signal?: AbortSignal;
    }) {
      const boxRef = useRef<HTMLDivElement | null>(null);
      const motion = useMotion({
        ticker: t.ticker,
        initial: { x: 0 },
        ...(bounded ? { bounds: { x: [-20, 20] } } : {}),
        ...(signal ? { signal } : {}),
        rubberBand: false,
        onUpdate: (s) => {
          updates.push(`${label}:${Math.round(s.x)}`);
          if (boxRef.current) boxRef.current.style.transform = `translate3d(${s.x.toFixed(1)}px, ${s.y.toFixed(1)}px, 0)`;
        },
      });
      captured = motion;
      const { ref } = useSurface<HTMLDivElement>({
        gestures: withPhysics(pan({ axis: 'x', slopPx: 0 }), motion),
        target: boxRef,
      });
      return createElement('div', { ref: (node: HTMLDivElement | null) => { boxRef.current = node; ref(node); }, 'data-testid': 'mover' });
    }

    const tree = mountReact(createElement(StrictMode, null, createElement(Mover, { label: 'v1', bounded: true, signal: ac.signal })));
    const firstMotion = captured as unknown as MotionController;
    const el = tree.container.querySelector('[data-testid="mover"]') as HTMLDivElement;

    // Still alive after StrictMode simulated unmount/remount
    firstMotion.grab();
    firstMotion.move({ deltaX: 50 });
    expect(firstMotion.state.x).toBe(20);
    expect(el.style.transform).toContain('translate3d(20.0px, 0.0px, 0)');

    // Re-render updates callback and clears removed bounds + signal without resetting pose
    tree.rerender(createElement(StrictMode, null, createElement(Mover, { label: 'v2', bounded: false })));
    expect(captured).toBe(firstMotion);
    expect(firstMotion.state.x).toBe(20);
    // Removed signal must no longer dispose the controller
    ac.abort();
    firstMotion.move({ deltaX: 50 });
    expect(firstMotion.state.x).toBe(70);
    expect(updates.at(-1)).toBe('v2:70');

    // Start an animation, then unmount: stops ticker synchronously and detaches callbacks + signal without bricking controller
    firstMotion.animateTo({ x: 200 });
    expect(t.pendingCount()).toBe(1);
    const updatesBeforeUnmount = updates.length;
    tree.unmount();
    expect(t.pendingCount()).toBe(0);
    await Promise.resolve();
    firstMotion.move({ deltaX: 100 });
    expect(updates.length).toBe(updatesBeforeUnmount);
  });

  it('keeps useMotion alive across simulated Activity hide/reveal and avoids attaching signal listeners during render', () => {
    const t = createTestTicker();
    const ac = new AbortController();
    const addSpy = vi.spyOn(ac.signal, 'addEventListener');
    const seen: number[] = [];
    let captured: MotionController | null = null;

    function ActivityBox({ label }: { readonly label: string }) {
      const m = useMotion({
        ticker: t.ticker,
        initial: { x: 10 },
        signal: ac.signal,
        onUpdate: (s) => seen.push(Math.round(s.x)),
      });
      captured = m;
      return createElement('div', { 'data-label': label });
    }

    const tree = mountReact(createElement(ActivityBox, { label: 'a' }));
    // signal listener must be attached in commit effect, not during render
    expect(addSpy).toHaveBeenCalledTimes(1);
    const m = captured as unknown as MotionController;
    m.grab();
    m.move({ deltaX: 25 });
    expect(seen.at(-1)).toBe(35);

    // Remounting simulates Activity reveal: callbacks and signal re-sync without losing pose
    tree.unmount();
    expect(t.pendingCount()).toBe(0);
    const remount = mountReact(createElement(ActivityBox, { label: 'b' }));
    const m2 = captured as unknown as MotionController;
    m2.move({ deltaX: 15 });
    expect(m2.state.x).toBe(25);
    remount.unmount();
    addSpy.mockRestore();
  });

  it('syncs GestureSurface handleRef synchronously before useLayoutEffect and accepts projector factories', () => {
    let handleInLayout: GestureHandle | null = null;
    const hRef = createRef<GestureHandle | null>();
    function Demo() {
      useLayoutEffect(() => {
        handleInLayout = hRef.current;
      }, []);
      return createElement(GestureSurface, {
        handleRef: hRef,
        gestures: pan(),
        projector: elementProjector,
      });
    }
    const tree = mountReact(createElement(Demo));
    expect(handleInLayout).not.toBeNull();
    expect(hRef.current).toBe(handleInLayout);
    tree.unmount();
    expect(hRef.current).toBeNull();
  });

  it('re-exports DAG combinators, projectors, and withPhysics identically from @gestures/dom and @gestures/physics', () => {
    expect(simultaneous).toBe(domSimultaneous);
    expect(exclusive).toBe(domExclusive);
    expect(sequence).toBe(domSequence);
    expect(race).toBe(domRace);
    expect(elementProjector).toBe(domElementProjector);
    expect(viewportProjector).toBe(domViewportProjector);
    expect(withPhysics).toBe(physWithPhysics);
  });

  it('swaps callback forwardedRef with React 19 cleanup while keeping inline handleRef stabilized', () => {
    const events: string[] = [];
    const handleEvents: string[] = [];
    const refA = (node: HTMLDivElement | null) => {
      events.push(node ? 'A:mount' : 'A:null');
      return () => {
        events.push('A:cleanup');
      };
    };
    const refB = (node: HTMLDivElement | null) => {
      events.push(node ? 'B:mount' : 'B:null');
      return () => {
        events.push('B:cleanup');
      };
    };
    const firstHandleCleanup = () => handleEvents.push('H1:cleanup');

    function Host({ useB, tick }: { readonly useB: boolean; readonly tick: number }) {
      return createElement(GestureSurface, {
        'data-tick': String(tick),
        ref: useB ? refB : refA,
        handleRef:
          tick === 1
            ? (h) => {
                handleEvents.push(h ? 'H1:mount' : 'H1:null');
                return firstHandleCleanup;
              }
            : (h) => {
                handleEvents.push(h ? 'H2:mount' : 'H2:null');
              },
        gestures: tap(),
      });
    }

    const tree = mountReact(createElement(Host, { useB: false, tick: 1 }));
    expect(events).toEqual(['A:mount']);
    expect(handleEvents).toEqual(['H1:mount']);

    tree.rerender(createElement(Host, { useB: true, tick: 2 }));
    expect(events).toEqual(['A:mount', 'A:cleanup', 'B:mount']);
    expect(handleEvents).toEqual(['H1:mount']);

    tree.unmount();
    expect(events).toEqual(['A:mount', 'A:cleanup', 'B:mount', 'B:cleanup']);
    // Unmount cleans up the exact originally attached handleRef callback (H1), never the unattached H2
    expect(handleEvents).toEqual(['H1:mount', 'H1:cleanup']);
  });

  it('supports typed handleRef on <GestureSurface as="canvas"> and StrictMode useLayoutEffect sync with useMotion', () => {
    let canvasHandle: GestureHandle<HTMLCanvasElement> | null = null;
    const motionRef: { current: MotionController | null } = { current: null };
    const ac = new AbortController();

    function CanvasHost() {
      const m = useMotion({ initial: { x: 5 }, signal: ac.signal });
      motionRef.current = m;
      const hRef = useRef<GestureHandle<HTMLCanvasElement> | null>(null);
      useLayoutEffect(() => {
        canvasHandle = hRef.current;
      }, []);
      return createElement(GestureSurface<'canvas'>, {
        as: 'canvas',
        handleRef: hRef,
        gestures: withPhysics(pan(), m),
      });
    }

    const tree = mountReact(createElement(StrictMode, null, createElement(CanvasHost)));
    expect(canvasHandle).not.toBeNull();
    expect((canvasHandle as unknown as GestureHandle<HTMLCanvasElement>).element.tagName).toBe('CANVAS');
    expect(motionRef.current?.state.x).toBe(5);
    tree.unmount();
    ac.abort();
  });

  it('detaches cleanly in useSurface when AbortSignal aborts synchronously during attach', () => {
    const ac = new AbortController();
    const hRefHolder: { current: React.RefObject<GestureHandle<HTMLDivElement> | null> | null } = { current: null };
    function AbortingSurface() {
      const { ref, handleRef } = useSurface<HTMLDivElement>({
        gestures: tap(),
        signal: ac.signal,
        plugins: [
          () => {
            ac.abort();
          },
        ],
      });
      hRefHolder.current = handleRef;
      return createElement('div', { ref });
    }
    const tree = mountReact(createElement(AbortingSurface));
    expect(hRefHolder.current?.current).toBeNull();
    tree.unmount();
  });
});
