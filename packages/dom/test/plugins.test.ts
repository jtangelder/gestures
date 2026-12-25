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
import { edge, pan, pinch, tap } from '@gestures/recognizers';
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
    let childYield: ((dx: number, dy: number) => boolean) | null = null;
    const yieldHelper = {
      id: 'yield-helper' as never,
      kind: 'yield-helper',
      policy: {},
      reset() {},
      onCancel() {},
      onFrame(_frame: InputFrame, ctx: { yieldBoundary(dx: number, dy: number): boolean }) {
        childYield = (dx, dy) => ctx.yieldBoundary(dx, dy);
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
    const yielded = childYield?.(12, 0);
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

    // Child 1F pan wins at 8px; parent's 1F pan (on a surface that also has 2F pinch) must NOT preempt child!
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

    let listener: ((ev: MediaQueryListEvent) => void) | null = null;
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({
      matches: true,
      addEventListener: (_type: string, fn: (ev: MediaQueryListEvent) => void) => {
        listener = fn;
      },
      removeEventListener: vi.fn(),
    });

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

    const handle = attach(el, {
      sensors: [],
      plugins: [reducedMotionPlugin()],
      gestures: [probe],
    });
    try {
      handle.trigger({ kind: 'semantic', action: 'tap', timeStamp: 1, isTrusted: false });
      expect(seenReduced).toEqual([true]);

      listener?.({ matches: false } as MediaQueryListEvent);
      handle.trigger({ kind: 'semantic', action: 'tap', timeStamp: 2, isTrusted: false });
      expect(seenReduced).toEqual([true, false]);
    } finally {
      handle.dispose();
      window.matchMedia = origMatchMedia;
      el.remove();
    }
  });

  it('viewportMetricsPlugin tracks ResizeObserver, visualViewport, vertical-rl writing-mode projection, and avoids scroll-tick sync reflows', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const origGcs = window.getComputedStyle;
    window.getComputedStyle = vi.fn().mockReturnValue({
      writingMode: 'vertical-rl',
      direction: 'ltr',
    });

    let roCb: ResizeObserverCallback | null = null;
    const disconnectSpy = vi.fn();
    const origRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class MockRO {
      constructor(cb: ResizeObserverCallback) {
        roCb = cb;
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
    const handle = attach(el, {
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
    roCb?.(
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
    globalThis.ResizeObserver = origRO;
    window.getComputedStyle = origGcs;
    el.remove();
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

    // <details> toggle MUST NOT cancel an active gesture, while modal <dialog> toggle MUST cancel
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
    window.requestAnimationFrame = (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    window.cancelAnimationFrame = () => {
      rafQueue.length = 0;
    };

    const timestamps: number[] = [];
    const handle = attach(el, {
      sensors: [pointerSensor()],
      plugins: [rafSchedulePlugin()],
      gestures: pan({
        axis: 'both',
        slopPx: 4,
        onChange: (p) => timestamps.push(p.timeStamp),
      }),
    });

    try {
      el.dispatchEvent(pe('pointerdown', 100, 100, 10));
      document.dispatchEvent(pe('pointermove', 112, 100, 20)); // began synchronously
      document.dispatchEvent(pe('pointermove', 120, 100, 30)); // queued in rAF
      handle.trigger({ action: 'nudge', deltaX: 5, deltaY: 0 }, { timeStamp: 40, isTrusted: true });
      for (const cb of rafQueue.splice(0)) cb(50);
      expect(timestamps).toEqual([20, 30, 40]);
    } finally {
      handle.dispose();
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
    const handle = attachSurface(el, {
      gestures: edge({ edge: 'left', edgeWidthPx: 30, slopPx: 8, onChange: (p) => deltas.push(p.totalX) }),
    });

    try {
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
      handle.dispose();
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
    window.ResizeObserver = mockRO as unknown as typeof ResizeObserver;
    window.matchMedia = ((q: string) => {
      mqCount++;
      return origMatchMedia.call(window, q);
    }) as typeof window.matchMedia;

    const els = Array.from({ length: 10 }, () => {
      const d = document.createElement('div');
      document.body.appendChild(d);
      return d;
    });
    const handles = els.map((d) => attachSurface(d, { gestures: [pan({ axis: 'x' }), tap()] }));
    try {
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

  it('cleans up shared hubs on initial throw, skips disposed subscribers during hub dispatch, and isolates DocumentDispatcher errors (R5, R19b, R19c)', () => {
    // 1. observeReducedMotion must NOT leak MediaQueryList listener if initial onChange throws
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

    // 2. If subscriber 1 unsubscribes subscriber 2 synchronously during change dispatch, subscriber 2 must NOT fire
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
    const hInner = attachSurface(elInner, {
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
    const hOuter = attachSurface(elOuter, {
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
    // Single pointerup(pointerId: 1) triggers inner's throw; outer MUST still receive the same pointerup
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
    hInner.dispose();
    hOuter.dispose();
    elOuter.remove();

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
    // Calling stale unreg1 a second time must NOT purge unreg2's active claim
    unreg1();
    expect(coord.activeEpochCount).toBe(1);
    unreg2();
    box.remove();
  });

  it('suppresses unpaired onCancel on coordinator denial (Cross-Pkg R1), isolates multi-handle same-element wheel events (Cross-Pkg R2), and rebinds trackpadSensor on re-entrant update (DOM R2)', () => {
    // 1. Cross-Pkg R1: denied 'began' behind a coordinator barrier must NOT emit unpaired onCancel or cancelled snapshot
    const el1 = document.createElement('div');
    document.body.appendChild(el1);
    let starts = 0;
    let cancels = 0;
    const emits: string[] = [];
    const h1 = attachSurface(el1, {
      gestures: [
        pan({
          slopPx: 2,
          onStart: () => { starts++; },
          onCancel: () => { cancels++; },
        }),
      ],
      onEmit: (snap) => emits.push(snap.state),
    });
    const coord = getDocumentCoordinator(document);
    const otherId = 'barrier-holder' as unknown as SurfaceId;
    const unregOther = coord.registerSurface(document.body, otherId, { onPreempt: () => {}, onDeny: () => {}, onYieldReceive: () => {} });
    let blockedEpoch: ContactEpoch | undefined;
    const origClaim = coord.claim.bind(coord);
    const spy = vi.spyOn(coord, 'claim').mockImplementation((ep, sId, opts) => {
      if (sId === h1.session.surfaceId) {
        blockedEpoch = ep;
        coord.registerBarrier(ep, otherId);
      }
      return origClaim(ep, sId, opts);
    });
    try {
      el1.dispatchEvent(pe('pointerdown', 0, 0, 0, { pointerId: 1 }));
      document.dispatchEvent(pe('pointermove', 25, 0, 16, { pointerId: 1 }));
    } finally {
      spy.mockRestore();
    }
    expect(blockedEpoch).toBeDefined();
    expect(starts).toBe(0);
    expect(cancels).toBe(0);
    expect(emits).toEqual([]);
    if (blockedEpoch !== undefined) coord.releaseBarrier(blockedEpoch, otherId);
    unregOther();
    h1.dispose();
    el1.remove();

    // 2. Cross-Pkg R2: two sibling attachSurface handles on the SAME element (pinch + vertical pan) must NOT black-hole wheel scroll
    const el2 = document.createElement('div');
    document.body.appendChild(el2);
    let panWheelDeltas = 0;
    const hPinch = attachSurface(el2, { gestures: [pinch()] });
    const hPan = attachSurface(el2, {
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
    hPinch.dispose();
    hPan.dispose();
    el2.remove();

    // 3. DOM R2: re-enabling pan inside onCancel during trackpadSensor syncBinding must keep wheel listener active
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
    const h3 = attachSurface(el3, {
      gestures: [
        makeReenablingPan(() => {
          h3.session.updateOptions({ gestures: [makeReenablingPan()] });
        }),
      ],
    });
    el3.dispatchEvent(new WheelEvent('wheel', { deltaX: 0, deltaY: 20, bubbles: true, cancelable: true }));
    const beforeReconfig = wheelAfterReenable;
    h3.session.updateOptions({ gestures: [tap()] });
    el3.dispatchEvent(new WheelEvent('wheel', { deltaX: 0, deltaY: 20, bubbles: true, cancelable: true }));
    expect(wheelAfterReenable).toBeGreaterThan(beforeReconfig);
    h3.dispose();
    el3.remove();
  });

  it('prevents hover/wheel recognizers from claiming child epochs or wiping text selection, auto-binds lazy hover for withPalmGuard, and shares webkitGesture/a11y/forceTouch across sibling handles', async () => {
    const { withPalmGuard } = await import('@gestures/recognizers');
    const { forceTouchSensor, simultaneous, webkitGestureSensor } = await import('../src/index.js');

    // 1. Cross-Pkg C1: live hover/wheel recognizer on parent does NOT claim child direct ContactEpoch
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
    const hParent = attachSurface(parent, {
      gestures: [simultaneous(hoverLive, pan({ axis: 'x', slopPx: 10 }))],
    });
    const hChild = attachSurface(child, {
      gestures: [tap({ onRecognize: () => { childTaps++; } })],
    });
    // Hover on parent makes hoverLive active (session.isActive === true)
    const hoverEv1 = new PointerEvent('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 0, clientX: 5, clientY: 5, bubbles: true });
    Object.defineProperty(hoverEv1, 'timeStamp', { value: 100_000 });
    parent.dispatchEvent(hoverEv1);
    expect(hParent.session.isActive).toBe(true);
    // Clicking child must NOT be denied by parent's live hover recognizer
    child.dispatchEvent(pe('pointerdown', 10, 10, 100_020));
    document.dispatchEvent(pe('pointerup', 10, 10, 100_030));
    expect(childTaps).toBe(1);
    hParent.dispose();
    hChild.dispose();
    parent.remove();

    // 2. Cross-Pkg R2: live hover/wheel recognizer must NOT wipe active user text selection or lock document user-select
    const selEl = document.createElement('div');
    document.body.appendChild(selEl);
    const removeAllRanges = vi.fn();
    const origGetSel = document.getSelection;
    document.getSelection = (() => ({ isCollapsed: false, removeAllRanges })) as unknown as typeof document.getSelection;
    const hSel = attachSurface(selEl, {
      gestures: [simultaneous(hoverLive, pan({ axis: 'both', acceptWheel: true }))],
    });
    try {
      const hoverEv2 = new PointerEvent('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 0, clientX: 5, clientY: 5, bubbles: true });
      Object.defineProperty(hoverEv2, 'timeStamp', { value: 200_000 });
      selEl.dispatchEvent(hoverEv2);
      selEl.dispatchEvent(new WheelEvent('wheel', { deltaX: 0, deltaY: 20, bubbles: true, cancelable: true }));
      expect(removeAllRanges).not.toHaveBeenCalled();
      expect(document.documentElement.style.getPropertyValue('user-select')).toBe('');
    } finally {
      document.getSelection = origGetSel;
      hSel.dispose();
      selEl.remove();
    }

    // 3. Cross-Pkg R6: attachSurface with withPalmGuard(pan()) automatically receives pen hover frames (while plain surface binds no hover listener)
    const plainEl = document.createElement('div');
    const addSpy = vi.spyOn(plainEl, 'addEventListener');
    const hPlain = attachSurface(plainEl, { gestures: [pan()] });
    expect(addSpy.mock.calls.some(([type]) => type === 'pointermove')).toBe(false);
    hPlain.dispose();
    addSpy.mockRestore();

    const inkEl = document.createElement('div');
    document.body.appendChild(inkEl);
    let touchPanStarts = 0;
    const hInk = attachSurface(inkEl, {
      gestures: [withPalmGuard(pan({ slopPx: 4, onStart: () => { touchPanStarts++; } }), { penCooldownMs: 300 })],
    });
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
    hInk.dispose();
    inkEl.remove();

    // 4. DOM R1 & R2: sibling handles on the same element share webkitGestureSensor, a11ySensor, and forceTouchSensor
    const sibEl = document.createElement('div');
    document.body.appendChild(sibEl);
    const origGestureEvent = (window as unknown as Record<string, unknown>)['GestureEvent'];
    (window as unknown as Record<string, unknown>)['GestureEvent'] = function GestureEvent() {};
    try {
      let sibPinches = 0;
      let sibTapsA = 0;
      let sibTapsB = 0;
      let sibForcesA = 0;
      let sibForcesB = 0;
      const hSibA = attachSurface(sibEl, {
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
                return { state: 'began' as const, payload: f.force };
              }
              return { state: 'idle' as const };
            },
          },
        ],
      });
      const hSibB = attachSurface(sibEl, {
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
                return { state: 'began' as const, payload: f.force };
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

      // Orphan AT click reaches BOTH sibling handles on the same element
      const atClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 });
      sibEl.dispatchEvent(atClick);
      expect(sibTapsA).toBe(1);
      expect(sibTapsB).toBe(1);

      // Force touch reaches BOTH sibling handles on the same element
      const fc = new MouseEvent('webkitmouseforcechanged', { bubbles: true, buttons: 1 });
      Object.defineProperty(fc, 'webkitForce', { value: 1.5 });
      sibEl.dispatchEvent(fc);
      expect(sibForcesA).toBeGreaterThan(0);
      expect(sibForcesB).toBeGreaterThan(0);

      hSibA.dispose();
      hSibB.dispose();
    } finally {
      if (origGestureEvent === undefined) delete (window as unknown as Record<string, unknown>)['GestureEvent'];
      else (window as unknown as Record<string, unknown>)['GestureEvent'] = origGestureEvent;
      sibEl.remove();
    }
  });

  it('prevents semantic nudge poisoning, preserves 1F->2F escalation on mixed child, clears Windows AltGr CTRL_BIT, re-syncs IMG projector on load, shares a11y keydown across siblings, and yields selection during live hover', async () => {
    const { rotate } = await import('@gestures/recognizers');
    const { contentRectProjector } = await import('../src/projectors.js');
    const { selectionArbiterPlugin, simultaneous } = await import('../src/index.js');
    const { acquireKeyModifiers, CTRL_BIT } = await import('../src/sensor-state.js');

    // 1. Cross-Pkg C1: one-shot semantic nudge must NOT poison coordinatorPlugin or surfacePolicyPlugin on the next direct drag
    const pEl = document.createElement('div');
    const cEl = document.createElement('div');
    pEl.appendChild(cEl);
    document.body.appendChild(pEl);
    let pDragCount = 0;
    let cDragCount = 0;
    const hp = attachSurface(pEl, { gestures: [pan({ axis: 'x', slopPx: 4, onChange: () => { pDragCount++; } })] });
    const hc = attachSurface(cEl, { gestures: [pan({ axis: 'x', slopPx: 4, onChange: () => { cDragCount++; } })] });
    // Trigger one-shot semantic nudge on child
    hc.trigger({ action: 'nudge', deltaX: 10, deltaY: 0 });
    cDragCount = pDragCount = 0;
    // Direct drag on child must still claim ownership in coordinatorPlugin (blocking parent) and lock root user-select
    cEl.dispatchEvent(pe('pointerdown', 0, 0, 10));
    document.dispatchEvent(pe('pointermove', 30, 0, 26));
    expect(cDragCount).toBeGreaterThan(0);
    expect(pDragCount).toBe(0);
    expect(document.documentElement.style.getPropertyValue('user-select')).toBe('none');
    document.dispatchEvent(pe('pointerup', 30, 0, 40));
    hp.dispose();
    hc.dispose();
    pEl.remove();

    // 2. DOM R1: 1F->2F subtree escalation succeeds when child combines [pan(), rotate()]
    const escParent = document.createElement('div');
    const escChild = document.createElement('div');
    escParent.appendChild(escChild);
    document.body.appendChild(escParent);
    let parentPinches = 0;
    const hEscP = attachSurface(escParent, { gestures: [pinch({ scaleSlop: 0.01, onChange: () => { parentPinches++; } })] });
    const hEscC = attachSurface(escChild, { gestures: [pan({ axis: 'x', slopPx: 4 }), rotate({ angleSlopRad: 0.5 })] });
    escChild.dispatchEvent(pe('pointerdown', 0, 0, 100, { pointerId: 1, pointerType: 'touch', isPrimary: true }));
    document.dispatchEvent(pe('pointermove', 20, 0, 116, { pointerId: 1, pointerType: 'touch', isPrimary: true }));
    // Finger 2 lands on child -> must claim with activeMinContacts (1), allowing parent pinch (2) to escalate!
    escChild.dispatchEvent(pe('pointerdown', 100, 0, 120, { pointerId: 2, pointerType: 'touch', isPrimary: false }));
    document.dispatchEvent(pe('pointermove', 160, 0, 136, { pointerId: 2, pointerType: 'touch', isPrimary: false }));
    expect(parentPinches).toBeGreaterThan(0);
    hEscP.dispose();
    hEscC.dispose();
    escParent.remove();

    // 3. DOM R2: Windows AltGr (AltGraph with ctrlKey: true) must NOT leave CTRL_BIT stuck after release
    const [getMask, releaseMods] = acquireKeyModifiers(document);
    try {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'AltGraph', ctrlKey: true, altKey: true }));
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'AltGraph', ctrlKey: false, altKey: false }));
      expect(getMask() & CTRL_BIT).toBe(0);
    } finally {
      releaseMods();
    }

    // 4. DOM R3: viewportMetricsPlugin re-syncs contentRectProjector when <img> finishes loading
    const img = document.createElement('img');
    document.body.appendChild(img);
    const proj = contentRectProjector(img, { fit: 'contain' });
    const syncSpy = vi.spyOn(proj, 'sync');
    const hImg = attachSurface(img, { gestures: [pinch()], projector: proj });
    syncSpy.mockClear();
    img.dispatchEvent(new Event('load'));
    expect(syncSpy).toHaveBeenCalled();
    hImg.dispose();
    img.remove();

    // 5. Cross-Pkg R1: sibling handles on the same element share a11ySensor keydown without starving each other
    const kbEl = document.createElement('div');
    document.body.appendChild(kbEl);
    let kbPan = 0;
    const hKb1 = attachSurface(kbEl, { gestures: [pinch()] });
    const hKb2 = attachSurface(kbEl, { gestures: [pan({ axis: 'x', onChange: () => { kbPan++; } })] });
    kbEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    expect(kbPan).toBe(1);
    hKb1.dispose();
    hKb2.dispose();
    kbEl.remove();

    // 6. Cross-Pkg R2: selectionArbiterPlugin yields on selectionchange even while hover recognizer is live
    const txtEl = document.createElement('div');
    txtEl.textContent = 'selectable text';
    document.body.appendChild(txtEl);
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
    const hSel = attachSurface(txtEl, {
      plugins: [selectionArbiterPlugin()],
      gestures: [simultaneous(hoverRec, pan({ axis: 'x', slopPx: 10, onStart: () => { dragStarted = true; } }))],
    });
    const origGetSel = document.getSelection;
    const removeAllRanges = vi.fn();
    try {
      const hv = new PointerEvent('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 0, clientX: 2, clientY: 2, bubbles: true });
      Object.defineProperty(hv, 'timeStamp', { value: 300_000 });
      txtEl.dispatchEvent(hv);
      expect(hSel.session.isActive).toBe(true);
      // Start a mouse drag on blank space, then native selection expands during slop window -> selectionchange MUST yield
      txtEl.dispatchEvent(pe('pointerdown', 0, 0, 300_010));
      document.getSelection = (() => ({
        isCollapsed: false,
        anchorNode: txtEl.firstChild,
        focusNode: txtEl.firstChild,
        rangeCount: 0,
        removeAllRanges,
      })) as unknown as typeof document.getSelection;
      document.dispatchEvent(new Event('selectionchange'));
      // Moving past slop must NOT start pan or wipe user selection
      document.dispatchEvent(pe('pointermove', 40, 0, 300_026));
      expect(dragStarted).toBe(false);
      expect(removeAllRanges).not.toHaveBeenCalled();
    } finally {
      document.getSelection = origGetSel;
      hSel.dispose();
      txtEl.remove();
    }

    // 7. DOM R1 (Round 6): focusable pan-only surface does NOT preventDefault/claim Space or block ancestor tap
    const tapAnc = document.createElement('div');
    const panChild = document.createElement('div');
    panChild.tabIndex = 0;
    tapAnc.appendChild(panChild);
    document.body.appendChild(tapAnc);
    let ancTaps = 0;
    const hAncTap = attachSurface(tapAnc, { gestures: [tap({ onRecognize: () => { ancTaps++; } })] });
    const hPanOnly = attachSurface(panChild, { gestures: [pan({ axis: 'x' })] });
    const spaceEv = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    panChild.dispatchEvent(spaceEv);
    expect(ancTaps).toBe(1);
    expect(spaceEv.defaultPrevented).toBe(true);
    hAncTap.dispose();
    // With no tappable ancestor, Space on pan-only surface must NOT be prevented (preserves native page scroll)
    const spaceEv2 = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    panChild.dispatchEvent(spaceEv2);
    expect(spaceEv2.defaultPrevented).toBe(false);
    hPanOnly.dispose();
    tapAnc.remove();

    // 8. Cross-Pkg R1 (Round 6): nested child pan({ pointers: 2 }) escalates 1F->2F over active 1F pan() parent
    const p1f = document.createElement('div');
    const c2f = document.createElement('div');
    p1f.appendChild(c2f);
    document.body.appendChild(p1f);
    let child2fPans = 0;
    const hP1f = attachSurface(p1f, { gestures: [pan({ axis: 'x', slopPx: 4 })] });
    const hC2f = attachSurface(c2f, { gestures: [pan({ pointers: 2, axis: 'x', slopPx: 4, onChange: () => { child2fPans++; } })] });
    c2f.dispatchEvent(pe('pointerdown', 0, 0, 500, { pointerId: 1, pointerType: 'touch', isPrimary: true }));
    document.dispatchEvent(pe('pointermove', 20, 0, 516, { pointerId: 1, pointerType: 'touch', isPrimary: true }));
    // Finger 2 lands on child -> parent claims ep2 (denying child), then 2F move must re-seed child pan(2F) and escalate
    c2f.dispatchEvent(pe('pointerdown', 80, 0, 520, { pointerId: 2, pointerType: 'touch', isPrimary: false }));
    document.dispatchEvent(pe('pointermove', 30, 0, 532, { pointerId: 1, pointerType: 'touch', isPrimary: true }));
    document.dispatchEvent(pe('pointermove', 110, 0, 548, { pointerId: 2, pointerType: 'touch', isPrimary: false }));
    expect(child2fPans).toBeGreaterThan(0);
    hP1f.dispose();
    hC2f.dispose();
    p1f.remove();

    // 9. Cross-Pkg R1 (Round 7): idle Escape keydown must NOT preventDefault() or block ancestor active gesture cancellation
    const escAnc = document.createElement('div');
    const escChildIdle = document.createElement('div');
    escChildIdle.tabIndex = 0;
    escAnc.appendChild(escChildIdle);
    document.body.appendChild(escAnc);
    let ancCancelled = false;
    const hAncActive = attachSurface(escAnc, {
      gestures: [pan({ axis: 'x', slopPx: 4, onCancel: () => { ancCancelled = true; } })],
    });
    const hChildIdle = attachSurface(escChildIdle, { gestures: [pan({ axis: 'x' })] });
    // Idle surface alone: Escape must NOT be prevented (preserves native <dialog>/[popover]/bindDismiss)
    const idleEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    escChildIdle.dispatchEvent(idleEsc);
    expect(idleEsc.defaultPrevented).toBe(false);
    // Start active drag on ancestor, then press Escape on idle child: must bubble to ancestor and cancel it
    escAnc.dispatchEvent(pe('pointerdown', 0, 0, 600));
    document.dispatchEvent(pe('pointermove', 30, 0, 616));
    const activeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    escChildIdle.dispatchEvent(activeEsc);
    expect(ancCancelled).toBe(true);
    expect(activeEsc.defaultPrevented).toBe(true);
    hAncActive.dispose();
    hChildIdle.dispose();
    escAnc.remove();

    // 10. Cross-Pkg R1 (Round 8): a11ySensor must gate preventDefault + claimedIndirectOwner on actual
    // semantic commitment (not static policy flags): pinch() child inside rotate() ancestor must let `[`/`]`
    // bubble to rotate(), and pan({ acceptSemantic: false }) must not prevent/claim Arrow keys.
    const rotAnc = document.createElement('div');
    const pinchChild = document.createElement('div');
    pinchChild.tabIndex = 0;
    rotAnc.appendChild(pinchChild);
    document.body.appendChild(rotAnc);
    let ancRotates = 0;
    const hRotAnc = attachSurface(rotAnc, {
      gestures: [rotate({ onChange: () => { ancRotates++; } })],
    });
    const hPinchChild = attachSurface(pinchChild, { gestures: [pinch({})] });
    const rotKeyEv = new KeyboardEvent('keydown', { key: ']', bubbles: true, cancelable: true });
    pinchChild.dispatchEvent(rotKeyEv);
    expect(ancRotates).toBe(1);
    expect(rotKeyEv.defaultPrevented).toBe(true);
    hRotAnc.dispose();
    hPinchChild.dispose();
    rotAnc.remove();

    const noSemPanEl = document.createElement('div');
    noSemPanEl.tabIndex = 0;
    document.body.appendChild(noSemPanEl);
    const hNoSemPan = attachSurface(noSemPanEl, { gestures: [pan({ axis: 'x', acceptSemantic: false })] });
    const arrowEv = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
    noSemPanEl.dispatchEvent(arrowEv);
    expect(arrowEv.defaultPrevented).toBe(false);
    hNoSemPan.dispose();
    noSemPanEl.remove();

    // 11. Cross-Pkg Critical (Round 9): denied nested 2F parent must NOT call setPointerCapture()
    // before DocumentCoordinator approves the claim (prevents stealing capture & lostpointercapture on child).
    const capParent = document.createElement('div');
    const capChild = document.createElement('div');
    capParent.appendChild(capChild);
    document.body.appendChild(capParent);
    let parentCaptures = 0;
    capParent.setPointerCapture = () => { parentCaptures++; };
    capChild.setPointerCapture = () => {};
    let childPinchChanges = 0;
    const hCapP = attachSurface(capParent, { gestures: [pinch({ scaleSlop: 0.05 })] });
    const hCapC = attachSurface(capChild, { gestures: [pinch({ scaleSlop: 0.05, onChange: () => { childPinchChanges++; } })] });
    capChild.dispatchEvent(pe('pointerdown', 0, 0, 700, { pointerId: 10, pointerType: 'touch', isPrimary: true }));
    capChild.dispatchEvent(pe('pointerdown', 100, 0, 704, { pointerId: 11, pointerType: 'touch', isPrimary: false }));
    document.dispatchEvent(pe('pointermove', 0, 0, 716, { pointerId: 10, pointerType: 'touch', isPrimary: true }));
    document.dispatchEvent(pe('pointermove', 130, 0, 720, { pointerId: 11, pointerType: 'touch', isPrimary: false }));
    // Continued 2F movement after child wins: parent re-enters possible and gets denied; must never steal capture
    document.dispatchEvent(pe('pointermove', 0, 0, 732, { pointerId: 10, pointerType: 'touch', isPrimary: true }));
    document.dispatchEvent(pe('pointermove', 180, 0, 736, { pointerId: 11, pointerType: 'touch', isPrimary: false }));
    expect(childPinchChanges).toBeGreaterThan(0);
    expect(parentCaptures).toBe(0);
    hCapP.dispose();
    hCapC.dispose();
    capParent.remove();

    // 12. Cross-Pkg Required (Round 9): calling handle.update({ projector: undefined }) mid-drag when projector
    // is unchanged must NOT trigger a synchronous getBoundingClientRect() reflow.
    const reflowEl = document.createElement('div');
    document.body.appendChild(reflowEl);
    const hReflow = attachSurface(reflowEl, { gestures: [pan({ axis: 'x', slopPx: 4 })] });
    reflowEl.dispatchEvent(pe('pointerdown', 0, 0, 800, { pointerId: 20 }));
    document.dispatchEvent(pe('pointermove', 20, 0, 816, { pointerId: 20 }));
    const rectSpy = vi.spyOn(reflowEl, 'getBoundingClientRect');
    hReflow.update({ gestures: [pan({ axis: 'x', slopPx: 4 })], projector: undefined });
    expect(rectSpy).not.toHaveBeenCalled();
    document.dispatchEvent(pe('pointerup', 20, 0, 832, { pointerId: 20 }));
    hReflow.dispose();
    reflowEl.remove();

    // 13. DOM Required (Round 9): cancelling an active direct recognizer during a non-direct dispatch
    // must clear activeDirect so root user-select lock does not stay stuck while a non-direct gesture continues.
    const mixEl = document.createElement('div');
    document.body.appendChild(mixEl);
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
    const hMix = attachSurface(mixEl, {
      gestures: simultaneous(directCancelsOnIndirect, pinch({})),
    });
    mixEl.dispatchEvent(pe('pointerdown', 0, 0, 900, { pointerId: 30, pointerType: 'mouse' }));
    document.dispatchEvent(pe('pointermove', 20, 0, 916, { pointerId: 30, pointerType: 'mouse' }));
    expect(document.documentElement.style.userSelect).toBe('none');
    // Indirect ctrl+wheel pinch begins and cancels the direct recognizer during the non-direct dispatch
    const wheelPinch = new WheelEvent('wheel', {
      deltaX: 0,
      deltaY: -20,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(wheelPinch, 'ctrlKey', { value: true });
    Object.defineProperty(wheelPinch, 'timeStamp', { value: 932 });
    mixEl.dispatchEvent(wheelPinch);
    expect(directLive).toBe(false);
    expect(hMix.session.isActive).toBe(true);
    expect(document.documentElement.style.userSelect).toBe('');
    document.dispatchEvent(pe('pointerup', 20, 0, 948, { pointerId: 30, pointerType: 'mouse' }));
    hMix.dispose();
    mixEl.remove();
  });
});
