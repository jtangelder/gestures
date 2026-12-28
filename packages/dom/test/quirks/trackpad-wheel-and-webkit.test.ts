// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { IndirectPinchFrame, IndirectScrollFrame, InputFrame } from '@gestures/core';
import { pan, pinch, tap, transform } from '@gestures/recognizers';
import { attach, attachSurface, pointerSensor, race, trackpadSensor, webkitGestureSensor } from '../../src/index.js';
import { acquireKeyModifiers } from '../../src/sensor-state.js';
import { pe, we } from '../dom-test-helpers.js';

function createSurface() {
  const el = document.createElement('div');
  document.body.appendChild(el);
  return { el, cleanup: () => el.remove() };
}

describe('Trackpad, wheel, and WebKit GestureEvent browser quirks', () => {
  it('intercepts trackpad wheel events on surfaces configured with touch-action: none', () => {
    const s = createSurface();
    const deltas: number[] = [];
    const handle = attachSurface(s.el, {
      gestures: [pan({ axis: 'both', onChange: (e) => deltas.push(e.deltaY) })],
    });

    expect(s.el.style.touchAction).toBe('none');
    const ev = we({ deltaY: 24, timeStamp: 10 });
    s.el.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(deltas).toEqual([-24]);

    handle.dispose();
    s.cleanup();
  });

  it('reads WheelEvent.deltaMode before deltaX/deltaY/deltaZ so Gecko does not mutate line mode to pixels', () => {
    const s = createSurface();
    const frames: IndirectScrollFrame[] = [];
    const handle = attach(s.el, {
      sensors: [trackpadSensor()],
      gestures: [pan({ axis: 'both' })],
      onFrame: (frame) => {
        if (frame.kind === 'indirect' && frame.modality === 'scroll') frames.push(frame);
      },
    });

    const readOrder: string[] = [];
    let mutatedToPixels = false;
    const ev = new WheelEvent('wheel', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'timeStamp', { value: 100 });
    Object.defineProperty(ev, 'deltaMode', {
      get() {
        readOrder.push('deltaMode');
        return mutatedToPixels ? 0 : 1;
      },
    });
    Object.defineProperty(ev, 'deltaX', {
      get() {
        readOrder.push('deltaX');
        mutatedToPixels = true;
        return 0;
      },
    });
    Object.defineProperty(ev, 'deltaY', {
      get() {
        readOrder.push('deltaY');
        mutatedToPixels = true;
        return 3;
      },
    });

    s.el.dispatchEvent(ev);
    expect(readOrder[0]).toBe('deltaMode');
    expect(frames).toHaveLength(1);
    expect(frames[0]?.deltaY).toBe(120);

    handle.dispose();
    s.cleanup();
  });

  it('avoids double-swapping Shift + Wheel when macOS AppKit has already swapped deltaY into deltaX', () => {
    const s = createSurface();
    const frames: IndirectScrollFrame[] = [];
    const handle = attach(s.el, {
      sensors: [trackpadSensor()],
      gestures: [pan({ axis: 'both' })],
      onFrame: (frame) => {
        if (frame.kind === 'indirect' && frame.modality === 'scroll') frames.push(frame);
      },
    });

    s.el.dispatchEvent(we({ shiftKey: true, deltaX: 0, deltaY: 40, timeStamp: 10 }));
    s.el.dispatchEvent(we({ shiftKey: true, deltaX: 40, deltaY: 0, timeStamp: 40 }));

    expect(frames.map((f) => [f.deltaX, f.deltaY])).toEqual([
      [40, 0],
      [40, 0],
    ]);

    handle.dispose();
    s.cleanup();
  });

  it('latches Tick #1 passthrough when declined and skips preventDefault on subsequent non-cancelable ticks', () => {
    const s = createSurface();
    const frames: InputFrame[] = [];
    // pan({ axis: 'x' }) enables requireTick1Wheel so the listener IS bound, yet declines a pure vertical scroll on Tick #1
    const handle = attach(s.el, {
      sensors: [trackpadSensor()],
      gestures: [pan({ axis: 'x' })],
      onFrame: (frame) => frames.push(frame),
    });

    const tick1 = we({ deltaX: 0, deltaY: 20, cancelable: true, timeStamp: 10 });
    const tick2 = we({ deltaX: 12, deltaY: 20, cancelable: false, timeStamp: 26 });
    s.el.dispatchEvent(tick1);
    s.el.dispatchEvent(tick2);

    expect(tick1.defaultPrevented).toBe(false);
    expect(tick2.defaultPrevented).toBe(false);
    expect(frames).toHaveLength(0);

    // Confirm a new gesture session with horizontal intent DOES intercept on Tick #1 and still checks ev.cancelable on Tick #2
    const s2 = createSurface();
    const handle2 = attach(s2.el, {
      sensors: [trackpadSensor()],
      gestures: [pan({ axis: 'both' })],
    });
    const intercepted1 = we({ deltaY: 16, cancelable: true, timeStamp: 10 });
    const intercepted2 = we({ deltaY: 12, cancelable: false, timeStamp: 26 });
    s2.el.dispatchEvent(intercepted1);
    s2.el.dispatchEvent(intercepted2);
    expect(intercepted1.defaultPrevented).toBe(true);
    expect(intercepted2.defaultPrevented).toBe(false);

    handle.dispose();
    handle2.dispose();
    s.cleanup();
    s2.cleanup();
  });

  it('classifies momentum from native WheelEvent.momentum and falls back to decaying-magnitude detection when momentum is false or absent', () => {
    // 1. Native WheelEvent.momentum (macOS Chrome/Safari future API)
    const sNative = createSurface();
    const nativeFrames: IndirectScrollFrame[] = [];
    const hNative = attach(sNative.el, {
      sensors: [trackpadSensor()],
      gestures: [pan({ axis: 'both' })],
      onFrame: (f) => {
        if (f.kind === 'indirect' && f.modality === 'scroll') nativeFrames.push(f);
      },
    });
    sNative.el.dispatchEvent(we({ deltaY: 30, timeStamp: 10, momentum: 'none' }));
    sNative.el.dispatchEvent(we({ deltaY: 20, timeStamp: 26, momentum: 'update' }));
    expect(nativeFrames[0]?.isMomentum).toBe(false);
    expect(nativeFrames[1]?.isMomentum).toBe(true);
    hNative.dispose();
    sNative.cleanup();

    // 2. Heuristic fallback when Chromium Linux/Windows reports momentum: false on every tick
    const sFallback = createSurface();
    const fallbackFrames: IndirectScrollFrame[] = [];
    const hFallback = attach(sFallback.el, {
      sensors: [trackpadSensor()],
      gestures: [pan({ axis: 'both' })],
      onFrame: (f) => {
        if (f.kind === 'indirect' && f.modality === 'scroll') fallbackFrames.push(f);
      },
    });
    for (const [i, dy] of [40, 36, 26, 14].entries()) {
      sFallback.el.dispatchEvent(we({ deltaY: dy, timeStamp: 10 + i * 16, momentum: false }));
    }
    expect(fallbackFrames.at(-1)?.isMomentum).toBe(true);
    hFallback.dispose();
    sFallback.cleanup();
  });

  it('uses physical Control key tracking to distinguish discrete Ctrl+wheel zoom notches from smooth trackpad pinch', () => {
    const s = createSurface();
    const pinches: IndirectPinchFrame[] = [];
    const handle = attach(s.el, {
      sensors: [trackpadSensor()],
      gestures: [pinch()],
      onFrame: (f) => {
        if (f.kind === 'indirect' && f.modality === 'pinch') pinches.push(f);
      },
    });

    // OS-synthesized trackpad pinch sets event.ctrlKey without physical Control keydown -> smooth
    s.el.dispatchEvent(we({ ctrlKey: true, deltaY: -50, timeStamp: 10 }));
    expect(pinches[0]?.isDiscrete).toBe(false);

    // Physical Control key held + >= 40 px notch -> discrete mouse wheel zoom
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', code: 'ControlLeft' }));
    s.el.dispatchEvent(we({ ctrlKey: true, deltaY: -100, timeStamp: 40 }));
    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control', code: 'ControlLeft' }));
    expect(pinches[1]?.isDiscrete).toBe(true);

    handle.dispose();
    s.cleanup();
  });

  it('binds webkitGestureSensor lazily only when pinch/rotate gestures need GestureEvent (avoids synchronous iOS IPC)', () => {
    const s = createSurface();
    const origGestureEvent = (window as unknown as Record<string, unknown>).GestureEvent;
    try {
      (window as unknown as Record<string, unknown>).GestureEvent = function GestureEvent() {};
      const added: string[] = [];
      const origAdd = s.el.addEventListener.bind(s.el);
      s.el.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
        added.push(type);
        return origAdd(type, listener, opts);
      }) as typeof s.el.addEventListener;

      const handle = attachSurface(s.el, { gestures: [tap()] });
      expect(added.filter((t) => t === 'gesturestart')).toHaveLength(0);

      handle.update({ gestures: [pinch()] });
      expect(added.filter((t) => t === 'gesturestart')).toHaveLength(1);
      handle.dispose();
    } finally {
      if (origGestureEvent === undefined) delete (window as unknown as Record<string, unknown>).GestureEvent;
      else (window as unknown as Record<string, unknown>).GestureEvent = origGestureEvent;
      s.cleanup();
    }
  });

  it('feature-detects macOS Safari GestureEvent via "GestureEvent" in window even when "ongesturestart" is absent', () => {
    const s = createSurface();
    const origGestureEvent = (window as unknown as Record<string, unknown>).GestureEvent;
    try {
      (window as unknown as Record<string, unknown>).GestureEvent = function GestureEvent() {};
      const pinchFrames: IndirectPinchFrame[] = [];
      const ac = new AbortController();

      try {
        expect('ongesturestart' in window).toBe(false);
        webkitGestureSensor().connect(s.el, (frame) => {
          if (frame.kind === 'indirect' && frame.modality === 'pinch') pinchFrames.push(frame);
        }, ac.signal);

        const start = Object.assign(new Event('gesturestart', { bubbles: true, cancelable: true }), {
          scale: 1,
          rotation: 0,
          clientX: 100,
          clientY: 100,
        });
        const change = Object.assign(new Event('gesturechange', { bubbles: true, cancelable: true }), {
          scale: 1.5,
          rotation: 12,
          clientX: 100,
          clientY: 100,
        });
        s.el.dispatchEvent(start);
        s.el.dispatchEvent(change);

        expect(start.defaultPrevented).toBe(true);
        expect(pinchFrames.length).toBeGreaterThanOrEqual(2);
        expect(pinchFrames.at(-1)?.scale).toBeCloseTo(1.5, 5);
      } finally {
        ac.abort();
      }
    } finally {
      if (origGestureEvent === undefined) delete (window as unknown as Record<string, unknown>).GestureEvent;
      else (window as unknown as Record<string, unknown>).GestureEvent = origGestureEvent;
      s.cleanup();
    }
  });

  it('ignores Safari GestureEvent while document touch contacts are active to avoid 3+ finger NSSet pair swaps', () => {
    const s = createSurface();
    const origGestureEvent = (window as unknown as Record<string, unknown>).GestureEvent;
    let handle: ReturnType<typeof attachSurface> | undefined;
    try {
      (window as unknown as Record<string, unknown>).GestureEvent = function GestureEvent() {};
      const pinchFrames: IndirectPinchFrame[] = [];
      handle = attachSurface(s.el, {
        gestures: [pinch()],
        onFrame: (f) => {
          if (f.kind === 'indirect' && f.modality === 'pinch') pinchFrames.push(f);
        },
      });

      s.el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, buttons: 1, clientX: 10, clientY: 10, timeStamp: 10 }));
      const start = Object.assign(new Event('gesturestart', { bubbles: true, cancelable: true }), {
        scale: 1,
        rotation: 0,
        clientX: 50,
        clientY: 50,
      });
      s.el.dispatchEvent(start);
      expect(pinchFrames).toHaveLength(0);
      expect(start.defaultPrevented).toBe(false);
    } finally {
      handle?.dispose();
      if (origGestureEvent === undefined) delete (window as unknown as Record<string, unknown>).GestureEvent;
      else (window as unknown as Record<string, unknown>).GestureEvent = origGestureEvent;
      s.cleanup();
    }
  });

  it('tracks keyboard modifiers via keydown/keyup so macOS GestureEvent and iPadOS wheel retain modifier state', () => {
    const [getMask, release] = acquireKeyModifiers(document);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', code: 'ShiftLeft' }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', code: 'ControlLeft' }));
    expect(getMask() & 1).toBe(1);
    expect(getMask() & 2).toBe(2);

    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', code: 'ShiftLeft' }));
    expect(getMask() & 1).toBe(0);
    expect(getMask() & 2).toBe(2);

    window.dispatchEvent(new Event('blur'));
    expect(getMask()).toBe(0);
    release();
  });

  it('suppresses paired synthetic ctrl+wheel during GestureEvent and for 200 ms after gestureend without blocking later wheel zoom', () => {
    const s = createSurface();
    const origGestureEvent = (window as unknown as Record<string, unknown>).GestureEvent;
    const onChange = vi.fn();
    let handle: ReturnType<typeof attach> | undefined;

    try {
      (window as unknown as Record<string, unknown>).GestureEvent = function GestureEvent() {};
      handle = attach(s.el, {
        sensors: [webkitGestureSensor(), trackpadSensor()],
        gestures: [pinch({ onChange })],
      });
      const makeG = (type: string, scale: number, timeStamp: number) => {
        const ev = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { scale, rotation: 0, clientX: 50, clientY: 50 });
        Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
        return ev;
      };
      s.el.dispatchEvent(makeG('gesturestart', 1, 100));
      s.el.dispatchEvent(makeG('gesturechange', 1.4, 116));
      const callsAfterGesture = onChange.mock.calls.length;

      // During GestureEvent -> suppressed
      const duringWheel = we({ ctrlKey: true, deltaY: -34, timeStamp: 120 });
      s.el.dispatchEvent(duringWheel);
      expect(duringWheel.defaultPrevented).toBe(true);
      expect(onChange.mock.calls.length).toBe(callsAfterGesture);

      // 100 ms after gestureend -> still inside 200 ms suppression window
      s.el.dispatchEvent(makeG('gestureend', 1.4, 150));
      const trailingWheel = we({ ctrlKey: true, deltaY: -20, timeStamp: 250 });
      s.el.dispatchEvent(trailingWheel);
      expect(trailingWheel.defaultPrevented).toBe(true);
      expect(onChange.mock.calls.length).toBe(callsAfterGesture);

      // 300 ms after gestureend -> wheel zoom works again
      const laterWheel = we({ ctrlKey: true, deltaY: -25, timeStamp: 450 });
      s.el.dispatchEvent(laterWheel);
      expect(onChange.mock.calls.length).toBeGreaterThan(callsAfterGesture);
    } finally {
      handle?.dispose();
      if (origGestureEvent === undefined) delete (window as unknown as Record<string, unknown>).GestureEvent;
      else (window as unknown as Record<string, unknown>).GestureEvent = origGestureEvent;
      s.cleanup();
    }
  });

  it('closes pending wheel/pinch idle tail on pointerdown before direct input, ignoring untrusted pointerdown on trusted stream', () => {
    vi.useFakeTimers();
    const s = createSurface();
    const events: string[] = [];
    const handle = attach(s.el, {
      sensors: [pointerSensor(), trackpadSensor({ idleTimeoutMs: 150 })],
      gestures: race(
        tap({ onRecognize: () => events.push('tap') }),
        transform({
          onStart: (p) => events.push(`transform:start:${p.modality}`),
          onEnd: (p) => events.push(`transform:end:${p.modality}`),
        }),
      ),
    });

    try {
      // 1. Ctrl+Wheel starts an indirect pinch stream (150ms idle tail armed)
      const wheelEv = we({ ctrlKey: true, deltaY: -120, timeStamp: 10 });
      s.el.dispatchEvent(wheelEv);
      expect(events).toEqual(['transform:start:indirect']);

      // 2. Immediate mouse pointerdown + pointerup (within 150ms, no timer advance) closes indirect pinch first and recognizes tap
      s.el.dispatchEvent(pe('pointerdown', { pointerType: 'mouse', pointerId: 1, button: 0, buttons: 1, clientX: 20, clientY: 20, timeStamp: 20 }));
      s.el.dispatchEvent(pe('pointerup', { pointerType: 'mouse', pointerId: 1, button: 0, buttons: 0, clientX: 20, clientY: 20, timeStamp: 30 }));
      expect(events).toEqual(['transform:start:indirect', 'transform:end:indirect', 'tap']);

      // 3. Untrusted pointerdown must NOT prematurely close a trusted wheel/pinch stream
      events.length = 0;
      const frames: InputFrame[] = [];
      const h2 = attach(s.el, {
        sensors: [trackpadSensor({ idleTimeoutMs: 150 })],
        onFrame: (f) => frames.push(f),
        gestures: pinch(),
      });
      const trustedWheel = we({ ctrlKey: true, deltaY: -60, timeStamp: 100 });
      Object.defineProperty(trustedWheel, 'isTrusted', { value: true });
      s.el.dispatchEvent(trustedWheel);
      expect(frames.map((f) => f.kind === 'indirect' && f.phase)).toEqual(['start']);

      const untrustedDown = pe('pointerdown', { pointerType: 'mouse', pointerId: 2, button: 0, buttons: 1, clientX: 20, clientY: 20, timeStamp: 110 });
      Object.defineProperty(untrustedDown, 'isTrusted', { value: false });
      s.el.dispatchEvent(untrustedDown);
      expect(frames.map((f) => f.kind === 'indirect' && f.phase)).toEqual(['start']);

      vi.advanceTimersByTime(160);
      expect(frames.map((f) => f.kind === 'indirect' && f.phase)).toEqual(['start', 'end']);
      h2.dispose();
    } finally {
      handle.dispose();
      s.cleanup();
      vi.useRealTimers();
    }
  });

  it('unlatches momentum heuristic when user gradually speeds back up from the lowest latched delta', () => {
    const s = createSurface();
    const momentumFlags: boolean[] = [];
    const handle = attach(s.el, {
      sensors: [trackpadSensor()],
      gestures: [pan({ axis: 'y', acceptMomentum: true })],
      onFrame: (f) => {
        if (f.kind === 'indirect' && f.modality === 'scroll' && f.phase !== 'end') {
          momentumFlags.push(f.isMomentum);
        }
      },
    });
    try {
      let t = 10;
      // Decelerate to latch momentum
      for (const dy of [40, 32, 20, 10, 5]) {
        s.el.dispatchEvent(we({ deltaY: dy, timeStamp: t, momentum: false }));
        t += 16;
      }
      expect(momentumFlags.at(-1)).toBe(true);

      // Gradually accelerate by ~15% per tick (each step <= 1.25x prev1, but eventually > 1.25x lowest 5px)
      for (const dy of [5.8, 6.7, 7.7]) {
        s.el.dispatchEvent(we({ deltaY: dy, timeStamp: t, momentum: false }));
        t += 16;
      }
      expect(momentumFlags.at(-1)).toBe(false);

      // Fresh stream: decelerate [40, 30, 15, 5], unlatch at 6.3, then continue accelerating at 7.5 -> must NOT re-latch
      const flags2: boolean[] = [];
      const h2 = attach(s.el, {
        sensors: [trackpadSensor()],
        gestures: [pan({ axis: 'y', acceptMomentum: true })],
        onFrame: (f) => {
          if (f.kind === 'indirect' && f.modality === 'scroll' && f.phase !== 'end') {
            flags2.push(f.isMomentum);
          }
        },
      });
      try {
        let t2 = 1000;
        for (const dy of [40, 30, 15, 5, 6.3, 7.5]) {
          s.el.dispatchEvent(we({ deltaY: dy, timeStamp: t2, momentum: false }));
          t2 += 16;
        }
        expect(flags2).toEqual([false, false, false, true, false, false]);
      } finally {
        h2.dispose();
      }
    } finally {
      handle.dispose();
      s.cleanup();
    }
  });
});
