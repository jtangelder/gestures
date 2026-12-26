// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ContactEpoch, CoordinateProjector, InputFrame, Recognizer, SurfaceId } from '@gestures/core';

const origGetComputedStyle = window.getComputedStyle;
const origGlobalRoDesc = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.getComputedStyle = origGetComputedStyle;
  if (origGlobalRoDesc) Object.defineProperty(globalThis, 'ResizeObserver', origGlobalRoDesc);
  else delete (globalThis as unknown as Record<string, unknown>)['ResizeObserver'];
});
import { edge, hold, pan, pinch, quickScale, tap } from '@gestures/recognizers';
import { makeWheel } from './dom-test-helpers.js';
import {
  attach,
  attachSurface,
  coordinatorPlugin,
  hoverSensor,
  inputGuardsPlugin,
  pointerSensor,
  rafSchedulePlugin,
  reducedMotionPlugin,
  standardPlugins,
  surfacePolicyPlugin,
  viewportMetricsPlugin,
} from '../src/index.js';
import { getDocumentCoordinator } from '../src/coordinator.js';
import { observeReducedMotion } from '../src/motion.js';
import { elementProjector } from '../src/projectors.js';

function pe(
  type: string,
  x: number,
  y: number,
  t: number,
  extra: Partial<PointerEventInit> = {},
): PointerEvent {
  const ev = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: extra.pointerId ?? 1,
    pointerType: extra.pointerType ?? 'touch',
    isPrimary: extra.isPrimary ?? true,
    clientX: x,
    clientY: y,
    buttons: extra.buttons ?? (type === 'pointerup' ? 0 : 1),
    ...extra,
  });
  Object.defineProperty(ev, 'timeStamp', { value: t });
  return ev;
}

