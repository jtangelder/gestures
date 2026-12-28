// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { asContactEpoch, type SurfaceId } from '@gestures/core';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
import { getDocumentCoordinator } from '../src/coordinator.js';
import { applySurfacePolicy, computeTouchAction } from '../src/policy.js';
import { getElementState } from '../src/sensor-state.js';

const sid = (n: number): SurfaceId => n as SurfaceId;

describe('Document Coordinator', () => {
  it('shares singleton per ownerDocument, caps epochs at 64, yields boundary to ancestor, and releases barriers on dispose', () => {
    const coord = getDocumentCoordinator(document);
    expect(getDocumentCoordinator(document)).toBe(coord);

    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    const log: string[] = [];
    const unregParent = coord.registerSurface(parent, sid(1), {
      onDeny: () => log.push('parent:deny'),
      onPreempt: () => log.push('parent:preempt'),
      onYieldReceive: (dx, dy) => {
        log.push(`parent:yield:${dx},${dy}`);
      },
    });
    const unregChild = coord.registerSurface(child, sid(2), {
      onDeny: () => log.push('child:deny'),
      onPreempt: () => log.push('child:preempt'),
      onYieldReceive: () => {
        log.push('child:yield');
      },
    });

    const ep1 = asContactEpoch(1);
    coord.observe(ep1, sid(1));
    coord.observe(ep1, sid(2));

    // Child claims 1F drag, then yields unconsumed delta at boundary to observing parent
    expect(coord.claim(ep1, sid(2), { minContacts: 1 })).toBe('claimed');
    expect(coord.yieldBoundary(ep1, child, 25, 0)).toBe(true);
    expect(log).toContain('parent:yield:25,0');

    // 1F -> 2F escalation: child holds 1F claim, parent escalates with minContacts=2 -> preempts child
    const ep2 = asContactEpoch(2);
    coord.observe(ep2, sid(1));
    coord.observe(ep2, sid(2));
    expect(coord.claim(ep2, sid(2), { minContacts: 1 })).toBe('claimed');
    expect(coord.claim(ep2, sid(1), { minContacts: 2 })).toBe('claimed');
    expect(log).toContain('child:preempt');

    // Barrier auto-releases when peer disposes mid-gesture
    const ep3 = asContactEpoch(3);
    coord.registerBarrier(ep3, sid(1));
    expect(coord.claim(ep3, sid(2))).toBe('waiting-barrier');
    unregParent(); // peer disposes -> barrier released!
    expect(coord.claim(ep3, sid(2))).toBe('claimed');

    // Bounded 64-epoch LRU eviction
    for (let i = 10; i < 90; i++) {
      coord.observe(asContactEpoch(i), sid(2));
    }
    expect(coord.activeEpochCount).toBeLessThanOrEqual(64);

    unregChild();
    parent.remove();
  });
});

