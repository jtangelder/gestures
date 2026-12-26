// @vitest-environment happy-dom
import { createElement, createRef, StrictMode, useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GestureHandle } from '@gestures/dom';
import { pan, tap } from '@gestures/recognizers';
import { GestureSurface, useSurface } from '@gestures/react';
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
      return createElement(
        GestureSurface,
        {
          'data-testid': 'stable-surface',
          'data-tick': String(tick),
          'data-has-handle': String(handle !== null),
          gestures: [tap()],
          ref: () => onRefCleanup,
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

  it('preserves polymorphic <GestureSurface as="canvas"> props, custom surfacePolicyPlugin({ touchActionMode }), and dynamic pluginOptions.surfacePolicy updates in useGesture', async () => {
    const { surfacePolicyPlugin } = await import('@gestures/dom');
    const { useGesture } = await import('@gestures/react');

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

    // 3. useGesture propagates dynamic pluginOptions.surfacePolicy.touchActionMode changes
    const gRef = createRef<HTMLDivElement>();
    function DynamicPolicyHost({ mode }: { readonly mode: 'manual' | 'pan-y' }) {
      const bind = useGesture(
        { onDrag: () => {} },
        { pluginOptions: { surfacePolicy: { touchActionMode: mode } } },
      );
      const props = bind();
      return createElement('div', {
        ...props,
        ref: (el: HTMLDivElement | null) => {
          (gRef as { current: HTMLDivElement | null }).current = el;
          props.ref(el);
        },
      });
    }
    const tree3 = mountReact(createElement(DynamicPolicyHost, { mode: 'manual' }));
    expect(gRef.current?.style.getPropertyValue('touch-action')).toBe('');
    tree3.rerender(createElement(DynamicPolicyHost, { mode: 'pan-y' }));
    expect(gRef.current?.style.getPropertyValue('touch-action')).toBe('pan-y');
    tree3.unmount();

    // 4. React 19 handleRef cleanup callback fires on `as` tag swap and unmount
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

    // 5. Dynamic onMove add/remove updates lazy hoverSensor in place without tearing down surface or leaking pointermove
    const moveHostRef = createRef<HTMLDivElement>();
    const moveLog: number[] = [];
    function DynamicMoveHost({ withMove }: { readonly withMove: boolean }) {
      const bind = useGesture({
        onDrag: () => {},
        ...(withMove ? { onMove: (s) => moveLog.push(s.xy[0]) } : {}),
      });
      const props = bind();
      return createElement('div', {
        ...props,
        ref: (el: HTMLDivElement | null) => {
          (moveHostRef as { current: HTMLDivElement | null }).current = el;
          props.ref(el);
        },
      });
    }
    const tree5 = mountReact(createElement(DynamicMoveHost, { withMove: false }));
    const el5 = moveHostRef.current as HTMLDivElement;
    const addSpy = vi.spyOn(el5, 'addEventListener');
    tree5.rerender(createElement(DynamicMoveHost, { withMove: true }));
    // Only lazy hoverSensor binds pointermove; no pointerdown re-registration from full surface teardown
    expect(addSpy.mock.calls.some(([t]) => t === 'pointermove')).toBe(true);
    expect(addSpy.mock.calls.some(([t]) => t === 'pointerdown')).toBe(false);
    const hv = new PointerEvent('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 0, clientX: 42, clientY: 10, bubbles: true });
    Object.defineProperty(hv, 'timeStamp', { value: 400_000 });
    el5.dispatchEvent(hv);
    expect(moveLog).toContain(42);
    // Removing onMove unbinds lazy hoverSensor cleanly
    moveLog.length = 0;
    tree5.rerender(createElement(DynamicMoveHost, { withMove: false }));
    const hv2 = new PointerEvent('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 0, clientX: 99, clientY: 10, bubbles: true });
    Object.defineProperty(hv2, 'timeStamp', { value: 400_050 });
    el5.dispatchEvent(hv2);
    expect(moveLog).toEqual([]);
    addSpy.mockRestore();
    tree5.unmount();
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
});