describe('AttachPlugins and hoverSensor', () => {
  it('coordinatorPlugin arbitrates nested surfaces without stopPropagation and supports yieldBoundary handoff', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    const log: string[] = [];
    const yieldBox: { fn: ((dx: number, dy: number) => boolean) | null } = { fn: null };
    const yieldHelper = {
      id: 'yield-helper' as never,
      kind: 'yield-helper',
      policy: {},
      reset() {},
      onCancel() {},
      onFrame(_frame: InputFrame, ctx: { yieldBoundary(dx: number, dy: number): boolean }) {
        yieldBox.fn = (dx, dy) => ctx.yieldBoundary(dx, dy);
        return { state: 'possible' as const };
      },
    };
    const parentHandle = attach(parent, {
      sensors: [pointerSensor()],
      plugins: [coordinatorPlugin()],
      gestures: [
        pan({
          axis: 'x',
          slopPx: 5,
          catchUpDistancePx: 0,
          onStart: () => log.push('parent:start'),
          onChange: (p) => log.push(`parent:change:${p.modality}`),
          onCancel: () => log.push('parent:cancel'),
        }),
      ],
    });
    const childHandle = attach(child, {
      sensors: [pointerSensor()],
      plugins: [coordinatorPlugin()],
      gestures: [
        pan({
          axis: 'x',
          slopPx: 5,
          catchUpDistancePx: 0,
          onStart: () => log.push('child:start'),
          onChange: () => log.push('child:change'),
          onCancel: () => log.push('child:cancel'),
        }),
        yieldHelper,
      ],
    });

    // Drag inside child: child claims epoch first, parent is denied cleanly
    child.dispatchEvent(pe('pointerdown', 0, 0, 0));
    document.dispatchEvent(pe('pointermove', 20, 0, 16));
    expect(log).toContain('child:start');
    expect(log).not.toContain('parent:start');

    // End epoch cleanly
    document.dispatchEvent(pe('pointerup', 20, 0, 32));

    // Verify yieldBoundary routes semantic nudge to parent when invoked during active epoch
    child.dispatchEvent(pe('pointerdown', 0, 0, 100));
    document.dispatchEvent(pe('pointermove', 20, 0, 116));
    const yielded = yieldBox.fn?.(12, 0);
    expect(yielded).toBe(true);
    expect(log).toContain('parent:change:semantic');

    document.dispatchEvent(pe('pointerup', 20, 0, 132));
    childHandle.dispose();
    parentHandle.dispose();
    parent.remove();
  });

  it('coordinatorPlugin arbitrates nested discrete tap and uses winning recognizer minContacts (not merged surface max)', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    const log: string[] = [];
    const parentHandle = attach(parent, {
      sensors: [pointerSensor()],
      plugins: [coordinatorPlugin()],
      gestures: [
        // Surface also has 2-finger pinch (merged policy.minContacts = 2), but 1F pan must still claim with minContacts = 1
        pan({ axis: 'x', slopPx: 12, catchUpDistancePx: 0, onStart: () => log.push('parent:pan') }),
        pinch(),
        tap({ onRecognize: () => log.push('parent:tap') }),
      ],
    });
    const childHandle = attach(child, {
      sensors: [pointerSensor()],
      plugins: [coordinatorPlugin()],
      gestures: [
        pan({
          axis: 'x',
          slopPx: 5,
          catchUpDistancePx: 0,
          onStart: () => log.push('child:pan'),
          onCancel: () => log.push('child:cancel'),
        }),
        tap({ onRecognize: () => log.push('child:tap') }),
      ],
    });

    // Nested discrete tap: child wins on 'ended', denying parent tap
    child.dispatchEvent(pe('pointerdown', 10, 10, 0));
    document.dispatchEvent(pe('pointerup', 10, 10, 20));
    expect(log).toEqual(['child:tap']);

    // Child 1F pan wins at 8px; parent's 1F pan (on a surface that also has 2F pinch) must not preempt child
    log.length = 0;
    child.dispatchEvent(pe('pointerdown', 0, 0, 100));
    document.dispatchEvent(pe('pointermove', 8, 0, 116));
    document.dispatchEvent(pe('pointermove', 30, 0, 132));
    document.dispatchEvent(pe('pointerup', 30, 0, 148));
    expect(log).toEqual(['child:pan']);

    childHandle.dispose();
    parentHandle.dispose();
    parent.remove();
  });

  it('surfacePolicyPlugin owns ref-counted styles exclusively, suppresses dragstart, respects update(), and restores inline styles', () => {
    const el = document.createElement('div');
    el.style.touchAction = 'manipulation';
    document.body.appendChild(el);

    const handle = attach(el, {
      sensors: [pointerSensor()],
      plugins: [surfacePolicyPlugin()],
      gestures: [pan({ axis: 'x', slopPx: 5, catchUpDistancePx: 0 })],
    });

    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');

    // Active drag locks user-select via SurfacePolicy lease
    el.dispatchEvent(pe('pointerdown', 0, 0, 0));
    document.dispatchEvent(pe('pointermove', 20, 0, 16));
    expect(el.style.getPropertyValue('user-select')).toBe('none');

    // Native dragstart inside active surface is suppressed by SurfacePolicy
    const drag = new Event('dragstart', { bubbles: true, cancelable: true });
    el.dispatchEvent(drag);
    expect(drag.defaultPrevented).toBe(true);

    document.dispatchEvent(pe('pointerup', 20, 0, 32));
    expect(el.style.getPropertyValue('user-select')).toBe('');

    // Updating gestures updates touch-action via surfacePolicyPlugin
    handle.update({ gestures: [pan({ axis: 'y', slopPx: 5 })] });
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-x');

    // Toggling manual -> auto -> dispose must not leak base attach() touch-action ownership
    handle.update({ touchActionMode: 'manual' });
    expect(el.style.getPropertyValue('touch-action')).toBe('manipulation');
    handle.update({ touchActionMode: 'auto' });
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-x');
    handle.dispose();
    expect(el.style.getPropertyValue('touch-action')).toBe('manipulation');
    el.remove();
  });

  it('reducedMotionPlugin observes prefers-reduced-motion changes and cleans up on dispose', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const listenerBox: { fn: ((ev: MediaQueryListEvent) => void) | null } = { fn: null };
    const origMatchMedia = window.matchMedia;
    const seenReduced: boolean[] = [];
    const probe = {
      id: 'probe' as never,
      kind: 'probe',
      policy: {},
      reset() {},
      onCancel() {},
      onFrame(_frame: InputFrame, ctx: { readonly metrics: { readonly reducedMotion: boolean } }) {
        seenReduced.push(ctx.metrics.reducedMotion);
        return { state: 'possible' as const };
      },
    };
    let handle: ReturnType<typeof attach> | undefined;
    try {
      window.matchMedia = vi.fn().mockReturnValue({
        matches: true,
        addEventListener: (_type: string, fn: (ev: MediaQueryListEvent) => void) => {
          listenerBox.fn = fn;
        },
        removeEventListener: vi.fn(),
      });
      handle = attach(el, {
        sensors: [],
        plugins: [reducedMotionPlugin()],
        gestures: [probe],
      });
      handle.trigger({ kind: 'semantic', action: 'tap', timeStamp: 1, isTrusted: false });
      expect(seenReduced).toEqual([true]);

      listenerBox.fn?.({ matches: false } as MediaQueryListEvent);
      handle.trigger({ kind: 'semantic', action: 'tap', timeStamp: 2, isTrusted: false });
      expect(seenReduced).toEqual([true, false]);
    } finally {
      handle?.dispose();
      window.matchMedia = origMatchMedia;
      el.remove();
    }
  });

  it('viewportMetricsPlugin tracks ResizeObserver, visualViewport, vertical-rl writing-mode projection, and avoids scroll-tick sync reflows', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const origGcs = window.getComputedStyle;
    const origRO = globalThis.ResizeObserver;
    let handle: ReturnType<typeof attach> | undefined;
    try {
      window.getComputedStyle = vi.fn().mockReturnValue({
        writingMode: 'vertical-rl',
        direction: 'ltr',
      });

      const roBox: { cb: ResizeObserverCallback | null } = { cb: null };
      const disconnectSpy = vi.fn();
      globalThis.ResizeObserver = class MockRO {
        constructor(cb: ResizeObserverCallback) {
          roBox.cb = cb;
        }
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {
          disconnectSpy();
        }
      } as unknown as typeof ResizeObserver;

      const invalidateSpy = vi.fn();
      const syncSpy = vi.fn();
      const projector: CoordinateProjector = {
        id: 'test-ro',
        projectPoint: (x, y) => ({ x, y }),
        projectDelta: (x0, y0, x1, y1) => ({ dx: x1 - x0, dy: y1 - y0 }),
        invalidate: invalidateSpy,
        sync: syncSpy,
      };

      const seenSizes: Array<[number, number]> = [];
      const inlineDeltas: number[] = [];
      const sizeProbe = {
        id: 'size-probe' as never,
        kind: 'probe',
        policy: {},
        reset() {},
        onCancel() {},
        onFrame(_frame: InputFrame, ctx: { readonly metrics: { readonly width: number; readonly height: number } }) {
          seenSizes.push([ctx.metrics.width, ctx.metrics.height]);
          return { state: 'possible' as const };
        },
      };
      handle = attach(el, {
        sensors: [pointerSensor()],
        plugins: [viewportMetricsPlugin()],
        projector,
        gestures: [
          sizeProbe,
          pan({
            axis: 'both',
            slopPx: 5,
            catchUpDistancePx: 0,
            onChange: (p) => inlineDeltas.push(p.logical.inlineHandle),
          }),
        ],
      });

      // ResizeObserver updates session dimensions and invalidates + syncs projector when idle
      syncSpy.mockClear();
      roBox.cb?.(
        [{ contentRect: { width: 320, height: 180 } } as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      handle.trigger({ kind: 'semantic', action: 'tap', timeStamp: 1, isTrusted: false });
      expect(seenSizes.at(-1)).toEqual([320, 180]);
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
      expect(syncSpy).toHaveBeenCalledTimes(1);

      // Hot scroll ticks ONLY call cheap invalidate() (zero sync() layout reads); scrollend syncs once idle
      syncSpy.mockClear();
      invalidateSpy.mockClear();
      document.dispatchEvent(new Event('scroll'));
      expect(invalidateSpy).toHaveBeenCalledTimes(1);
      expect(syncSpy).not.toHaveBeenCalled();
      document.dispatchEvent(new Event('scrollend'));
      expect(syncSpy).toHaveBeenCalledTimes(1);

      // Under vertical-rl, downward physical Y maps to positive logical inline delta
      el.dispatchEvent(pe('pointerdown', 0, 0, 0));
      document.dispatchEvent(pe('pointermove', 0, 20, 16));
      document.dispatchEvent(pe('pointermove', 0, 45, 32));
      document.dispatchEvent(pe('pointerup', 0, 45, 48));
      expect(inlineDeltas.some((d) => d > 0)).toBe(true);

      handle.dispose();
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
    } finally {
      handle?.dispose();
      globalThis.ResizeObserver = origRO;
      window.getComputedStyle = origGcs;
      el.remove();
    }
  });

  it('inputGuardsPlugin blocks IME composition, ignores <details> toggle, and cancels on dialog/popover toggle, fullscreenchange, and unprevented dragstart', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const events: string[] = [];
    const handle = attach(el, {
      sensors: [pointerSensor()],
      plugins: [inputGuardsPlugin()],
      gestures: [
        pan({
          axis: 'x',
          slopPx: 5,
          catchUpDistancePx: 0,
          onStart: () => events.push('start'),
          onCancel: (ev) => events.push(`cancel:${ev.reason}`),
        }),
        tap({ onRecognize: () => events.push('tap') }),
      ],
    });

    // Unprevented dragstart cancels active pan
    el.dispatchEvent(pe('pointerdown', 0, 0, 100));
    document.dispatchEvent(pe('pointermove', 20, 0, 116));
    expect(events).toEqual(['start']);
    window.dispatchEvent(new Event('dragstart', { bubbles: true, cancelable: true }));
    expect(events).toEqual(['start', 'cancel:drag-start']);

    // <details> toggle must not cancel an active gesture, while modal <dialog> toggle must cancel
    events.length = 0;
    const details = document.createElement('details');
    const dialog = document.createElement('dialog');
    dialog.matches = (sel: string) => sel === ':modal';
    document.body.append(details, dialog);
    el.dispatchEvent(pe('pointerdown', 0, 0, 150));
    document.dispatchEvent(pe('pointermove', 20, 0, 166));
    details.dispatchEvent(new Event('toggle', { bubbles: false }));
    expect(events).toEqual(['start']);
    dialog.dispatchEvent(new Event('toggle', { bubbles: false }));
    expect(events).toEqual(['start', 'cancel:environment-change']);
    details.remove();
    dialog.remove();

    // Environment change (fullscreenchange) cancels active pan
    events.length = 0;
    el.dispatchEvent(pe('pointerdown', 0, 0, 200));
    document.dispatchEvent(pe('pointermove', 20, 0, 216));
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(events).toEqual(['start', 'cancel:environment-change']);

    // IME composition blocks tap during composition and 100ms post-guard
    events.length = 0;
    document.dispatchEvent(new Event('compositionstart'));
    el.dispatchEvent(pe('pointerdown', 10, 10, 300));
    document.dispatchEvent(pe('pointerup', 10, 10, 310));
    const compEnd = new Event('compositionend');
    Object.defineProperty(compEnd, 'timeStamp', { value: 320 });
    document.dispatchEvent(compEnd);
    el.dispatchEvent(pe('pointerdown', 10, 10, 350)); // within 100ms post-guard -> blocked
    document.dispatchEvent(pe('pointerup', 10, 10, 360));
    expect(events).toEqual([]);

    // After 100ms post-guard, tap works again
    el.dispatchEvent(pe('pointerdown', 10, 10, 500));
    document.dispatchEvent(pe('pointerup', 10, 10, 520));
    expect(events).toEqual(['tap']);

    handle.dispose();
    el.remove();
  });

  it('standardPlugins() composes all 5 browser plugins cleanly on attach() and supports options', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const log: string[] = [];
    const handle = attach(el, {
      sensors: [pointerSensor()],
      plugins: standardPlugins({ surfacePolicy: { suppressRightDragContextMenu: false } }),
      gestures: [pan({ axis: 'x', slopPx: 5, onStart: () => log.push('pan') })],
    });

    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');
    el.dispatchEvent(pe('pointerdown', 0, 0, 0));
    document.dispatchEvent(pe('pointermove', 30, 0, 16));
    document.dispatchEvent(pe('pointerup', 30, 0, 32));
    expect(log).toEqual(['pan']);

    handle.dispose();
    el.remove();
  });

  it('hoverSensor emits hover frames only when buttons === 0, respects allowedDeviceKinds & projector, and cleans up', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const frames: InputFrame[] = [];
    const projector: CoordinateProjector = {
      id: 'test-hover',
      projectPoint: (x, y) => ({ x: x * 0.5, y: y * 0.5 }),
      projectDelta: (x0, y0, x1, y1) => ({ dx: (x1 - x0) * 0.5, dy: (y1 - y0) * 0.5 }),
      invalidate: () => {},
    };

    const handle = attach(el, {
      sensors: [hoverSensor({ allowedDeviceKinds: ['pen'] })],
      projector,
      gestures: [],
      onFrame: (f) => frames.push(f),
    });

    // Disallowed device kind ('mouse') is ignored
    el.dispatchEvent(pe('pointermove', 20, 40, 10, { pointerType: 'mouse', buttons: 0 }));
    expect(frames).toHaveLength(0);

    // Pressed pen (buttons !== 0) is ignored by hoverSensor
    el.dispatchEvent(pe('pointermove', 20, 40, 20, { pointerType: 'pen', buttons: 1 }));
    expect(frames).toHaveLength(0);

    // Unpressed pen hover is projected and emitted with phase: 'hover'
    el.dispatchEvent(pe('pointermove', 20, 40, 30, { pointerType: 'pen', buttons: 0 }));
    expect(frames).toHaveLength(1);
    const f = frames[0];
    expect(f?.kind).toBe('direct');
    if (f?.kind === 'direct') {
      expect(f.phase).toBe('hover');
      expect(f.active).toHaveLength(0);
      expect(f.changed[0]?.deviceKind).toBe('pen');
      expect(f.changed[0]?.x).toBe(10);
      expect(f.changed[0]?.y).toBe(20);
    }

    // Disposing removes hover listener
    handle.dispose();
    el.dispatchEvent(pe('pointermove', 30, 50, 40, { pointerType: 'pen', buttons: 0 }));
    expect(frames).toHaveLength(1);
    el.remove();
  });

  it('rafSchedulePlugin flushes queued direct onChange before synchronous semantic nudges to preserve chronological order', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    const origCaf = window.cancelAnimationFrame;
    let handle: ReturnType<typeof attach> | undefined;
    try {
      window.requestAnimationFrame = (cb) => {
        rafQueue.push(cb);
        return rafQueue.length;
      };
      window.cancelAnimationFrame = () => {
        rafQueue.length = 0;
      };

      const timestamps: number[] = [];
      handle = attach(el, {
        sensors: [pointerSensor()],
        plugins: [rafSchedulePlugin()],
        gestures: pan({
          axis: 'both',
          slopPx: 4,
          onChange: (p) => timestamps.push(p.timeStamp),
        }),
      });

      el.dispatchEvent(pe('pointerdown', 100, 100, 10));
      document.dispatchEvent(pe('pointermove', 112, 100, 20)); // began synchronously
      document.dispatchEvent(pe('pointermove', 120, 100, 30)); // queued in rAF
      handle.trigger({ action: 'nudge', deltaX: 5, deltaY: 0 }, { timeStamp: 40, isTrusted: true });
      for (const cb of rafQueue.splice(0)) cb(50);
      expect(timestamps).toEqual([20, 30, 40]);
    } finally {
      handle?.dispose();
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCaf;
      el.remove();
    }
  });

  it('viewportMetricsPlugin aligns surface originX/originY so edge() works on offset elements with or without elementProjector', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    el.getBoundingClientRect = () =>
      ({ left: 200, top: 100, right: 600, bottom: 500, width: 400, height: 400, x: 200, y: 100, toJSON: () => ({}) }) as DOMRect;

    const deltas: number[] = [];
    let handle: ReturnType<typeof attachSurface> | undefined;

    try {
      handle = attachSurface(el, {
        gestures: edge({ edge: 'left', edgeWidthPx: 30, slopPx: 8, onChange: (p) => deltas.push(p.totalX) }),
      });
      // Without projector (viewport clientX): left edge of el is at x=200..230
      el.dispatchEvent(pe('pointerdown', 210, 180, 0));
      document.dispatchEvent(pe('pointermove', 260, 180, 16));
      document.dispatchEvent(pe('pointerup', 260, 180, 32));
      expect(deltas.length).toBe(1);
      expect(deltas[0]).toBeCloseTo(42, 3);

      // Switching to elementProjector(el) resets originX/originY to 0 so edge() still works identically
      handle.update({ projector: elementProjector(el) });
      el.dispatchEvent(pe('pointerdown', 210, 180, 100));
      document.dispatchEvent(pe('pointermove', 260, 180, 116));
      document.dispatchEvent(pe('pointerup', 260, 180, 132));
      expect(deltas.length).toBe(2);
      expect(deltas[1]).toBeCloseTo(42, 3);
    } finally {
      handle?.dispose();
      el.remove();
    }
  });

  it('shares ResizeObserver, matchMedia, and global viewport listeners in O(1) across multiple attachSurface instances', () => {
    let roCount = 0;
    let roDisconnects = 0;
    const origRO = window.ResizeObserver;
    const origMatchMedia = window.matchMedia;
    let mqCount = 0;
    const mockRO = class {
      constructor() {
        roCount++;
      }
      observe() {}
      unobserve() {}
      disconnect() {
        roDisconnects++;
      }
    };
    const els: HTMLDivElement[] = [];
    const handles: ReturnType<typeof attachSurface>[] = [];
    try {
      window.ResizeObserver = mockRO as unknown as typeof ResizeObserver;
      window.matchMedia = ((q: string) => {
        mqCount++;
        return origMatchMedia.call(window, q);
      }) as typeof window.matchMedia;

      for (let i = 0; i < 10; i++) {
        const d = document.createElement('div');
        document.body.appendChild(d);
        els.push(d);
        handles.push(attachSurface(d, { gestures: [pan({ axis: 'x' }), tap()] }));
      }
      expect(roCount).toBe(1);
      expect(mqCount).toBeLessThanOrEqual(3);
      expect(roDisconnects).toBe(0);
    } finally {
      for (const h of handles) h.dispose();
      for (const d of els) d.remove();
      window.ResizeObserver = origRO;
      window.matchMedia = origMatchMedia;
    }
    expect(roDisconnects).toBe(1);
  });

  it('cleans up shared hubs on initial throw, skips disposed subscribers during hub dispatch, and isolates DocumentDispatcher errors', () => {
    // 1. observeReducedMotion must not leak MediaQueryList listener if initial onChange throws
    let added = 0;
    let removed = 0;
    const listeners = new Set<(ev: MediaQueryListEvent) => void>();
    const fakeWin = {
      matchMedia: () =>
        ({
          matches: true,
          addEventListener: (_t: string, fn: (ev: MediaQueryListEvent) => void) => {
            added++;
            listeners.add(fn);
          },
          removeEventListener: (_t: string, fn: (ev: MediaQueryListEvent) => void) => {
            removed++;
            listeners.delete(fn);
          },
        }) as unknown as MediaQueryList,
    };
    expect(() =>
      observeReducedMotion(fakeWin, () => {
        throw new Error('init boom');
      }),
    ).toThrow('init boom');
    expect(added - removed).toBe(0);

    // 2. If subscriber 1 unsubscribes subscriber 2 synchronously during change dispatch, subscriber 2 must not fire
    let sub2Calls = 0;
    let unsub2: (() => void) | null = null;
    const unsub1 = observeReducedMotion(fakeWin, () => {
      unsub2?.();
    });
    unsub2 = observeReducedMotion(fakeWin, () => {
      sub2Calls++;
    });
    sub2Calls = 0;
    for (const fn of [...listeners]) fn({ matches: false } as MediaQueryListEvent);
    expect(sub2Calls).toBe(0);
    unsub1();
    unsub2();

    // 3. DocumentDispatcher isolates throwing subscriber on shared pointerup and window blur broadcastCancel
    const elOuter = document.createElement('div');
    const elInner = document.createElement('div');
    elOuter.appendChild(elInner);
    document.body.appendChild(elOuter);
    let outerEnded = false;
    let outerCancelled = false;
    let hInner: ReturnType<typeof attachSurface> | undefined;
    let hOuter: ReturnType<typeof attachSurface> | undefined;
    try {
      hInner = attachSurface(elInner, {
        pluginOptions: { coordinator: false },
        gestures: [
          pan({
            slopPx: 2,
            onEnd: () => {
              throw new Error('inner pointerup boom');
            },
            onCancel: () => {
              throw new Error('inner blur boom');
            },
          }),
        ],
      });
      hOuter = attachSurface(elOuter, {
        pluginOptions: { coordinator: false },
        gestures: [
          pan({
            slopPx: 2,
            onEnd: () => {
              outerEnded = true;
            },
            onCancel: () => {
              outerCancelled = true;
            },
          }),
        ],
      });
      // Shared pointerId 1 bubbles from elInner to elOuter; both start tracking it
      elInner.dispatchEvent(pe('pointerdown', 0, 0, 0, { pointerId: 1 }));
      document.dispatchEvent(pe('pointermove', 20, 0, 16, { pointerId: 1 }));
      // Single pointerup(pointerId: 1) triggers inner's throw; outer must still receive the same pointerup
      let upErr: unknown;
      try {
        document.dispatchEvent(pe('pointerup', 20, 0, 32, { pointerId: 1 }));
      } catch (err) {
        upErr = err;
      }
      expect(upErr).toBeInstanceOf(Error);
      expect(outerEnded).toBe(true);

      // Start a second drag and dispatch window blur -> broadcastCancel must notify outer even though inner throws
      elInner.dispatchEvent(pe('pointerdown', 0, 0, 48, { pointerId: 2 }));
      document.dispatchEvent(pe('pointermove', 20, 0, 64, { pointerId: 2 }));
      let blurErr: unknown;
      try {
        window.dispatchEvent(new Event('blur'));
      } catch (err) {
        blurErr = err;
      }
      expect(blurErr).toBeInstanceOf(Error);
      expect(outerCancelled).toBe(true);
    } finally {
      hInner?.dispose();
      hOuter?.dispose();
      elOuter.remove();
    }

    // 4. DocumentCoordinator.registerSurface cleanup is idempotent and never purges a superseded registration's claims
    const coord = getDocumentCoordinator(document);
    const box = document.createElement('div');
    document.body.appendChild(box);
    const id = 'dup-surface' as unknown as SurfaceId;
    const epoch = 42 as unknown as ContactEpoch;
    const unreg1 = coord.registerSurface(box, id, { onPreempt: () => {}, onDeny: () => {}, onYieldReceive: () => {} });
    unreg1();
    const unreg2 = coord.registerSurface(box, id, { onPreempt: () => {}, onDeny: () => {}, onYieldReceive: () => {} });
    expect(coord.claim(epoch, id)).toBe('claimed');
    // Calling stale unreg1 a second time must not purge unreg2's active claim
    unreg1();
    expect(coord.activeEpochCount).toBe(1);
    unreg2();
    box.remove();
  });

  it('suppresses unpaired onCancel when a coordinator barrier denies began', () => {
    const el1 = document.createElement('div');
    document.body.appendChild(el1);
    let starts = 0;
    let cancels = 0;
    const emits: string[] = [];
    const coord = getDocumentCoordinator(document);
    const otherId = 'barrier-holder' as unknown as SurfaceId;
    let h1: ReturnType<typeof attachSurface> | undefined;
    let unregOther: (() => void) | undefined;
    let spy: ReturnType<typeof vi.spyOn> | undefined;
    let blockedEpoch: ContactEpoch | undefined;
    try {
      h1 = attachSurface(el1, {
        gestures: [
          pan({
            slopPx: 2,
            onStart: () => { starts++; },
            onCancel: () => { cancels++; },
          }),
        ],
        onEmit: (snap) => emits.push(snap.state),
      });
      unregOther = coord.registerSurface(document.body, otherId, { onPreempt: () => {}, onDeny: () => {}, onYieldReceive: () => {} });
      const origClaim = coord.claim.bind(coord);
      const surfaceId = h1.session.surfaceId;
      spy = vi.spyOn(coord, 'claim').mockImplementation((ep, sId, opts) => {
        if (sId === surfaceId) {
          blockedEpoch = ep;
          coord.registerBarrier(ep, otherId);
        }
        return origClaim(ep, sId, opts);
      });
      el1.dispatchEvent(pe('pointerdown', 0, 0, 0, { pointerId: 1 }));
      document.dispatchEvent(pe('pointermove', 25, 0, 16, { pointerId: 1 }));
      expect(blockedEpoch).toBeDefined();
      expect(starts).toBe(0);
      expect(cancels).toBe(0);
      expect(emits).toEqual([]);
    } finally {
      spy?.mockRestore();
      if (blockedEpoch !== undefined) coord.releaseBarrier(blockedEpoch, otherId);
      unregOther?.();
      h1?.dispose();
      el1.remove();
    }
  });

  it('isolates wheel scroll events across sibling attachSurface handles on the same element', () => {
    const el2 = document.createElement('div');
    document.body.appendChild(el2);
    let panWheelDeltas = 0;
    let hPinch: ReturnType<typeof attachSurface> | undefined;
    let hPan: ReturnType<typeof attachSurface> | undefined;
    try {
      hPinch = attachSurface(el2, { gestures: [pinch()] });
      hPan = attachSurface(el2, {
        gestures: [
          pan({
            axis: 'y',
            acceptWheel: true,
            onChange: (p) => {
              panWheelDeltas += p.deltaY;
            },
          }),
        ],
      });
      const wEv = new WheelEvent('wheel', { deltaX: 0, deltaY: 50, bubbles: true, cancelable: true });
      el2.dispatchEvent(wEv);
      expect(wEv.defaultPrevented).toBe(true);
      expect(panWheelDeltas).not.toBe(0);
    } finally {
      hPinch?.dispose();
      hPan?.dispose();
      el2.remove();
    }
  });

  it('keeps trackpadSensor wheel listener active when pan is re-enabled inside onCancel during updateOptions', () => {
    const el3 = document.createElement('div');
    document.body.appendChild(el3);
    let wheelAfterReenable = 0;
    const makeReenablingPan = (onCancelCb?: () => void) =>
      pan({
        axis: 'both',
        acceptWheel: true,
        onChange: () => {
          wheelAfterReenable++;
        },
        ...(onCancelCb ? { onCancel: onCancelCb } : {}),
      });
    let h3: ReturnType<typeof attachSurface> | undefined;
    try {
      h3 = attachSurface(el3, {
        gestures: [
          makeReenablingPan(() => {
            h3?.session.updateOptions({ gestures: [makeReenablingPan()] });
          }),
        ],
      });
      el3.dispatchEvent(new WheelEvent('wheel', { deltaX: 0, deltaY: 20, bubbles: true, cancelable: true }));
      const beforeReconfig = wheelAfterReenable;
      h3.session.updateOptions({ gestures: [tap()] });
      el3.dispatchEvent(new WheelEvent('wheel', { deltaX: 0, deltaY: 20, bubbles: true, cancelable: true }));
      expect(wheelAfterReenable).toBeGreaterThan(beforeReconfig);
    } finally {
      h3?.dispose();
      el3.remove();
    }
  });

  it('prevents a live hover recognizer on a parent from claiming a child direct contact epoch', async () => {
    const { simultaneous } = await import('../src/index.js');
    const parent = document.createElement('div');
    const child = document.createElement('button');
    parent.appendChild(child);
    document.body.appendChild(parent);
    let childTaps = 0;
    const hoverLive = {
      id: 'hover-live' as never,
      kind: 'move',
      policy: { requireHoverFrames: true },
      reset() {},
      onCancel() {},
      onFrame(frame: InputFrame) {
        if (frame.kind === 'direct' && frame.phase === 'hover') return { state: 'began' as const, payload: { x: 0, y: 0 } };
        return { state: 'unchanged' as const };
      },
    };
    let hParent: ReturnType<typeof attachSurface> | undefined;
    let hChild: ReturnType<typeof attachSurface> | undefined;
    try {
      hParent = attachSurface(parent, {
        gestures: [simultaneous(hoverLive, pan({ axis: 'x', slopPx: 10 }))],
      });
      hChild = attachSurface(child, {
        gestures: [tap({ onRecognize: () => { childTaps++; } })],
      });
      // Hover on parent makes hoverLive active (session.isActive === true)
      const hoverEv1 = new PointerEvent('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 0, clientX: 5, clientY: 5, bubbles: true });
      Object.defineProperty(hoverEv1, 'timeStamp', { value: 100_000 });
      parent.dispatchEvent(hoverEv1);
      expect(hParent.session.isActive).toBe(true);
      // Clicking child must not be denied by parent's live hover recognizer
      child.dispatchEvent(pe('pointerdown', 10, 10, 100_020));
      document.dispatchEvent(pe('pointerup', 10, 10, 100_030));
      expect(childTaps).toBe(1);
    } finally {
      hParent?.dispose();
      hChild?.dispose();
      parent.remove();
    }
  });

  it('prevents live hover and wheel recognizers from wiping active text selection or locking document user-select', async () => {
    const { simultaneous } = await import('../src/index.js');
    const selEl = document.createElement('div');
    document.body.appendChild(selEl);
    const removeAllRanges = vi.fn();
    const origGetSel = document.getSelection;
    const hoverLive = {
      id: 'hover-live' as never,
      kind: 'move',
      policy: { requireHoverFrames: true },
      reset() {},
      onCancel() {},
      onFrame(frame: InputFrame) {
        if (frame.kind === 'direct' && frame.phase === 'hover') return { state: 'began' as const, payload: { x: 0, y: 0 } };
        return { state: 'unchanged' as const };
      },
    };
    let hSel: ReturnType<typeof attachSurface> | undefined;
    try {
      document.getSelection = (() => ({ isCollapsed: false, removeAllRanges })) as unknown as typeof document.getSelection;
      hSel = attachSurface(selEl, {
        gestures: [simultaneous(hoverLive, pan({ axis: 'both', acceptWheel: true }))],
      });
      const hoverEv2 = new PointerEvent('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 0, clientX: 5, clientY: 5, bubbles: true });
      Object.defineProperty(hoverEv2, 'timeStamp', { value: 200_000 });
      selEl.dispatchEvent(hoverEv2);
      selEl.dispatchEvent(new WheelEvent('wheel', { deltaX: 0, deltaY: 20, bubbles: true, cancelable: true }));
      expect(removeAllRanges).not.toHaveBeenCalled();
      expect(document.documentElement.style.getPropertyValue('user-select')).toBe('');
    } finally {
      document.getSelection = origGetSel;
      hSel?.dispose();
      selEl.remove();
    }
  });

  it('auto-binds lazy hover listener for withPalmGuard while plain pan surfaces bind no hover listener', async () => {
    const { withPalmGuard } = await import('@gestures/recognizers');
    const plainEl = document.createElement('div');
    const addSpy = vi.spyOn(plainEl, 'addEventListener');
    const hPlain = attachSurface(plainEl, { gestures: [pan()] });
    try {
      expect(addSpy.mock.calls.some(([type]) => type === 'pointermove')).toBe(false);
    } finally {
      hPlain.dispose();
      addSpy.mockRestore();
    }

    const inkEl = document.createElement('div');
    document.body.appendChild(inkEl);
    let touchPanStarts = 0;
    const hInk = attachSurface(inkEl, {
      gestures: [withPalmGuard(pan({ slopPx: 4, onStart: () => { touchPanStarts++; } }), { penCooldownMs: 300 })],
    });
    try {
      // Pen hover at t=100 activates PalmGuard cooldown automatically via lazy hoverSensor
      const penHover = new PointerEvent('pointermove', { pointerId: 9, pointerType: 'pen', buttons: 0, clientX: 10, clientY: 10, bubbles: true });
      Object.defineProperty(penHover, 'timeStamp', { value: 100 });
      inkEl.dispatchEvent(penHover);
      // Touch drag 50ms later must be rejected by pen hover cooldown
      const td = new PointerEvent('pointerdown', { pointerId: 10, pointerType: 'touch', buttons: 1, clientX: 10, clientY: 10, bubbles: true, isPrimary: true });
      Object.defineProperty(td, 'timeStamp', { value: 150 });
      const tm = new PointerEvent('pointermove', { pointerId: 10, pointerType: 'touch', buttons: 1, clientX: 60, clientY: 10, bubbles: true, isPrimary: true });
      Object.defineProperty(tm, 'timeStamp', { value: 166 });
      inkEl.dispatchEvent(td);
      document.dispatchEvent(tm);
      expect(touchPanStarts).toBe(0);
    } finally {
      hInk.dispose();
      inkEl.remove();
    }
  });

  it('shares webkitGestureSensor, a11ySensor, and forceTouchSensor across sibling handles on the same element', async () => {
    const { forceTouchSensor, webkitGestureSensor } = await import('../src/index.js');
    const sibEl = document.createElement('div');
    document.body.appendChild(sibEl);
    const origGestureEvent = (window as unknown as Record<string, unknown>)['GestureEvent'];
    let hSibA: ReturnType<typeof attachSurface> | undefined;
    let hSibB: ReturnType<typeof attachSurface> | undefined;
    try {
      (window as unknown as Record<string, unknown>)['GestureEvent'] = function GestureEvent() {};
      let sibPinches = 0;
      let sibTapsA = 0;
      let sibTapsB = 0;
      let sibForcesA = 0;
      let sibForcesB = 0;
      hSibA = attachSurface(sibEl, {
        sensors: [webkitGestureSensor(), forceTouchSensor()],
        gestures: [
          tap({ onRecognize: () => { sibTapsA++; } }),
          {
            id: 'fA' as never,
            kind: 'force',
            policy: {},
            reset() {},
            onCancel() {},
            onFrame(f: InputFrame) {
              if (f.kind === 'indirect' && f.modality === 'force') {
                sibForcesA++;
                return { state: 'began' as const, payload: f.stageProgress };
              }
              return { state: 'idle' as const };
            },
          },
        ],
      });
      hSibB = attachSurface(sibEl, {
        sensors: [webkitGestureSensor(), forceTouchSensor()],
        gestures: [
          pinch({ scaleSlop: 0.01, onChange: () => { sibPinches++; } }),
          tap({ onRecognize: () => { sibTapsB++; } }),
          {
            id: 'fB' as never,
            kind: 'force',
            policy: {},
            reset() {},
            onCancel() {},
            onFrame(f: InputFrame) {
              if (f.kind === 'indirect' && f.modality === 'force') {
                sibForcesB++;
                return { state: 'began' as const, payload: f.stageProgress };
              }
              return { state: 'idle' as const };
            },
          },
        ],
      });

      const gs = new Event('gesturestart', { bubbles: true, cancelable: true });
      Object.assign(gs, { scale: 1, rotation: 0, clientX: 50, clientY: 50 });
      const gc = new Event('gesturechange', { bubbles: true, cancelable: true });
      Object.assign(gc, { scale: 1.5, rotation: 0, clientX: 50, clientY: 50 });
      const ge = new Event('gestureend', { bubbles: true, cancelable: true });
      Object.assign(ge, { scale: 1.5, rotation: 0, clientX: 50, clientY: 50 });
      sibEl.dispatchEvent(gs);
      sibEl.dispatchEvent(gc);
      sibEl.dispatchEvent(ge);
      expect(sibPinches).toBeGreaterThan(0);

      // Orphan AT click reaches both sibling handles on the same element
      const atClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 });
      sibEl.dispatchEvent(atClick);
      expect(sibTapsA).toBe(1);
      expect(sibTapsB).toBe(1);

      // Force touch reaches both sibling handles on the same element
      const fc = new MouseEvent('webkitmouseforcechanged', { bubbles: true, buttons: 1 });
      Object.defineProperty(fc, 'webkitForce', { value: 1.5 });
      sibEl.dispatchEvent(fc);
      expect(sibForcesA).toBeGreaterThan(0);
      expect(sibForcesB).toBeGreaterThan(0);
    } finally {
      hSibA?.dispose();
      hSibB?.dispose();
      if (origGestureEvent === undefined) delete (window as unknown as Record<string, unknown>)['GestureEvent'];
      else (window as unknown as Record<string, unknown>)['GestureEvent'] = origGestureEvent;
      sibEl.remove();
    }
  });

  it('does not let a one-shot semantic nudge interfere with subsequent direct drag ownership', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);
    let parentDrags = 0;
    let childDrags = 0;
    let parentHandle: ReturnType<typeof attachSurface> | undefined;
    let childHandle: ReturnType<typeof attachSurface> | undefined;
    try {
      parentHandle = attachSurface(parent, { gestures: [pan({ axis: 'x', slopPx: 4, onChange: () => { parentDrags++; } })] });
      childHandle = attachSurface(child, { gestures: [pan({ axis: 'x', slopPx: 4, onChange: () => { childDrags++; } })] });
      childHandle.trigger({ action: 'nudge', deltaX: 10, deltaY: 0 });
      childDrags = parentDrags = 0;
      child.dispatchEvent(pe('pointerdown', 0, 0, 10));
      document.dispatchEvent(pe('pointermove', 30, 0, 26));
      expect(childDrags).toBeGreaterThan(0);
      expect(parentDrags).toBe(0);
      expect(document.documentElement.style.getPropertyValue('user-select')).toBe('none');
      document.dispatchEvent(pe('pointerup', 30, 0, 40));
    } finally {
      parentHandle?.dispose();
      childHandle?.dispose();
      parent.remove();
    }
  });

  it('allows 1F-to-2F subtree escalation when child combines pan and rotate', async () => {
    const { rotate } = await import('@gestures/recognizers');
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);
    let parentPinches = 0;
    let parentHandle: ReturnType<typeof attachSurface> | undefined;
    let childHandle: ReturnType<typeof attachSurface> | undefined;
    try {
      parentHandle = attachSurface(parent, { gestures: [pinch({ scaleSlop: 0.01, onChange: () => { parentPinches++; } })] });
      childHandle = attachSurface(child, { gestures: [pan({ axis: 'x', slopPx: 4 }), rotate({ arcSlopPx: 50 })] });
      child.dispatchEvent(pe('pointerdown', 0, 0, 100, { pointerId: 1, pointerType: 'touch', isPrimary: true }));
      document.dispatchEvent(pe('pointermove', 20, 0, 116, { pointerId: 1, pointerType: 'touch', isPrimary: true }));
      child.dispatchEvent(pe('pointerdown', 100, 0, 120, { pointerId: 2, pointerType: 'touch', isPrimary: false }));
      document.dispatchEvent(pe('pointermove', 160, 0, 136, { pointerId: 2, pointerType: 'touch', isPrimary: false }));
      expect(parentPinches).toBeGreaterThan(0);
    } finally {
      parentHandle?.dispose();
      childHandle?.dispose();
      parent.remove();
    }
  });

  it('clears tracked Ctrl modifier after Windows AltGraph release', async () => {
    const { acquireKeyModifiers, CTRL_BIT } = await import('../src/sensor-state.js');
    const [getMask, releaseMods] = acquireKeyModifiers(document);
    try {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'AltGraph', ctrlKey: true, altKey: true }));
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'AltGraph', ctrlKey: false, altKey: false }));
      expect(getMask() & CTRL_BIT).toBe(0);
    } finally {
      releaseMods();
    }
  });

  it('re-syncs contentRectProjector when an img finishes loading', async () => {
    const { contentRectProjector } = await import('../src/projectors.js');
    const img = document.createElement('img');
    document.body.appendChild(img);
    const proj = contentRectProjector(img, { fit: 'contain' });
    let syncSpy: ReturnType<typeof vi.spyOn> | undefined;
    let handle: ReturnType<typeof attachSurface> | undefined;
    try {
      syncSpy = vi.spyOn(proj, 'sync');
      handle = attachSurface(img, { gestures: [pinch()], projector: proj });
      syncSpy.mockClear();
      img.dispatchEvent(new Event('load'));
      expect(syncSpy).toHaveBeenCalled();
    } finally {
      handle?.dispose();
      syncSpy?.mockRestore();
      img.remove();
    }
  });

  it('shares a11ySensor keydown events across sibling handles on the same element', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    let panCount = 0;
    let pinchHandle: ReturnType<typeof attachSurface> | undefined;
    let panHandle: ReturnType<typeof attachSurface> | undefined;
    try {
      pinchHandle = attachSurface(el, { gestures: [pinch()] });
      panHandle = attachSurface(el, { gestures: [pan({ axis: 'x', onChange: () => { panCount++; } })] });
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      expect(panCount).toBe(1);
    } finally {
      pinchHandle?.dispose();
      panHandle?.dispose();
      el.remove();
    }
  });

  it('yields selection during selectionchange even while a hover recognizer is live', async () => {
    const { selectionArbiterPlugin, simultaneous } = await import('../src/index.js');
    const el = document.createElement('div');
    el.textContent = 'selectable text';
    document.body.appendChild(el);
    let dragStarted = false;
    const hoverRec = {
      id: 'sel-hover' as never,
      kind: 'move',
      policy: { requireHoverFrames: true },
      reset() {},
      onCancel() {},
      onFrame(f: InputFrame) {
        return f.kind === 'direct' && f.phase === 'hover' ? { state: 'began' as const, payload: {} } : { state: 'unchanged' as const };
      },
    };
    const origGetSel = document.getSelection;
    const removeAllRanges = vi.fn();
    let handle: ReturnType<typeof attachSurface> | undefined;
    try {
      handle = attachSurface(el, {
        plugins: [selectionArbiterPlugin()],
        gestures: [simultaneous(hoverRec, pan({ axis: 'x', slopPx: 10, onStart: () => { dragStarted = true; } }))],
      });
      const hv = new PointerEvent('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 0, clientX: 2, clientY: 2, bubbles: true });
      Object.defineProperty(hv, 'timeStamp', { value: 300_000 });
      el.dispatchEvent(hv);
      expect(handle.session.isActive).toBe(true);
      el.dispatchEvent(pe('pointerdown', 0, 0, 300_010));
      document.getSelection = (() => ({
        isCollapsed: false,
        anchorNode: el.firstChild,
        focusNode: el.firstChild,
        rangeCount: 0,
        removeAllRanges,
      })) as unknown as typeof document.getSelection;
      document.dispatchEvent(new Event('selectionchange'));
      document.dispatchEvent(pe('pointermove', 40, 0, 300_026));
      expect(dragStarted).toBe(false);
      expect(removeAllRanges).not.toHaveBeenCalled();
    } finally {
      document.getSelection = origGetSel;
      handle?.dispose();
      el.remove();
    }
  });

  it('does not swallow Space on a pan-only child when an ancestor handles tap', () => {
    const ancestor = document.createElement('div');
    const child = document.createElement('div');
    child.tabIndex = 0;
    ancestor.appendChild(child);
    document.body.appendChild(ancestor);
    let ancestorTaps = 0;
    let ancestorHandle: ReturnType<typeof attachSurface> | undefined;
    let childHandle: ReturnType<typeof attachSurface> | undefined;
    try {
      ancestorHandle = attachSurface(ancestor, { gestures: [tap({ onRecognize: () => { ancestorTaps++; } })] });
      childHandle = attachSurface(child, { gestures: [pan({ axis: 'x' })] });
      const spaceWithAncestor = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
      child.dispatchEvent(spaceWithAncestor);
      expect(ancestorTaps).toBe(1);
      expect(spaceWithAncestor.defaultPrevented).toBe(true);
      ancestorHandle.dispose();

      // Without a tappable ancestor, Space on a pan-only surface stays unprevented for native page scroll.
      const spaceAlone = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
      child.dispatchEvent(spaceAlone);
      expect(spaceAlone.defaultPrevented).toBe(false);
    } finally {
      ancestorHandle?.dispose();
      childHandle?.dispose();
      ancestor.remove();
    }
  });

  it('escalates a nested 2-finger pan child over an active 1-finger pan parent', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);
    let childPans = 0;
    let parentHandle: ReturnType<typeof attachSurface> | undefined;
    let childHandle: ReturnType<typeof attachSurface> | undefined;
    try {
      parentHandle = attachSurface(parent, { gestures: [pan({ axis: 'x', slopPx: 4 })] });
      childHandle = attachSurface(child, { gestures: [pan({ pointers: 2, axis: 'x', slopPx: 4, onChange: () => { childPans++; } })] });
      child.dispatchEvent(pe('pointerdown', 0, 0, 500, { pointerId: 1, pointerType: 'touch', isPrimary: true }));
      document.dispatchEvent(pe('pointermove', 20, 0, 516, { pointerId: 1, pointerType: 'touch', isPrimary: true }));
      child.dispatchEvent(pe('pointerdown', 80, 0, 520, { pointerId: 2, pointerType: 'touch', isPrimary: false }));
      document.dispatchEvent(pe('pointermove', 30, 0, 532, { pointerId: 1, pointerType: 'touch', isPrimary: true }));
      document.dispatchEvent(pe('pointermove', 110, 0, 548, { pointerId: 2, pointerType: 'touch', isPrimary: false }));
      expect(childPans).toBeGreaterThan(0);
    } finally {
      parentHandle?.dispose();
      childHandle?.dispose();
      parent.remove();
    }
  });

  it('leaves Escape unprevented on an idle surface and lets it cancel an active ancestor gesture', () => {
    const ancestor = document.createElement('div');
    const child = document.createElement('div');
    child.tabIndex = 0;
    ancestor.appendChild(child);
    document.body.appendChild(ancestor);
    let ancestorCancelled = false;
    let ancestorHandle: ReturnType<typeof attachSurface> | undefined;
    let childHandle: ReturnType<typeof attachSurface> | undefined;
    try {
      ancestorHandle = attachSurface(ancestor, {
        gestures: [pan({ axis: 'x', slopPx: 4, onCancel: () => { ancestorCancelled = true; } })],
      });
      childHandle = attachSurface(child, { gestures: [pan({ axis: 'x' })] });
      const idleEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      child.dispatchEvent(idleEsc);
      expect(idleEsc.defaultPrevented).toBe(false);

      ancestor.dispatchEvent(pe('pointerdown', 0, 0, 600));
      document.dispatchEvent(pe('pointermove', 30, 0, 616));
      const activeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      child.dispatchEvent(activeEsc);
      expect(ancestorCancelled).toBe(true);
      expect(activeEsc.defaultPrevented).toBe(true);
    } finally {
      ancestorHandle?.dispose();
      childHandle?.dispose();
      ancestor.remove();
    }
  });

  it('gates a11ySensor keydown prevention on actual semantic commitment', async () => {
    const { rotate } = await import('@gestures/recognizers');
    const ancestor = document.createElement('div');
    const child = document.createElement('div');
    child.tabIndex = 0;
    ancestor.appendChild(child);
    document.body.appendChild(ancestor);
    let ancestorRotates = 0;
    let ancestorHandle: ReturnType<typeof attachSurface> | undefined;
    let childHandle: ReturnType<typeof attachSurface> | undefined;
    try {
      ancestorHandle = attachSurface(ancestor, {
        gestures: [rotate({ onChange: () => { ancestorRotates++; } })],
      });
      childHandle = attachSurface(child, { gestures: [pinch({})] });
      const rotKeyEv = new KeyboardEvent('keydown', { key: ']', bubbles: true, cancelable: true });
      child.dispatchEvent(rotKeyEv);
      expect(ancestorRotates).toBe(1);
      expect(rotKeyEv.defaultPrevented).toBe(true);
    } finally {
      ancestorHandle?.dispose();
      childHandle?.dispose();
      ancestor.remove();
    }

    const noSemanticEl = document.createElement('div');
    noSemanticEl.tabIndex = 0;
    document.body.appendChild(noSemanticEl);
    let noSemanticHandle: ReturnType<typeof attachSurface> | undefined;
    try {
      noSemanticHandle = attachSurface(noSemanticEl, { gestures: [pan({ axis: 'x', acceptSemantic: false })] });
      const arrowEv = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
      noSemanticEl.dispatchEvent(arrowEv);
      expect(arrowEv.defaultPrevented).toBe(false);
    } finally {
      noSemanticHandle?.dispose();
      noSemanticEl.remove();
    }
  });

  it('does not call setPointerCapture on a denied nested 2-finger parent surface', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);
    let parentCaptures = 0;
    parent.setPointerCapture = () => { parentCaptures++; };
    child.setPointerCapture = () => {};
    let childPinchChanges = 0;
    let parentHandle: ReturnType<typeof attachSurface> | undefined;
    let childHandle: ReturnType<typeof attachSurface> | undefined;
    try {
      parentHandle = attachSurface(parent, { gestures: [pinch({ scaleSlop: 0.05 })] });
      childHandle = attachSurface(child, { gestures: [pinch({ scaleSlop: 0.05, onChange: () => { childPinchChanges++; } })] });
      child.dispatchEvent(pe('pointerdown', 0, 0, 700, { pointerId: 10, pointerType: 'touch', isPrimary: true }));
      child.dispatchEvent(pe('pointerdown', 100, 0, 704, { pointerId: 11, pointerType: 'touch', isPrimary: false }));
      document.dispatchEvent(pe('pointermove', 0, 0, 716, { pointerId: 10, pointerType: 'touch', isPrimary: true }));
      document.dispatchEvent(pe('pointermove', 130, 0, 720, { pointerId: 11, pointerType: 'touch', isPrimary: false }));
      document.dispatchEvent(pe('pointermove', 0, 0, 732, { pointerId: 10, pointerType: 'touch', isPrimary: true }));
      document.dispatchEvent(pe('pointermove', 180, 0, 736, { pointerId: 11, pointerType: 'touch', isPrimary: false }));
      expect(childPinchChanges).toBeGreaterThan(0);
      expect(parentCaptures).toBe(0);
    } finally {
      parentHandle?.dispose();
      childHandle?.dispose();
      parent.remove();
    }
  });

  it('skips getBoundingClientRect reflows when handle.update() passes an unchanged projector mid-drag', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    let handle: ReturnType<typeof attachSurface> | undefined;
    try {
      handle = attachSurface(el, { gestures: [pan({ axis: 'x', slopPx: 4 })] });
      el.dispatchEvent(pe('pointerdown', 0, 0, 800, { pointerId: 20 }));
      document.dispatchEvent(pe('pointermove', 20, 0, 816, { pointerId: 20 }));
      const rectSpy = vi.spyOn(el, 'getBoundingClientRect');
      handle.update({ gestures: [pan({ axis: 'x', slopPx: 4 })], projector: undefined });
      expect(rectSpy).not.toHaveBeenCalled();
      document.dispatchEvent(pe('pointerup', 20, 0, 832, { pointerId: 20 }));
    } finally {
      handle?.dispose();
      el.remove();
    }
  });

  it('releases root user-select lock when a direct recognizer cancels during an indirect dispatch', async () => {
    const { simultaneous } = await import('../src/index.js');
    const el = document.createElement('div');
    document.body.appendChild(el);
    let directLive = false;
    const directCancelsOnIndirect: Recognizer<Record<string, never>> = {
      id: 'direct-cancel-on-indirect' as Recognizer<Record<string, never>>['id'],
      kind: 'pan',
      config: {},
      policy: { claimPanX: true },
      onFrame(frame) {
        if (frame.kind === 'direct' && frame.phase === 'move' && !directLive) {
          directLive = true;
          return { state: 'began', payload: {} };
        }
        if (frame.kind === 'indirect' && directLive) {
          directLive = false;
          return { state: 'cancelled', cancelReason: 'platform-cancel' };
        }
        return directLive ? { state: 'changed', payload: {} } : { state: 'idle' };
      },
      onCancel() { directLive = false; },
      reset() { directLive = false; },
    };
    let handle: ReturnType<typeof attachSurface> | undefined;
    try {
      handle = attachSurface(el, {
        gestures: simultaneous(directCancelsOnIndirect, pinch({})),
      });
      el.dispatchEvent(pe('pointerdown', 0, 0, 900, { pointerId: 30, pointerType: 'mouse' }));
      document.dispatchEvent(pe('pointermove', 20, 0, 916, { pointerId: 30, pointerType: 'mouse' }));
      expect(document.documentElement.style.userSelect).toBe('none');
      const wheelPinch = new WheelEvent('wheel', {
        deltaX: 0,
        deltaY: -20,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(wheelPinch, 'ctrlKey', { value: true });
      Object.defineProperty(wheelPinch, 'timeStamp', { value: 932 });
      el.dispatchEvent(wheelPinch);
      expect(directLive).toBe(false);
      expect(handle.session.isActive).toBe(true);
      expect(document.documentElement.style.userSelect).toBe('');
      document.dispatchEvent(pe('pointerup', 20, 0, 948, { pointerId: 30, pointerType: 'mouse' }));
    } finally {
      handle?.dispose();
      el.remove();
    }
  });

  it('surfacePolicyPlugin avoids redundant lease.update() when onPolicyChange already flushed during ctx.update()', async () => {
    const policyMod = await import('../src/policy.js');
    const origApply = policyMod.applySurfacePolicy;
    const updateCalls: Array<{ readonly mode: string | undefined }> = [];
    const el = document.createElement('div');
    document.body.appendChild(el);
    let applySpy: ReturnType<typeof vi.spyOn> | undefined;
    let handle: ReturnType<typeof attachSurface> | undefined;
    try {
      applySpy = vi.spyOn(policyMod, 'applySurfacePolicy').mockImplementation((target, req, opts) => {
        const lease = origApply(target, req, opts);
        return {
          update(nextReq, nextOpts) {
            updateCalls.push({ mode: nextOpts?.touchActionMode });
            lease.update(nextReq, nextOpts);
          },
          setActive: (active) => lease.setActive(active),
          release: () => lease.release(),
        };
      });
      handle = attachSurface(el, {
        gestures: [tap()],
        touchActionMode: 'auto',
      });
      updateCalls.length = 0;
      // Changing policy via gestures triggers onPolicyChange once — trailing lease.update must be skipped
      handle.update({ gestures: [pan({ axis: 'x' })] });
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0]?.mode).toBe('auto');

      // Changing only touchActionMode (no policy change) must still flush the lease once
      updateCalls.length = 0;
      handle.update({ touchActionMode: 'manual' });
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0]?.mode).toBe('manual');
    } finally {
      handle?.dispose();
      el.remove();
      applySpy?.mockRestore();
    }
  });

  it('keeps mouse right-drag contextmenu suppression armed when a non-mouse contextmenu arrives first', () => {
    vi.useFakeTimers();
    const el = document.createElement('div');
    document.body.appendChild(el);
    let handle: ReturnType<typeof attachSurface> | undefined;
    try {
      handle = attachSurface(el, {
        gestures: [pan({ buttons: [2], slopPx: 4 })],
        pluginOptions: { surfacePolicy: { suppressRightDragContextMenu: true } },
      });
      el.dispatchEvent(pe('pointerdown', 0, 0, 100, { pointerId: 1, pointerType: 'mouse', button: 2, buttons: 2 }));
      document.dispatchEvent(pe('pointermove', 30, 0, 116, { pointerId: 1, pointerType: 'mouse', button: -1, buttons: 2 }));
      document.dispatchEvent(pe('pointerup', 30, 0, 132, { pointerId: 1, pointerType: 'mouse', button: 2, buttons: 0 }));

      // Keyboard/AT contextmenu (pointerType: '') must not clear the mouse right-drag suppression
      const kbCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      Object.defineProperty(kbCtx, 'pointerType', { value: '' });
      el.dispatchEvent(kbCtx);
      expect(kbCtx.defaultPrevented).toBe(false);

      const mouseCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      Object.defineProperty(mouseCtx, 'pointerType', { value: 'mouse' });
      el.dispatchEvent(mouseCtx);
      expect(mouseCtx.defaultPrevented).toBe(true);
    } finally {
      handle?.dispose();
      el.remove();
      vi.useRealTimers();
    }
  });

  it('scales visualViewport offset shifts through non-identity projectors in viewportStabilizerPlugin', async () => {
    const { viewportStabilizerPlugin } = await import('../src/viewport-stabilizer.js');
    const { contentRectProjector } = await import('../src/projectors.js');
    const origVv = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const listeners = new Map<string, Set<() => void>>();
    const mockVv = {
      width: 480,
      height: 800,
      scale: 1,
      offsetTop: 0,
      offsetLeft: 0,
      addEventListener(type: string, fn: () => void) {
        let set = listeners.get(type);
        if (!set) listeners.set(type, (set = new Set()));
        set.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        listeners.get(type)?.delete(fn);
      },
    };
    const video = document.createElement('video');
    Object.defineProperty(video, 'videoWidth', { value: 1920 });
    Object.defineProperty(video, 'videoHeight', { value: 1080 });
    video.getBoundingClientRect = () =>
      ({ x: 0, y: 0, left: 0, top: 0, right: 480, bottom: 270, width: 480, height: 270, toJSON() {} }) as DOMRect;
    document.body.appendChild(video);

    const seenY: number[] = [];
    const proj = contentRectProjector(video, { fit: 'contain' });
    let handle: ReturnType<typeof attachSurface> | undefined;
    try {
      Object.defineProperty(window, 'visualViewport', { value: mockVv, configurable: true });
      handle = attachSurface(video, {
        projector: proj,
        plugins: [viewportStabilizerPlugin()],
        gestures: [pan({ axis: 'both', slopPx: 0 })],
        onFrame(f) {
          if (f.kind === 'direct') {
            const pt = f.active[0] ?? f.changed[0];
            if (pt) seenY.push(pt.y);
          }
        },
      });
      video.dispatchEvent(pe('pointerdown', 100, 100, 10, { pointerId: 1, pointerType: 'touch' }));
      mockVv.offsetTop = 20;
      for (const fn of listeners.get('scroll') ?? []) fn();
      document.dispatchEvent(pe('pointermove', 100, 120, 26, { pointerId: 1, pointerType: 'touch' }));
      // Letterbox gutter check: clientY 300 - offsetTop 20 = visual 280 > 270 -> must clamp to 1080 (not 1000)
      document.dispatchEvent(pe('pointermove', 100, 300, 34, { pointerId: 1, pointerType: 'touch' }));
      // scaleY = 0.25 -> 120/0.25 - 20/0.25 = 400 intrinsic units (same as initial 100/0.25)
      expect(seenY[0]).toBeCloseTo(400, 2);
      expect(seenY[1]).toBeCloseTo(400, 2);
      expect(seenY[2]).toBeCloseTo(1080, 2);
      // Global cancel (window blur -> pointerSensor emits cancel with nativeEvent=undefined) must NOT double-shift
      window.dispatchEvent(new Event('blur'));
      expect(seenY[3]).toBeCloseTo(1080, 2);
    } finally {
      handle?.dispose();
      video.remove();
      if (origVv) Object.defineProperty(window, 'visualViewport', origVv);
      else delete (window as unknown as Record<string, unknown>)['visualViewport'];
    }
  });

  it('scopes viewportStabilizerPlugin shift per session so sibling handles without it stay unshifted', async () => {
    const { viewportStabilizerPlugin } = await import('../src/viewport-stabilizer.js');
    const origVv = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const listeners = new Map<string, Set<() => void>>();
    const mockVv = {
      width: 480,
      height: 800,
      scale: 1,
      offsetTop: 0,
      offsetLeft: 0,
      addEventListener(type: string, fn: () => void) {
        let set = listeners.get(type);
        if (!set) listeners.set(type, (set = new Set()));
        set.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        listeners.get(type)?.delete(fn);
      },
    };
    const el = document.createElement('div');
    document.body.appendChild(el);
    const stabY: number[] = [];
    const plainY: number[] = [];
    let hStab: ReturnType<typeof attachSurface> | undefined;
    let hPlain: ReturnType<typeof attachSurface> | undefined;
    try {
      Object.defineProperty(window, 'visualViewport', { value: mockVv, configurable: true });
      hStab = attachSurface(el, {
        plugins: [viewportStabilizerPlugin()],
        gestures: [pan({ axis: 'both', slopPx: 0 })],
        onFrame(f) {
          if (f.kind === 'direct' && f.active[0]) stabY.push(f.active[0].y);
        },
      });
      hPlain = attachSurface(el, {
        gestures: [pan({ axis: 'both', slopPx: 0 })],
        onFrame(f) {
          if (f.kind === 'direct' && f.active[0]) plainY.push(f.active[0].y);
        },
      });
      el.dispatchEvent(pe('pointerdown', 100, 100, 10, { pointerId: 1, pointerType: 'touch' }));
      mockVv.offsetTop = 80;
      for (const fn of listeners.get('scroll') ?? []) fn();
      document.dispatchEvent(pe('pointermove', 100, 180, 26, { pointerId: 1, pointerType: 'touch' }));
      expect(stabY.at(-1)).toBeCloseTo(100, 2);
      expect(plainY.at(-1)).toBeCloseTo(180, 2);
      document.dispatchEvent(pe('pointerup', 100, 180, 42, { pointerId: 1, pointerType: 'touch' }));
    } finally {
      hStab?.dispose();
      hPlain?.dispose();
      el.remove();
      if (origVv) Object.defineProperty(window, 'visualViewport', origVv);
      else delete (window as unknown as Record<string, unknown>)['visualViewport'];
    }
  });

  it('shares touch-action baseline across attach() and attachSurface() with out-of-order dispose', () => {
    const el = document.createElement('div');
    el.style.setProperty('touch-action', 'manipulation', 'important');
    document.body.appendChild(el);
    const a = attach(el, { gestures: [pan({ axis: 'x' })] });
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');
    const b = attachSurface(el, { gestures: [pinch()] });
    expect(el.style.getPropertyValue('touch-action')).toBe('none');
    a.dispose();
    // Must keep b's active touch-action: none intact
    expect(el.style.getPropertyValue('touch-action')).toBe('none');
    b.dispose();
    // Must restore original manipulation !important baseline
    expect(el.style.getPropertyValue('touch-action')).toBe('manipulation');
    expect(el.style.getPropertyPriority('touch-action')).toBe('important');
    el.remove();
  });

  it('cancels pending rAF when rafSchedulePlugin flushes synchronously on a semantic frame', () => {
    const origRaf = window.requestAnimationFrame;
    const origCancel = window.cancelAnimationFrame;
    let cancelled = 0;
    const el = document.createElement('div');
    document.body.appendChild(el);
    const changes: number[] = [];
    let handle: ReturnType<typeof attachSurface> | undefined;
    try {
      window.requestAnimationFrame = () => 77;
      window.cancelAnimationFrame = (id) => {
        if (id === 77) cancelled++;
      };
      handle = attachSurface(el, {
        plugins: [rafSchedulePlugin()],
        gestures: [pan({ axis: 'both', slopPx: 0, onChange: (p) => changes.push(p.deltaX) })],
      });
      el.dispatchEvent(pe('pointerdown', 20, 20, 10, { pointerId: 1 }));
      document.dispatchEvent(pe('pointermove', 40, 20, 20, { pointerId: 1 }));
      document.dispatchEvent(pe('pointermove', 60, 20, 30, { pointerId: 1 }));
      handle.trigger({ action: 'nudge', deltaX: 10, deltaY: 0, timeStamp: 35 });
      expect(cancelled).toBeGreaterThanOrEqual(1);
      expect(changes.length).toBeGreaterThanOrEqual(2);
    } finally {
      handle?.dispose();
      el.remove();
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancel;
    }
  });

  it('guards touch-guard and Safari wheel suppression against negative timestamp deltas', async () => {
    const { trackpadSensor } = await import('../src/sensors/trackpad.js');
    const { getElementState } = await import('../src/sensor-state.js');
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    const seen: unknown[] = [];
    getElementState(el).lastSafariGestureEndTime = 1000;
    trackpadSensor().connect(el, (f) => seen.push(f), ac.signal);
    const backwardWheel = makeWheel({ deltaX: 0, deltaY: 20, ctrlKey: true, cancelable: true });
    Object.defineProperty(backwardWheel, 'timeStamp', { value: 900 });
    el.dispatchEvent(backwardWheel);
    expect(seen.length).toBeGreaterThan(0);
    ac.abort();

    let handle: ReturnType<typeof attachSurface> | undefined;
    try {
      handle = attachSurface(el, {
        touchActionMode: 'pan-y',
        gestures: [quickScale()],
      });
      const mkTouchEv = (type: string, target: EventTarget, timeStamp: number, count = 1) => {
        const touch = { clientX: 50, clientY: 50, identifier: 1, target };
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'touches', { value: Array.from({ length: count }, () => touch) });
        Object.defineProperty(ev, 'changedTouches', { value: [touch] });
        Object.defineProperty(ev, 'timeStamp', { value: timeStamp });
        return ev;
      };
      // Tap #1 down at t=1000, up at t=950 (negative dt) -> must NOT arm tap2 lock
      el.dispatchEvent(mkTouchEv('touchstart', el, 1000));
      el.dispatchEvent(mkTouchEv('touchend', el, 950, 0));
      el.dispatchEvent(mkTouchEv('touchstart', el, 960));
      const moveEv = mkTouchEv('touchmove', el, 970);
      el.dispatchEvent(moveEv);
      expect(moveEv.defaultPrevented).toBe(false);
    } finally {
      handle?.dispose();
      el.remove();
    }
  });

  it('does not clobber post-mount inline touch-action on editable elements or non-writing surfaces on dispose', () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    const hInput = attach(input, { gestures: [pan({ axis: 'both' })] });
    expect(input.style.getPropertyValue('touch-action')).toBe('');
    input.style.setProperty('touch-action', 'manipulation');
    hInput.dispose();
    expect(input.style.getPropertyValue('touch-action')).toBe('manipulation');
    input.remove();

    const div = document.createElement('div');
    document.body.appendChild(div);
    const hHold = attach(div, { gestures: [hold()] });
    expect(div.style.getPropertyValue('touch-action')).toBe('');
    div.style.setProperty('touch-action', 'manipulation');
    hHold.dispose();
    expect(div.style.getPropertyValue('touch-action')).toBe('manipulation');
    div.remove();
  });

  it('skips pointerenter projector.sync() while a mouse button is held on hoverSensor and trackpadSensor', async () => {
    const { trackpadSensor } = await import('../src/sensors/trackpad.js');
    const { getElementState } = await import('../src/sensor-state.js');
    const el = document.createElement('div');
    document.body.appendChild(el);
    let syncs = 0;
    getElementState(el).projector = {
      id: 'test',
      projectPoint: (x, y) => ({ x, y }),
      projectDelta: (_x0, _y0, x1, y1) => ({ dx: x1 - _x0, dy: y1 - _y0 }),
      invalidate: () => {},
      sync: () => {
        syncs++;
      },
    };
    const ac = new AbortController();
    hoverSensor().connect(el, () => {}, ac.signal);
    trackpadSensor().connect(el, () => {}, ac.signal);

    el.dispatchEvent(pe('pointerenter', 10, 10, 1, { buttons: 1 }));
    expect(syncs).toBe(0);
    el.dispatchEvent(pe('pointerenter', 10, 10, 2, { buttons: 0 }));
    expect(syncs).toBe(2);

    ac.abort();
    el.remove();
  });
});
