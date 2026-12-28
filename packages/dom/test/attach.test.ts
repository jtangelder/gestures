// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hold, pan, quickScale, tap } from '@gestures/recognizers';
import {
  attach,
  attachSurface,
  elementProjector,
  exclusive,
  pointerSensor,
  sequence,
  type AttachPlugin,
} from '../src/index.js';

afterEach(() => {
  vi.useRealTimers();
});

function pe(type: string, x: number, y: number, t: number, id = 1): PointerEvent {
  const ev = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: id,
    pointerType: 'touch',
    isPrimary: true,
    clientX: x,
    clientY: y,
    buttons: type === 'pointerup' ? 0 : 1,
  });
  Object.defineProperty(ev, 'timeStamp', { value: t });
  return ev;
}

describe('attach(), attachSurface(), GestureHandle, rAF scheduling, and WAAPI motion', () => {
  it('handles pre-aborted AbortSignal with zero DOM mutations and zero listeners', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    ac.abort();

    const handle = attach(el, {
      gestures: [pan({ axis: 'x' })],
      signal: ac.signal,
    });

    expect(handle.isDisposed).toBe(true);
    expect(el.style.getPropertyValue('touch-action')).toBe('');
    el.remove();
  });

  it('defaults sensors to [pointerSensor()], supports sensors: [] for headless surfaces, and deduplicates sensors/plugins by id (last-wins)', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const log: string[] = [];
    // Default sensors connects pointerSensor automatically
    const hDefault = attach(el, {
      gestures: tap({ onRecognize: () => log.push('default-tap') }),
    });
    el.dispatchEvent(pe('pointerdown', 10, 10, 0));
    document.dispatchEvent(pe('pointerup', 10, 10, 20));
    expect(log).toEqual(['default-tap']);
    hDefault.dispose();

    // sensors: [] connects zero pointer listeners (trigger-only headless surface)
    log.length = 0;
    const hHeadless = attach(el, {
      sensors: [],
      gestures: tap({ onRecognize: () => log.push('headless-tap') }),
    });
    el.dispatchEvent(pe('pointerdown', 10, 10, 40));
    document.dispatchEvent(pe('pointerup', 10, 10, 60));
    expect(log).toEqual([]);
    expect(hHeadless.trigger({ action: 'tap' })).toBe(true);
    expect(log).toEqual(['headless-tap']);
    hHeadless.dispose();
    expect(hHeadless.trigger({ action: 'tap' })).toBe(false);

    // Last-wins ID deduplication for plugins and sensors
    const order: string[] = [];
    const p1: AttachPlugin = Object.assign(() => order.push('p1'), { id: 'custom' });
    const p2: AttachPlugin = Object.assign(() => order.push('p2'), { id: 'other' });
    const p3: AttachPlugin = Object.assign(() => order.push('p3'), { id: 'custom' });
    const hDedup = attach(el, {
      sensors: [
        { id: 's', connect: () => order.push('s1') },
        { id: 's', connect: () => order.push('s2') },
      ],
      plugins: [p1, p2, p3],
      gestures: tap(),
    });
    expect(order).toEqual(['p3', 'p2', 's2']);
    hDedup.dispose();
    el.remove();
  });

  it('attachSurface() provides batteries-included sensors/plugins and re-exported combinators', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const log: string[] = [];
    const handle = attachSurface(el, {
      gestures: exclusive(
        pan({ axis: 'x', slopPx: 5, onChange: (p) => log.push(`pan:${Math.round(p.deltaX)}`) }),
        tap({ onRecognize: () => log.push('tap') }),
      ),
    });

    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');
    expect(handle.trigger({ action: 'nudge', deltaX: 15 })).toBe(true);
    expect(log).toEqual(['pan:15']);
    // Unmatched semantic action returns false
    expect(handle.trigger({ action: 'zoom', scaleFactor: 2 })).toBe(false);

    handle.dispose();
    el.remove();
  });

  it('supports handle.update() mid-drag without tearing down active drag, ergonomic trigger(), re-entrant adopt() dispose, and clean dispose()', () => {
    const el = document.createElement('div');
    el.style.touchAction = 'auto';
    document.body.appendChild(el);

    const log: string[] = [];
    const handle = attach(el, {
      sensors: [pointerSensor()],
      gestures: [
        pan({
          axis: 'x',
          slopPx: 5,
          onStart: () => log.push('v1-start'),
          onChange: () => log.push('v1-change'),
        }),
        tap({ onRecognize: () => log.push('tap') }),
      ],
    });
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');

    // Start dragging: onStart AND onChange both fire synchronously on 'began'
    el.dispatchEvent(pe('pointerdown', 0, 0, 0));
    document.dispatchEvent(pe('pointermove', 20, 0, 16));
    expect(log).toEqual(['v1-start', 'v1-change']);

    // In-place callback update MID-DRAG (must not cancel or drop drag)
    handle.update({
      gestures: [
        pan({
          axis: 'x',
          slopPx: 5,
          onStart: () => log.push('v2-start'),
          onChange: () => log.push('v2-change'),
        }),
        tap({ onRecognize: () => log.push('tap-v2') }),
      ],
    });
    document.dispatchEvent(pe('pointermove', 45, 0, 32));
    expect(log).toEqual(['v1-start', 'v1-change', 'v2-change']);
    document.dispatchEvent(pe('pointerup', 45, 0, 48));

    // Programmatic semantic trigger (full frame and ergonomic shorthand)
    expect(handle.trigger({ kind: 'semantic', action: 'tap', timeStamp: 100, isTrusted: false })).toBe(true);
    expect(handle.trigger({ action: 'tap' })).toBe(true);
    expect(log.filter((x) => x === 'tap-v2')).toHaveLength(2);

    // Dispose restores exact prior style
    handle.dispose();
    expect(handle.isDisposed).toBe(true);
    expect(el.style.getPropertyValue('touch-action')).toBe('auto');

    // Re-entrant dispose() inside onCancel during adopt() must not re-bind sensors or styles
    let connectCount = 0;
    const hAdopt = attach(el, {
      sensors: [
        pointerSensor(),
        {
          id: 'probe',
          connect: () => {
            connectCount++;
          },
        },
      ],
      gestures: pan({
        axis: 'x',
        slopPx: 0,
        onCancel: () => hAdopt.dispose(),
      }),
    });
    expect(connectCount).toBe(1);
    el.dispatchEvent(pe('pointerdown', 0, 0, 200));
    document.dispatchEvent(pe('pointermove', 20, 0, 216));
    hAdopt.adopt();
    expect(hAdopt.isDisposed).toBe(true);
    expect(connectCount).toBe(1);
    expect(el.style.getPropertyValue('touch-action')).toBe('auto');
    el.remove();
  });

  it('dynamically narrows touch-action after quickScale Tap #1 lift and relaxes on timeout or Tap #2 lift in both attach() and attachSurface()', () => {
    vi.useFakeTimers();
    try {
      const el = document.createElement('div');
      document.body.appendChild(el);

      // 1. Lean attach() with standalone quickScale(): manipulation -> none (Tap #1 up) -> manipulation (300ms timeout)
      const h1 = attach(el, { gestures: quickScale() });
      expect(el.style.getPropertyValue('touch-action')).toBe('manipulation');

      el.dispatchEvent(pe('pointerdown', 100, 100, 1000, 1));
      expect(el.style.getPropertyValue('touch-action')).toBe('manipulation');
      document.dispatchEvent(pe('pointerup', 100, 100, 1040, 1));
      expect(el.style.getPropertyValue('touch-action')).toBe('none');

      vi.advanceTimersByTime(310);
      expect(el.style.getPropertyValue('touch-action')).toBe('manipulation');

      // 2. Paired with horizontal pan(): pan-y -> none (Tap #1 up) -> pan-y (Tap #2 end)
      h1.update({ gestures: [quickScale(), pan({ axis: 'x' })] });
      expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');
      el.dispatchEvent(pe('pointerdown', 100, 100, 2000, 2));
      document.dispatchEvent(pe('pointerup', 100, 100, 2040, 2));
      expect(el.style.getPropertyValue('touch-action')).toBe('none');
      el.dispatchEvent(pe('pointerdown', 100, 100, 2120, 3));
      document.dispatchEvent(pe('pointermove', 100, 130, 2140, 3));
      expect(el.style.getPropertyValue('touch-action')).toBe('none');
      document.dispatchEvent(pe('pointerup', 100, 130, 2160, 3));
      expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');
      h1.dispose();

      // 3. attachSurface() under touchActionMode: 'pan-y' keeps manipulation idle and engages Tap #2 touchmove lock dynamically
      const h2 = attachSurface(el, { gestures: quickScale(), touchActionMode: 'pan-y' });
      expect(el.style.getPropertyValue('touch-action')).toBe('manipulation');

      el.dispatchEvent(pe('pointerdown', 120, 120, 3000, 4));
      document.dispatchEvent(pe('pointerup', 120, 120, 3040, 4));
      expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');

      const makeTouch = (type: string, pts: [number, number][], timeStamp: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'touches', { value: pts.map(([clientX, clientY]) => ({ clientX, clientY })) });
        Object.defineProperty(ev, 'timeStamp', { value: timeStamp });
        return ev;
      };
      // Tap #2 within 300ms locks touchmove even though touch guard mounted after Tap #1 lift
      const ts2 = makeTouch('touchstart', [[120, 120]], 3120);
      el.dispatchEvent(ts2);
      expect(ts2.defaultPrevented).toBe(false);
      const tm2 = makeTouch('touchmove', [[120, 150]], 3140);
      el.dispatchEvent(tm2);
      expect(tm2.defaultPrevented).toBe(true);
      el.dispatchEvent(makeTouch('touchend', [], 3160));

      vi.advanceTimersByTime(310);
      expect(el.style.getPropertyValue('touch-action')).toBe('manipulation');
      h2.dispose();
      el.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps touch-action unlocked for sequence(hold, pan) and sequence(tap, pan) until pan unlocks, guarding active touchmove cleanly', () => {
    vi.useFakeTimers();
    try {
      const makeTouch = (type: string, pts: [number, number][], timeStamp: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'touches', { value: pts.map(([clientX, clientY]) => ({ clientX, clientY })) });
        Object.defineProperty(ev, 'timeStamp', { value: timeStamp });
        return ev;
      };

      for (const attachFn of [attach, attachSurface]) {
        const el = document.createElement('div');
        document.body.appendChild(el);
        const h = attachFn(el, {
          gestures: sequence(hold({ delayMs: 200 }), pan({ axis: 'both' })),
        });

        // Idle: pan is locked -> touch-action must not be 'none', and idle 1F touchmove must not preventDefault
        expect(el.style.getPropertyValue('touch-action')).toBe('');
        el.dispatchEvent(makeTouch('touchstart', [[100, 100]], 100));
        const idleMove = makeTouch('touchmove', [[100, 140]], 116);
        el.dispatchEvent(idleMove);
        expect(idleMove.defaultPrevented).toBe(false);
        el.dispatchEvent(makeTouch('touchend', [], 140));

        // Hold for 200ms -> hold activates and unlocks pan -> touch-action narrows to 'none' AND active touchmove prevents scroll
        el.dispatchEvent(pe('pointerdown', 100, 100, 500, 1));
        el.dispatchEvent(makeTouch('touchstart', [[100, 100]], 500));
        vi.advanceTimersByTime(210);
        expect(el.style.getPropertyValue('touch-action')).toBe('none');
        const activeMove = makeTouch('touchmove', [[100, 150]], 720);
        el.dispatchEvent(activeMove);
        expect(activeMove.defaultPrevented).toBe(true);

        // Lift finger -> sequence resets -> touch-action restores to '' and idle touchmove scrolls freely again
        document.dispatchEvent(pe('pointerup', 100, 150, 760, 1));
        el.dispatchEvent(makeTouch('touchend', [], 760));
        expect(el.style.getPropertyValue('touch-action')).toBe('');
        const afterMove = makeTouch('touchmove', [[100, 190]], 900);
        el.dispatchEvent(afterMove);
        expect(afterMove.defaultPrevented).toBe(false);

        h.dispose();
        el.remove();
      }

      // Two-touch sequence(tap, pan): unlocked ('') while idle -> none after Tap #1 lifts -> unlocked ('') after Touch #2 ends
      const el2 = document.createElement('div');
      document.body.appendChild(el2);
      const hTapPan = attachSurface(el2, {
        gestures: sequence(tap(), pan({ axis: 'both' })),
      });
      expect(el2.style.getPropertyValue('touch-action')).toBe('');
      el2.dispatchEvent(pe('pointerdown', 80, 80, 2000, 2));
      document.dispatchEvent(pe('pointerup', 80, 80, 2030, 2));
      expect(el2.style.getPropertyValue('touch-action')).toBe('none');
      el2.dispatchEvent(pe('pointerdown', 80, 80, 2100, 3));
      document.dispatchEvent(pe('pointermove', 80, 130, 2120, 3));
      document.dispatchEvent(pe('pointerup', 80, 130, 2150, 3));
      expect(el2.style.getPropertyValue('touch-action')).toBe('');
      hTapPan.dispose();
      el2.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels highlighted hold when native scroll fires pointercancel, and cancels active touch hold on scroll or unprevented contextmenu', () => {
    vi.useFakeTimers();
    try {
      const el = document.createElement('div');
      document.body.appendChild(el);
      const events: string[] = [];

      // 1. sequence(hold, pan): highlight fires at 90ms -> scroll triggers pointercancel at 150ms -> onCancel clears highlight
      const hSeq = attachSurface(el, {
        gestures: sequence(
          hold({
            highlightDelayMs: 90,
            delayMs: 300,
            onHighlight: () => events.push('highlight'),
            onStart: () => events.push('start'),
            onEnd: () => events.push('end'),
            onCancel: (c) => events.push(`cancel:${c.reason}`),
          }),
          pan({ axis: 'both' }),
        ),
      });

      el.dispatchEvent(pe('pointerdown', 100, 100, 10, 1));
      vi.advanceTimersByTime(110);
      expect(events).toEqual(['highlight']);
      expect(hSeq.session.isActive).toBe(false);

      document.dispatchEvent(pe('pointercancel', 100, 125, 140, 1));
      vi.advanceTimersByTime(300);
      expect(events).toEqual(['highlight', 'cancel:platform-cancel']);
      expect(hSeq.session.isActive).toBe(false);
      expect(el.style.getPropertyValue('touch-action')).toBe('');
      hSeq.dispose();

      // 2. Lean attach() with standalone hold(): unprevented touch contextmenu cancels active hold cleanly (w3c/pointerevents#408)
      events.length = 0;
      const hLean = attach(el, {
        gestures: hold({
          highlightDelayMs: 80,
          delayMs: 250,
          onHighlight: () => events.push('highlight'),
          onStart: () => events.push('start'),
          onEnd: () => events.push('end'),
          onCancel: (c) => events.push(`cancel:${c.reason}`),
        }),
      });
      el.dispatchEvent(pe('pointerdown', 100, 100, 1000, 2));
      vi.advanceTimersByTime(260);
      expect(events).toEqual(['highlight', 'start']);
      expect(hLean.session.isActive).toBe(true);

      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      expect(events).toEqual(['highlight', 'start', 'cancel:platform-cancel']);
      expect(hLean.session.isActive).toBe(false);
      hLean.dispose();
      el.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates manual-mode sibling attach() handles from auto touch-action computation', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    // Handle A is manual with horizontal pan (claimPanX); Handle B is auto with vertical pan (claimPanY -> pan-x)
    // Handle A's manual claims must not leak into Handle B's auto touch-action (which would narrow to 'none')
    const hManual = attach(el, {
      touchActionMode: 'manual',
      gestures: pan({ axis: 'x' }),
    });
    const hAuto = attach(el, {
      touchActionMode: 'auto',
      gestures: pan({ axis: 'y' }),
    });
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-x');

    // Switching Handle C from pan-y -> manual must not overwrite sibling Handle B's pan-y mode with 'auto'
    hAuto.dispose();
    const hPanY = attach(el, {
      touchActionMode: 'pan-y',
      gestures: pan({ axis: 'y' }),
    });
    const hSwitch = attach(el, {
      touchActionMode: 'pan-y',
      gestures: pan({ axis: 'x' }),
    });
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');
    hSwitch.update({ touchActionMode: 'manual' });
    // Only hPanY remains managed (mode 'pan-y'), so touch-action must stay 'pan-y', not reset to 'pan-x' via 'auto'
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');

    hSwitch.dispose();
    hPanY.dispose();
    hManual.dispose();
    expect(el.style.getPropertyValue('touch-action')).toBe('');
    el.remove();
  });

  it('treats handle.update() as a safe no-op on a pre-aborted AbortSignal handle', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    ac.abort();

    const handle = attach(el, {
      gestures: [pan({ axis: 'x' })],
      signal: ac.signal,
    });

    expect(() => handle.update({ gestures: [pan({ axis: 'both' })], touchActionMode: 'manual' })).not.toThrow();
    expect(handle.trigger({ action: 'tap' })).toBe(false);
    expect(() => handle.adopt()).not.toThrow();
    expect(() => handle.dispose()).not.toThrow();
    expect(el.style.getPropertyValue('touch-action')).toBe('');
    el.remove();
  });

  it('does not run plugin update wrappers when handle.update() is called after dispose()', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    let pluginUpdates = 0;
    const spyPlugin: AttachPlugin = (ctx) => {
      const nextUpdate = ctx.update;
      ctx.update = (patch) => {
        pluginUpdates++;
        nextUpdate(patch);
      };
    };

    const handle = attachSurface(el, {
      plugins: [spyPlugin],
      gestures: [pan({ axis: 'x' })],
    });

    const rectSpy = vi.spyOn(el, 'getBoundingClientRect');
    handle.dispose();
    rectSpy.mockClear();

    handle.update({ gestures: [pan({ axis: 'both' })], projector: undefined, touchActionMode: 'manual' });
    expect(pluginUpdates).toBe(0);
    expect(rectSpy).not.toHaveBeenCalled();
    expect(el.style.getPropertyValue('touch-action')).toBe('');
    el.remove();
  });

  it('does not re-apply touch-action or run trailing plugin work if handle.update() triggers re-entrant dispose()', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const handle = attach(el, {
      gestures: [
        pan({
          axis: 'x',
          slopPx: 5,
          onCancel: () => handle.dispose(),
        }),
      ],
    });

    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');

    // Start an active drag so a topology-changing update cancels the active pan and triggers handle.dispose()
    el.dispatchEvent(pe('pointerdown', 10, 10, 0));
    document.dispatchEvent(pe('pointermove', 30, 10, 16));
    expect(handle.session.isActive).toBe(true);

    handle.update({ gestures: [pan({ axis: 'both' }), tap()] });
    expect(handle.isDisposed).toBe(true);
    expect(el.style.getPropertyValue('touch-action')).toBe('');
    el.remove();
  });

  it('cleans up plugins, styles, and sessions if bindRealm throws during attach() and updates touchActionMode before gestures', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    let aborted = false;
    const goodPlugin: AttachPlugin = (ctx) => {
      ctx.signal.addEventListener('abort', () => {
        aborted = true;
      });
    };
    const badPlugin: AttachPlugin = () => {
      throw new Error('plugin init boom');
    };

    expect(() =>
      attach(el, {
        plugins: [goodPlugin, badPlugin],
        gestures: [pan({ axis: 'x' })],
      }),
    ).toThrow('plugin init boom');
    expect(aborted).toBe(true);
    expect(el.style.getPropertyValue('touch-action')).toBe('');

    // Simultaneous gestures + touchActionMode update should not write an intermediate stale touch-action value
    const handle = attach(el, {
      gestures: [pan({ axis: 'x' })],
      touchActionMode: 'auto',
    });
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');
    const setPropSpy = vi.spyOn(el.style, 'setProperty');
    const removePropSpy = vi.spyOn(el.style, 'removeProperty');
    handle.update({ gestures: [pan({ axis: 'both' })], touchActionMode: 'manual' });
    // Switching to manual while changing gestures must never transiently write 'none' before removing touch-action
    expect(setPropSpy).not.toHaveBeenCalled();
    expect(removePropSpy).toHaveBeenCalledWith('touch-action');
    expect(el.style.getPropertyValue('touch-action')).toBe('');
    handle.dispose();
    el.remove();
  });

  it('delivers terminal cancelled snapshot to onEmit when handle.dispose() runs during an active gesture with coordinatorPlugin', async () => {
    const { attachSurface } = await import('../src/index.js');
    const el = document.createElement('div');
    document.body.appendChild(el);
    const states: string[] = [];
    const handle = attachSurface(el, {
      gestures: [pan({ axis: 'x', slopPx: 4 })],
      onEmit: (snap) => states.push(snap.state),
    });

    const down = new PointerEvent('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1, button: 0, clientX: 10, clientY: 10, bubbles: true });
    const move = new PointerEvent('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1, button: 0, clientX: 40, clientY: 10, bubbles: true });
    Object.defineProperty(down, 'timeStamp', { value: 10 });
    Object.defineProperty(move, 'timeStamp', { value: 26 });
    el.dispatchEvent(down);
    document.dispatchEvent(move);
    expect(states).toContain('began');

    handle.dispose();
    expect(states[states.length - 1]).toBe('cancelled');
    el.remove();
  });

  it('tears down deferred touchGuard listeners after a mid-touch update removes deferTouch and the touch lifts', async () => {
    const { attachSurface, sequence } = await import('../src/index.js');
    const { hold, tap } = await import('@gestures/recognizers');
    const el = document.createElement('div');
    document.body.appendChild(el);
    const removeSpy = vi.spyOn(el, 'removeEventListener');

    const handle = attachSurface(el, {
      gestures: [sequence(hold({ delayMs: 250 }), pan({ axis: 'both' }))],
    });
    const ts = new Event('touchstart', { bubbles: true, cancelable: true });
    Object.defineProperty(ts, 'touches', { value: [{ clientX: 10, clientY: 10 }] });
    Object.defineProperty(ts, 'timeStamp', { value: 10 });
    el.dispatchEvent(ts);

    const pd = new PointerEvent('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, buttons: 1, clientX: 10, clientY: 10, bubbles: true });
    Object.defineProperty(pd, 'timeStamp', { value: 10 });
    el.dispatchEvent(pd);

    // Mid-touch update drops deferTouch while touch is still active
    handle.update({ gestures: [tap()] });
    removeSpy.mockClear();

    // Lifting the touch must tear down the conditional touchGuard listeners
    const te = new Event('touchend', { bubbles: true, cancelable: true });
    Object.defineProperty(te, 'touches', { value: [] });
    Object.defineProperty(te, 'timeStamp', { value: 40 });
    el.dispatchEvent(te);

    // Dispatching another touchmove after lift should not call preventDefault
    const tm = new Event('touchmove', { bubbles: true, cancelable: true });
    Object.defineProperty(tm, 'touches', { value: [{ clientX: 10, clientY: 50 }] });
    el.dispatchEvent(tm);
    expect(tm.defaultPrevented).toBe(false);

    removeSpy.mockRestore();
    handle.dispose();
    el.remove();
  });

  it('does not drift a denied parent transform() camera pose while dragging a nested child surface', async () => {
    const { attachSurface } = await import('../src/index.js');
    const { transform } = await import('@gestures/recognizers');
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    let lastParentX = 0;
    const parentHandle = attachSurface(parent, {
      gestures: [
        transform({
          slopPx: 4,
          onChange: (e) => {
            lastParentX = e.x;
          },
        }),
      ],
    });
    const childHandle = attachSurface(child, {
      gestures: [pan({ axis: 'both', slopPx: 4 })],
    });

    // Drag child 100px horizontally across multiple moves
    const mk = (type: string, x: number, t: number, buttons = 1) => {
      const ev = new PointerEvent(type, {
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        buttons,
        button: 0,
        clientX: x,
        clientY: 10,
        bubbles: true,
      });
      Object.defineProperty(ev, 'timeStamp', { value: t });
      return ev;
    };
    child.dispatchEvent(mk('pointerdown', 0, 10));
    for (let i = 1; i <= 5; i++) {
      document.dispatchEvent(mk('pointermove', i * 20, 10 + i * 16));
    }
    document.dispatchEvent(mk('pointerup', 100, 110, 0));

    // Now drag parent directly by +20px: camera x must start from 0, not accumulated child drift
    parent.dispatchEvent(mk('pointerdown', 0, 200));
    document.dispatchEvent(mk('pointermove', 20, 216));
    document.dispatchEvent(mk('pointerup', 20, 232, 0));
    expect(lastParentX).toBeCloseTo(20, 0);

    childHandle.dispose();
    parentHandle.dispose();
    parent.remove();
  });

  it('accepts options objects with contextually typed onFrame on attach() and attachSurface()', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const log: string[] = [];

    let framesSeen = 0;
    let surfFramesSeen = 0;
    const hOpts = attach(el, {
      gestures: tap(() => log.push('opts:tap')),
      onFrame: (frame) => {
        if (frame.kind === 'direct') framesSeen++;
      },
    });
    el.dispatchEvent(pe('pointerdown', 10, 10, 180));
    document.dispatchEvent(pe('pointerup', 10, 10, 200));
    expect(framesSeen).toBeGreaterThanOrEqual(2);
    expect(log).toEqual(['opts:tap']);
    hOpts.dispose();

    log.length = 0;
    const hSurfOpts = attachSurface(el, {
      gestures: tap(() => log.push('surf-opts:tap')),
      onFrame: (frame) => {
        if (frame.kind === 'direct') surfFramesSeen++;
      },
    });
    el.dispatchEvent(pe('pointerdown', 10, 10, 220));
    document.dispatchEvent(pe('pointerup', 10, 10, 240));
    expect(surfFramesSeen).toBeGreaterThanOrEqual(2);
    expect(log).toEqual(['surf-opts:tap']);
    hSurfOpts.dispose();

    el.remove();
  });

  it('updates gestures and options via handle.update({ ... }) patches', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const log: string[] = [];
    const h = attach(el, { gestures: pan(() => log.push('init:pan')) });

    h.update({ gestures: tap(() => log.push('upd:single')) });
    el.dispatchEvent(pe('pointerdown', 10, 10, 10));
    document.dispatchEvent(pe('pointerup', 10, 10, 30));
    expect(log).toEqual(['upd:single']);

    log.length = 0;
    h.update({ gestures: [pan({ axis: 'x' }), tap(() => log.push('upd:arr'))] });
    expect(el.style.touchAction).toBe('pan-y');
    el.dispatchEvent(pe('pointerdown', 10, 10, 50));
    document.dispatchEvent(pe('pointerup', 10, 10, 70));
    expect(log).toEqual(['upd:arr']);

    // Options-only patches without `gestures` must continue to work normally
    let optFrames = 0;
    h.update({
      onFrame: (frame) => {
        if (frame.kind === 'direct') optFrames++;
      },
    });
    h.update({ touchActionMode: 'manual' });
    expect(el.style.touchAction).toBe('');
    el.dispatchEvent(pe('pointerdown', 10, 10, 130));
    document.dispatchEvent(pe('pointerup', 10, 10, 150));
    expect(optFrames).toBeGreaterThanOrEqual(2);

    h.dispose();
    el.remove();
  });

  it('defers inline projector factory swaps passed to handle.update() until the active drag ends', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    let left = 0;
    const rectSpy = vi.spyOn(el, 'getBoundingClientRect').mockImplementation(() => ({
      left,
      top: 0,
      width: 200,
      height: 100,
      right: left + 200,
      bottom: 100,
      x: left,
      y: 0,
      toJSON: () => ({}),
    }));

    const deltas: number[] = [];
    const makeProj = (target: Element) => elementProjector(target);
    const handle = attach(el, {
      projector: makeProj,
      gestures: pan({
        axis: 'x',
        slopPx: 0,
        onChange: (p) => {
          deltas.push(p.deltaX);
          // Simulate React re-render passing a new inline projector factory and moving the element
          left = p.totalX;
          handle.update({ projector: (target) => elementProjector(target) });
        },
      }),
    });

    rectSpy.mockClear();
    el.dispatchEvent(pe('pointerdown', 0, 0, 0));
    const afterDownCalls = rectSpy.mock.calls.length;
    document.dispatchEvent(pe('pointermove', 50, 0, 16));
    document.dispatchEvent(pe('pointermove', 100, 0, 32));
    // Zero layout reads during moves and full 100px drag reported without shifting origin mid-drag
    expect(rectSpy.mock.calls.length).toBe(afterDownCalls);
    expect(deltas.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 4);

    // Zero layout reads inside pointerup (INP/LoAF rule); pending projector flushes cleanly on next cold press
    document.dispatchEvent(pe('pointerup', 100, 0, 48));
    expect(rectSpy.mock.calls.length).toBe(afterDownCalls);

    // Next stroke picks up the deferred projector factory and uses the moved rect (left = 100)
    const nextFrames: number[] = [];
    handle.update({
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'down') nextFrames.push(f.active[0]?.x ?? -1);
      },
    });
    el.dispatchEvent(pe('pointerdown', 125, 0, 64));
    expect(rectSpy.mock.calls.length).toBeGreaterThan(afterDownCalls);
    expect(nextFrames).toEqual([25]);
    document.dispatchEvent(pe('pointerup', 125, 0, 80));

    handle.dispose();
    rectSpy.mockRestore();
    el.remove();
  });

  it('clears activeDirect and pending projector: undefined cleanly when adopt() runs mid-drag', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    let factoryCalls = 0;
    const handle = attach(el, {
      projector: (target) => {
        factoryCalls++;
        return elementProjector(target);
      },
      gestures: pan({ slopPx: 4 }),
    });

    // Mid-drag adopt() must clear activeDirect so subsequent idle update({ projector }) applies immediately
    el.dispatchEvent(pe('pointerdown', 10, 10, 0));
    handle.adopt();
    const beforeUpdate = factoryCalls;
    handle.update({
      projector: (target) => {
        factoryCalls++;
        return elementProjector(target);
      },
    });
    expect(factoryCalls).toBe(beforeUpdate + 1);

    // Mid-drag deferred projector: undefined + adopt() must remove the old projector from element state
    el.dispatchEvent(pe('pointerdown', 10, 10, 20));
    handle.update({ projector: undefined });
    handle.adopt();
    const xs: number[] = [];
    handle.update({
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'down') xs.push(f.active[0]?.x ?? -1);
      },
    });
    const rectSpy = vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
      left: 50,
      top: 0,
      right: 150,
      bottom: 100,
      width: 100,
      height: 100,
      x: 50,
      y: 0,
      toJSON: () => ({}),
    });
    el.dispatchEvent(pe('pointerdown', 80, 10, 40));
    // With projector removed (viewport fallback), x equals raw clientX 80 (not 80 - 50 = 30) and rect is not read
    expect(xs).toEqual([80]);
    expect(rectSpy).not.toHaveBeenCalled();

    document.dispatchEvent(pe('pointerup', 80, 10, 56));
    handle.dispose();
    rectSpy.mockRestore();
    el.remove();
  });
});
