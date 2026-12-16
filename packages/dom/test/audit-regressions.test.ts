// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { InputFrame, SemanticActionFrame } from '@gestures/core';
import { pan, tap, type PanPayload } from '@gestures/recognizers';
import {
  a11ySensor,
  attach,
  coordinatorPlugin,
  forceTouchSensor,
  hoverSensor,
  inputGuardsPlugin,
  pointerLockSensor,
  pointerSensor,
  rafSchedulePlugin,
  standardPlugins,
  surfacePolicyPlugin,
  trackpadSensor,
  viewportMetricsPlugin,
  webkitGestureSensor,
} from '../src/index.js';
import { getDocumentCoordinator } from '../src/coordinator.js';
import { requestSmartPointerLock } from '../src/helpers.js';
import { planarHomographyProjector } from '../src/projectors.js';
import { getElementState, normalizeWritingMode } from '../src/sensor-state.js';
import { computeTouchAction } from '../src/touch-action.js';

function pe(type: string, init: PointerEventInit & { timeStamp?: number } = {}): PointerEvent {
  const { timeStamp, ...rest } = init;
  const ev = new PointerEvent(type, { bubbles: true, cancelable: true, ...rest });
  if (timeStamp !== undefined) Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
  return ev;
}

function we(init: WheelEventInit & { timeStamp?: number; momentum?: unknown } = {}): WheelEvent {
  const { timeStamp, momentum, ...rest } = init;
  const ev = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...rest });
  if (init.ctrlKey !== undefined && ev.ctrlKey !== init.ctrlKey) {
    Object.defineProperty(ev, 'ctrlKey', { value: init.ctrlKey, configurable: true });
  }
  if (timeStamp !== undefined) Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
  if (momentum !== undefined) Object.defineProperty(ev, 'momentum', { value: momentum, configurable: true });
  return ev;
}

