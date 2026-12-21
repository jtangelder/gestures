// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { DirectContactFrame, InputFrame } from '@gestures/core';
import { pan, tap } from '@gestures/recognizers';
import { attachSurface, pointerSensor } from '../../src/index.js';
import { pe, touchPe } from '../dom-test-helpers.js';

function createRecorder() {
  const frames: InputFrame[] = [];
  const el = document.createElement('div');
  document.body.appendChild(el);
  return {
    el,
    frames,
    directFrames: () => frames.filter((f): f is DirectContactFrame => f.kind === 'direct'),
    sink: (frame: InputFrame) => {
      frames.push(frame);
    },
    cleanup: () => el.remove(),
  };
}

function makeTrustedPointer(type: string, init: PointerEventInit & { timeStamp?: number } = {}): PointerEvent {
  const ev = pe(type, init);
  Object.defineProperty(ev, 'isTrusted', { value: true, configurable: true });
  return ev;
}

describe('Pointer lifecycle browser quirks', () => {
  it('substitutes last valid coordinates when pointercancel reports zeroed (0, 0) (WebKit and Blink)', () => {
    const rec = createRecorder();
    const ac = new AbortController();
    pointerSensor().connect(rec.el, rec.sink, ac.signal);

    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 120, clientY: 240, timeStamp: 10 }));
    rec.el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'touch', clientX: 185, clientY: 260, timeStamp: 20 }));
    rec.el.dispatchEvent(pe('pointercancel', { pointerId: 1, pointerType: 'touch', clientX: 0, clientY: 0, timeStamp: 30 }));

    const cancels = rec.directFrames().filter((f) => f.phase === 'cancel');
    expect(cancels).toHaveLength(1);
    expect(cancels[0]?.changed[0]?.x).toBe(185);
    expect(cancels[0]?.changed[0]?.y).toBe(260);

    ac.abort();
    rec.cleanup();
  });

  it('cancels active contacts on visibilitychange hidden, window blur, and pagehide', () => {
    for (const trigger of ['visibilitychange', 'blur', 'pagehide'] as const) {
      const rec = createRecorder();
      const ac = new AbortController();
      pointerSensor().connect(rec.el, rec.sink, ac.signal);

      rec.el.dispatchEvent(pe('pointerdown', { pointerId: 7, pointerType: 'touch', clientX: 40, clientY: 40, timeStamp: 10 }));

      if (trigger === 'visibilitychange') {
        const prev = Object.getOwnPropertyDescriptor(document, 'visibilityState');
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        try {
          document.dispatchEvent(new Event('visibilitychange'));
        } finally {
          if (prev) Object.defineProperty(document, 'visibilityState', prev);
          else Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        }
      } else {
        window.dispatchEvent(new Event(trigger));
      }

      const cancels = rec.directFrames().filter((f) => f.phase === 'cancel');
      expect(cancels).toHaveLength(1);
      expect(cancels[0]?.cancelReason).toBe('window-blur');

      ac.abort();
      rec.cleanup();
    }
  });

  it('purges leaked stale pointers of the same pointerType on a fresh primary pointerdown without dropping another pointerType', () => {
    const rec = createRecorder();
    const ac = new AbortController();
    pointerSensor().connect(rec.el, rec.sink, ac.signal);

    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 10, pointerType: 'mouse', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 10 }));
    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 11, pointerType: 'touch', isPrimary: true, clientX: 50, clientY: 50, buttons: 1, timeStamp: 12 }));
    // Fresh primary mouse down arrives without a prior pointerup for pointer 10
    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 12, pointerType: 'mouse', isPrimary: true, clientX: 20, clientY: 20, buttons: 1, timeStamp: 30 }));

    const lastDown = rec.directFrames().filter((f) => f.phase === 'down').at(-1);
    const activeIds = lastDown?.active.map((c) => `${c.deviceKind}:${c.pointerId}`).sort();
    expect(activeIds).toEqual(['mouse:12', 'touch:11']);

    ac.abort();
    rec.cleanup();
  });

  it('tracks opaque, zero, negative, and large wrapping pointerIds without colliding touch ID 1 with mouse ID 1', () => {
    const rec = createRecorder();
    const ac = new AbortController();
    pointerSensor().connect(rec.el, rec.sink, ac.signal);

    // Firefox mouse pointerId = 0, keyboard-like = -1, iOS wrapping touch ID = 1 alongside mouse ID = 1
    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 0, pointerType: 'mouse', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 1 }));
    rec.el.dispatchEvent(pe('pointerdown', { pointerId: -1, pointerType: 'pen', isPrimary: true, clientX: 15, clientY: 15, buttons: 1, timeStamp: 2 }));
    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 4294967295, pointerType: 'touch', isPrimary: true, clientX: 20, clientY: 20, buttons: 1, timeStamp: 3 }));
    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: false, clientX: 30, clientY: 30, buttons: 1, timeStamp: 4 }));
    rec.el.dispatchEvent(pe('pointerup', { pointerId: 0, pointerType: 'mouse', isPrimary: true, clientX: 10, clientY: 10, buttons: 0, timeStamp: 5 }));
    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 40, clientY: 40, buttons: 1, timeStamp: 6 }));

    const lastDown = rec.directFrames().filter((f) => f.phase === 'down').at(-1);
    const keys = lastDown?.active.map((c) => `${c.deviceKind}:${c.pointerId}`).sort();
    expect(keys).toContain('mouse:1');
    expect(keys).toContain('touch:1');
    expect(keys).toContain('touch:4294967295');
    expect(keys).toContain('pen:-1');

    ac.abort();
    rec.cleanup();
  });

  it('normalizes empty pointerType to unknown rather than mislabeling it as mouse', () => {
    const rec = createRecorder();
    const ac = new AbortController();
    pointerSensor().connect(rec.el, rec.sink, ac.signal);

    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 9, pointerType: '', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 1 }));
    const down = rec.directFrames().find((f) => f.phase === 'down');
    expect(down?.changed[0]?.deviceKind).toBe('unknown');

    ac.abort();
    rec.cleanup();
  });

  it('cancels active drag on unprevented native dragstart and keeps dragging when dragstart is prevented', () => {
    const cancelled: string[] = [];
    const el = document.createElement('div');
    document.body.appendChild(el);
    const handle = attachSurface(el, {
      gestures: [pan({ onCancel: (e) => cancelled.push(e.reason) })],
    });

    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 1 }));
    el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 10, buttons: 1, timeStamp: 10 }));

    const preventedDrag = new Event('dragstart', { bubbles: true, cancelable: true });
    preventedDrag.preventDefault();
    window.dispatchEvent(preventedDrag);
    expect(cancelled).toHaveLength(0);

    window.dispatchEvent(new Event('dragstart', { bubbles: true, cancelable: true }));
    expect(cancelled).toEqual(['drag-start']);

    handle.dispose();
    el.remove();
  });

  it('cleans up all captured contacts when a multi-touch child target is removed from the DOM even if only one lostpointercapture fires (WebKit)', () => {
    const rec = createRecorder();
    const child = document.createElement('div');
    rec.el.appendChild(child);
    const ac = new AbortController();
    pointerSensor().connect(rec.el, rec.sink, ac.signal);

    child.dispatchEvent(touchPe('pointerdown', { pointerId: 1, isPrimary: true, clientX: 10, clientY: 10 }));
    child.dispatchEvent(touchPe('pointerdown', { pointerId: 2, isPrimary: false, clientX: 40, clientY: 40 }));

    child.remove();
    const lpc = new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 1, pointerType: 'touch' });
    Object.defineProperty(lpc, 'target', { value: child, configurable: true });
    document.dispatchEvent(lpc);

    const cancels = rec.directFrames().filter((f) => f.phase === 'cancel');
    expect(cancels.length).toBeGreaterThanOrEqual(1);
    expect(cancels.at(-1)?.active).toHaveLength(0);

    ac.abort();
    rec.cleanup();
  });

  it('detects chorded mouse button release via buttons bitmask on pointermove without spawning a second pointer', () => {
    const rec = createRecorder();
    const ac = new AbortController();
    pointerSensor().connect(rec.el, rec.sink, ac.signal);

    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX: 10, clientY: 10, timeStamp: 10 }));
    rec.el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 2, buttons: 3, clientX: 15, clientY: 15, timeStamp: 20 }));
    const chordFrame = rec.directFrames().at(-1);
    expect(chordFrame?.phase).toBe('chord');
    expect(chordFrame?.active).toHaveLength(1);

    rec.el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 2, clientX: 20, clientY: 20, timeStamp: 30 }));
    const ups = rec.directFrames().filter((f) => f.phase === 'up');
    expect(ups).toHaveLength(1);
    expect(ups[0]?.active).toHaveLength(0);

    ac.abort();
    rec.cleanup();
  });

  it('cancels an active uncaptured mouse contact when pointermove re-enters with buttons === 0', () => {
    const rec = createRecorder();
    const ac = new AbortController();
    pointerSensor().connect(rec.el, rec.sink, ac.signal);

    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX: 20, clientY: 20, timeStamp: 10 }));
    rec.el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: -1, buttons: 0, clientX: 80, clientY: 40, timeStamp: 30 }));

    const cancels = rec.directFrames().filter((f) => f.phase === 'cancel');
    expect(cancels).toHaveLength(1);
    expect(cancels[0]?.active).toHaveLength(0);
    expect(cancels[0]?.changed[0]?.x).toBe(20);

    ac.abort();
    rec.cleanup();
  });

  it('normalizes active non-force touch pressure === 0 to 0.5 with hasPressure === false and still recognizes tap (iOS Safari)', () => {
    const rec = createRecorder();
    const onRecognize = vi.fn();
    const handle = attachSurface(rec.el, {
      gestures: [tap({ onRecognize })],
      onFrame: rec.sink,
    });

    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, pressure: 0, buttons: 1, clientX: 50, clientY: 50, timeStamp: 10 }));
    rec.el.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'touch', isPrimary: true, pressure: 0, buttons: 0, clientX: 51, clientY: 50, timeStamp: 60 }));

    const down = rec.directFrames().find((f) => f.phase === 'down');
    expect(down?.changed[0]?.pressure).toBe(0.5);
    expect(down?.changed[0]?.hasPressure).toBe(false);
    expect(onRecognize).toHaveBeenCalledTimes(1);

    handle.dispose();
    rec.cleanup();
  });

  it('cancels only the affected pointer on single-pointer pointercancel while preserving surviving multi-touch contacts (Android palm rejection)', () => {
    const rec = createRecorder();
    const ac = new AbortController();
    pointerSensor().connect(rec.el, rec.sink, ac.signal);

    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 10 }));
    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'touch', isPrimary: false, clientX: 100, clientY: 100, buttons: 1, timeStamp: 12 }));
    rec.el.dispatchEvent(pe('pointercancel', { pointerId: 2, pointerType: 'touch', isPrimary: false, clientX: 100, clientY: 100, buttons: 0, timeStamp: 25 }));

    const cancelFrame = rec.directFrames().find((f) => f.phase === 'cancel');
    expect(cancelFrame?.active.map((c) => c.pointerId)).toEqual([1]);

    ac.abort();
    rec.cleanup();
  });

  it('handles right-drag contextmenu timing on both macOS/Linux (early before move) and Windows (after pointerup) while keeping stationary right-click menu', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const cancels: string[] = [];
    const handle = attachSurface(el, {
      pluginOptions: { surfacePolicy: { suppressRightDragContextMenu: true } },
      gestures: [pan({ axis: 'both', buttons: [2], onCancel: (e) => cancels.push(e.reason) })],
    });

    // macOS/Linux: contextmenu fires right after pointerdown(button: 2) before slop is crossed
    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 2, buttons: 2, clientX: 10, clientY: 10, timeStamp: 1 }));
    const earlyCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    el.dispatchEvent(earlyCtx);
    expect(earlyCtx.defaultPrevented).toBe(true);
    expect(cancels).toHaveLength(0);

    // Drag past slop and release -> Windows post-pointerup contextmenu is suppressed
    el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 2, buttons: 2, clientX: 50, clientY: 10, timeStamp: 16 }));
    el.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 2, buttons: 0, clientX: 50, clientY: 10, timeStamp: 32 }));
    const postDragCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    el.dispatchEvent(postDragCtx);
    expect(postDragCtx.defaultPrevented).toBe(true);

    // Stationary right-click -> post-pointerup contextmenu stays allowed
    el.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'mouse', isPrimary: true, button: 2, buttons: 2, clientX: 10, clientY: 10, timeStamp: 200 }));
    el.dispatchEvent(pe('pointerup', { pointerId: 2, pointerType: 'mouse', isPrimary: true, button: 2, buttons: 0, clientX: 10, clientY: 10, timeStamp: 240 }));
    const stationaryCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    el.dispatchEvent(stationaryCtx);
    expect(stationaryCtx.defaultPrevented).toBe(false);

    handle.dispose();
    el.remove();
  });

  it('preserves last valid (190, 110) coordinates when detached-element lostpointercapture reports (0, 0) (Gecko)', () => {
    const rec = createRecorder();
    const ac = new AbortController();
    pointerSensor().connect(rec.el, rec.sink, ac.signal);

    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 5, pointerType: 'mouse', isPrimary: true, clientX: 160, clientY: 90, buttons: 1, timeStamp: 10 }));
    rec.el.dispatchEvent(pe('pointermove', { pointerId: 5, pointerType: 'mouse', isPrimary: true, clientX: 190, clientY: 110, buttons: 1, timeStamp: 20 }));
    rec.el.remove();
    const lpc = pe('lostpointercapture', { pointerId: 5, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, timeStamp: 30 });
    Object.defineProperty(lpc, 'target', { value: rec.el, configurable: true });
    document.dispatchEvent(lpc);

    const cancels = rec.directFrames().filter((f) => f.phase === 'cancel');
    expect(cancels).toHaveLength(1);
    expect(cancels[0]?.active).toHaveLength(0);
    expect(cancels[0]?.changed[0]?.x).toBe(190);
    expect(cancels[0]?.changed[0]?.y).toBe(110);

    ac.abort();
  });

  it('prevents untrusted pointer events from interfering with or downgrading an active trusted contact', () => {
    const rec = createRecorder();
    const ac = new AbortController();
    pointerSensor().connect(rec.el, rec.sink, ac.signal);

    rec.el.dispatchEvent(makeTrustedPointer('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 10 }));
    // Untrusted move/up/cancel with the same pointerId must be ignored
    rec.el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 999, clientY: 999, buttons: 1, timeStamp: 20 }));
    rec.el.dispatchEvent(pe('pointercancel', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 0, timeStamp: 25 }));
    expect(rec.directFrames()).toHaveLength(1);
    expect(rec.directFrames()[0]?.isTrusted).toBe(true);

    ac.abort();
    rec.cleanup();
  });

  it('evicts the oldest contact cleanly when exceeding the 32-contact safety cap', () => {
    const rec = createRecorder();
    const ac = new AbortController();
    pointerSensor().connect(rec.el, rec.sink, ac.signal);

    for (let i = 1; i <= 33; i++) {
      rec.el.dispatchEvent(pe('pointerdown', { pointerId: i, pointerType: 'touch', isPrimary: i === 1, clientX: i, clientY: i, buttons: 1, timeStamp: i }));
    }
    const lastDown = rec.directFrames().filter((f) => f.phase === 'down').at(-1);
    expect(lastDown?.active).toHaveLength(32);
    expect(lastDown?.active.some((c) => c.pointerId === 1)).toBe(false);
    expect(lastDown?.active.some((c) => c.pointerId === 33)).toBe(true);

    ac.abort();
    rec.cleanup();
  });

  it('does not throw or leak listeners when handle.dispose() is called synchronously inside an emit callback', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const seen: number[] = [];
    const holder: { handle?: ReturnType<typeof attachSurface> } = {};

    holder.handle = attachSurface(el, {
      gestures: [
        tap({
          onRecognize() {
            seen.push(1);
            holder.handle?.dispose();
          },
        }),
      ],
    });

    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 20, clientY: 20, buttons: 1, timeStamp: 10 }));
    expect(() => {
      el.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 20, clientY: 20, buttons: 0, timeStamp: 40 }));
    }).not.toThrow();
    expect(seen).toEqual([1]);
    expect(holder.handle.isDisposed).toBe(true);
    el.remove();
  });
});
