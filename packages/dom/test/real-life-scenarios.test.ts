// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hold, pan, pinch, rotate, tap, withPalmGuard } from '@gestures/recognizers';
import { attachSurface, simultaneous } from '../src/index.js';
import { elementProjector } from '../src/projectors.js';

afterEach(() => {
  vi.useRealTimers();
});

function pe(type: string, opts: Record<string, unknown> = {}): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  const props: Record<string, unknown> = {
    pointerId: 1,
    pointerType: 'touch',
    isPrimary: true,
    clientX: 0,
    clientY: 0,
    width: 10,
    height: 10,
    pressure: 0.5,
    button: 0,
    buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
    timeStamp: 10,
    ...opts,
  };
  for (const [k, v] of Object.entries(props)) {
    Object.defineProperty(ev, k, { value: v, configurable: true });
  }
  return ev;
}

function wheelEv(opts: Record<string, unknown> = {}): Event {
  const ev = new Event('wheel', { bubbles: true, cancelable: true });
  const props: Record<string, unknown> = {
    deltaMode: 0,
    deltaX: 0,
    deltaY: 0,
    deltaZ: 0,
    clientX: 150,
    clientY: 150,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    timeStamp: 10,
    ...opts,
  };
  for (const [k, v] of Object.entries(props)) {
    Object.defineProperty(ev, k, { value: v, configurable: true });
  }
  return ev;
}

