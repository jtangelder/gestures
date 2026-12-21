// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { InputFrame } from '@gestures/core';
import { pan, tap } from '@gestures/recognizers';
import {
  a11ySensor,
  attach,
  coordinatorPlugin,
  forceTouchSensor,
  pointerSensor,
  rafSchedulePlugin,
  surfacePolicyPlugin,
  trackpadSensor,
  viewportMetricsPlugin,
  webkitGestureSensor,
} from '../src/index.js';
import { acquireKeyModifiers, readTextDirection } from '../src/sensor-state.js';

const pe = (type: string, opts: PointerEventInit & { pointerId?: number; pointerType?: string } = {}) =>
  new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'touch', buttons: 1, isPrimary: true, ...opts });

describe('Round-4 DOM sensor & plugin audit regressions (S1–S11)', () => {
  it('S1: surfacePolicyPlugin does not suppress legitimate mouse clicks during active wheel idle tail or hover', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const handle = attach(el, {
      gestures: pan({ axis: 'y', acceptWheel: true }),
      sensors: [pointerSensor(), trackpadSensor({ idleTimeoutMs: 150 })],
      plugins: [surfacePolicyPlugin()],
    });

    // Start wheel scroll so session.isActive stays true during 150ms idle tail
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: 30, deltaMode: 0, bubbles: true, cancelable: true }));
    expect(handle.session.isActive).toBe(true);

    // Legitimate mouse tap (down + up, no drag) during wheel idle tail -> trailing click MUST NOT be suppressed!
    el.dispatchEvent(pe('pointerdown', { pointerType: 'mouse', pointerId: 1, button: 0, buttons: 1, clientX: 20, clientY: 20 }));
    el.dispatchEvent(pe('pointerup', { pointerType: 'mouse', pointerId: 1, button: 0, buttons: 0, clientX: 20, clientY: 20 }));

    let clicked = false;
    el.addEventListener('click', () => { clicked = true; });
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, button: 0 }));
    expect(clicked).toBe(true);

    handle.dispose();
    el.remove();
  });

  it('S2: coordinatorPlugin tracks all active contact epochs so finger-walk on child retains ownership against parent pan', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    const log: string[] = [];
    const hParent = attach(parent, {
      gestures: pan({ axis: 'x', slopPx: 5, onStart: () => log.push('parent:start') }),
      sensors: [pointerSensor()],
      plugins: [coordinatorPlugin()],
    });
    const hChild = attach(child, {
      gestures: pan({ axis: 'x', slopPx: 5, onStart: () => log.push('child:start'), onEnd: () => log.push('child:end') }),
      sensors: [pointerSensor()],
      plugins: [coordinatorPlugin()],
    });

    // Finger 1 lands on parent (outside child), then Finger 2 lands on child (parent sees [e1, e2], child sees [e2])
    parent.dispatchEvent(pe('pointerdown', { pointerId: 1, isPrimary: true, clientX: 0, clientY: 0 }));
    child.dispatchEvent(pe('pointerdown', { pointerId: 2, isPrimary: false, clientX: 50, clientY: 0 }));
    // Finger 1 lifts; Finger 2 now drags -> child owns Finger 2, parent MUST NOT also start on stale epoch 1!
    parent.dispatchEvent(pe('pointerup', { pointerId: 1, isPrimary: true, buttons: 0, clientX: 0, clientY: 0 }));
    child.dispatchEvent(pe('pointermove', { pointerId: 2, isPrimary: false, clientX: 90, clientY: 0 }));
    expect(log).toEqual(['child:start']);

    child.dispatchEvent(pe('pointerup', { pointerId: 2, isPrimary: false, buttons: 0, clientX: 90, clientY: 0 }));
    expect(log).toEqual(['child:start', 'child:end']);

    hChild.dispose();
    hParent.dispose();
    parent.remove();
  });

  it('S3: sensors guard signal.aborted after re-entrant sink() disposal (pointer, force-touch, webkit-gesture, trackpad)', () => {
    // 3a: pointerSensor re-entrant dispose inside cancelContacts on duplicate primary down
    const el1 = document.createElement('div');
    document.body.appendChild(el1);
    const frames1: InputFrame[] = [];
    const ac1 = new AbortController();
    pointerSensor().connect(
      el1,
      (f) => {
        frames1.push(f);
        if (f.kind === 'direct' && f.phase === 'cancel') ac1.abort();
      },
      ac1.signal,
    );
    el1.dispatchEvent(pe('pointerdown', { pointerId: 1, isPrimary: true, clientX: 10, clientY: 10 }));
    // Second primary down purges pointerId 1 via cancelContacts -> handler aborts -> MUST NOT emit 'down' after abort!
    el1.dispatchEvent(pe('pointerdown', { pointerId: 2, isPrimary: true, clientX: 20, clientY: 20 }));
    expect(frames1.map((f) => (f.kind === 'direct' ? f.phase : ''))).toEqual(['down', 'cancel']);
    el1.remove();

    // 3b: forceTouchSensor re-entrant dispose inside emit('start') must not arm lingering release listeners
    const el2 = document.createElement('div');
    document.body.appendChild(el2);
    const frames2: InputFrame[] = [];
    const ac2 = new AbortController();
    forceTouchSensor().connect(
      el2,
      (f) => {
        frames2.push(f);
        ac2.abort();
      },
      ac2.signal,
    );
    const fe = new MouseEvent('webkitmouseforcechanged', { bubbles: true, buttons: 1 });
    Object.defineProperty(fe, 'webkitForce', { value: 1.5 });
    el2.dispatchEvent(fe);
    // Window pointerup MUST NOT trigger an 'end' frame because releaseAc was never armed after abort!
    window.dispatchEvent(pe('pointerup', { pointerType: 'mouse', button: 0, buttons: 0 }));
    expect(frames2.length).toBe(1);
    el2.remove();

    // 3c: webkitGestureSensor re-entrant dispose inside cancelActive on overlapping gesturestart
    const prevGE = (window as unknown as Record<string, unknown>)['GestureEvent'];
    (window as unknown as Record<string, unknown>)['GestureEvent'] = Event;
    try {
      const el3 = document.createElement('div');
      document.body.appendChild(el3);
      const frames3: InputFrame[] = [];
      const ac3 = new AbortController();
      webkitGestureSensor().connect(
        el3,
        (f) => {
          frames3.push(f);
          if (f.kind === 'indirect' && f.phase === 'cancel') ac3.abort();
        },
        ac3.signal,
      );
      const g1 = Object.assign(new Event('gesturestart', { bubbles: true, cancelable: true }), { scale: 1, rotation: 0, clientX: 10, clientY: 10 });
      const g2 = Object.assign(new Event('gesturestart', { bubbles: true, cancelable: true }), { scale: 1, rotation: 0, clientX: 10, clientY: 10 });
      el3.dispatchEvent(g1);
      el3.dispatchEvent(g2);
      expect(frames3.map((f) => (f.kind === 'indirect' ? f.phase : ''))).toEqual(['start', 'cancel']);
      el3.remove();
    } finally {
      if (prevGE === undefined) delete (window as unknown as Record<string, unknown>)['GestureEvent'];
      else (window as unknown as Record<string, unknown>)['GestureEvent'] = prevGE;
    }

    // 3d: trackpadSensor re-entrant dispose inside finishSession('end') on mode switch scroll -> ctrl+wheel pinch
    const el4 = document.createElement('div');
    document.body.appendChild(el4);
    const frames4: InputFrame[] = [];
    const h4 = attach(el4, {
      gestures: pan({ acceptWheel: true }),
      sensors: [trackpadSensor({ idleTimeoutMs: 150 })],
      onFrame: (f) => {
        frames4.push(f);
        if (f.kind === 'indirect' && f.phase === 'end') h4.dispose();
      },
    });
    el4.dispatchEvent(new WheelEvent('wheel', { deltaY: 20, deltaMode: 0, bubbles: true, cancelable: true }));
    const ctrlWheel = new WheelEvent('wheel', { deltaY: -10, deltaMode: 0, bubbles: true, cancelable: true });
    Object.defineProperty(ctrlWheel, 'ctrlKey', { value: true });
    el4.dispatchEvent(ctrlWheel);
    expect(frames4.map((f) => (f.kind === 'indirect' ? `${f.modality}:${f.phase}` : ''))).toEqual(['scroll:start', 'scroll:end']);
    el4.remove();
  });

  it('S4: forceTouchSensor ignores zero-force webkitmouseforcechanged when idle and finishes cleanly when active without primary button', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const frames: InputFrame[] = [];
    const ac = new AbortController();
    forceTouchSensor().connect(el, (f) => frames.push(f), ac.signal);

    // Zero-force hover/release event while idle MUST NOT start a session!
    const zeroIdle = new MouseEvent('webkitmouseforcechanged', { bubbles: true, buttons: 0 });
    Object.defineProperty(zeroIdle, 'webkitForce', { value: 0 });
    el.dispatchEvent(zeroIdle);
    expect(frames).toEqual([]);

    // Start real force touch, then receive zero-force with buttons === 0 -> MUST emit 'end', not 'move'
    const press = new MouseEvent('webkitmouseforcechanged', { bubbles: true, buttons: 1 });
    Object.defineProperty(press, 'webkitForce', { value: 1.2 });
    el.dispatchEvent(press);
    const release = new MouseEvent('webkitmouseforcechanged', { bubbles: true, buttons: 0 });
    Object.defineProperty(release, 'webkitForce', { value: 0 });
    el.dispatchEvent(release);
    expect(frames.map((f) => (f.kind === 'indirect' ? f.phase : ''))).toEqual(['start', 'end']);

    ac.abort();
    el.remove();
  });

  it('S5: nested forceTouchSensor deduplicates bubbling webkitmouseforce* events via claimedIndirect', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    const parentFrames: InputFrame[] = [];
    const childFrames: InputFrame[] = [];
    const ac = new AbortController();
    forceTouchSensor().connect(parent, (f) => parentFrames.push(f), ac.signal);
    forceTouchSensor().connect(child, (f) => childFrames.push(f), ac.signal);

    const ev = new MouseEvent('webkitmouseforcechanged', { bubbles: true, buttons: 1 });
    Object.defineProperty(ev, 'webkitForce', { value: 1.5 });
    child.dispatchEvent(ev);

    expect(childFrames.length).toBe(1);
    expect(parentFrames.length).toBe(0);

    ac.abort();
    parent.remove();
  });

  it('S6: viewportMetricsPlugin schedules fallback sync on visualViewport scroll when window has onscrollend but visualViewport does not', () => {
    vi.useFakeTimers();
    const prevOnScrollEnd = Object.getOwnPropertyDescriptor(window, 'onscrollend');
    const prevVvDesc = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const mockVv = Object.assign(new EventTarget(), { scale: 1, width: 800, height: 600, offsetLeft: 0, offsetTop: 0 });
    Object.defineProperty(window, 'onscrollend', { value: null, configurable: true });
    Object.defineProperty(window, 'visualViewport', { value: mockVv, configurable: true });
    try {
      const el = document.createElement('div');
      document.body.appendChild(el);
      let syncCount = 0;
      const projector = {
        id: 'test-proj',
        invalidate() {},
        sync() { syncCount++; },
        projectPoint: (x: number, y: number) => ({ x, y }),
        projectDelta: (px: number, py: number, cx: number, cy: number) => ({ dx: cx - px, dy: cy - py }),
      };
      const handle = attach(el, {
        gestures: pan(),
        projector,
        plugins: [viewportMetricsPlugin()],
      });
      const before = syncCount;
      // Dispatch visualViewport scroll (no scrollend will fire on vv!)
      mockVv.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(150);
      expect(syncCount).toBeGreaterThan(before);

      handle.dispose();
      el.remove();
    } finally {
      if (prevOnScrollEnd) Object.defineProperty(window, 'onscrollend', prevOnScrollEnd);
      else delete (window as unknown as Record<string, unknown>)['onscrollend'];
      if (prevVvDesc) Object.defineProperty(window, 'visualViewport', prevVvDesc);
      else delete (window as unknown as Record<string, unknown>)['visualViewport'];
      vi.useRealTimers();
    }
  });

  it('S7: nested a11ySensor deduplicates committed AT clicks while letting non-tap children bubble to parent tap', () => {
    // 7a: tap child inside tap parent -> only child fires
    const p1 = document.createElement('div');
    const c1 = document.createElement('div');
    p1.appendChild(c1);
    document.body.appendChild(p1);
    const hits1: string[] = [];
    const hp1 = attach(p1, { gestures: tap({ onRecognize: () => hits1.push('parent') }), sensors: [a11ySensor()] });
    const hc1 = attach(c1, { gestures: tap({ onRecognize: () => hits1.push('child') }), sensors: [a11ySensor()] });
    c1.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    expect(hits1).toEqual(['child']);
    hc1.dispose();
    hp1.dispose();
    p1.remove();

    // 7b: pan-only child inside tap parent -> AT click bubbles to parent tap!
    const p2 = document.createElement('div');
    const c2 = document.createElement('div');
    p2.appendChild(c2);
    document.body.appendChild(p2);
    const hits2: string[] = [];
    const hp2 = attach(p2, { gestures: tap({ onRecognize: () => hits2.push('parent') }), sensors: [a11ySensor()] });
    const hc2 = attach(c2, { gestures: pan(), sensors: [a11ySensor()] });
    c2.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
    expect(hits2).toEqual(['parent']);
    hc2.dispose();
    hp2.dispose();
    p2.remove();
  });

  it('S8: acquireKeyModifiers clears stuck modifier bits on unprevented contextmenu and reconciles on non-modifier key events', () => {
    const [mask, release] = acquireKeyModifiers(document);
    // Simulate Meta keydown whose keyup was swallowed by OS shortcut
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Meta', metaKey: true }));
    expect(mask()).toBe(8);
    // Subsequent normal key event with metaKey: false must reconcile stuck Meta bit
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', metaKey: false }));
    expect(mask()).toBe(0);

    // Simulate Control held when an unprevented native contextmenu opens
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true }));
    expect(mask()).toBe(2);
    document.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(mask()).toBe(0);
    release();
  });

  it('S9: readTextDirection honors explicit CSS direction: ltr override inside a [dir="rtl"] ancestor', () => {
    const parent = document.createElement('div');
    parent.setAttribute('dir', 'rtl');
    const child = document.createElement('div');
    child.style.direction = 'ltr';
    parent.appendChild(child);
    document.body.appendChild(parent);

    expect(readTextDirection(child)).toBe('ltr');
    expect(readTextDirection(parent)).toBe('rtl');
    parent.remove();
  });

  it('S10: trackpadSensor classifies wheel momentum in CSS px before projector scales deltas', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const momentums: boolean[] = [];
    // Projector that shrinks CSS-px deltas by 1/50x (like zoomed-in world coordinates)
    const shrinkProjector = {
      id: 'shrink',
      invalidate() {},
      projectPoint: (x: number, y: number) => ({ x: x / 50, y: y / 50 }),
      projectDelta: (px: number, py: number, cx: number, cy: number) => ({ dx: (cx - px) / 50, dy: (cy - py) / 50 }),
    };
    const handle = attach(el, {
      gestures: pan({ acceptWheel: true, acceptMomentum: true }),
      projector: shrinkProjector,
      sensors: [trackpadSensor()],
      onFrame: (f) => {
        if (f.kind === 'indirect' && f.modality === 'scroll' && f.phase !== 'end') {
          momentums.push(f.isMomentum);
        }
      },
    });
    // Strong user flick (deltaY = 20, 15, 10, then re-accelerating to 30px!):
    // In CSS px: 20 -> 15 -> 10 (decelerating, momentum=true) -> 30 (> 10*1.25 AND > 4px, momentum resets to false!).
    // If classified AFTER 1/50 scaling, 30/50 = 0.6 <= 4px so momentum would STAY stuck true!
    for (const dy of [20, 15, 10, 6, 30]) {
      el.dispatchEvent(new WheelEvent('wheel', { deltaY: dy, deltaMode: 0, bubbles: true, cancelable: true }));
    }
    expect(momentums[3]).toBe(true);
    expect(momentums[4]).toBe(false);

    handle.dispose();
    el.remove();
  });

  it('S11: rafSchedulePlugin suppresses stale ended emit if flushed onChange cancels or disables the recognizer', () => {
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

    el.dispatchEvent(pe('pointerdown', { pointerId: 1, clientX: 0, clientY: 0 }));
    el.dispatchEvent(pe('pointermove', { pointerId: 1, clientX: 15, clientY: 0 })); // began
    el.dispatchEvent(pe('pointermove', { pointerId: 1, clientX: 40, clientY: 0 })); // queued in rAF
    // pointerup flushes queued onChange(totalX=40) -> disables recognizer -> MUST NOT emit stale 'ended' after cancel!
    el.dispatchEvent(pe('pointerup', { pointerId: 1, buttons: 0, clientX: 40, clientY: 0 }));

    expect(emitted).not.toContain('ended');
    handle.dispose();
    el.remove();
  });
});
