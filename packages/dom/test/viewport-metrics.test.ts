// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type CoordinateProjector } from '@gestures/core';
import { pan, tap } from '@gestures/recognizers';
import {
  attach,
  coordinatorPlugin,
  inputGuardsPlugin,
  pointerSensor,
  surfacePolicyPlugin,
  viewportMetricsPlugin,
} from '../src/index.js';
import { getDocumentCoordinator } from '../src/coordinator.js';
import { getDocumentDispatcher } from '../src/dispatcher.js';
import { applySurfacePolicy } from '../src/policy.js';
import { getElementState } from '../src/sensor-state.js';
import { makePointer, pe } from './dom-test-helpers.js';

const origCssDesc = Object.getOwnPropertyDescriptor(globalThis, 'CSS');
const origCssSupports = globalThis.CSS?.supports;
const origVvDesc = Object.getOwnPropertyDescriptor(window, 'visualViewport');
const origRoDesc = Object.getOwnPropertyDescriptor(window, 'ResizeObserver');

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (origCssDesc) {
    Object.defineProperty(globalThis, 'CSS', origCssDesc);
    if (origCssSupports && globalThis.CSS) globalThis.CSS.supports = origCssSupports;
  } else {
    delete (globalThis as unknown as Record<string, unknown>)['CSS'];
  }
  if (origVvDesc) Object.defineProperty(window, 'visualViewport', origVvDesc);
  else delete (window as unknown as Record<string, unknown>)['visualViewport'];
  if (origRoDesc) Object.defineProperty(window, 'ResizeObserver', origRoDesc);
  else delete (window as unknown as Record<string, unknown>)['ResizeObserver'];
});