describe('Ref-Counted SurfacePolicy', () => {
  it('computes strict minimal touch-action lattice without directional or standalone pinch-zoom traps', () => {
    expect(computeTouchAction({ claimPanX: true })).toBe('pan-y');
    expect(computeTouchAction({ claimPanX: true, preservePinchZoom: true })).toBe('pan-y pinch-zoom');
    expect(computeTouchAction({ claimPanY: true })).toBe('pan-x');
    expect(computeTouchAction({ claimPanY: true, preservePinchZoom: true })).toBe('pan-x pinch-zoom');
    expect(computeTouchAction({ claimPanX: true, claimPanY: true })).toBe('none');
    expect(computeTouchAction({ claimPinchZoom: true })).toBe('none');
    expect(computeTouchAction({})).toBe('');
  });

  it('ref-counts overlapping leases and restores exact original inline style + !important priority at 1->0', () => {
    const el = document.createElement('div');
    el.style.setProperty('touch-action', 'manipulation', 'important');
    document.body.appendChild(el);

    const lease1 = applySurfacePolicy(el, { claimPanX: true, suppressSelection: 'surface' });
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');
    expect(el.style.getPropertyValue('user-select')).toBe('none');

    // Second overlapping lease claims panY too -> intersection escalates to 'none'
    const lease2 = applySurfacePolicy(el, { claimPanY: true });
    expect(el.style.getPropertyValue('touch-action')).toBe('none');

    // Releasing lease2 falls back cleanly to lease1's 'pan-y'
    lease2.release();
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');

    // Releasing final lease1 restores exact prior value and !important priority
    lease1.release();
    expect(el.style.getPropertyValue('touch-action')).toBe('manipulation');
    expect(el.style.getPropertyPriority('touch-action')).toBe('important');
    expect(el.style.getPropertyValue('user-select')).toBe('');

    el.remove();
  });

  it('respects touchActionMode: manual, excludes editable inputs from user-select, and only suppresses touch contextmenu', () => {
    const input = document.createElement('input');
    const div = document.createElement('div');
    document.body.append(input, div);

    const lease = applySurfacePolicy(
      input,
      { claimPanX: true, suppressSelection: 'surface', suppressTouchContextMenu: true },
      { touchActionMode: 'manual' },
    );
    expect(input.style.getPropertyValue('touch-action')).toBe(''); // manual mode untouched!
    expect(input.style.getPropertyValue('user-select')).toBe(''); // editable input untouched!

    // Editable input preserves native touch contextmenu (Copy/Paste/Spellcheck)
    getElementState(input).lastPointerType = 'touch';
    const editableTouchCtx = new Event('contextmenu', { bubbles: true, cancelable: true });
    input.dispatchEvent(editableTouchCtx);
    expect(editableTouchCtx.defaultPrevented).toBe(false);

    const divLease = applySurfacePolicy(div, { suppressTouchContextMenu: true });
    // Mouse right-click must not be suppressed
    getElementState(div).lastPointerType = 'mouse';
    const mouseCtx = new Event('contextmenu', { bubbles: true, cancelable: true });
    div.dispatchEvent(mouseCtx);
    expect(mouseCtx.defaultPrevented).toBe(false);

    // Stale lastPointerType='touch' without active contact or recent release must NOT swallow keyboard contextmenu
    const elState = getElementState(div);
    elState.lastPointerType = 'touch';
    elState.activeTouchCount = 0;
    const staleTouchCtx = new Event('contextmenu', { bubbles: true, cancelable: true });
    div.dispatchEvent(staleTouchCtx);
    expect(staleTouchCtx.defaultPrevented).toBe(false);

    // Gecko keyboard contextmenu (mozInputSource: 0) must NOT be suppressed even with active/recent touch
    elState.activeTouchCount = 1;
    const geckoKbCtx = Object.assign(new Event('contextmenu', { bubbles: true, cancelable: true }), {
      mozInputSource: 0,
    });
    div.dispatchEvent(geckoKbCtx);
    expect(geckoKbCtx.defaultPrevented).toBe(false);

    // Touch long-press contextmenu IS suppressed while a touch contact is active on non-editable surfaces
    const touchCtx = new Event('contextmenu', { bubbles: true, cancelable: true });
    div.dispatchEvent(touchCtx);
    expect(touchCtx.defaultPrevented).toBe(true);
    elState.activeTouchCount = 0;

    divLease.release();
    lease.release();
    div.remove();
    input.remove();
  });

  it('suppressRightDragContextMenu only arms on mouse button 2 drag and disarms 50ms after release', () => {
    vi.useFakeTimers();
    const el = document.createElement('div');
    document.body.appendChild(el);
    const lease = applySurfacePolicy(el, { claimPanX: true }, { suppressRightDragContextMenu: true });

    // Primary left-button drag (button 0) must not arm right-drag suppression
    const st = getElementState(el);
    st.lastPointerType = 'mouse';
    st.lastMouseButton = 0;
    lease.setActive(true);
    lease.setActive(false);
    const leftCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    el.dispatchEvent(leftCtx);
    expect(leftCtx.defaultPrevented).toBe(false);

    // Secondary right-button drag (button 2) suppresses release contextmenu, then disarms after 50ms
    st.lastMouseButton = 2;
    lease.setActive(true);
    lease.setActive(false);
    const rightReleaseCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    el.dispatchEvent(rightReleaseCtx);
    expect(rightReleaseCtx.defaultPrevented).toBe(true);

    // Fresh right-drag followed by 50ms timeout disarms so subsequent stationary right-click works
    lease.setActive(true);
    lease.setActive(false);
    vi.advanceTimersByTime(60);
    const laterCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    el.dispatchEvent(laterCtx);
    expect(laterCtx.defaultPrevented).toBe(false);

    lease.release();
    el.remove();
    vi.useRealTimers();
  });

  it('suppresses native HTML5 dragstart when policy requests suppressNativeDrag and cleans up on release', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const lease = applySurfacePolicy(el, { claimPanX: true, suppressNativeDrag: 'surface' });

    const d1 = new Event('dragstart', { bubbles: true, cancelable: true });
    el.dispatchEvent(d1);
    expect(d1.defaultPrevented).toBe(true);

    lease.release();
    const d2 = new Event('dragstart', { bubbles: true, cancelable: true });
    el.dispatchEvent(d2);
    expect(d2.defaultPrevented).toBe(false);
    el.remove();
  });

  it('applies and restores SurfacePolicy on SVGElement surfaces', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    document.body.appendChild(svg);
    const lease = applySurfacePolicy(svg, { claimPanX: true, suppressSelection: 'surface' });
    expect(svg.style.getPropertyValue('touch-action')).toBe('pan-y');
    expect(svg.style.getPropertyValue('user-select')).toBe('none');
    lease.release();
    expect(svg.style.getPropertyValue('touch-action')).toBe('');
    expect(svg.style.getPropertyValue('user-select')).toBe('');
    svg.remove();
  });

  it('touchActionMode pan-y / pan-x preserves scroll axis CSS and conditionally guards 2F, active, and Tap-2 touch moves', () => {
    // 1. Pure computeTouchAction lattice in pan-y / pan-x modes
    expect(computeTouchAction({ claimPanX: true, claimPanY: true }, 'pan-y')).toBe('pan-y');
    expect(computeTouchAction({ claimPinchZoom: true }, 'pan-y')).toBe('pan-y');
    expect(computeTouchAction({ claimPanX: true, claimPanY: true, preservePinchZoom: true }, 'pan-y')).toBe('pan-y pinch-zoom');
    expect(computeTouchAction({ claimPinchZoom: true, preservePinchZoom: true }, 'pan-y')).toBe('pan-y');
    expect(computeTouchAction({ suppressDoubleTapZoom: true }, 'pan-y')).toBe('manipulation');
    expect(computeTouchAction({}, 'pan-y')).toBe('');
    expect(computeTouchAction({ claimPanX: true, claimPanY: true }, 'pan-x')).toBe('pan-x');
    expect(computeTouchAction({ claimPinchZoom: true }, 'pan-x')).toBe('pan-x');

    // 2. Conditional touch guard via applySurfacePolicy(..., { touchActionMode: 'pan-y' })
    const el = document.createElement('div');
    document.body.appendChild(el);
    const makeTouch = (type: string, pts: ReadonlyArray<readonly [x: number, y: number]>, timeStamp: number) => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'touches', {
        value: pts.map(([clientX, clientY], i) => ({ identifier: i + 1, clientX, clientY })),
        configurable: true,
      });
      Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
      return ev;
    };

    const lease = applySurfacePolicy(
      el,
      { claimPanX: true, claimPanY: true, claimPinchZoom: true },
      { touchActionMode: 'pan-y' },
    );
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');

    // Idle 1F vertical swipe must not preventDefault (native vertical scroll stays free)
    const s1 = makeTouch('touchstart', [[100, 200]], 10);
    el.dispatchEvent(s1);
    expect(s1.defaultPrevented).toBe(false);
    const m1 = makeTouch('touchmove', [[100, 170]], 26);
    el.dispatchEvent(m1);
    expect(m1.defaultPrevented).toBe(false);
    el.dispatchEvent(makeTouch('touchend', [], 42));

    // 2F touch must preventDefault on both touchstart and touchmove
    const s2 = makeTouch('touchstart', [[80, 200], [160, 200]], 100);
    el.dispatchEvent(s2);
    expect(s2.defaultPrevented).toBe(true);
    const m2 = makeTouch('touchmove', [[70, 180], [170, 180]], 116);
    el.dispatchEvent(m2);
    expect(m2.defaultPrevented).toBe(true);
    el.dispatchEvent(makeTouch('touchend', [], 132));

    // Active continuous gesture (e.g. hold -> pan) must preventDefault on 1F touchmove
    const sHold = makeTouch('touchstart', [[100, 200]], 300);
    el.dispatchEvent(sHold);
    expect(sHold.defaultPrevented).toBe(false);
    lease.setActive(true);
    const mHold = makeTouch('touchmove', [[100, 160]], 560);
    el.dispatchEvent(mHold);
    expect(mHold.defaultPrevented).toBe(true);
    lease.setActive(false);
    el.dispatchEvent(makeTouch('touchend', [], 600));

    // Tap-and-a-half (quickScale): quick tap #1 followed within 300ms by tap #2 leaves touchstart unprevented but prevents touchmove
    el.dispatchEvent(makeTouch('touchstart', [[120, 200]], 1000));
    el.dispatchEvent(makeTouch('touchend', [], 1040));
    const sTap2 = makeTouch('touchstart', [[122, 202]], 1140);
    el.dispatchEvent(sTap2);
    expect(sTap2.defaultPrevented).toBe(false);
    const mTap2 = makeTouch('touchmove', [[122, 230]], 1160);
    el.dispatchEvent(mTap2);
    expect(mTap2.defaultPrevented).toBe(true);
    el.dispatchEvent(makeTouch('touchend', [], 1200));

    // Release restores touch-action and detaches all touch listeners cleanly
    lease.release();
    expect(el.style.getPropertyValue('touch-action')).toBe('');
    const sAfter = makeTouch('touchstart', [[80, 200], [160, 200]], 2000);
    el.dispatchEvent(sAfter);
    expect(sAfter.defaultPrevented).toBe(false);
    el.remove();
  });

  it('keeps post-blur root selection lock intact when a stale pre-blur surface deactivates', () => {
    document.documentElement.style.setProperty('user-select', 'text', 'important');
    const a = document.createElement('div');
    const b = document.createElement('div');
    document.body.append(a, b);

    const leaseA = applySurfacePolicy(a, { claimPanX: true, suppressSelection: 'while-active' });
    const leaseB = applySurfacePolicy(b, { claimPanX: true, suppressSelection: 'while-active' });

    try {
      // Surface A locks root selection, then window.blur force-releases the root lock
      leaseA.setActive(true);
      expect(document.documentElement.style.getPropertyValue('user-select')).toBe('none');
      window.dispatchEvent(new Event('blur'));
      expect(document.documentElement.style.getPropertyValue('user-select')).toBe('text');

      // Surface B starts a fresh drag after blur, then stale Surface A deactivates
      leaseB.setActive(true);
      expect(document.documentElement.style.getPropertyValue('user-select')).toBe('none');
      leaseA.setActive(false);
      expect(document.documentElement.style.getPropertyValue('user-select')).toBe('none');

      // Only once Surface B finishes does root user-select restore with !important
      leaseB.setActive(false);
      expect(document.documentElement.style.getPropertyValue('user-select')).toBe('text');
      expect(document.documentElement.style.getPropertyPriority('user-select')).toBe('important');
    } finally {
      leaseA.release();
      leaseB.release();
      a.remove();
      b.remove();
      document.documentElement.style.removeProperty('user-select');
      document.documentElement.style.removeProperty('-webkit-user-select');
    }
  });

  it('compares multi-token touch-action values independent of token order to avoid WebKit rAF churn', () => {
    const origSupports = globalThis.CSS?.supports;
    const cssObj = (globalThis.CSS ??= {} as typeof CSS);
    cssObj.supports = ((prop: string, val?: string) => prop === '-webkit-touch-callout' && val === 'none') as typeof CSS.supports;
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 101);
    const el = document.createElement('div');
    document.body.appendChild(el);
    // Simulate Safari 15-18.1 returning tokens in reversed order ('pinch-zoom pan-y')
    const realGet = el.style.getPropertyValue.bind(el.style);
    vi.spyOn(el.style, 'getPropertyValue').mockImplementation((prop: string) =>
      prop === 'touch-action' && realGet(prop) === 'pan-y pinch-zoom' ? 'pinch-zoom pan-y' : realGet(prop),
    );
    const lease = applySurfacePolicy(el, { claimPanX: true, preservePinchZoom: true }, { touchActionMode: 'pan-y' });
    expect(rafSpy).not.toHaveBeenCalled();
    lease.update({ claimPanX: true, preservePinchZoom: true }, { touchActionMode: 'pan-y' });
    expect(rafSpy).not.toHaveBeenCalled();
    lease.release();
    el.remove();
    if (origSupports) cssObj.supports = origSupports;
  });

  it('yieldBoundary skips non-consuming intermediate ancestor, rolls back if none consume, and transfers secondary epochs', () => {
    const coord = getDocumentCoordinator(document);
    const grand = document.createElement('div');
    const mid = document.createElement('div');
    const child = document.createElement('div');
    grand.appendChild(mid);
    mid.appendChild(child);
    document.body.appendChild(grand);

    const calls: string[] = [];
    let grandAccept = false;
    const unregGrand = coord.registerSurface(grand, sid(10), {
      onDeny: () => calls.push('grand:deny'),
      onPreempt: () => calls.push('grand:preempt'),
      onYieldReceive: (dx, dy) => {
        calls.push(`grand:yield(${dx},${dy})`);
        return grandAccept;
      },
    });
    const unregMid = coord.registerSurface(mid, sid(20), {
      onDeny: () => calls.push('mid:deny'),
      onPreempt: () => calls.push('mid:preempt'),
      onYieldReceive: () => {
        calls.push('mid:yield(reject)');
        return false;
      },
    });
    const unregChild = coord.registerSurface(child, sid(30), {
      onDeny: () => calls.push('child:deny'),
      onPreempt: () => calls.push('child:preempt'),
      onYieldReceive: () => {
        calls.push('child:yield');
      },
    });

    const e1 = asContactEpoch(501);
    const e2 = asContactEpoch(502);
    for (const ep of [e1, e2]) {
      coord.observe(ep, sid(10));
      coord.observe(ep, sid(20));
      coord.observe(ep, sid(30));
    }
    expect(coord.claim(e1, sid(30))).toBe('claimed');
    expect(coord.claim(e2, sid(30))).toBe('claimed');

    // No ancestor consumes -> returns false and child retains ownership
    calls.length = 0;
    expect(coord.yieldBoundary(e1, child, 10, 0)).toBe(false);
    expect(calls).toEqual(['mid:yield(reject)', 'grand:yield(10,0)']);

    // Grandparent consumes -> mid skipped, e1 & secondary e2 both transferred atomically
    calls.length = 0;
    grandAccept = true;
    expect(coord.yieldBoundary(e1, child, 12, 0)).toBe(true);
    expect(calls).toEqual(['mid:yield(reject)', 'grand:yield(12,0)']);
    // Confirm grandparent now owns e2 (re-claiming by child returns denied)
    expect(coord.claim(e2, sid(30))).toBe('denied');

    unregChild();
    unregMid();
    unregGrand();
    grand.remove();
  });

  it('suppresses document contextmenu within 50ms after right-drag release outside surface, ignoring editable and Gecko keyboard triggers', () => {
    vi.useFakeTimers();
    const el = document.createElement('div');
    const outside = document.createElement('div');
    const input = document.createElement('input');
    document.body.append(el, outside, input);

    const lease = applySurfacePolicy(el, { claimPanX: true }, { suppressRightDragContextMenu: true });
    const elState = getElementState(el);
    elState.lastPointerType = 'mouse';
    elState.lastMouseButton = 2;
    lease.setActive(true);
    lease.setActive(false);

    // Gecko keyboard contextmenu (mozInputSource: 0) is not swallowed
    const geckoCtx = Object.assign(new Event('contextmenu', { bubbles: true, cancelable: true }), {
      mozInputSource: 0,
    });
    outside.dispatchEvent(geckoCtx);
    expect(geckoCtx.defaultPrevented).toBe(false);

    // Editable target is not swallowed
    const inputCtx = new Event('contextmenu', { bubbles: true, cancelable: true });
    input.dispatchEvent(inputCtx);
    expect(inputCtx.defaultPrevented).toBe(false);

    // Right-drag release outside `el` IS suppressed within 50ms
    const outCtx = new Event('contextmenu', { bubbles: true, cancelable: true });
    outside.dispatchEvent(outCtx);
    expect(outCtx.defaultPrevented).toBe(true);

    // Subsequent unrelated right-click passes after first suppression (and after 50ms expiry)
    const laterCtx = new Event('contextmenu', { bubbles: true, cancelable: true });
    outside.dispatchEvent(laterCtx);
    expect(laterCtx.defaultPrevented).toBe(false);

    lease.setActive(true);
    lease.setActive(false);
    vi.advanceTimersByTime(60);
    const expiredCtx = new Event('contextmenu', { bubbles: true, cancelable: true });
    outside.dispatchEvent(expiredCtx);
    expect(expiredCtx.defaultPrevented).toBe(false);

    lease.release();
    el.remove();
    outside.remove();
    input.remove();
  });

  it('policy-touch-guard ignores external sibling touches when counting multi-touch and releases', () => {
    const el = document.createElement('div');
    const sibling = document.createElement('div');
    document.body.append(el, sibling);
    const lease = applySurfacePolicy(el, { claimPinchZoom: true }, { touchActionMode: 'pan-y' });
    const makeTouch = (type: string, pts: Array<{ x: number; y: number; target: EventTarget }>, timeStamp: number) => {
      const ev = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
      Object.defineProperty(ev, 'touches', { value: pts.map((p) => ({ clientX: p.x, clientY: p.y, target: p.target })) });
      Object.defineProperty(ev, 'timeStamp', { value: timeStamp });
      return ev;
    };

    // 1 touch on el + 1 touch on outside sibling must NOT trigger 2F scroll lock on el
    const sMixed = makeTouch('touchstart', [{ x: 10, y: 10, target: el }, { x: 200, y: 200, target: sibling }], 100);
    el.dispatchEvent(sMixed);
    expect(sMixed.defaultPrevented).toBe(false);

    // Lifting the local touch clears local state even while sibling finger remains down
    const eLocal = makeTouch('touchend', [{ x: 200, y: 200, target: sibling }], 160);
    el.dispatchEvent(eLocal);

    // Tap #2 on el within 300ms still locks scroll properly
    const sTap2 = makeTouch('touchstart', [{ x: 12, y: 12, target: el }], 240);
    el.dispatchEvent(sTap2);
    const mTap2 = makeTouch('touchmove', [{ x: 12, y: 40, target: el }], 260);
    el.dispatchEvent(mTap2);
    expect(mTap2.defaultPrevented).toBe(true);

    lease.release();
    el.remove();
    sibling.remove();
  });

  it('shares surfaceId counter, ContactEpoch map/counter, and claimedIndirectOwner across two library copies', async () => {
    const outer = document.createElement('div');
    const inner = document.createElement('div');
    const siblingA = document.createElement('div');
    outer.appendChild(inner);
    document.body.append(outer, siblingA);

    // Simulate two independent copies of @gestures/core + @gestures/dom loaded on the same page
    vi.resetModules();
    const copyA = await import('../src/index.js');
    const copyApan = (await import('@gestures/recognizers')).pan;
    vi.resetModules();
    const copyB = await import('../src/index.js');
    const copyBpan = (await import('@gestures/recognizers')).pan;

    const starts: string[] = [];
    const hSibA = copyA.attachSurface(siblingA, {
      gestures: copyApan({ axis: 'x', slopPx: 0 }),
    });
    const hOuter = copyA.attachSurface(outer, {
      gestures: copyApan({ axis: 'x', slopPx: 0, onStart: () => starts.push('outer') }),
    });
    const hInner = copyB.attachSurface(inner, {
      gestures: copyBpan({ axis: 'x', slopPx: 0, onStart: () => starts.push('inner') }),
    });

    try {
      expect(hOuter.session.surfaceId).not.toBe(hInner.session.surfaceId);
      // Arm Copy A's DocumentDispatcher first via siblingA so outer would beat inner if dispatchers were not shared
      siblingA.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 99, pointerType: 'touch', isPrimary: true, clientX: 0, clientY: 0, buttons: 1 }));
      inner.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, pointerType: 'touch', isPrimary: false, clientX: 0, clientY: 0, buttons: 1 }));
      document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, pointerType: 'touch', isPrimary: false, clientX: 25, clientY: 0, buttons: 1 }));
      // Inner claims the shared epoch first via shared DocumentDispatcher; outer must NOT also fire
      expect(starts).toEqual(['inner']);
    } finally {
      hInner.dispose();
      hOuter.dispose();
      hSibA.dispose();
      outer.remove();
      siblingA.remove();
    }
  });
});