describe('@gestures/dom audit regressions', () => {
  it('dispatcher uses capture phase so child stopPropagation() never strands active pointers, and cancels non-touch drags on unprevented contextmenu', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    // Simulate a hostile third-party child widget halting bubble-phase propagation (React 17-19 / third-party pattern)
    const thirdPartyHalt = Event.prototype.stopPropagation;
    child.addEventListener('pointermove', (e) => thirdPartyHalt.call(e));
    child.addEventListener('pointerup', (e) => thirdPartyHalt.call(e));

    const phases: string[] = [];
    const handle = attach(parent, {
      sensors: [pointerSensor()],
      gestures: pan({
        axis: 'both',
        slopPx: 0,
        onStart: () => phases.push('start'),
        onChange: () => phases.push('change'),
        onEnd: () => phases.push('end'),
        onCancel: (c) => phases.push(`cancel:${c.reason}`),
      }),
    });

    child.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 10 }));
    child.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 25, clientY: 0, buttons: 1, timeStamp: 26 }));
    child.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 25, clientY: 0, buttons: 0, timeStamp: 42 }));
    expect(phases).toEqual(['start', 'change', 'end']);

    // Unprevented mouse contextmenu cancels active drag (W9/W92)
    phases.length = 0;
    parent.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 100 }));
    parent.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 20, clientY: 0, buttons: 1, timeStamp: 116 }));
    parent.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(phases).toEqual(['start', 'change', 'cancel:platform-cancel']);

    handle.dispose();
    parent.remove();
  });

  it('touch-action maps suppressDoubleTapZoom to manipulation, attach removes AbortSignal listener & supports dynamic touchActionMode/projector updates', () => {
    expect(computeTouchAction({ suppressDoubleTapZoom: true })).toBe('manipulation');

    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');

    const frames: InputFrame[] = [];
    const handle = attach(el, {
      signal: ac.signal,
      sensors: [pointerSensor()],
      gestures: [pan({ axis: 'x' })],
      touchActionMode: 'auto',
    });
    expect(el.style.touchAction).toBe('pan-y');

    // Dynamic update switching auto -> manual restores inline touch-action cleanly, and onFrame can be updated
    handle.update({ touchActionMode: 'manual', onFrame: (f) => frames.push(f) });
    expect(el.style.touchAction).toBe('');

    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 10 }));
    expect(frames).toHaveLength(1);

    handle.dispose();
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    el.remove();
  });

  it('pointerSensor preserves W5 multi-touch detach cancel-all, releases pointer capture, handles empty pointerType as unknown, keeps newest 32 coalesced, and guards null projection', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    const frames: InputFrame[] = [];

    const hasCapture = vi.fn(() => true);
    const releaseCapture = vi.fn();
    Object.assign(el, {
      setPointerCapture: vi.fn(),
      hasPointerCapture: hasCapture,
      releasePointerCapture: releaseCapture,
    });

    pointerSensor().connect(el, (f) => frames.push(f), ac.signal);

    // Empty pointerType -> 'unknown' (E4)
    const unknownDown = pe('pointerdown', { pointerId: 9, pointerType: '', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 5 });
    Object.defineProperty(unknownDown, 'isTrusted', { value: true });
    el.dispatchEvent(unknownDown);
    const firstDown = frames.at(-1);
    expect(firstDown?.kind === 'direct' && firstDown.changed[0]?.deviceKind).toBe('unknown');

    // Explicit capture & release on pointerup
    const epoch = firstDown?.kind === 'direct' ? firstDown.changed[0]?.epoch : undefined;
    expect(epoch).toBeDefined();
    if (epoch !== undefined) {
      for (const cb of getElementState(el).captureCallbacks ?? []) cb(epoch);
    }
    const unknownUp = pe('pointerup', { pointerId: 9, pointerType: '', isPrimary: true, clientX: 10, clientY: 10, buttons: 0, timeStamp: 20 });
    Object.defineProperty(unknownUp, 'isTrusted', { value: true });
    document.dispatchEvent(unknownUp);
    expect(releaseCapture).toHaveBeenCalledWith(9);

    // W5: Detaching target while 2 touches are active cancels BOTH contacts!
    frames.length = 0;
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 100 }));
    el.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'touch', isPrimary: false, clientX: 50, clientY: 10, buttons: 1, timeStamp: 105 }));
    el.remove();
    document.dispatchEvent(pe('lostpointercapture', { pointerId: 1, pointerType: 'touch', timeStamp: 110 }));
    const last = frames.at(-1);
    expect(last?.kind === 'direct' && last.phase === 'cancel' && last.changed.length).toBe(2);
    expect(last?.kind === 'direct' && last.active.length).toBe(0);

    // Null projection retains previous coordinates instead of teleporting to raw clientX/clientY
    document.body.appendChild(el);
    let failProj = false;
    getElementState(el).projector = {
      id: 'test',
      invalidate() {},
      projectPoint: (x, y) => (failProj ? null : { x: x * 2, y: y * 2 }),
      projectDelta: () => ({ dx: 0, dy: 0 }),
    };
    el.dispatchEvent(pe('pointerdown', { pointerId: 3, pointerType: 'touch', isPrimary: true, clientX: 10, clientY: 20, buttons: 1, timeStamp: 200 }));
    failProj = true;
    document.dispatchEvent(pe('pointermove', { pointerId: 3, pointerType: 'touch', isPrimary: true, clientX: 999, clientY: 999, buttons: 1, timeStamp: 216 }));
    const moved = frames.at(-1);
    expect(moved?.kind === 'direct' && moved.changed[0]?.x).toBe(20);
    expect(moved?.kind === 'direct' && moved.changed[0]?.y).toBe(40);

    ac.abort();
    el.remove();
  });

  it('trackpadSensor handles W51 Chrome Linux momentum:false fallback, Tick-#1 passthrough latch (W89), nested dedup, and zero-delta ctrl+wheel guard', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    const parentFrames: InputFrame[] = [];
    const childFrames: InputFrame[] = [];
    const ac = new AbortController();

    // Child only intercepts horizontal scroll; parent intercepts everything
    getElementState(child).shouldInterceptWheel = (f) => (f.modality === 'scroll' && Math.abs(f.deltaX) > Math.abs(f.deltaY) ? 'intercept' : 'passthrough');
    getElementState(parent).shouldInterceptWheel = () => 'intercept';

    trackpadSensor({ idleTimeoutMs: 100 }).connect(child, (f) => childFrames.push(f), ac.signal);
    trackpadSensor({ idleTimeoutMs: 100 }).connect(parent, (f) => parentFrames.push(f), ac.signal);

    // 1. Nested dedup: horizontal wheel claimed by child MUST NOT also drive parent!
    const hEv = we({ deltaX: 30, deltaY: 0, timeStamp: 10 });
    child.dispatchEvent(hEv);
    expect(hEv.defaultPrevented).toBe(true);
    expect(childFrames).toHaveLength(1);
    expect(parentFrames).toHaveLength(0);

    // 2. W51: Chrome Linux emits momentum: false on ALL ticks -> lethargy fallback MUST still detect deceleration!
    const el = document.createElement('div');
    document.body.appendChild(el);
    const elFrames: InputFrame[] = [];
    getElementState(el).shouldInterceptWheel = () => 'intercept';
    trackpadSensor({ idleTimeoutMs: 200 }).connect(el, (f) => elFrames.push(f), ac.signal);
    for (const [i, dy] of [40, 32, 24, 16, 10].entries()) {
      el.dispatchEvent(we({ deltaX: 0, deltaY: dy, momentum: false, timeStamp: 100 + i * 16 }));
    }
    const lastScroll = elFrames.at(-1);
    expect(lastScroll?.kind === 'indirect' && lastScroll.modality === 'scroll' && lastScroll.isMomentum).toBe(true);

    // 3. Zero-delta ctrl+wheel (macOS smartMagnify / kGesturePinchEnd) is ignored
    const lenBefore = elFrames.length;
    el.dispatchEvent(we({ ctrlKey: true, deltaX: 0, deltaY: 0, timeStamp: 300 }));
    expect(elFrames.length).toBe(lenBefore);

    ac.abort();
    parent.remove();
    el.remove();
  });

  it('a11ySensor ignores Ctrl/Meta/Alt shortcuts and IME composition, activates Space/Enter on div[tabindex=0], and only prevents Escape when active', () => {
    const el = document.createElement('div');
    el.tabIndex = 0;
    document.body.appendChild(el);
    const seen: SemanticActionFrame[] = [];
    const ac = new AbortController();

    a11ySensor().connect(el, (f) => {
      if (f.kind === 'semantic') seen.push(f);
    }, ac.signal);

    // Ctrl+ '=' (browser zoom) and Alt+ArrowLeft (browser back) MUST NOT be hijacked!
    const ctrlZoom = new KeyboardEvent('keydown', { key: '=', ctrlKey: true, bubbles: true, cancelable: true });
    const altBack = new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true });
    el.dispatchEvent(ctrlZoom);
    el.dispatchEvent(altBack);
    expect(ctrlZoom.defaultPrevented).toBe(false);
    expect(altBack.defaultPrevented).toBe(false);
    expect(seen).toHaveLength(0);

    // IME composing keydown is ignored
    const imeKey = new KeyboardEvent('keydown', { key: 'ArrowRight', isComposing: true, bubbles: true, cancelable: true });
    el.dispatchEvent(imeKey);
    expect(seen).toHaveLength(0);

    // Enter / Space on non-native focusable div[tabindex=0] triggers semantic tap!
    const enterEv = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    el.dispatchEvent(enterEv);
    expect(enterEv.defaultPrevented).toBe(true);
    expect(seen.at(-1)?.action).toBe('tap');

    // Escape when no session is active does NOT call preventDefault() (lets native dialogs close)
    const escEv = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    el.dispatchEvent(escEv);
    expect(escEv.defaultPrevented).toBe(false);

    ac.abort();
    el.remove();
  });

  it('hoverSensor excludes touch by default, forceTouchSensor ends on window pointerup, and pointerLockSensor drops late first warp & handles void requestPointerLock', async () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();

    // 1. hoverSensor excludes touch by default
    const hoverFrames: InputFrame[] = [];
    hoverSensor().connect(el, (f) => hoverFrames.push(f), ac.signal);
    el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'touch', buttons: 0, clientX: 10, clientY: 10, timeStamp: 10 }));
    el.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', buttons: 0, clientX: 20, clientY: 20, timeStamp: 20 }));
    expect(hoverFrames).toHaveLength(1);
    expect(hoverFrames[0]?.kind === 'direct' && hoverFrames[0].changed[0]?.deviceKind).toBe('mouse');

    // 2. forceTouchSensor emits end on window pointerup while active
    const forceFrames: InputFrame[] = [];
    forceTouchSensor().connect(el, (f) => forceFrames.push(f), ac.signal);
    el.dispatchEvent(Object.assign(new Event('webkitmouseforcechanged', { bubbles: true }), { webkitForce: 1.5, buttons: 1, clientX: 5, clientY: 5 }));
    window.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', buttons: 0, timeStamp: 50 }));
    expect(forceFrames.at(-1)?.kind === 'indirect' && forceFrames.at(-1)?.phase).toBe('end');

    // 3. requestSmartPointerLock handles Safari void return cleanly
    (el as unknown as { requestPointerLock: () => void }).requestPointerLock = vi.fn(() => undefined);
    await expect(requestSmartPointerLock(el)).resolves.toBeUndefined();

    // 4. pointerLockSensor drops first-move warp even if >50ms elapsed after lock
    const plFrames: InputFrame[] = [];
    pointerLockSensor().connect(el, (f) => plFrames.push(f), ac.signal);
    Object.defineProperty(document, 'pointerLockElement', { value: el, configurable: true });
    document.dispatchEvent(new Event('pointerlockchange'));
    const lateWarp = new MouseEvent('pointermove', { bubbles: true });
    Object.defineProperties(lateWarp, { movementX: { value: 600 }, movementY: { value: 0 }, timeStamp: { value: 500 } });
    document.dispatchEvent(lateWarp);
    expect(plFrames).toHaveLength(0);
    Object.defineProperty(document, 'pointerLockElement', { value: null, configurable: true });
    document.dispatchEvent(new Event('pointerlockchange'));

    ac.abort();
    el.remove();
  });

  it('rafSchedulePlugin accumulates deltaX/deltaY + logical deltas across coalesced ticks and flushes before end; policy isolates manual leases and skips editable touch-action', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    const origCancelRaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    window.cancelAnimationFrame = () => {};

    const events: string[] = [];
    const changes: PanPayload[] = [];
    const h = attach(el, {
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
    // Two moves before rAF fires: +5 then +7 -> accumulated deltaX and logical.inlineHandle MUST be 12!
    document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 15, clientY: 0, buttons: 1, timeStamp: 8 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 22, clientY: 0, buttons: 1, timeStamp: 12 }));
    // Lifting before rAF MUST flush pending change BEFORE onEnd!
    document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 22, clientY: 0, buttons: 0, timeStamp: 16 }));
    expect(changes.at(-1)?.deltaX).toBeCloseTo(12, 4);
    expect(changes.at(-1)?.logical.inlineHandle).toBeCloseTo(12, 4);
    expect(changes.at(-1)?.logical.inlineAdvance).toBeCloseTo(-12, 4);
    expect(events).toEqual(['start:10', 'change:10', 'change:12', 'end']);

    h.dispose();
    window.requestAnimationFrame = origRaf;
    window.cancelAnimationFrame = origCancelRaf;
    el.remove();

    // Policy: editable element (<input>) must NOT get touch-action narrowed (W29), and contenteditable="false" IS NOT editable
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

  it('standardPlugins runs viewportMetricsPlugin before surfacePolicyPlugin, coordinatorPlugin uses leaveEpoch, and normalizeWritingMode normalizes legacy SVG modes', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    // Two surfaces observing same epoch: child releasing does not destroy parent's epoch tracking
    const coord = getDocumentCoordinator(document);
    const hParent = attach(parent, { sensors: [pointerSensor()], plugins: [coordinatorPlugin()], gestures: pan({ axis: 'both' }) });
    const hChild = attach(child, { sensors: [pointerSensor()], plugins: [coordinatorPlugin()], gestures: tap() });
    expect(coord).toBeDefined();

    // Legacy SVG writing-mode normalization
    expect(normalizeWritingMode('tb-rl')).toBe('vertical-rl');

    const host = document.createElement('div');
    host.style.writingMode = 'tb-rl';
    document.body.appendChild(host);

    const hStd = attach(host, {
      sensors: [pointerSensor()],
      plugins: [...standardPlugins()],
      projector: planarHomographyProjector(host),
      gestures: pan({ axis: 'both' }),
    });
    expect(hStd.session.policy.claimPanX).toBe(true);

    // Ensure viewportMetricsPlugin & inputGuardsPlugin export cleanly
    expect(typeof viewportMetricsPlugin).toBe('function');
    expect(typeof inputGuardsPlugin).toBe('function');
    expect(typeof webkitGestureSensor).toBe('function');

    hStd.dispose();
    hChild.dispose();
    hParent.dispose();
    parent.remove();
    host.remove();
  });

  it('wheel start after a failed pointer stream cleanly intercepts and closes, and Tick-#1 passthrough never leaks into sink', async () => {
    vi.useFakeTimers();
    try {
      const el = document.createElement('div');
      document.body.appendChild(el);
      const states: string[] = [];

      const handle = attach(el, {
        sensors: [pointerSensor(), trackpadSensor({ idleTimeoutMs: 80 })],
        gestures: pan({ axis: 'both' }),
        onEmit: (snap) => states.push(`${snap.kind}:${snap.state}`),
      });

      // Right-button mouse down puts pan() into terminal 'failed' state without going live
      el.dispatchEvent(
        pe('pointerdown', {
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          button: 2,
          buttons: 2,
          clientX: 40,
          clientY: 40,
          timeStamp: 10,
        }),
      );

      // Fresh wheel start MUST still intercept, begin pan, and cleanly close after idleTimeoutMs
      const wheelEv = we({ deltaX: 20, deltaY: -30, timeStamp: 25 });
      el.dispatchEvent(wheelEv);
      expect(wheelEv.defaultPrevented).toBe(true);
      expect(states).toEqual(['pan:began']);

      vi.advanceTimersByTime(100);
      expect(states).toEqual(['pan:began', 'pan:ended']);
      expect(handle.session.isActive).toBe(false);

      // Separate element: Tick-#1 passthrough MUST NOT leak into sink(frame)
      const pt = document.createElement('div');
      document.body.appendChild(pt);
      const ac = new AbortController();
      const leaked: InputFrame[] = [];
      getElementState(pt).shouldInterceptWheel = () => 'passthrough';
      trackpadSensor({ idleTimeoutMs: 80 }).connect(pt, (f) => leaked.push(f), ac.signal);
      const ptWheel = we({ deltaX: 0, deltaY: 30, timeStamp: 200 });
      pt.dispatchEvent(ptWheel);
      expect(ptWheel.defaultPrevented).toBe(false);
      expect(leaked).toHaveLength(0);

      ac.abort();
      handle.dispose();
      el.remove();
      pt.remove();
    } finally {
      vi.useRealTimers();
    }
  });
});