describe('Real-Life DOM & Sensor Input Scenarios', () => {
  it('keeps elementProjector coordinate frame frozen across 1F -> 2F staggered touch on a self-transforming element', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    let tx = 0;
    // Simulate a live CSS-translated element whose getBoundingClientRect() moves as pan updates style.transform
    el.getBoundingClientRect = () =>
      ({
        left: 100 + tx,
        top: 100,
        right: 300 + tx,
        bottom: 300,
        width: 200,
        height: 200,
        x: 100 + tx,
        y: 100,
        toJSON: () => ({}),
      }) as DOMRect;

    const pinchSamples: Array<{ scale: number; focalX: number }> = [];
    const handle = attachSurface(el, {
      projector: elementProjector(el),
      gestures: [
        simultaneous(
          pan({
            axis: 'both',
            slopPx: 4,
            onChange: (p) => {
              tx += p.deltaX;
            },
          }),
          pinch({
            scaleSlop: 0.02,
            onChange: (p) => pinchSamples.push({ scale: p.scale, focalX: p.focalX }),
          }),
          rotate(),
        ),
      ],
    });

    // Finger 1 lands at clientX=200 (local x=100) and pans right by +60px -> tx grows ~60px
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, isPrimary: true, clientX: 200, clientY: 200, timeStamp: 10 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 1, isPrimary: true, clientX: 230, clientY: 200, timeStamp: 26 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 1, isPrimary: true, clientX: 260, clientY: 200, timeStamp: 42 }));
    expect(tx).toBeGreaterThan(40);
    const txBeforeSecondFinger = tx;

    // Finger 2 lands mid-stroke at clientX=320 (60px right of Finger 1 at clientX=260)
    el.dispatchEvent(pe('pointerdown', { pointerId: 2, isPrimary: false, clientX: 320, clientY: 200, timeStamp: 58 }));
    // Spread both fingers outward symmetrically by 30px each (span 60 -> 120 => scale ~ 2.0, centroid steady)
    document.dispatchEvent(pe('pointermove', { pointerId: 1, isPrimary: true, clientX: 230, clientY: 200, timeStamp: 74 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 2, isPrimary: false, clientX: 350, clientY: 200, timeStamp: 90 }));

    // Mid-stroke pan delta when Finger 2 joined must not teleport by -txBeforeSecondFinger
    expect(Math.abs(tx - txBeforeSecondFinger)).toBeLessThan(20);
    expect(pinchSamples.length).toBeGreaterThan(0);
    const finalScale = pinchSamples[pinchSamples.length - 1]?.scale ?? 0;
    expect(finalScale).toBeGreaterThan(1.7);
    expect(finalScale).toBeLessThan(2.3);

    // Lift both fingers -> projector re-syncs cleanly for the next stroke
    document.dispatchEvent(pe('pointerup', { pointerId: 2, isPrimary: false, clientX: 350, clientY: 200, timeStamp: 106 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 1, isPrimary: true, clientX: 230, clientY: 200, timeStamp: 120 }));

    handle.dispose();
    el.remove();
  });

  it('cancels cleanly when an uncaptured mouse button is released outside the window and re-enters with buttons === 0', () => {
    vi.useFakeTimers();
    try {
      const el = document.createElement('div');
      document.body.appendChild(el);
      const log: string[] = [];

      const handle = attachSurface(el, {
        gestures: [
          hold({
            delayMs: 250,
            onStart: () => log.push('hold:start'),
            onEnd: () => log.push('hold:end'),
            onCancel: (r) => log.push(`hold:cancel:${r.reason}`),
          }),
          tap({ onRecognize: () => log.push('tap') }),
        ],
      });

      // Mouse presses down, holds long enough to start, leaves window, user releases button outside (NO pointerup!),
      // then moves mouse back into window with buttons: 0
      el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50, button: 0, buttons: 1, timeStamp: 10 }));
      vi.advanceTimersByTime(300);
      expect(log).toEqual(['hold:start']);

      document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 52, clientY: 50, button: -1, buttons: 0, timeStamp: 350 }));
      expect(log).toEqual(['hold:start', 'hold:cancel:platform-cancel']);

      // Immediate subsequent mouse click recognizes cleanly (zero stuck contact)
      el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', clientX: 60, clientY: 60, button: 0, buttons: 1, timeStamp: 400 }));
      document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 60, clientY: 60, button: 0, buttons: 0, timeStamp: 440 }));
      expect(log).toEqual(['hold:start', 'hold:cancel:platform-cancel', 'tap']);

      handle.dispose();
      el.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('routes left/middle/right mouse drags to distinct 3D-viewport recognizers, handles mid-drag right-click chords, and preserves stationary contextmenu', () => {
    vi.useFakeTimers();
    try {
      const el = document.createElement('div');
      document.body.appendChild(el);
      const log: string[] = [];

      const handle = attachSurface(el, {
        pluginOptions: {
          surfacePolicy: { suppressRightDragContextMenu: true, suppressMiddleClickAutoscroll: true },
        },
        gestures: [
          pan({ id: 'select', buttons: [0], slopPx: 4, onStart: () => log.push('left:start'), onEnd: () => log.push('left:end') }),
          pan({ id: 'truck', buttons: [1], slopPx: 4, onStart: () => log.push('mid:start'), onEnd: () => log.push('mid:end') }),
          pan({ id: 'orbit', buttons: [2], slopPx: 4, onStart: () => log.push('right:start'), onEnd: () => log.push('right:end') }),
        ],
      });

      // 1. Left-drag with accidental mid-drag right-click chord (buttons 1 -> 3 -> 1 -> 0) must complete left-drag cleanly
      el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 100, button: 0, buttons: 1, timeStamp: 10 }));
      document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 125, clientY: 100, button: -1, buttons: 1, timeStamp: 26 }));
      // Right button chorded down and up while left button stays held
      document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 135, clientY: 100, button: 2, buttons: 3, timeStamp: 42 }));
      document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 145, clientY: 100, button: 2, buttons: 1, timeStamp: 58 }));
      document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 165, clientY: 100, button: -1, buttons: 1, timeStamp: 74 }));
      document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 165, clientY: 100, button: 0, buttons: 0, timeStamp: 90 }));
      expect(log).toEqual(['left:start', 'left:end']);

      // 2. Middle-button drag routes to 'truck' AND suppresses middle-click autoscroll mousedown
      log.length = 0;
      const midMouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 1 });
      el.dispatchEvent(midMouseDown);
      expect(midMouseDown.defaultPrevented).toBe(true);
      el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 100, button: 1, buttons: 4, timeStamp: 120 }));
      document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 130, clientY: 100, button: -1, buttons: 4, timeStamp: 140 }));
      document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 130, clientY: 100, button: 1, buttons: 0, timeStamp: 160 }));
      expect(log).toEqual(['mid:start', 'mid:end']);

      // 3. Right-button drag routes to 'orbit' AND suppresses trailing contextmenu
      log.length = 0;
      el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 100, button: 2, buttons: 2, timeStamp: 200 }));
      document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 140, clientY: 100, button: -1, buttons: 2, timeStamp: 220 }));
      document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 140, clientY: 100, button: 2, buttons: 0, timeStamp: 240 }));
      const ctxAfterDrag = new Event('contextmenu', { bubbles: true, cancelable: true });
      el.dispatchEvent(ctxAfterDrag);
      expect(log).toEqual(['right:start', 'right:end']);
      expect(ctxAfterDrag.defaultPrevented).toBe(true);

      // 4. Stationary right-click (after 60ms disarm) preserves native contextmenu
      vi.advanceTimersByTime(80);
      el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 100, button: 2, buttons: 2, timeStamp: 350 }));
      document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 100, clientY: 100, button: 2, buttons: 0, timeStamp: 380 }));
      const ctxStationary = new Event('contextmenu', { bubbles: true, cancelable: true });
      el.dispatchEvent(ctxStationary);
      expect(ctxStationary.defaultPrevented).toBe(false);

      handle.dispose();
      el.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('switches cleanly between Ctrl+Wheel zoom, normal scroll, Shift+Wheel horizontal scroll, and discrete line wheel without getting stuck', () => {
    vi.useFakeTimers();
    try {
      const el = document.createElement('div');
      document.body.appendChild(el);
      const pinchDeltas: number[] = [];
      const panSamples: Array<{ dx: number; dy: number }> = [];

      const handle = attachSurface(el, {
        gestures: [
          simultaneous(
            pan({
              axis: 'both',
              onChange: (p) => panSamples.push({ dx: p.deltaX, dy: p.deltaY }),
            }),
            pinch({
              scaleSlop: 0.01,
              onChange: (p) => pinchDeltas.push(p.deltaScale),
            }),
          ),
        ],
      });

      // 1. User holds physical Ctrl key and scrolls wheel -> discrete pinch zoom
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', bubbles: true }));
      el.dispatchEvent(wheelEv({ deltaY: -100, ctrlKey: true, timeStamp: 10 }));
      el.dispatchEvent(wheelEv({ deltaY: -100, ctrlKey: true, timeStamp: 30 }));
      expect(pinchDeltas.length).toBeGreaterThan(0);
      expect(pinchDeltas[0]).toBeGreaterThan(1);

      // 2. User releases Ctrl and immediately scrolls normally -> ends pinch and enters pan scroll cleanly
      window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Control', bubbles: true }));
      el.dispatchEvent(wheelEv({ deltaY: 40, ctrlKey: false, timeStamp: 60 }));
      el.dispatchEvent(wheelEv({ deltaY: 40, ctrlKey: false, timeStamp: 80 }));
      expect(panSamples.some((s) => s.dy < 0)).toBe(true);

      // 3. Shift+Wheel converts vertical wheel into horizontal pan delta
      panSamples.length = 0;
      el.dispatchEvent(wheelEv({ deltaX: 0, deltaY: 50, shiftKey: true, timeStamp: 120 }));
      expect(panSamples.some((s) => Math.abs(s.dx) > 0 && s.dy === 0)).toBe(true);

      // 4. Discrete line-mode wheel (deltaMode === 1, Firefox clicky mouse) scales lines to px cleanly
      panSamples.length = 0;
      vi.advanceTimersByTime(300);
      el.dispatchEvent(wheelEv({ deltaMode: 1, deltaY: 3, timeStamp: 500 }));
      expect(panSamples.some((s) => Math.abs(s.dy) >= 40)).toBe(true);

      handle.dispose();
      el.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles 2-in-1 concurrent touch+mouse (same pointerId=1), stylus nib->eraser->nib flip, and resting palm preemption via attachSurface', () => {
    vi.useFakeTimers();
    try {
      const el = document.createElement('div');
      document.body.appendChild(el);
      const strokes: Array<{ kind: string; eraser: boolean }> = [];
      let palmTaps = 0;

      const handle = attachSurface(el, {
        gestures: [
          withPalmGuard(
            pan({
              axis: 'both',
              slopPx: 4,
              onStart: (p) => strokes.push({ kind: p.deviceKind, eraser: false }),
            }),
            { touchDeferralMs: 40 },
          ),
          withPalmGuard(tap({ onRecognize: () => palmTaps++ }), { touchDeferralMs: 40 }),
        ],
        onFrame: (f) => {
          if (f.kind === 'direct' && f.phase === 'down' && f.changed[0]?.isEraser) {
            strokes.push({ kind: f.changed[0].deviceKind, eraser: true });
          }
        },
      });

      // 1. Resting palm touches down first, Apple Pencil lands 20ms later -> palm preempted & dropped, pen draws cleanly
      el.dispatchEvent(pe('pointerdown', { pointerId: 10, pointerType: 'touch', isPrimary: true, width: 55, height: 55, clientX: 20, clientY: 20, timeStamp: 10 }));
      el.dispatchEvent(pe('pointerdown', { pointerId: 20, pointerType: 'pen', isPrimary: true, width: 1, height: 1, pressure: 0.4, clientX: 120, clientY: 120, timeStamp: 30 }));
      document.dispatchEvent(pe('pointermove', { pointerId: 20, pointerType: 'pen', isPrimary: true, clientX: 160, clientY: 120, timeStamp: 50 }));
      document.dispatchEvent(pe('pointerup', { pointerId: 20, pointerType: 'pen', isPrimary: true, clientX: 160, clientY: 120, timeStamp: 70 }));
      document.dispatchEvent(pe('pointerup', { pointerId: 10, pointerType: 'touch', isPrimary: true, clientX: 20, clientY: 20, timeStamp: 90 }));
      vi.advanceTimersByTime(60);
      expect(palmTaps).toBe(0);
      expect(strokes).toEqual([{ kind: 'pen', eraser: false }]);

      // 2. Flip stylus to eraser end (buttons: 32, button: 5) -> detected cleanly, then flip back to nib
      strokes.length = 0;
      el.dispatchEvent(pe('pointerdown', { pointerId: 21, pointerType: 'pen', isPrimary: true, button: 5, buttons: 32, clientX: 100, clientY: 100, timeStamp: 200 }));
      document.dispatchEvent(pe('pointerup', { pointerId: 21, pointerType: 'pen', isPrimary: true, button: 5, buttons: 0, clientX: 100, clientY: 100, timeStamp: 230 }));
      expect(strokes).toEqual([{ kind: 'pen', eraser: true }]);

      // 3. 2-in-1 concurrent touch(pointerId=1) + mouse(pointerId=1) do not collide in pointerSensor contact map
      vi.advanceTimersByTime(400);
      strokes.length = 0;
      el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, width: 12, height: 12, clientX: 100, clientY: 100, timeStamp: 700 }));
      vi.advanceTimersByTime(50);
      el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX: 200, clientY: 200, timeStamp: 760 }));
      document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 100, clientY: 100, timeStamp: 780 }));
      document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 230, clientY: 200, button: -1, buttons: 1, timeStamp: 800 }));
      document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 230, clientY: 200, button: 0, buttons: 0, timeStamp: 820 }));
      expect(strokes.length).toBeGreaterThan(0);

      handle.dispose();
      el.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('hands off continuous drag across nested boundary yield without firing a stray parent tap on immediate lift', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    const log: string[] = [];
    let childX = 0;
    let parentX = 0;

    const pHandle = attachSurface(parent, {
      gestures: [
        tap({ onRecognize: () => log.push('parent:tap') }),
        pan({
          axis: 'x',
          slopPx: 4,
          catchUpDistancePx: 0,
          onStart: () => log.push('parent:pan:start'),
          onChange: (p) => {
            parentX += p.deltaX;
          },
        }),
      ],
    });
    const cHandle = attachSurface(child, {
      gestures: [
        pan({
          axis: 'x',
          slopPx: 4,
          catchUpDistancePx: 0,
          canConsume: (dx) => {
            const room = Math.max(0, 20 - childX);
            return { consumedX: dx > 0 ? Math.min(dx, room) : dx, consumedY: 0 };
          },
          onChange: (p) => {
            childX += p.deltaX;
          },
          onCancel: (r) => log.push(`child:cancel:${r.reason}`),
        }),
      ],
    });

    // Case 1: Hit boundary -> yield -> immediately lift without moving further -> zero stray parent:tap
    child.dispatchEvent(pe('pointerdown', { pointerId: 1, clientX: 100, clientY: 100, timeStamp: 10 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 1, clientX: 124, clientY: 100, timeStamp: 26 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 1, clientX: 136, clientY: 100, timeStamp: 42 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 1, clientX: 136, clientY: 100, timeStamp: 58 }));
    expect(childX).toBe(20);
    expect(parentX).toBe(12);
    expect(log).toContain('child:cancel:yielded');
    expect(log).not.toContain('parent:tap');

    // Case 2: Hit boundary -> keep dragging -> parent continues seamlessly with direct pan
    log.length = 0;
    childX = 0;
    parentX = 0;
    child.dispatchEvent(pe('pointerdown', { pointerId: 2, clientX: 100, clientY: 100, timeStamp: 100 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 2, clientX: 124, clientY: 100, timeStamp: 116 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 2, clientX: 136, clientY: 100, timeStamp: 132 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 2, clientX: 166, clientY: 100, timeStamp: 148 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 2, clientX: 166, clientY: 100, timeStamp: 164 }));
    expect(log).toContain('parent:pan:start');
    expect(log).not.toContain('parent:tap');
    expect(parentX).toBeGreaterThan(30);

    cHandle.dispose();
    pHandle.dispose();
    parent.remove();
  });
});
