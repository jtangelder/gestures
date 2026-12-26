// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ContactEpoch, type CoordinateProjector, type DirectContactFrame, type GestureSnapshot } from '@gestures/core';

const origRaf = window.requestAnimationFrame;
const origCaf = window.cancelAnimationFrame;
const origGetSelection = document.getSelection;
const origCssDesc = Object.getOwnPropertyDescriptor(globalThis, 'CSS');
const origCssSupports = globalThis.CSS?.supports;
const origCaretPosDesc = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint');
const origVvDesc = Object.getOwnPropertyDescriptor(window, 'visualViewport');
const origRoDesc = Object.getOwnPropertyDescriptor(window, 'ResizeObserver');
const origActiveElDesc = Object.getOwnPropertyDescriptor(document, 'activeElement');
const origVkDesc = Object.getOwnPropertyDescriptor(window.navigator, 'virtualKeyboard');

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.requestAnimationFrame = origRaf;
  window.cancelAnimationFrame = origCaf;
  document.getSelection = origGetSelection;
  if (origCssDesc) {
    Object.defineProperty(globalThis, 'CSS', origCssDesc);
    if (origCssSupports && globalThis.CSS) globalThis.CSS.supports = origCssSupports;
  } else {
    delete (globalThis as unknown as Record<string, unknown>)['CSS'];
  }
  if (origCaretPosDesc) Object.defineProperty(document, 'caretPositionFromPoint', origCaretPosDesc);
  else delete (document as unknown as Record<string, unknown>)['caretPositionFromPoint'];
  if (origVvDesc) Object.defineProperty(window, 'visualViewport', origVvDesc);
  else delete (window as unknown as Record<string, unknown>)['visualViewport'];
  if (origRoDesc) Object.defineProperty(window, 'ResizeObserver', origRoDesc);
  else delete (window as unknown as Record<string, unknown>)['ResizeObserver'];
  if (origActiveElDesc) Object.defineProperty(document, 'activeElement', origActiveElDesc);
  else delete (document as unknown as Record<string, unknown>)['activeElement'];
  if (origVkDesc) Object.defineProperty(window.navigator, 'virtualKeyboard', origVkDesc);
  else delete (window.navigator as unknown as Record<string, unknown>)['virtualKeyboard'];
});
import {
  pan,
  tap,
  type PanPayload,
} from '@gestures/recognizers';
import {
  attach,
  coordinatorPlugin,
  hoverSensor,
  inputGuardsPlugin,
  pointerSensor,
  rafSchedulePlugin,
  selectionArbiterPlugin,
  standardPlugins,
  surfacePolicyPlugin,
  viewportMetricsPlugin,
  viewportStabilizerPlugin,
} from '../src/index.js';
import { getDocumentCoordinator } from '../src/coordinator.js';
import { getDocumentDispatcher } from '../src/dispatcher.js';
import { dismissKeyboardWithoutJump, focusInputSynchronously, isPointInOrNearActiveSelection } from '../src/helpers.js';
import { applySurfacePolicy } from '../src/policy.js';
import { planarHomographyProjector } from '../src/projectors.js';
import { getCaretPoint, isPointDirectlyOnTextGlyph } from '../src/selection.js';
import { getElementState, normalizeWritingMode } from '../src/sensor-state.js';
import { createViewportKeyboardStabilizer } from '../src/viewport-stabilizer.js';
import { makePointer, pe, touchPe } from './dom-test-helpers.js';