describe('SurfacePolicy, viewport metrics, inputGuardsPlugin, and DocumentCoordinator', () => {
  it('SurfacePolicy: RootSelectionLock (-webkit-user-select + selectstart), keyboard contextmenu, pen contextmenu, dblclick, middle-click, side buttons', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const lease = applySurfacePolicy(
      el,
      {
        claimPanX: true,
        suppressSelection: 'while-active',
        suppressTouchContextMenu: true,
        suppressNativeDrag: 'surface',
        suppressMiddleClickAutoscroll: true,
      },
      { suppressSideButtonNavigation: true },
    );

    // Activate drag -> acquires RootSelectionLock on documentElement
    const setPropSpy = vi.spyOn(document.documentElement.style, 'setProperty');
    lease.setActive(true);
    expect(document.documentElement.style.getPropertyValue('user-select')).toBe('none');
    expect(setPropSpy).toHaveBeenCalledWith('-webkit-user-select', 'none', '');
    const selEv = new Event('selectstart', { bubbles: true, cancelable: true });
    document.dispatchEvent(selEv);
    expect(selEv.defaultPrevented).toBe(true);

    // Deactivate drag -> releases RootSelectionLock cleanly
    lease.setActive(false);
    expect(document.documentElement.style.getPropertyValue('user-select')).toBe('');
    expect(document.documentElement.style.getPropertyValue('-webkit-user-select')).toBe('');
    setPropSpy.mockRestore();

    // Keyboard/AT contextmenu with pointerType === '' is never swallowed even after touch
    getElementState(el).lastPointerType = 'touch';
    const kbCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    Object.defineProperty(kbCtx, 'pointerType', { value: '' });
    el.dispatchEvent(kbCtx);
    expect(kbCtx.defaultPrevented).toBe(false);

    // Pen press-and-hold contextmenu IS suppressed
    const penCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    Object.defineProperty(penCtx, 'pointerType', { value: 'pen' });
    el.dispatchEvent(penCtx);
    expect(penCtx.defaultPrevented).toBe(true);

    // 'while-active' allows idle double-click word selection, but blocks double-click while active
    const idleDblDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, detail: 2 });
    el.dispatchEvent(idleDblDown);
    expect(idleDblDown.defaultPrevented).toBe(false);
    lease.setActive(true);
    const activeDblDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, detail: 2 });
    el.dispatchEvent(activeDblDown);
    expect(activeDblDown.defaultPrevented).toBe(true);
    lease.setActive(false);

    // Middle-click autoscroll suppressed
    const midDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 1 });
    el.dispatchEvent(midDown);
    expect(midDown.defaultPrevented).toBe(true);

    // Side mouse buttons (3 & 4) navigation suppressed
    const sideUp = new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 3 });
    el.dispatchEvent(sideUp);
    expect(sideUp.defaultPrevented).toBe(true);

    lease.release();
    el.remove();
  });

  it('viewportMetricsPlugin defers projector.invalidate() while active without synchronous pointerup reflow, maps vertical writing-mode ResizeObserver axes, and inputGuardsPlugin scopes IME blocking to composing target', () => {
    const el = document.createElement('div');
    const input = document.createElement('input');
    const sendBtn = document.createElement('button');
    el.appendChild(input);
    document.body.append(el, sendBtn);

    const invalidate = vi.fn();
    const syncSpy = vi.fn();
    const panStarts = vi.fn();
    const sendTaps = vi.fn();
    const handle = attach(el, {
      projector: {
        id: 'test-svp',
        projectPoint: (x, y) => ({ x, y }),
        projectDelta: (x1, y1, x2, y2) => ({ dx: x2 - x1, dy: y2 - y1 }),
        invalidate,
        sync: syncSpy,
      },
      sensors: [pointerSensor()],
      plugins: [viewportMetricsPlugin(), inputGuardsPlugin()],
      gestures: pan({ axis: 'both', slopPx: 4, onStart: panStarts }),
    });
    const sendHandle = attach(sendBtn, {
      sensors: [pointerSensor()],
      plugins: [inputGuardsPlugin()],
      gestures: tap({ onRecognize: sendTaps }),
    });

    // Pointerdown starting inside nested <input> yields cleanly (never starts parent pan)
    input.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 10 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, buttons: 1, timeStamp: 20 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, buttons: 0, timeStamp: 30 }));
    expect(panStarts).not.toHaveBeenCalled();

    // Active IME composition in `input` blocks `input` gestures, but DOES not block external `sendBtn` tap
    input.dispatchEvent(new Event('compositionstart', { bubbles: true, composed: true }));
    sendBtn.dispatchEvent(pe('pointerdown', { pointerId: 9, pointerType: 'touch', isPrimary: true, clientX: 5, clientY: 5, buttons: 1, timeStamp: 40 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 9, pointerType: 'touch', isPrimary: true, clientX: 5, clientY: 5, buttons: 0, timeStamp: 55 }));
    expect(sendTaps).toHaveBeenCalledTimes(1);
    input.dispatchEvent(new Event('compositionend', { bubbles: true, composed: true }));

    // Detached IME target auto-resets composing so surface never permanently deadlocks
    const tempInput = document.createElement('input');
    document.body.appendChild(tempInput);
    tempInput.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    tempInput.remove();
    el.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 200 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 25, clientY: 0, buttons: 1, timeStamp: 216 }));
    expect(panStarts).toHaveBeenCalledTimes(1);

    // window resize/scroll while drag is active defers projector.invalidate() until pointerup,
    // and pointerup must not synchronously invoke projector.sync() / getBoundingClientRect() forced reflow
    invalidate.mockClear();
    syncSpy.mockClear();
    const rectSpy = vi.spyOn(el, 'getBoundingClientRect');
    window.dispatchEvent(new Event('resize'));
    expect(invalidate).not.toHaveBeenCalled();
    document.dispatchEvent(pe('pointerup', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 25, clientY: 0, buttons: 0, timeStamp: 232 }));
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(syncSpy).not.toHaveBeenCalled();
    expect(rectSpy).not.toHaveBeenCalled();
    rectSpy.mockRestore();

    sendHandle.dispose();
    handle.dispose();
    sendBtn.remove();
    el.remove();
  });

  it('maps vertical writing-mode ResizeObserver axes and flushes WebKit post-mount touch-action in rAF', () => {
    // 1. Vertical writing-mode swaps ResizeObserver borderBoxSize inlineSize (height) and blockSize (width)
    let roCallback: ResizeObserverCallback | null = null;
    const origRO = globalThis.ResizeObserver;
    class MockRO {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    Object.defineProperty(window, 'ResizeObserver', { value: MockRO, configurable: true });
    const boxEl = document.createElement('div');
    document.body.appendChild(boxEl);

    const vHandle = attach(boxEl, {
      sensors: [pointerSensor()],
      plugins: [viewportMetricsPlugin()],
      gestures: pan(),
    });
    const metricsSpy = vi.spyOn(vHandle.session, 'updateMetrics');
    expect(roCallback).not.toBeNull();
    const triggerRo: ResizeObserverCallback = roCallback ?? (() => {});
    triggerRo(
      [
        {
          target: boxEl,
          borderBoxSize: [{ inlineSize: 500, blockSize: 120 }],
          contentBoxSize: [{ inlineSize: 500, blockSize: 120 }],
          devicePixelContentBoxSize: [],
          contentRect: { width: 500, height: 120, x: 0, y: 0, top: 0, left: 0, right: 500, bottom: 120, toJSON: () => ({}) },
        },
      ],
      new MockRO(() => {}) as unknown as ResizeObserver,
    );
    expect(metricsSpy).toHaveBeenCalledTimes(1);
    expect(metricsSpy).toHaveBeenCalledWith(expect.objectContaining({ width: 500, height: 120 }));
    vHandle.dispose();
    boxEl.remove();
    Object.defineProperty(window, 'ResizeObserver', { value: origRO, configurable: true });

    // 2. Dynamic post-mount touch-action mutation on WebKit schedules a coalesced rAF flush
    const origSupports = globalThis.CSS?.supports;
    const cssObj = (globalThis.CSS ??= {} as typeof CSS);
    cssObj.supports = ((prop: string, val?: string) => prop === '-webkit-touch-callout' && val === 'none') as typeof CSS.supports;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 777);
    const cafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    const pEl = document.createElement('div');
    document.body.appendChild(pEl);
    const lease = applySurfacePolicy(pEl, { suppressDoubleTapZoom: true });
    // Initial mount must not schedule a spurious rAF
    expect(rafSpy).not.toHaveBeenCalled();
    // Post-mount touch-action transition ('manipulation' -> 'none') schedules one coalesced rAF flush
    lease.update({ claimPinchZoom: true });
    lease.update({ claimPanX: true });
    expect(rafSpy).toHaveBeenCalledTimes(1);
    lease.release();
    expect(cafSpy).toHaveBeenCalledWith(777);
    pEl.remove();
    rafSpy.mockRestore();
    cafSpy.mockRestore();
    if (origSupports) cssObj.supports = origSupports;
  });

  it('inputGuardsPlugin ignores non-modal dialog toggle and tracks same-tick showModal(); viewportMetricsPlugin defers during mouse press and falls back without scrollend', () => {
    vi.useFakeTimers();
    const box = document.createElement('div');
    document.body.appendChild(box);

    // non-modal <dialog> toggle must not cancel active drag
    let cancelled = false;
    const hBox = attach(box, {
      gestures: pan({ slopPx: 0, onCancel: () => { cancelled = true; } }),
      sensors: [pointerSensor()],
      plugins: [inputGuardsPlugin()],
    });
    box.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 10 }));
    document.dispatchEvent(makePointer('pointermove', { clientX: 20, clientY: 0, timeStamp: 20 }));
    const nonModal = document.createElement('dialog');
    document.body.appendChild(nonModal);
    const toggleEv = Object.assign(new Event('toggle', { bubbles: false }), { newState: 'open' });
    nonModal.dispatchEvent(toggleEv);
    expect(cancelled).toBe(false);
    document.dispatchEvent(makePointer('pointerup', { clientX: 20, clientY: 0, timeStamp: 30 }));
    nonModal.remove();

    // same-tick stacked modal B opened before toggle fires must block pointers inside earlier modal A
    const modalA = document.createElement('dialog');
    const modalB = document.createElement('dialog');
    const btnInA = document.createElement('div');
    modalA.appendChild(btnInA);
    document.body.appendChild(modalA);
    document.body.appendChild(modalB);
    modalA.matches = (sel: string) => sel === ':modal';
    modalB.matches = (sel: string) => sel === ':modal';
    // Register modalA via toggle first
    modalA.dispatchEvent(Object.assign(new Event('toggle'), { newState: 'open' }));
    // Now modalB opens synchronously (before its toggle event fires); stub querySelectorAll to return [modalA, modalB]
    const origQsa = document.querySelectorAll.bind(document);
    vi.spyOn(document, 'querySelectorAll').mockImplementation((sel: string) =>
      sel === 'dialog:modal' ? ([modalA, modalB] as unknown as NodeListOf<Element>) : origQsa(sel),
    );
    const blockedInA = getDocumentDispatcher(document).isBlocked(makePointer('pointerdown', {}), btnInA);
    expect(blockedInA).toBe(true);
    vi.restoreAllMocks();
    modalA.remove();
    modalB.remove();
    hBox.dispose();

    // viewportMetricsPlugin defers sync during mouse pointerdown before commit and falls back when scrollend is absent
    let syncCalls = 0;
    const proj: CoordinateProjector = {
      id: 'test',
      projectPoint: (x, y) => ({ x, y }),
      projectDelta: (x0, y0, x1, y1) => ({ dx: x1 - x0, dy: y1 - y0 }),
      invalidate: () => {},
      sync: () => {
        syncCalls++;
      },
    };
    const hVm = attach(box, {
      gestures: pan({ slopPx: 100 }),
      sensors: [pointerSensor()],
      projector: proj,
      plugins: [viewportMetricsPlugin()],
    });
    syncCalls = 0;
    // Active mouse press (not yet past 100px slop, so session.isActive is false)
    box.dispatchEvent(makePointer('pointerdown', { pointerType: 'mouse', clientX: 0, clientY: 0, timeStamp: 200 }));
    syncCalls = 0;
    document.dispatchEvent(new Event('scrollend'));
    expect(syncCalls).toBe(0); // Must defer during active mouse press!
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'mouse', clientX: 0, clientY: 0, timeStamp: 210 }));
    // Trigger scroll without scrollend (Safari < 26.2) -> fallback timer syncs once idle
    syncCalls = 0;
    document.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(200);
    expect(syncCalls).toBeGreaterThanOrEqual(1);
    hVm.dispose();
    box.remove();
  });

  it('viewportMetricsPlugin schedules fallback sync on visualViewport scroll when window has onscrollend but visualViewport does not', () => {
    vi.useFakeTimers();
    const prevOnScrollEnd = Object.getOwnPropertyDescriptor(window, 'onscrollend');
    const prevVvDesc = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const mockVv = Object.assign(new EventTarget(), { scale: 1, width: 800, height: 600, offsetLeft: 0, offsetTop: 0 });
    const el = document.createElement('div');
    let handle: ReturnType<typeof attach> | undefined;
    try {
      Object.defineProperty(window, 'onscrollend', { value: null, configurable: true });
      Object.defineProperty(window, 'visualViewport', { value: mockVv, configurable: true });
      document.body.appendChild(el);
      let syncCount = 0;
      const projector = {
        id: 'test-proj',
        invalidate() {},
        sync() { syncCount++; },
        projectPoint: (x: number, y: number) => ({ x, y }),
        projectDelta: (px: number, py: number, cx: number, cy: number) => ({ dx: cx - px, dy: cy - py }),
      };
      handle = attach(el, {
        gestures: pan(),
        projector,
        plugins: [viewportMetricsPlugin()],
      });
      const before = syncCount;
      // Dispatch visualViewport scroll (no scrollend will fire on vv)
      mockVv.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(150);
      expect(syncCount).toBeGreaterThan(before);
    } finally {
      handle?.dispose();
      el.remove();
      if (prevOnScrollEnd) Object.defineProperty(window, 'onscrollend', prevOnScrollEnd);
      else delete (window as unknown as Record<string, unknown>)['onscrollend'];
      if (prevVvDesc) Object.defineProperty(window, 'visualViewport', prevVvDesc);
      else delete (window as unknown as Record<string, unknown>)['visualViewport'];
      vi.useRealTimers();
    }
  });

  it('policy skips editable touch-action and treats contenteditable="false" as non-editable', () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    const hInput = attach(input, { plugins: [surfacePolicyPlugin()], gestures: pan({ axis: 'both' }) });
    expect(input.style.touchAction).toBe('');
    hInput.dispose();
    input.remove();

    const nonEdit = document.createElement('div');
    nonEdit.setAttribute('contenteditable', 'false');
    document.body.appendChild(nonEdit);
    const hNonEdit = attach(nonEdit, { plugins: [surfacePolicyPlugin()], gestures: pan({ axis: 'both' }) });
    expect(nonEdit.style.touchAction).toBe('none');
    hNonEdit.dispose();
    nonEdit.remove();
  });

  it('coordinatorPlugin uses leaveEpoch without erasing sibling parent epoch tracking', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    // Two surfaces observing same epoch: disposing child calls leaveEpoch without erasing parent's epoch tracking
    const coord = getDocumentCoordinator(document);
    let parentStarted = false;
    const hParent = attach(parent, {
      sensors: [pointerSensor()],
      plugins: [coordinatorPlugin()],
      gestures: pan({
        axis: 'both',
        slopPx: 4,
        onStart: () => {
          parentStarted = true;
        },
      }),
    });
    const hChild = attach(child, { sensors: [pointerSensor()], plugins: [coordinatorPlugin()], gestures: tap() });
    child.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 10 }));
    expect(coord.activeEpochCount).toBe(1);
    hChild.dispose();
    // Parent still holds its epoch observation after child leaves
    expect(coord.activeEpochCount).toBe(1);
    document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 40, clientY: 10, buttons: 1, timeStamp: 26 }));
    expect(parentStarted).toBe(true);
    document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 40, clientY: 10, buttons: 0, timeStamp: 42 }));
    expect(coord.activeEpochCount).toBe(0);

    hParent.dispose();
    parent.remove();
  });

  it('prunes disconnected modal dialogs inside inputGuardsPlugin toggle handler', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    let cancelled = false;
    const h = attach(el, {
      sensors: [pointerSensor()],
      plugins: [inputGuardsPlugin()],
      gestures: pan({ slopPx: 0, onCancel: () => { cancelled = true; } }),
    });
    const d1 = document.createElement('dialog');
    d1.matches = (sel: string) => sel === ':modal';
    document.body.appendChild(d1);
    d1.dispatchEvent(Object.assign(new Event('toggle'), { newState: 'open' }));
    // Remove d1 without firing a closing toggle event
    d1.remove();
    // Start a drag on el and trigger an unrelated dialog toggle -> must not cancel due to stale d1
    const d2 = document.createElement('dialog');
    document.body.appendChild(d2);
    el.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 10 }));
    document.dispatchEvent(makePointer('pointermove', { clientX: 20, clientY: 0, timeStamp: 20 }));
    d2.dispatchEvent(Object.assign(new Event('toggle'), { newState: 'closed' }));
    expect(cancelled).toBe(false);
    // Verify el is not blocked by removed d1
    expect(getDocumentDispatcher(document).isBlocked(makePointer('pointerdown', {}), el)).toBe(false);
    d2.remove();
    h.dispose();
    el.remove();
  });

  it('viewportMetricsPlugin swaps borderBoxSize under vertical-rl and syncs deferred post-stroke and transitionend/animationend', () => {
    vi.useFakeTimers();
    const el = document.createElement('div');
    document.body.appendChild(el);

    const origGcs = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((node: Element) => {
      const style = origGcs(node);
      return new Proxy(style, {
        get(target, prop) {
          if (prop === 'writingMode') return 'vertical-rl';
          if (prop === 'direction') return 'ltr';
          const val = Reflect.get(target, prop);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    });

    const roBox: { cb: ((entries: ResizeObserverEntry[]) => void) | null } = { cb: null };
    const origRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        roBox.cb = cb as unknown as (entries: ResizeObserverEntry[]) => void;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };

    let syncs = 0;
    const proj: CoordinateProjector = {
      id: 'local',
      projectPoint: (x, y) => ({ x, y }),
      projectDelta: (x0, y0, x1, y1) => ({ dx: x1 - x0, dy: y1 - y0 }),
      invalidate: () => {},
      sync: () => {
        syncs++;
      },
    };
    const handle = attach(el, {
      sensors: [pointerSensor()],
      projector: proj,
      plugins: [viewportMetricsPlugin()],
      gestures: pan({ slopPx: 0 }),
    });

    try {
      // Under vertical-rl, inlineSize is vertical height and blockSize is horizontal width
      roBox.cb?.([
        {
          target: el,
          borderBoxSize: [{ inlineSize: 300, blockSize: 120 }],
          contentRect: { width: 120, height: 300 },
        } as unknown as ResizeObserverEntry,
      ]);
      expect(handle.session.metrics.width).toBe(120);
      expect(handle.session.metrics.height).toBe(300);

      // Direct stroke end schedules deferred post-stroke rAF sync (no synchronous pointerup sync)
      el.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 10 }));
      document.dispatchEvent(makePointer('pointermove', { clientX: 10, clientY: 0, timeStamp: 20 }));
      syncs = 0;
      document.dispatchEvent(makePointer('pointerup', { clientX: 10, clientY: 0, timeStamp: 30 }));
      expect(syncs).toBe(0);
      while (rafQueue.length > 0) rafQueue.shift()?.(32);
      expect(syncs).toBe(1);

      // transitionend and animationend trigger idle sync
      syncs = 0;
      el.dispatchEvent(new Event('transitionend'));
      el.dispatchEvent(new Event('animationend'));
      expect(syncs).toBe(2);
    } finally {
      handle.dispose();
      el.remove();
      globalThis.ResizeObserver = origRO;
      window.requestAnimationFrame = origRaf;
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});
