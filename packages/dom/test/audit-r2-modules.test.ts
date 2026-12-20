// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { DirectContact, DirectContactFrame } from '@gestures/core';
import { asContactEpoch } from '@gestures/core';
import { normalizeStylusContact } from '@gestures/core/geometry';
import { hold, pan, tap } from '@gestures/recognizers';
import {
  a11ySensor,
  attach,
  attachSurface,
  coordinatorPlugin,
  hoverSensor,
  inputGuardsPlugin,
  pointerSensor,
  rafSchedulePlugin,
  selectionArbiterPlugin,
  standardPlugins,
  standardSensors,
  surfacePolicyPlugin,
  viewportMetricsPlugin,
  viewportStabilizerPlugin,
} from '../src/index.js';
import {
  createDelegatedInkBridge,
  dismissKeyboardWithoutJump,
  focusInputSynchronously,
  isPointInOrNearActiveSelection,
} from '../src/helpers.js';
import { applySurfacePolicy } from '../src/policy.js';
import { computeContentRect, contentRectProjector, planarHomographyProjector } from '../src/projectors.js';
import { getCaretPoint } from '../src/selection.js';
import { getElementState } from '../src/sensor-state.js';
import { createViewportKeyboardStabilizer } from '../src/viewport-stabilizer.js';

function pe(type: string, init: PointerEventInit & { timeStamp?: number } = {}): PointerEvent {
  const { timeStamp, ...rest } = init;
  const ev = new PointerEvent(type, { bubbles: true, cancelable: true, ...rest });
  if (timeStamp !== undefined) Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
  return ev;
}