describe('Selection arbiter, viewport metrics, keyboard stabilizer, and rAF scheduler', () => {
  it('selectionArbiterPlugin guards malformed handleSelector and throwing Range.intersectsNode', () => {
    const target = document.createElement('div');
    const child = document.createElement('span');
    child.textContent = 'hello';
    target.appendChild(child);
    document.body.appendChild(target);

    const origGetSel = document.getSelection;
    const fakeRange = {
      intersectsNode() {
        throw new DOMException('cross-document node', 'WrongDocumentError');
      },
    };
    let handle: ReturnType<typeof attach> | undefined;
    try {
      handle = attach(target, {
        gestures: [pan()],
        sensors: [pointerSensor()],
        plugins: [selectionArbiterPlugin({ handleSelector: '[[[invalid-selector' })],
      });

      expect(() => {
        child.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            pointerId: 1,
            pointerType: 'mouse',
            clientX: 10,
            clientY: 10,
            isPrimary: true,
          }),
        );
      }).not.toThrow();

      // Stub document.getSelection() with a range whose intersectsNode throws DOMException
      document.getSelection = (() => ({
        isCollapsed: false,
        anchorNode: child,
        focusNode: child,
        rangeCount: 1,
        getRangeAt: () => fakeRange,
      })) as unknown as typeof document.getSelection;

      expect(() => {
        document.dispatchEvent(new Event('selectionchange'));
      }).not.toThrow();
    } finally {
      document.getSelection = origGetSel;
      handle?.dispose();
      target.remove();
    }
  });

  it('SurfacePolicy: RootSelectionLock (-webkit-user-select + selectstart), keyboard contextmenu, pen contextmenu, dblclick, middle-click, side buttons, selectionYielded dragstart', () => {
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
    expect(setPropSpy).toHaveBeenCalledWith('-webkit-user-select', 'none');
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

    // selectionYielded lets native dragstart proceed for selected text
    getElementState(el).selectionYielded = true;
    const dragEv = new Event('dragstart', { bubbles: true, cancelable: true });
    el.dispatchEvent(dragEv);
    expect(dragEv.defaultPrevented).toBe(false);
    getElementState(el).selectionYielded = false;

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

  it('rafSchedulePlugin binds requestAnimationFrame/cancelAnimationFrame to owner window', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    let boundToWindow = false;
    const origRaf = window.requestAnimationFrame;
    const origCaf = window.cancelAnimationFrame;
    let handle: ReturnType<typeof attach> | undefined;
    try {
      window.requestAnimationFrame = function (this: unknown, cb: FrameRequestCallback) {
        boundToWindow = Object.is(this, window);
        cb(16);
        return 42;
      };
      window.cancelAnimationFrame = vi.fn();

      const moves: number[] = [];
      handle = attach(el, {
        sensors: [pointerSensor()],
        plugins: [rafSchedulePlugin()],
        gestures: pan({ axis: 'both', slopPx: 0, onChange: (p) => moves.push(p.deltaX) }),
      });

      el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 10 }));
      document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 10, clientY: 0, buttons: 1, timeStamp: 20 }));
      document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 25, clientY: 0, buttons: 1, timeStamp: 30 }));
      expect(boundToWindow).toBe(true);
      expect(moves.length).toBeGreaterThan(0);
    } finally {
      handle?.dispose();
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCaf;
      el.remove();
    }
  });

  it('selection.ts: selectionArbiterPlugin prioritizes handleSelector over nearby selection, uses 2px mouse vs 44px touch handle zone, & yields on Shift+Click', () => {
    const el = document.createElement('div');
    const handleEl = document.createElement('div');
    handleEl.className = 'drag-handle';
    el.appendChild(handleEl);
    document.body.appendChild(el);

    const mockRange = {
      getClientRects: () => [{ left: 50, top: 50, right: 150, bottom: 70 }],
      getBoundingClientRect: () => ({ left: 50, top: 50, right: 150, bottom: 70 }),
    };
    vi.spyOn(document, 'getSelection').mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => mockRange,
      removeAllRanges: vi.fn(),
    } as unknown as Selection);

    // Hit inside active selection or within 44px touch handle zone returns true
    expect(isPointInOrNearActiveSelection(document, 100, 60)).toBe(true);
    expect(isPointInOrNearActiveSelection(document, 20, 60, { handleZonePx: 44 })).toBe(true);
    expect(isPointInOrNearActiveSelection(document, 300, 300, { handleZonePx: 44 })).toBe(false);

    const starts: string[] = [];
    const handle = attach(el, {
      sensors: [pointerSensor()],
      plugins: [selectionArbiterPlugin({ handleSelector: '.drag-handle' })],
      gestures: pan({ axis: 'both', slopPx: 4, onStart: () => starts.push('pan') }),
    });

    // 1. Touch inside 44px handle zone (x=20 near left=50) yields completely
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 20, clientY: 60, buttons: 1, timeStamp: 10 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 80, clientY: 60, buttons: 1, timeStamp: 26 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 80, clientY: 60, buttons: 0, timeStamp: 42 }));
    expect(starts).toEqual([]);

    // 2. Desktop mouse 30px outside selection (x=20 vs left=50) does not hit 44px touch handle halo -> gesture proceeds
    el.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 20, clientY: 60, buttons: 1, timeStamp: 50 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 40, clientY: 60, buttons: 1, timeStamp: 66 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 40, clientY: 60, buttons: 0, timeStamp: 82 }));
    expect(starts).toEqual(['pan']);

    // 3. Desktop Shift+Click yields for native range extension
    el.dispatchEvent(pe('pointerdown', { pointerId: 3, pointerType: 'mouse', isPrimary: true, clientX: 20, clientY: 60, buttons: 1, shiftKey: true, timeStamp: 90 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 3, pointerType: 'mouse', isPrimary: true, clientX: 40, clientY: 60, buttons: 1, shiftKey: true, timeStamp: 106 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 3, pointerType: 'mouse', isPrimary: true, clientX: 40, clientY: 60, buttons: 0, shiftKey: true, timeStamp: 122 }));
    expect(starts).toEqual(['pan']);

    // 4. Explicit `.drag-handle` works EVEN when touching inside/near active selection (x=100, y=60)
    handleEl.dispatchEvent(pe('pointerdown', { pointerId: 4, pointerType: 'touch', isPrimary: true, clientX: 100, clientY: 60, buttons: 1, timeStamp: 130 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 4, pointerType: 'touch', isPrimary: true, clientX: 150, clientY: 60, buttons: 1, timeStamp: 146 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 4, pointerType: 'touch', isPrimary: true, clientX: 150, clientY: 60, buttons: 0, timeStamp: 162 }));
    expect(starts).toEqual(['pan', 'pan']);

    handle.dispose();
    vi.restoreAllMocks();
    el.remove();
  });

  it('viewport-stabilizer.ts: initializes pre-shifted offsets, compensates mid-gesture shift with correct sign, handles pinch-zoom scale & rotation, and preserves Tier-1 VirtualKeyboard', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const vv = Object.assign(new EventTarget(), {
      width: 390,
      height: 844,
      offsetLeft: 12,
      offsetTop: 40,
      scale: 1,
    });
    const origVV = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });

    const snapshots: number[] = [];
    const ac = new AbortController();
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');
    const stab = createViewportKeyboardStabilizer(window, {
      onChange: (st) => snapshots.push(st.keyboardHeight),
      signal: ac.signal,
    });
    // Initializes existing offsets synchronously without spurious constructor onChange
    expect(stab.state.offsetX).toBe(12);
    expect(stab.state.offsetY).toBe(40);
    expect(snapshots).toEqual([]);

    // Keyboard opens -> height shrinks by 300px while scale === 1
    vv.height = 544;
    vv.offsetTop = 100;
    vv.dispatchEvent(new Event('resize'));
    expect(stab.state.isKeyboardOpen).toBe(true);
    expect(stab.state.keyboardHeight).toBe(300);
    expect(snapshots.at(-1)).toBe(300);

    // Pinch-zoom (vv.height = 422, scale = 2 -> effective height 844) clears keyboard open while updating offsets
    vv.height = 422;
    vv.scale = 2;
    vv.offsetTop = 130;
    vv.dispatchEvent(new Event('resize'));
    expect(stab.state.keyboardHeight).toBe(0);
    expect(stab.state.isKeyboardOpen).toBe(false);
    expect(stab.state.offsetY).toBe(130);

    // Rotating portrait (390x844) -> landscape (844x390) resets baselineHeight so 390px height is not mistaken for a 454px keyboard
    vv.scale = 1;
    vv.width = 844;
    vv.height = 390;
    vv.offsetTop = 0;
    vv.dispatchEvent(new Event('resize'));
    expect(stab.state.isKeyboardOpen).toBe(false);
    expect(stab.state.keyboardHeight).toBe(0);

    stab.dispose();
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));

    // Plugin shifts coordinates by `baseOffset - next.offset` when `offsetTop` shifts +80 mid-drag:
    // stationary finger at visualY=200 reports `clientY = visualY + offsetTop = 280` -> stabilized back to `200`
    vv.width = 390;
    vv.height = 844;
    vv.offsetLeft = 0;
    vv.offsetTop = 0;
    vv.scale = 1;
    const frames: DirectContactFrame[] = [];
    const handle = attach(el, {
      sensors: [pointerSensor()],
      plugins: [viewportStabilizerPlugin()],
      gestures: pan({ axis: 'both', slopPx: 0 }),
      onFrame: (f) => {
        if (f.kind === 'direct') frames.push(f);
      },
    });

    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 100, clientY: 200, buttons: 1, timeStamp: 10 }));
    vv.offsetTop = 80;
    vv.dispatchEvent(new Event('scroll'));
    document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 100, clientY: 280, buttons: 1, timeStamp: 26 }));
    const shifted = frames.at(-1);
    expect(shifted?.suppressVelocity).toBe(true);
    expect(shifted?.changed[0]?.y).toBeCloseTo(200, 1);

    // focusInputSynchronously & dismissKeyboardWithoutJump
    const textInput = document.createElement('input');
    textInput.type = 'text';
    document.body.appendChild(textInput);
    const focusSpy = vi.spyOn(textInput, 'focus');
    const blurSpy = vi.spyOn(textInput, 'blur');
    focusInputSynchronously(textInput);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    Object.defineProperty(document, 'activeElement', { value: textInput, configurable: true });
    expect(dismissKeyboardWithoutJump(document)).toBe(true);
    expect(blurSpy).toHaveBeenCalled();

    handle.dispose();
    textInput.remove();
    el.remove();
    if (origVV) Object.defineProperty(window, 'visualViewport', origVV);
    else delete (window as { visualViewport?: unknown }).visualViewport;
  });

  it('preserves Tier-1 VirtualKeyboard across visualViewport scroll, maps vertical writing-mode ResizeObserver axes, flushes WebKit post-mount touch-action in rAF, and guards non-finite getCaretPoint', () => {
    // 1. Tier-1 VirtualKeyboard keyboardHeight is not overwritten to 0 by subsequent visualViewport scroll
    const vk = Object.assign(new EventTarget(), {
      overlaysContent: true,
      boundingRect: { height: 280 },
    });
    const vv = Object.assign(new EventTarget(), {
      width: 390,
      height: 844,
      offsetLeft: 0,
      offsetTop: 0,
      scale: 1,
    });
    const origVV = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const origVK = Object.getOwnPropertyDescriptor(window.navigator, 'virtualKeyboard');
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    Object.defineProperty(window.navigator, 'virtualKeyboard', { value: vk, configurable: true });

    const stab = createViewportKeyboardStabilizer(window);
    vk.dispatchEvent(new Event('geometrychange'));
    expect(stab.state.keyboardHeight).toBe(280);
    expect(stab.state.tier).toBe('virtual-keyboard');
    vv.offsetTop = 25;
    vv.dispatchEvent(new Event('scroll'));
    expect(stab.state.keyboardHeight).toBe(280);
    expect(stab.state.offsetY).toBe(25);
    stab.dispose();

    if (origVV) Object.defineProperty(window, 'visualViewport', origVV);
    else delete (window as { visualViewport?: unknown }).visualViewport;
    if (origVK) Object.defineProperty(window.navigator, 'virtualKeyboard', origVK);
    else delete (window.navigator as { virtualKeyboard?: unknown }).virtualKeyboard;

    // 2. Vertical writing-mode swaps ResizeObserver borderBoxSize inlineSize (height) and blockSize (width)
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
    const vertEl = document.createElement('div');
    vertEl.style.writingMode = 'vertical-rl';
    document.body.appendChild(vertEl);

    const vHandle = attach(vertEl, {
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
          target: vertEl,
          borderBoxSize: [{ inlineSize: 500, blockSize: 120 }],
          contentBoxSize: [{ inlineSize: 500, blockSize: 120 }],
          devicePixelContentBoxSize: [],
          contentRect: { width: 120, height: 500, x: 0, y: 0, top: 0, left: 0, right: 120, bottom: 500, toJSON: () => ({}) },
        },
      ],
      new MockRO(() => {}) as unknown as ResizeObserver,
    );
    expect(metricsSpy).toHaveBeenCalledWith({ width: 120, height: 500 });
    vHandle.dispose();
    vertEl.remove();
    Object.defineProperty(window, 'ResizeObserver', { value: origRO, configurable: true });

    // 3. Dynamic post-mount touch-action mutation on WebKit schedules a coalesced rAF flush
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

    // 4. Non-finite coordinates or throwing caretPositionFromPoint in getCaretPoint return null without throwing
    const docWithCaret = document as Document & { caretPositionFromPoint?: () => never };
    const origCaret = docWithCaret.caretPositionFromPoint;
    docWithCaret.caretPositionFromPoint = () => {
      throw new TypeError('non-finite');
    };
    expect(() => getCaretPoint(document, Number.NaN, Number.POSITIVE_INFINITY)).not.toThrow();
    expect(getCaretPoint(document, Number.NaN, Number.POSITIVE_INFINITY)).toBeNull();
    expect(getCaretPoint(document, 10, 20)).toBeNull();
    if (origCaret) docWithCaret.caretPositionFromPoint = origCaret;
    else Reflect.deleteProperty(docWithCaret, 'caretPositionFromPoint');
  });

  it('selectionArbiterPlugin clears yielded after blocked editable-child click and keeps multi-touch finger #2 from un-yielding finger #1', () => {
    const el = document.createElement('div');
    const childInput = document.createElement('input');
    el.appendChild(childInput);
    document.body.appendChild(el);

    const seen: string[] = [];
    const handle = attach(el, {
      sensors: [pointerSensor(), hoverSensor()],
      plugins: [inputGuardsPlugin(), selectionArbiterPlugin()],
      onFrame: (f) => {
        if (f.kind === 'direct') seen.push(`${f.phase}:${f.active.length}`);
      },
      gestures: pan({ slopPx: 2 }),
    });

    // 1. Clicking editable child <input> (blocked by inputGuardsPlugin before pointerSensor) must not stick yielded=true on hover
    childInput.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 10, clientY: 10, timeStamp: 10 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 0, clientX: 10, clientY: 10, timeStamp: 20 }));
    el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 0, clientX: 50, clientY: 50, timeStamp: 40 }));
    expect(seen).toContain('hover:0');

    // 2. While finger #1 is yielded (Shift+pointerdown), finger #2 landing without Shift must not un-yield the active stroke
    seen.length = 0;
    el.dispatchEvent(pe('pointerdown', { pointerId: 10, pointerType: 'pen', isPrimary: true, shiftKey: true, buttons: 1, clientX: 20, clientY: 20, timeStamp: 100 }));
    el.dispatchEvent(pe('pointerdown', { pointerId: 11, pointerType: 'touch', isPrimary: false, shiftKey: false, buttons: 1, clientX: 80, clientY: 80, timeStamp: 110 }));
    expect(seen).toEqual([]);

    // Cleanly recovers once both yielded pointers lift
    document.dispatchEvent(pe('pointerup', { pointerId: 11, pointerType: 'touch', isPrimary: false, buttons: 0, clientX: 80, clientY: 80, timeStamp: 120 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 10, pointerType: 'pen', isPrimary: true, buttons: 0, clientX: 20, clientY: 20, timeStamp: 130 }));
    el.dispatchEvent(pe('pointerdown', { pointerId: 12, pointerType: 'touch', isPrimary: true, buttons: 1, clientX: 40, clientY: 40, timeStamp: 200 }));
    expect(seen).toEqual(['down:1']);

    document.dispatchEvent(pe('pointerup', { pointerId: 12, pointerType: 'touch', isPrimary: true, buttons: 0, clientX: 40, clientY: 40, timeStamp: 210 }));
    handle.dispose();
    el.remove();
  });

  it('inputGuardsPlugin ignores non-modal dialog toggle and tracks same-tick showModal(); rafSchedulePlugin flushes onChange before onEmit(ended); viewportMetricsPlugin defers during mouse press and falls back without scrollend', () => {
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

    // rafSchedulePlugin flushes queued onChange before onEmit receives 'ended'
    const events: string[] = [];
    const hRaf = attach(box, {
      gestures: pan({
        slopPx: 0,
        onChange: () => events.push('onChange'),
        onEnd: () => events.push('onEnd'),
      }),
      sensors: [pointerSensor()],
      plugins: [rafSchedulePlugin()],
      onEmit: (snap: GestureSnapshot) => events.push(`onEmit:${snap.state}`),
    });
    box.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 100 }));
    document.dispatchEvent(makePointer('pointermove', { clientX: 10, clientY: 0, timeStamp: 110 }));
    document.dispatchEvent(makePointer('pointermove', { clientX: 25, clientY: 0, timeStamp: 120 }));
    events.length = 0;
    document.dispatchEvent(makePointer('pointerup', { clientX: 25, clientY: 0, timeStamp: 130 }));
    expect(events).toEqual(['onChange', 'onEmit:ended', 'onEnd']);
    hRaf.dispose();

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

    vi.useRealTimers();
    box.remove();
  });

  it('selectionArbiterPlugin scopes selectionchange to target, cleans up coordinator epoch on mid-stroke yield, and handles cross-shadow StaticRange', () => {
    const surface = document.createElement('div');
    const outside = document.createElement('p');
    outside.textContent = 'external text';
    const inside = document.createElement('p');
    inside.textContent = 'internal text';
    surface.appendChild(inside);
    document.body.append(surface, outside);

    // Part 1: selectionchange outside target must not cancel or yield gestures on target
    let taps = 0;
    const h = attach(surface, {
      gestures: tap({ onRecognize: () => { taps++; } }),
      sensors: [pointerSensor()],
      plugins: [coordinatorPlugin(), selectionArbiterPlugin()],
    });
    surface.dispatchEvent(makePointer('pointerdown', { pointerType: 'touch', clientX: 5, clientY: 5, timeStamp: 10 }));
    const origGetSel = window.getSelection;
    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      anchorNode: outside.firstChild,
      focusNode: outside.firstChild,
      rangeCount: 1,
      getRangeAt: () => ({ intersectsNode: (n: Node) => n === outside }),
    } as unknown as Selection);
    document.dispatchEvent(new Event('selectionchange'));
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'touch', clientX: 5, clientY: 5, timeStamp: 30 }));
    expect(taps).toBe(1);

    // Part 2: selectionchange inside target yields mid-stroke and releases coordinator epoch on pointerup
    surface.dispatchEvent(makePointer('pointerdown', { pointerType: 'touch', clientX: 5, clientY: 5, timeStamp: 100 }));
    vi.mocked(window.getSelection).mockReturnValue({
      isCollapsed: false,
      anchorNode: inside.firstChild,
      focusNode: inside.firstChild,
      rangeCount: 1,
      getRangeAt: () => ({ intersectsNode: (n: Node) => n === surface }),
    } as unknown as Selection);
    document.dispatchEvent(new Event('selectionchange'));
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'touch', clientX: 5, clientY: 5, timeStamp: 130 }));
    expect(taps).toBe(1); // yielded tap must NOT fire!
    // Next stroke must still work cleanly with zero stale epoch leaked in coordinator
    vi.mocked(window.getSelection).mockReturnValue({ isCollapsed: true, rangeCount: 0 } as unknown as Selection);
    surface.dispatchEvent(makePointer('pointerdown', { pointerType: 'touch', clientX: 5, clientY: 5, timeStamp: 200 }));
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'touch', clientX: 5, clientY: 5, timeStamp: 220 }));
    expect(taps).toBe(2);

    // cross-shadow StaticRange checks root-local sub-ranges instead of collapsing in doc.createRange()
    const host = document.createElement('div');
    const sr = host.attachShadow({ mode: 'open' });
    const shadowSpan = document.createElement('span');
    shadowSpan.textContent = 'shadow text';
    sr.appendChild(shadowSpan);
    document.body.appendChild(host);
    const lightText = outside.firstChild as Text;
    const shadowText = shadowSpan.firstChild as Text;
    const origCreateRange = document.createRange.bind(document);
    vi.spyOn(document, 'createRange').mockImplementation(() => {
      let sc: Node | null = null;
      let ec: Node | null = null;
      const r = origCreateRange();
      return {
        setStart(n: Node, o: number) {
          sc = n;
          r.setStart(n, o);
        },
        setEnd(n: Node, o: number) {
          ec = n;
          // Simulate WHATWG Range collapsing when startContainer and endContainer are in different trees
          if (sc && sc.getRootNode() !== n.getRootNode()) return;
          r.setEnd(n, o);
        },
        getClientRects() {
          if (sc && ec && sc.getRootNode() === ec.getRootNode()) {
            if (sc === shadowText) {
              return [{ left: 10, top: 10, right: 80, bottom: 30 }] as unknown as DOMRectList;
            }
          }
          return [] as unknown as DOMRectList;
        },
      } as unknown as Range;
    });
    vi.mocked(window.getSelection).mockReturnValue({
      isCollapsed: false,
      rangeCount: 0,
      getComposedRanges: () => [
        { collapsed: false, startContainer: shadowText, startOffset: 0, endContainer: lightText, endOffset: 5 },
      ],
    } as unknown as Selection);
    expect(isPointInOrNearActiveSelection(document, 20, 20, { shadowRoots: [sr], handleZonePx: 2 })).toBe(true);

    vi.restoreAllMocks();
    window.getSelection = origGetSel;
    h.dispose();
    host.remove();
    surface.remove();
    outside.remove();
  });

  it('isPointDirectlyOnTextGlyph checks preceding glyph [offset-1, offset) when caret lands on right half of wide glyph or line end', () => {
    const text = document.createTextNode('WW');
    const div = document.createElement('div');
    div.appendChild(text);
    document.body.appendChild(div);

    // Clicking at x=26 (right half of first 'W' spanning [10..30]; second 'W' spans [30..50]):
    // caretPositionFromPoint returns offset = 1 (caret boundary between glyph 0 and glyph 1).
    const docAny = document as unknown as Record<string, unknown>;
    const origCaret = docAny['caretPositionFromPoint'];
    const origCreateRange = document.createRange.bind(document);
    docAny['caretPositionFromPoint'] = () => ({ offsetNode: text, offset: 1 });
    const rangeSpy = vi.spyOn(document, 'createRange').mockImplementation(() => {
      let s = 0;
      let e = 0;
      const r = origCreateRange();
      r.setStart = (_n: Node, off: number) => { s = off; };
      r.setEnd = (_n: Node, off: number) => { e = off; };
      r.getBoundingClientRect = () =>
        (s === 0 && e === 1
          ? { left: 10, right: 30, top: 10, bottom: 30, width: 20, height: 20, x: 10, y: 10, toJSON() {} }
          : s === 1 && e === 2
            ? { left: 30, right: 50, top: 10, bottom: 30, width: 20, height: 20, x: 30, y: 10, toJSON() {} }
            : { left: 50, right: 50, top: 10, bottom: 30, width: 0, height: 20, x: 50, y: 10, toJSON() {} }) as DOMRect;
      return r;
    });
    try {
      // Clicking at x=26 on first 'W' (offset=1) -> must return true (via [offset-1, offset))
      expect(isPointDirectlyOnTextGlyph(document, 26, 20)).toBe(true);
      // Clicking far in whitespace at x=80 -> must return false
      expect(isPointDirectlyOnTextGlyph(document, 80, 20)).toBe(false);
    } finally {
      rangeSpy.mockRestore();
      if (origCaret === undefined) delete docAny['caretPositionFromPoint'];
      else docAny['caretPositionFromPoint'] = origCaret;
      div.remove();
    }
  });

  it('isPointInOrNearActiveSelection checks getComposedRanges before sel.isCollapsed for Shadow DOM selections', () => {
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const text = document.createTextNode('Shadow Text');
    const span = document.createElement('span');
    span.appendChild(text);
    shadow.appendChild(span);
    document.body.appendChild(host);

    const mockSel = {
      // Standard browser behavior: document.getSelection().isCollapsed is TRUE when selection is confined inside a ShadowRoot
      isCollapsed: true,
      rangeCount: 0,
      getComposedRanges: () => [
        { startContainer: text, startOffset: 0, endContainer: text, endOffset: 6, collapsed: false },
      ],
    };
    const selSpy = vi.spyOn(window, 'getSelection').mockReturnValue(mockSel as unknown as Selection);
    const origCreateRange = document.createRange.bind(document);
    const rangeSpy = vi.spyOn(document, 'createRange').mockImplementation(() => {
      const r = origCreateRange();
      r.getClientRects = () =>
        [{ left: 20, right: 80, top: 20, bottom: 40, width: 60, height: 20, x: 20, y: 20, toJSON() {} }] as unknown as DOMRectList;
      return r;
    });
    try {
      expect(isPointInOrNearActiveSelection(document, 50, 30, { shadowRoots: [shadow] })).toBe(true);
    } finally {
      selSpy.mockRestore();
      rangeSpy.mockRestore();
      host.remove();
    }
  });

  it('selectionArbiterPlugin clears selectionYielded when programmatic selection collapses', () => {
    const el = document.createElement('div');
    const txt = document.createTextNode('Selectable text');
    el.appendChild(txt);
    document.body.appendChild(el);

    let collapsed = false;
    let handle: ReturnType<typeof attach> | undefined;
    let lease: ReturnType<typeof applySurfacePolicy> | undefined;
    let selSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      handle = attach(el, {
        gestures: pan({ axis: 'x', slopPx: 5 }),
        sensors: [pointerSensor()],
        plugins: [selectionArbiterPlugin({ allowTouchSwipeOnText: true })],
      });
      lease = applySurfacePolicy(el, { suppressNativeDrag: 'surface' });

      // Programmatic selection inside target triggers selectionchange -> sets selectionYielded = true
      selSpy = vi.spyOn(window, 'getSelection').mockImplementation(
        () =>
          ({
            get isCollapsed() { return collapsed; },
            anchorNode: collapsed ? null : txt,
            focusNode: collapsed ? null : txt,
            rangeCount: collapsed ? 0 : 1,
            getRangeAt: () => ({ intersectsNode: () => !collapsed }),
          }) as unknown as Selection,
      );
      document.dispatchEvent(new Event('selectionchange'));
      // While yielded, dragstart is not prevented (selection yielded)
      const dragWhileSelected = new Event('dragstart', { bubbles: true, cancelable: true });
      el.dispatchEvent(dragWhileSelected);
      expect(dragWhileSelected.defaultPrevented).toBe(false);

      // Programmatic collapse clears selection -> selectionchange must clear selectionYielded immediately
      collapsed = true;
      document.dispatchEvent(new Event('selectionchange'));
      const dragAfterCollapse = new Event('dragstart', { bubbles: true, cancelable: true });
      el.dispatchEvent(dragAfterCollapse);
      expect(dragAfterCollapse.defaultPrevented).toBe(true);
    } finally {
      selSpy?.mockRestore();
      lease?.release();
      handle?.dispose();
      el.remove();
    }
  });

  it('createViewportKeyboardStabilizer recovers rotated layout height when window.resize arrives after visualViewport.resize', () => {
    const mockVv = Object.assign(new EventTarget(), { width: 390, height: 844, scale: 1, offsetLeft: 0, offsetTop: 0 });
    const mockWin = Object.assign(new EventTarget(), {
      innerWidth: 390,
      innerHeight: 844,
      visualViewport: mockVv,
      navigator: {},
    }) as unknown as Window;

    const stab = createViewportKeyboardStabilizer(mockWin);
    // Rotate to landscape (844x390) with keyboard open (170px -> vv.height = 220):
    // Step 1: vv.resize fires FIRST while win.innerWidth is still 390
    mockVv.width = 844;
    mockVv.height = 220;
    mockVv.dispatchEvent(new Event('resize'));
    // Step 2: window.resize fires next with rotated layout 844x390
    (mockWin as unknown as { innerWidth: number; innerHeight: number }).innerWidth = 844;
    (mockWin as unknown as { innerWidth: number; innerHeight: number }).innerHeight = 390;
    mockWin.dispatchEvent(new Event('resize'));

    expect(stab.state.isKeyboardOpen).toBe(true);
    expect(stab.state.keyboardHeight).toBe(170);
    stab.dispose();
  });

  it('viewportStabilizerPlugin ignores hover frames so hover never steals suppressVelocity from shifted drag', () => {
    const mockVv = Object.assign(new EventTarget(), { width: 400, height: 800, scale: 1, offsetLeft: 0, offsetTop: 0 });
    const prevVvDesc = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    Object.defineProperty(window, 'visualViewport', { value: mockVv, configurable: true });
    try {
      const el = document.createElement('div');
      document.body.appendChild(el);
      const seen: DirectContactFrame[] = [];
      let sinkRef!: (f: DirectContactFrame) => void;
      const customSensor = {
        id: 'test-direct',
        connect(_t: Element, sink: (f: DirectContactFrame) => void) {
          sinkRef = sink;
        },
      };
      const handle = attach(el, {
        gestures: pan({ axis: 'y' }),
        sensors: [customSensor as never],
        plugins: [viewportStabilizerPlugin()],
        onFrame: (f) => {
          if (f.kind === 'direct') seen.push(f);
        },
      });

      const mk = (phase: DirectContactFrame['phase'], id: number, x: number, y: number, ts: number): DirectContactFrame => ({
        kind: 'direct',
        phase,
        timeStamp: ts,
        active: [{ pointerId: 1, epoch: 1 as ContactEpoch, deviceKind: 'touch', x, y, width: 10, height: 10, pressure: 0.5, hasPressure: true, altitudeAngle: Math.PI / 2, azimuthAngle: 0, tiltX: 0, tiltY: 0, twist: 0, tangentialPressure: 0, button: 0, buttons: 1, isPrimary: true, isTrusted: true, isEraser: false, timeStamp: ts }],
        changed: [{ pointerId: id, epoch: id as ContactEpoch, deviceKind: phase === 'hover' ? 'pen' : 'touch', x, y, width: 10, height: 10, pressure: phase === 'hover' ? 0 : 0.5, hasPressure: true, altitudeAngle: Math.PI / 2, azimuthAngle: 0, tiltX: 0, tiltY: 0, twist: 0, tangentialPressure: 0, button: 0, buttons: phase === 'hover' ? 0 : 1, isPrimary: id === 1, isTrusted: true, isEraser: false, timeStamp: ts }],
        coalesced: [],
        predicted: [],
        isTrusted: true,
        modifiers: 0,
      });

      sinkRef(mk('down', 1, 50, 100, 0));
      // VisualViewport shifts +80px mid-drag (sets shiftDirty = true)
      mockVv.offsetTop = 80;
      mockVv.dispatchEvent(new Event('scroll'));
      // Pen hover arrives before next touch move -> must not steal shiftDirty
      sinkRef(mk('hover', 2, 20, 20, 8));
      // Touch move arrives -> must receive suppressVelocity: true and shifted y
      sinkRef(mk('move', 1, 50, 185, 16));

      const touchMove = seen.find((f) => f.phase === 'move');
      expect(touchMove?.suppressVelocity).toBe(true);
      expect(touchMove?.changed[0]?.y).toBe(105);

      handle.dispose();
      el.remove();
    } finally {
      if (prevVvDesc) Object.defineProperty(window, 'visualViewport', prevVvDesc);
      else delete (window as unknown as Record<string, unknown>)['visualViewport'];
    }
  });

  it('dismissKeyboardWithoutJump descends open Shadow DOM to blur focused inner input', () => {
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const input = document.createElement('input');
    shadow.appendChild(input);
    document.body.appendChild(host);

    let blurred = false;
    input.blur = () => { blurred = true; };
    const docSpy = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(host);
    const shadowSpy = vi.spyOn(shadow, 'activeElement', 'get').mockReturnValue(input);
    try {
      expect(dismissKeyboardWithoutJump(document)).toBe(true);
      expect(blurred).toBe(true);
    } finally {
      docSpy.mockRestore();
      shadowSpy.mockRestore();
      host.remove();
    }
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

  it('rafSchedulePlugin suppresses stale ended emit if flushed onChange cancels or disables the recognizer', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const emitted: string[] = [];
    const makePan = (enabled: boolean) =>
      pan({
        id: 'p',
        enabled,
        axis: 'x',
        slopPx: 5,
        onChange: (p) => {
          if (p.totalX >= 30) {
            // Re-entrantly disable recognizer when flushed right before onEnd
            handle.update({ gestures: makePan(false) });
          }
        },
      });

    const handle = attach(el, {
      gestures: makePan(true),
      sensors: [pointerSensor()],
      plugins: [rafSchedulePlugin()],
      onEmit: (snap) => emitted.push(snap.state),
    });

    el.dispatchEvent(touchPe('pointerdown', { pointerId: 1, clientX: 0, clientY: 0 }));
    el.dispatchEvent(touchPe('pointermove', { pointerId: 1, clientX: 15, clientY: 0 })); // began
    el.dispatchEvent(touchPe('pointermove', { pointerId: 1, clientX: 40, clientY: 0 })); // queued in rAF
    // pointerup flushes queued onChange(totalX=40) -> disables recognizer -> must not emit stale 'ended' after cancel
    el.dispatchEvent(touchPe('pointerup', { pointerId: 1, buttons: 0, clientX: 40, clientY: 0 }));

    expect(emitted).not.toContain('ended');
    handle.dispose();
    el.remove();
  });

  it('rafSchedulePlugin accumulates deltaX/deltaY + logical deltas across coalesced ticks and flushes before end; policy isolates manual leases and skips editable touch-action', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    const origCancelRaf = window.cancelAnimationFrame;
    let h: ReturnType<typeof attach> | undefined;
    try {
      window.requestAnimationFrame = (cb) => {
        rafQueue.push(cb);
        return rafQueue.length;
      };
      window.cancelAnimationFrame = () => {};

      const events: string[] = [];
      const changes: PanPayload[] = [];
      h = attach(el, {
        sensors: [pointerSensor()],
        plugins: [rafSchedulePlugin()],
        gestures: pan({
          axis: 'both',
          slopPx: 0,
          catchUpDistancePx: 0,
          onStart: (p) => events.push(`start:${p.deltaX}`),
          onChange: (p) => {
            events.push(`change:${p.deltaX}`);
            changes.push(p);
          },
          onEnd: () => events.push('end'),
        }),
      });

      el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 0 }));
      document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 10, clientY: 0, buttons: 1, timeStamp: 4 }));
      // Two moves before rAF fires: +5 then +7 -> accumulated deltaX and logical.inlineHandle must be 12
      document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 15, clientY: 0, buttons: 1, timeStamp: 8 }));
      document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 22, clientY: 0, buttons: 1, timeStamp: 12 }));
      // Lifting before rAF must flush pending change before onEnd
      document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 22, clientY: 0, buttons: 0, timeStamp: 16 }));
      expect(changes.at(-1)?.deltaX).toBeCloseTo(12, 4);
      expect(changes.at(-1)?.logical.inlineHandle).toBeCloseTo(12, 4);
      expect(changes.at(-1)?.logical.inlineAdvance).toBeCloseTo(-12, 4);
      expect(events).toEqual(['start:10', 'change:10', 'change:12', 'end']);
    } finally {
      h?.dispose();
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancelRaf;
      el.remove();
    }

    // Policy: editable element (<input>) must not get touch-action narrowed, and contenteditable="false" IS not editable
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

  it('standardPlugins runs viewportMetricsPlugin before surfacePolicyPlugin, coordinatorPlugin uses leaveEpoch, and normalizeWritingMode normalizes legacy SVG modes', async () => {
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

    // Legacy SVG writing-mode normalization
    expect(normalizeWritingMode('tb-rl')).toBe('vertical-rl');

    // standardPlugins runs viewportMetricsPlugin before surfacePolicyPlugin so writing-mode: tb-rl
    // resolves inline-start edge to the vertical axis (claimPanY -> touch-action: pan-x) on mount
    const { edge } = await import('@gestures/recognizers');
    const host = document.createElement('div');
    host.style.writingMode = 'tb-rl';
    document.body.appendChild(host);
    const hStd = attach(host, {
      sensors: [pointerSensor()],
      plugins: [...standardPlugins()],
      projector: planarHomographyProjector(host),
      gestures: edge({ edge: 'inline-start' }),
    });
    expect(hStd.session.policy.claimPanY).toBe(true);
    expect(hStd.session.policy.claimPanX).toBeFalsy();

    hStd.dispose();
    hParent.dispose();
    parent.remove();
    host.remove();
  });

  it('rafSchedulePlugin skips queued sibling onChange if an earlier sibling cancels or disables it during the same rAF batch', async () => {
    const { simultaneous } = await import('@gestures/core');
    const { pinch } = await import('@gestures/recognizers');
    const el = document.createElement('div');
    document.body.appendChild(el);

    let rafCb: FrameRequestCallback | null = null;
    let rafSpy: ReturnType<typeof vi.spyOn> | undefined;
    let handle: ReturnType<typeof attach> | undefined;
    let pinchChanges = 0;
    let pinchCancels = 0;

    try {
      rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        rafCb = cb;
        return 1;
      });
      handle = attach(el, {
        sensors: [pointerSensor()],
        plugins: [rafSchedulePlugin()],
        gestures: simultaneous(
          pan({
            slopPx: 4,
            onChange: (e) => {
              if (e.totalX > 20) handle?.session.cancelAll('platform-cancel');
            },
          }),
          pinch({
            slopPx: 4,
            onChange: () => {
              pinchChanges++;
            },
            onCancel: () => {
              pinchCancels++;
            },
          }),
        ),
      });

      // 2F down + move past slop (both pan and pinch begin)
      el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 10 }));
      el.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'touch', isPrimary: false, clientX: 100, clientY: 0, buttons: 1, timeStamp: 12 }));
      document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 10, clientY: 0, buttons: 1, timeStamp: 20 }));
      document.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'touch', isPrimary: false, clientX: 140, clientY: 0, buttons: 1, timeStamp: 22 }));
      const changesAfterBegan = pinchChanges;

      // Next 2F move queues both pan and pinch changes into the same rAF batch
      document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 40, clientY: 0, buttons: 1, timeStamp: 32 }));
      document.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'touch', isPrimary: false, clientX: 190, clientY: 0, buttons: 1, timeStamp: 34 }));
      expect(rafCb).not.toBeNull();

      // Flush rAF: pan's onChange cancels the session, so pinch's stale queued onChange must not fire after onCancel
      (rafCb as unknown as FrameRequestCallback)(50);
      expect(pinchCancels).toBe(1);
      expect(pinchChanges).toBe(changesAfterBegan);
    } finally {
      handle?.dispose();
      rafSpy?.mockRestore();
      el.remove();
    }
  });
});