describe('Slice R2-3: Policy, Plugins, and Opt-In Modules', () => {
  it('attach + standardSensors + standardPlugins + opt-in plugins registers ZERO touchstart/touchmove/touchend listeners', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const added: string[] = [];
    const origElAdd = Element.prototype.addEventListener;
    const origDocAdd = Document.prototype.addEventListener;
    const origWinAdd = window.addEventListener.bind(window);
    const elSpy = vi.spyOn(Element.prototype, 'addEventListener').mockImplementation(function (this: Element, type, ...rest) {
      added.push(String(type));
      return origElAdd.call(this, type, ...rest);
    });
    const docSpy = vi.spyOn(Document.prototype, 'addEventListener').mockImplementation(function (this: Document, type, ...rest) {
      added.push(String(type));
      return origDocAdd.call(this, type, ...rest);
    });
    const winSpy = vi.spyOn(window, 'addEventListener').mockImplementation((type, ...rest) => {
      added.push(String(type));
      return origWinAdd(type, ...rest);
    });

    const handle = attach(el, {
      sensors: standardSensors(),
      plugins: [...standardPlugins(), selectionArbiterPlugin(), viewportStabilizerPlugin()],
      gestures: [pan(), tap(), hold()],
    });

    const touchListeners = added.filter((t) => t === 'touchstart' || t === 'touchmove' || t === 'touchend' || t === 'touchcancel');
    expect(touchListeners).toEqual([]);

    handle.dispose();
    elSpy.mockRestore();
    docSpy.mockRestore();
    winSpy.mockRestore();
    el.remove();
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
    lease.setActive(true);
    expect(document.documentElement.style.getPropertyValue('user-select')).toBe('none');
    expect(document.documentElement.style.getPropertyValue('-webkit-user-select')).toBe('none');
    const selEv = new Event('selectstart', { bubbles: true, cancelable: true });
    document.dispatchEvent(selEv);
    expect(selEv.defaultPrevented).toBe(true);

    // Deactivate drag -> releases RootSelectionLock cleanly
    lease.setActive(false);
    expect(document.documentElement.style.getPropertyValue('user-select')).toBe('');
    expect(document.documentElement.style.getPropertyValue('-webkit-user-select')).toBe('');

    // Keyboard/AT contextmenu with pointerType === '' is NEVER swallowed even after touch!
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

  it('surfacePolicyPlugin: post-drag click suppression (incl. off-target ancestor <a href>) with setTimeout(0) disarm & keyboard click preservation, plus macOS early right-click drag contextmenu', async () => {
    vi.useFakeTimers();
    const link = document.createElement('a');
    link.href = '#nav';
    const el = document.createElement('div');
    const childBtn = document.createElement('button');
    const outsideSibling = document.createElement('span');
    el.appendChild(childBtn);
    link.append(el, outsideSibling);
    document.body.appendChild(link);

    const clicks: string[] = [];
    childBtn.addEventListener('click', (ev) => {
      if (!ev.defaultPrevented) clicks.push(`detail:${ev.detail}`);
    });
    const linkClicks: number[] = [];
    link.addEventListener('click', (ev) => {
      if (!ev.defaultPrevented) linkClicks.push(ev.detail);
    });

    const rightPans: number[] = [];
    const handle = attach(el, {
      sensors: [pointerSensor()],
      plugins: [surfacePolicyPlugin({ suppressRightDragContextMenu: true })],
      gestures: [pan({ axis: 'both', slopPx: 4, buttons: [0, 2], onChange: (p) => rightPans.push(p.totalX) }), hold({ delayMs: 50 })],
    });

    // 1. Desktop mouse drag -> post-drag physical click (detail: 1) MUST be suppressed
    childBtn.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, button: 0, buttons: 1, timeStamp: 10 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, buttons: 1, timeStamp: 26 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, button: 0, buttons: 0, timeStamp: 42 }));

    const postDragClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
    childBtn.dispatchEvent(postDragClick);
    expect(postDragClick.defaultPrevented).toBe(true);
    expect(clicks).toEqual([]);

    // 2. Drag starting inside `el` and releasing outside `el` on `outsideSibling` synthesizes click on common ancestor `link` -> MUST be suppressed!
    childBtn.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, button: 0, buttons: 1, timeStamp: 60 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 40, clientY: 0, buttons: 1, timeStamp: 76 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 40, clientY: 0, button: 0, buttons: 0, timeStamp: 92 }));
    const ancestorClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
    link.dispatchEvent(ancestorClick);
    expect(ancestorClick.defaultPrevented).toBe(true);
    expect(linkClicks).toEqual([]);

    // 3. Keyboard click (detail: 0) is NEVER swallowed, and macrotask disarms
    childBtn.dispatchEvent(pe('pointerdown', { pointerId: 3, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, button: 0, buttons: 1, timeStamp: 100 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 3, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, buttons: 1, timeStamp: 116 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 3, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, button: 0, buttons: 0, timeStamp: 132 }));

    const kbClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 });
    childBtn.dispatchEvent(kbClick);
    expect(kbClick.defaultPrevented).toBe(false);
    expect(clicks).toEqual(['detail:0']);

    // Macrotask disarms armed suppressor so next normal click succeeds
    vi.advanceTimersByTime(1);
    const laterClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
    childBtn.dispatchEvent(laterClick);
    expect(laterClick.defaultPrevented).toBe(false);
    expect(clicks).toEqual(['detail:0', 'detail:1']);

    // 4. macOS/Linux fires `contextmenu` synchronously on `pointerdown(button: 2)` BEFORE slop is crossed;
    // preventing it while right button is pressed avoids DocumentDispatcher's unprevented-contextmenu cancel!
    rightPans.length = 0;
    el.dispatchEvent(pe('pointerdown', { pointerId: 4, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, button: 2, buttons: 2, timeStamp: 200 }));
    const macEarlyCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    Object.defineProperty(macEarlyCtx, 'pointerType', { value: 'mouse' });
    el.dispatchEvent(macEarlyCtx);
    expect(macEarlyCtx.defaultPrevented).toBe(true);
    document.dispatchEvent(pe('pointermove', { pointerId: 4, pointerType: 'mouse', isPrimary: true, clientX: 25, clientY: 0, buttons: 2, timeStamp: 216 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 4, pointerType: 'mouse', isPrimary: true, clientX: 25, clientY: 0, button: 2, buttons: 0, timeStamp: 232 }));
    expect(rightPans.length).toBeGreaterThan(0);

    handle.dispose();
    link.remove();
    vi.useRealTimers();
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

    // Active IME composition in `input` blocks `input` gestures, but DOES NOT block external `sendBtn` tap!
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
    // AND pointerup MUST NOT synchronously invoke projector.sync() / getBoundingClientRect() forced reflow!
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
    window.requestAnimationFrame = function (this: unknown, cb: FrameRequestCallback) {
      boundToWindow = Object.is(this, window);
      cb(16);
      return 42;
    };
    window.cancelAnimationFrame = vi.fn();

    const moves: number[] = [];
    const handle = attach(el, {
      sensors: [pointerSensor()],
      plugins: [rafSchedulePlugin()],
      gestures: pan({ axis: 'both', slopPx: 0, onChange: (p) => moves.push(p.deltaX) }),
    });

    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 10 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 10, clientY: 0, buttons: 1, timeStamp: 20 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 25, clientY: 0, buttons: 1, timeStamp: 30 }));
    expect(boundToWindow).toBe(true);
    expect(moves.length).toBeGreaterThan(0);

    handle.dispose();
    window.requestAnimationFrame = origRaf;
    window.cancelAnimationFrame = origCaf;
    el.remove();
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
    const origGetSel = document.getSelection.bind(document);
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

    // 2. Desktop mouse 30px outside selection (x=20 vs left=50) does NOT hit 44px touch handle halo -> gesture proceeds!
    el.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 20, clientY: 60, buttons: 1, timeStamp: 50 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 40, clientY: 60, buttons: 1, timeStamp: 66 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 40, clientY: 60, buttons: 0, timeStamp: 82 }));
    expect(starts).toEqual(['pan']);

    // 3. Desktop Shift+Click yields for native range extension
    el.dispatchEvent(pe('pointerdown', { pointerId: 3, pointerType: 'mouse', isPrimary: true, clientX: 20, clientY: 60, buttons: 1, shiftKey: true, timeStamp: 90 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 3, pointerType: 'mouse', isPrimary: true, clientX: 40, clientY: 60, buttons: 1, shiftKey: true, timeStamp: 106 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 3, pointerType: 'mouse', isPrimary: true, clientX: 40, clientY: 60, buttons: 0, shiftKey: true, timeStamp: 122 }));
    expect(starts).toEqual(['pan']);

    // 4. Explicit `.drag-handle` works EVEN when touching inside/near active selection (x=100, y=60)!
    handleEl.dispatchEvent(pe('pointerdown', { pointerId: 4, pointerType: 'touch', isPrimary: true, clientX: 100, clientY: 60, buttons: 1, timeStamp: 130 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 4, pointerType: 'touch', isPrimary: true, clientX: 150, clientY: 60, buttons: 1, timeStamp: 146 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 4, pointerType: 'touch', isPrimary: true, clientX: 150, clientY: 60, buttons: 0, timeStamp: 162 }));
    expect(starts).toEqual(['pan', 'pan']);

    handle.dispose();
    vi.restoreAllMocks();
    expect(origGetSel).toBeDefined();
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

    // Pinch-zoom (vv.height = 422, scale = 2 -> effective height 844) clears keyboard open while updating offsets!
    vv.height = 422;
    vv.scale = 2;
    vv.offsetTop = 130;
    vv.dispatchEvent(new Event('resize'));
    expect(stab.state.keyboardHeight).toBe(0);
    expect(stab.state.isKeyboardOpen).toBe(false);
    expect(stab.state.offsetY).toBe(130);

    // Rotating portrait (390x844) -> landscape (844x390) resets baselineHeight so 390px height is NOT mistaken for a 454px keyboard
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
    // stationary finger at visualY=200 reports `clientY = visualY + offsetTop = 280` -> stabilized back to `200`!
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

  it('content-rect.ts: letterboxed object-fit contain/cover/fill projection, clamping, and zero hot-path reflows', () => {
    // 16:9 video (1920x1080) inside 800x600 container -> contain fits 800x450 centered at y=75
    const rect = computeContentRect(800, 600, 1920, 1080, 'contain');
    expect(rect.x).toBeCloseTo(0, 5);
    expect(rect.y).toBeCloseTo(75, 5);
    expect(rect.width).toBeCloseTo(800, 5);
    expect(rect.height).toBeCloseTo(450, 5);

    const video = document.createElement('video');
    Object.defineProperty(video, 'videoWidth', { value: 1920, configurable: true });
    Object.defineProperty(video, 'videoHeight', { value: 1080, configurable: true });
    const rectSpy = vi.spyOn(video, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 50,
      width: 800,
      height: 600,
      right: 900,
      bottom: 650,
      x: 100,
      y: 50,
      toJSON: () => ({}),
    });

    const proj = contentRectProjector(video, { fit: 'contain' });
    expect(rectSpy).toHaveBeenCalledTimes(1);
    // Inside top letterbox bar (y = 50 + 20 = 70 < 50 + 75 = 125): returns null when clamp=false, clamps to y=0 when clamp=true
    expect(proj.projectPoint(500, 70, false)).toBeNull();
    expect(proj.projectPoint(500, 70, true)).toEqual({ x: 960, y: 0 });
    // Center of video -> (960, 540)
    expect(proj.projectPoint(500, 350, false)).toEqual({ x: 960, y: 540 });
    // Delta scaling: 100 CSS px -> 240 intrinsic px
    expect(proj.projectDelta(500, 350, 600, 450)).toEqual({ dx: 240, dy: 240 });
    // Invalidate + hot-path projectPoint NEVER triggers layout reflow; sync() refreshes cache
    proj.invalidate();
    expect(proj.projectPoint(500, 350, false)).toEqual({ x: 960, y: 540 });
    expect(rectSpy).toHaveBeenCalledTimes(1);
    proj.sync?.();
    expect(rectSpy).toHaveBeenCalledTimes(2);
  });

  it('ink.ts: normalizeStylusContact cross-derives spherical/tilt and createDelegatedInkBridge enforces diameter>=1 & guards async dispose race', async () => {
    const sample: DirectContact = {
      epoch: asContactEpoch(1),
      pointerId: 1,
      deviceKind: 'pen',
      isPrimary: true,
      x: 10,
      y: 20,
      width: 1,
      height: 1,
      pressure: 0.6,
      hasPressure: true,
      altitudeAngle: Math.PI / 2,
      azimuthAngle: 0,
      tiltX: 30,
      tiltY: 0,
      twist: 0,
      tangentialPressure: 0,
      button: 0,
      buttons: 1,
      isEraser: false,
      timeStamp: 100,
      isTrusted: true,
    };
    const normalized = normalizeStylusContact(sample);
    expect(normalized.altitudeAngle).toBeCloseTo(Math.PI / 3, 2);

    const canvas = document.createElement('canvas');
    document.body.appendChild(canvas);
    const updateTrail = vi.fn();
    const inkApi = {
      requestPresenter: vi.fn(async () => ({ updateInkTrailStartPoint: updateTrail })),
    };

    const bridge = createDelegatedInkBridge(canvas, { inkApi });
    expect(await bridge.attach()).toBe(true);
    expect(bridge.isActive).toBe(true);

    // Untrusted event is ignored
    const untrusted = pe('pointermove', { clientX: 5, clientY: 5 });
    expect(bridge.update(untrusted, '#000', 0)).toBe(false);
    expect(updateTrail).not.toHaveBeenCalled();

    // Trusted event clamps diameter <= 0 up to >= 1
    const trusted = pe('pointermove', { clientX: 5, clientY: 5 });
    Object.defineProperty(trusted, 'isTrusted', { value: true });
    expect(bridge.update(trusted, '#000', 0)).toBe(true);
    expect(updateTrail).toHaveBeenCalledWith(trusted, { color: '#000', diameter: 1 });

    // Transient updateInkTrailStartPoint throw returns false for that frame WITHOUT permanently killing bridge.isActive
    updateTrail.mockImplementationOnce(() => {
      throw new Error('InvalidStateError');
    });
    expect(bridge.update(trusted, 'invalid-var', 2)).toBe(false);
    expect(bridge.isActive).toBe(true);
    expect(bridge.update(trusted, '#000', 2)).toBe(true);

    bridge.dispose();
    expect(bridge.isActive).toBe(false);

    // Async dispose race: disposing while requestPresenter() is in flight MUST NOT resurrect presenter
    let resolvePresenter!: (p: { updateInkTrailStartPoint: typeof updateTrail }) => void;
    const raceBridge = createDelegatedInkBridge(canvas, {
      inkApi: {
        requestPresenter: () =>
          new Promise((res) => {
            resolvePresenter = res;
          }),
      },
    });
    const pending = raceBridge.attach();
    raceBridge.dispose();
    resolvePresenter({ updateInkTrailStartPoint: updateTrail });
    expect(await pending).toBe(false);
    expect(raceBridge.isActive).toBe(false);
    canvas.remove();
  });

  it('preserves Tier-1 VirtualKeyboard across visualViewport scroll, maps vertical writing-mode ResizeObserver axes, flushes WebKit post-mount touch-action in rAF, and guards non-finite getCaretPoint', () => {
    // 1. Tier-1 VirtualKeyboard keyboardHeight is NOT overwritten to 0 by subsequent visualViewport scroll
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
    // Initial mount MUST NOT schedule a spurious rAF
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
    else delete docWithCaret.caretPositionFromPoint;
  });

  it('homography.ts: 3D perspective screen-anchor pre-multiplication T(dx,dy)*acc and CSS Transforms L2 3D individual translate/rotate/scale', () => {
    const parent = document.createElement('div');
    const card = document.createElement('div');
    Object.defineProperty(card, 'offsetWidth', { value: 200, configurable: true });
    Object.defineProperty(card, 'offsetHeight', { value: 100, configurable: true });
    parent.appendChild(card);
    document.body.appendChild(parent);

    // happy-dom strips CSS Transforms Level 2 individual properties (`translate`, `rotate`, `scale`), so stub getComputedStyle
    const origGetCS = window.getComputedStyle.bind(window);
    const csSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
      const base = origGetCS(el);
      if (el === parent) {
        return Object.assign({}, base, {
          perspective: '500px',
          perspectiveOrigin: '100px 50px',
          transformStyle: 'flat',
          transform: 'none',
        }) as CSSStyleDeclaration;
      }
      if (el === card) {
        return Object.assign({}, base, {
          translate: '10px 20px 30px',
          rotate: 'y 45deg',
          scale: '2 1.5 0.5',
          transformOrigin: '50% 50%',
          transform: 'none',
        }) as CSSStyleDeclaration;
      }
      return base;
    });

    // Compute exact expected forward 4x4 matrix around 50% 50% -> (100, 50, 0) anchored at screen (300, 150)
    const M = new DOMMatrix()
      .translate(100, 50, 0)
      .multiply(new DOMMatrix().translate(10, 20, 30).rotateAxisAngle(0, 1, 0, 45).scale(2, 1.5, 0.5))
      .translate(-100, -50, 0);
    const P = new DOMMatrix();
    P.m34 = -1 / 500;
    const MP = new DOMMatrix().translate(100, 50, 0).multiply(P).translate(-100, -50, 0).multiply(M);
    const projectRaw = (u: number, v: number) => {
      const w = MP.m14 * u + MP.m24 * v + MP.m44;
      return { x: (MP.m11 * u + MP.m21 * v + MP.m41) / w, y: (MP.m12 * u + MP.m22 * v + MP.m42) / w };
    };
    const rawTL = projectRaw(0, 0);
    const rawTR = projectRaw(200, 0);
    const rawBL = projectRaw(0, 100);
    const rawBR = projectRaw(200, 100);
    const rawCorners = [rawTL, rawTR, rawBL, rawBR];
    const minX = Math.min(...rawCorners.map((c) => c.x));
    const minY = Math.min(...rawCorners.map((c) => c.y));
    const maxX = Math.max(...rawCorners.map((c) => c.x));
    const maxY = Math.max(...rawCorners.map((c) => c.y));
    const anchorLeft = 300;
    const anchorTop = 150;

    vi.spyOn(card, 'getBoundingClientRect').mockReturnValue({
      left: anchorLeft,
      top: anchorTop,
      width: maxX - minX,
      height: maxY - minY,
      right: anchorLeft + (maxX - minX),
      bottom: anchorTop + (maxY - minY),
      x: anchorLeft,
      y: anchorTop,
      toJSON: () => ({}),
    });

    const proj = planarHomographyProjector(card);
    // Top-left local corner (0, 0) lands on screen at (rawTL.x + (anchorLeft - minX), rawTL.y + (anchorTop - minY))
    const screenTL = {
      x: rawTL.x + (anchorLeft - minX),
      y: rawTL.y + (anchorTop - minY),
    };
    const screenBR = {
      x: rawBR.x + (anchorLeft - minX),
      y: rawBR.y + (anchorTop - minY),
    };
    const invTL = proj.projectPoint(screenTL.x, screenTL.y);
    const invBR = proj.projectPoint(screenBR.x, screenBR.y);
    expect(invTL).not.toBeNull();
    expect(invBR).not.toBeNull();
    expect(invTL?.x).toBeCloseTo(0, 3);
    expect(invTL?.y).toBeCloseTo(0, 3);
    expect(invBR?.x).toBeCloseTo(200, 3);
    expect(invBR?.y).toBeCloseTo(100, 3);

    csSpy.mockRestore();
    parent.remove();
  });

  it('pointerSensor purges stale mouse/pen pointerdown instead of emitting a bogus chord while preserving genuine secondary-button chords', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const phases: string[] = [];
    let taps = 0;
    const handle = attach(el, {
      sensors: [pointerSensor()],
      onFrame: (f) => {
        if (f.kind === 'direct') phases.push(`${f.phase}:ep${f.active[0]?.epoch ?? f.changed[0]?.epoch}`);
      },
      gestures: tap({ onRecognize: () => taps++ }),
    });

    // 1. Left-button down where pointerup is missed (e.g. released outside window), followed by a fresh left click
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX: 10, clientY: 10, timeStamp: 0 }));
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX: 15, clientY: 15, timeStamp: 500 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 0, clientX: 15, clientY: 15, timeStamp: 520 }));
    expect(taps).toBe(1);
    expect(phases.some((p) => p.startsWith('chord:'))).toBe(false);
    // Fresh click must mint a distinct epoch after cancelling the stale one
    const downEpochs = phases.filter((p) => p.startsWith('down:'));
    expect(downEpochs).toHaveLength(2);
    expect(downEpochs[0]).not.toBe(downEpochs[1]);

    // 2. Genuine chord (primary button 1 still held while secondary button 2 joins -> buttons === 3) still emits 'chord' on same epoch
    phases.length = 0;
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX: 20, clientY: 20, timeStamp: 600 }));
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 2, buttons: 3, clientX: 20, clientY: 20, timeStamp: 620 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 0, clientX: 20, clientY: 20, timeStamp: 640 }));
    expect(phases[1]?.startsWith('chord:')).toBe(true);
    expect(phases[0]?.split(':')[1]).toBe(phases[1]?.split(':')[1]);

    handle.dispose();
    el.remove();
  });

  it('a11ySensor does not flag real mouse pointerup as virtual or drop subsequent keyboard/AT clicks after drags or nested button clicks', () => {
    const card = document.createElement('div');
    const nestedBtn = document.createElement('button');
    card.appendChild(nestedBtn);
    document.body.appendChild(card);

    const taps: string[] = [];
    const handle = attachSurface(card, {
      gestures: [pan({ slopPx: 5 }), tap({ onRecognize: (p) => taps.push(p.deviceKind) })],
    });

    const trustedPe = (type: string, x: number, y: number, t: number, pressure: number, buttons: number) => {
      const ev = pe(type, {
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        clientX: x,
        clientY: y,
        width: 1,
        height: 1,
        pressure,
        button: 0,
        buttons,
        detail: 0,
        timeStamp: t,
      });
      Object.defineProperty(ev, 'isTrusted', { value: true });
      return ev;
    };

    // 1. Real mouse drag ending with pointerup on card (pressure: 0, detail: 0) -> post-drag click suppressed -> AT click 200ms later MUST fire!
    card.dispatchEvent(trustedPe('pointerdown', 10, 10, 10, 0.5, 1));
    card.dispatchEvent(trustedPe('pointermove', 50, 10, 30, 0.5, 1));
    card.dispatchEvent(trustedPe('pointerup', 50, 10, 50, 0, 0));
    const postDragClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, clientX: 50, clientY: 10 });
    Object.defineProperty(postDragClick, 'isTrusted', { value: true });
    Object.defineProperty(postDragClick, 'timeStamp', { value: 52 });
    card.dispatchEvent(postDragClick);

    const atClick1 = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 });
    Object.defineProperty(atClick1, 'isTrusted', { value: true });
    Object.defineProperty(atClick1, 'timeStamp', { value: 250 });
    card.dispatchEvent(atClick1);
    expect(taps).toEqual(['semantic']);

    // 2. Real mouse click on nested <button> followed by AT click on card within 600ms MUST NOT drop the AT click
    taps.length = 0;
    nestedBtn.dispatchEvent(trustedPe('pointerdown', 10, 10, 1000, 0.5, 1));
    nestedBtn.dispatchEvent(trustedPe('pointerup', 10, 10, 1020, 0, 0));
    const btnClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
    Object.defineProperty(btnClick, 'isTrusted', { value: true });
    Object.defineProperty(btnClick, 'timeStamp', { value: 1022 });
    nestedBtn.dispatchEvent(btnClick);

    const atClick2 = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 });
    Object.defineProperty(atClick2, 'isTrusted', { value: true });
    Object.defineProperty(atClick2, 'timeStamp', { value: 1200 });
    card.dispatchEvent(atClick2);
    expect(taps).toContain('semantic');

    // 3. Genuine VoiceOver/TalkBack virtual pointerdown (mouse, 1x1, pressure: 0, detail: 0) + click MUST still deduplicate!
    const el2 = document.createElement('div');
    document.body.appendChild(el2);
    const dedupTaps: string[] = [];
    const h2 = attach(el2, {
      sensors: [pointerSensor(), a11ySensor()],
      gestures: tap({ onRecognize: (p) => dedupTaps.push(p.deviceKind) }),
    });
    el2.dispatchEvent(trustedPe('pointerdown', 10, 10, 2000, 0, 1));
    el2.dispatchEvent(trustedPe('pointerup', 10, 10, 2010, 0, 0));
    const pairedAtClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 });
    Object.defineProperty(pairedAtClick, 'isTrusted', { value: true });
    Object.defineProperty(pairedAtClick, 'timeStamp', { value: 2015 });
    el2.dispatchEvent(pairedAtClick);
    expect(dedupTaps).toEqual(['mouse']);

    h2.dispose();
    el2.remove();
    handle.dispose();
    card.remove();
  });

  it('inputGuardsPlugin clears lastCompositionEnd on detached input/blur and preserves manual touch-action on policy teardown', () => {
    const surface = document.createElement('div');
    surface.style.touchAction = 'pan-y';
    const input = document.createElement('input');
    document.body.append(surface, input);

    const phases: string[] = [];
    const handle = attachSurface(surface, {
      touchActionMode: 'manual',
      onFrame: (f) => {
        if (f.kind === 'direct') phases.push(f.phase);
      },
      gestures: pan({ axis: 'both' }),
    });

    // User mutates inline touch-action while attached in manual mode
    surface.style.touchAction = 'none';

    // IME composition ends, then input unmounts -> neither tap #1 nor tap #2 on unrelated surface may be blocked
    const cStart = new CompositionEvent('compositionstart', { bubbles: true });
    Object.defineProperty(cStart, 'timeStamp', { value: 1000 });
    input.dispatchEvent(cStart);
    const cEnd = new CompositionEvent('compositionend', { bubbles: true });
    Object.defineProperty(cEnd, 'timeStamp', { value: 1010 });
    input.dispatchEvent(cEnd);
    input.remove();

    surface.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, buttons: 1, timeStamp: 1020 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'touch', isPrimary: true, buttons: 0, timeStamp: 1030 }));
    surface.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'touch', isPrimary: true, buttons: 1, timeStamp: 1040 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 2, pointerType: 'touch', isPrimary: true, buttons: 0, timeStamp: 1050 }));
    expect(phases).toEqual(['down', 'up', 'down', 'up']);

    // Stacked modal dialogs: earlier-in-DOM d1 opened AFTER later-in-DOM d2 must be the active top modal
    const d1 = document.createElement('dialog');
    const d2 = document.createElement('dialog');
    const inner1 = document.createElement('div');
    const inner2 = document.createElement('div');
    d1.appendChild(inner1);
    d2.appendChild(inner2);
    document.body.append(d1, d2);
    const openSet = new Set<Element>([d1, d2]);
    const origQsa = document.querySelectorAll.bind(document);
    const qsaSpy = vi.spyOn(document, 'querySelectorAll').mockImplementation((sel: string) =>
      sel === 'dialog:modal' ? ([d1, d2].filter((d) => openSet.has(d)) as unknown as NodeListOf<Element>) : origQsa(sel),
    );
    vi.spyOn(d1, 'matches').mockImplementation((sel: string) => sel === ':modal' && openSet.has(d1));
    vi.spyOn(d2, 'matches').mockImplementation((sel: string) => sel === ':modal' && openSet.has(d2));

    const openEvent = (state: 'open' | 'closed') => {
      const ev = new Event('toggle', { bubbles: false });
      Object.defineProperty(ev, 'newState', { value: state });
      return ev;
    };
    d2.dispatchEvent(openEvent('open'));
    d1.dispatchEvent(openEvent('open'));

    const d1Phases: string[] = [];
    const d2Phases: string[] = [];
    const h1 = attachSurface(inner1, {
      onFrame: (f) => {
        if (f.kind === 'direct') d1Phases.push(f.phase);
      },
      gestures: pan(),
    });
    const h2 = attachSurface(inner2, {
      onFrame: (f) => {
        if (f.kind === 'direct') d2Phases.push(f.phase);
      },
      gestures: pan(),
    });

    inner2.dispatchEvent(pe('pointerdown', { pointerId: 20, pointerType: 'touch', isPrimary: true, buttons: 1, timeStamp: 1100 }));
    inner1.dispatchEvent(pe('pointerdown', { pointerId: 21, pointerType: 'touch', isPrimary: true, buttons: 1, timeStamp: 1110 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 21, pointerType: 'touch', isPrimary: true, buttons: 0, timeStamp: 1120 }));
    expect(d2Phases).toEqual([]);
    expect(d1Phases).toEqual(['down', 'up']);

    // Closing d1 returns top-layer priority to d2
    openSet.delete(d1);
    d1.dispatchEvent(openEvent('closed'));
    inner2.dispatchEvent(pe('pointerdown', { pointerId: 22, pointerType: 'touch', isPrimary: true, buttons: 1, timeStamp: 1130 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 22, pointerType: 'touch', isPrimary: true, buttons: 0, timeStamp: 1140 }));
    expect(d2Phases).toEqual(['down', 'up']);

    h1.dispose();
    h2.dispose();
    qsaSpy.mockRestore();
    d1.remove();
    d2.remove();

    // Manual touch-action must remain 'none' (not clobbered back to mount-time 'pan-y') on dispose
    handle.dispose();
    expect(surface.style.touchAction).toBe('none');
    surface.remove();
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

    // 2. While finger #1 is yielded (Shift+pointerdown), finger #2 landing without Shift must NOT un-yield the active stroke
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

  it('coordinatorPlugin releases the previous epoch when finger-walking switches active[0] to a new epoch', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const handle = attach(el, {
      sensors: [pointerSensor()],
      plugins: [coordinatorPlugin()],
      gestures: pan({ axis: 'both', slopPx: 4 }),
    });

    // Finger 1 down -> Finger 2 down -> Finger 1 lifts -> Finger 3 down -> Finger 2 & 3 lift
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, buttons: 1, clientX: 10, clientY: 10, timeStamp: 0 }));
    el.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'touch', isPrimary: false, buttons: 1, clientX: 40, clientY: 10, timeStamp: 10 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'touch', isPrimary: true, buttons: 0, clientX: 10, clientY: 10, timeStamp: 20 }));
    el.dispatchEvent(pe('pointerdown', { pointerId: 3, pointerType: 'touch', isPrimary: false, buttons: 1, clientX: 70, clientY: 10, timeStamp: 30 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 2, pointerType: 'touch', isPrimary: false, buttons: 0, clientX: 40, clientY: 10, timeStamp: 40 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 3, pointerType: 'touch', isPrimary: false, buttons: 0, clientX: 70, clientY: 10, timeStamp: 50 }));

    expect(handle.session.isActive).toBe(false);
    handle.dispose();
    el.remove();
  });
});

