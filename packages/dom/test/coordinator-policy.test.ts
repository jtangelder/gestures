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
      onYieldReceive: (dx, dy) => log.push(`parent:yield:${dx},${dy}`),
    });
    const unregChild = coord.registerSurface(child, sid(2), {
      onDeny: () => log.push('child:deny'),
      onPreempt: () => log.push('child:preempt'),
      onYieldReceive: () => log.push('child:yield'),
    });

    const ep1 = asContactEpoch(1);
    coord.observe(ep1, sid(1));
    coord.observe(ep1, sid(2));

    // Child claims 1F drag, then yields unconsumed delta at boundary to observing parent
    expect(coord.claim(ep1, sid(2), { minContacts: 1 })).toBe('claimed');
    expect(coord.yieldBoundary(ep1, child, 25, 0)).toBe(true);
    expect(log).toContain('parent:yield:25,0');

    // 1F -> 2F escalation: child holds 1F claim, parent escalates with minContacts=2 -> preempts child!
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

    // Releasing final lease1 restores exact prior value AND !important priority!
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
    // Mouse right-click MUST NOT be suppressed
    getElementState(div).lastPointerType = 'mouse';
    const mouseCtx = new Event('contextmenu', { bubbles: true, cancelable: true });
    div.dispatchEvent(mouseCtx);
    expect(mouseCtx.defaultPrevented).toBe(false);

    // Touch long-press contextmenu IS suppressed on non-editable surfaces
    getElementState(div).lastPointerType = 'touch';
    const touchCtx = new Event('contextmenu', { bubbles: true, cancelable: true });
    div.dispatchEvent(touchCtx);
    expect(touchCtx.defaultPrevented).toBe(true);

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

    // Primary left-button drag (button 0) MUST NOT arm right-drag suppression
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

    // Idle 1F vertical swipe MUST NOT preventDefault (native vertical scroll stays free!)
    const s1 = makeTouch('touchstart', [[100, 200]], 10);
    el.dispatchEvent(s1);
    expect(s1.defaultPrevented).toBe(false);
    const m1 = makeTouch('touchmove', [[100, 170]], 26);
    el.dispatchEvent(m1);
    expect(m1.defaultPrevented).toBe(false);
    el.dispatchEvent(makeTouch('touchend', [], 42));

    // 2F touch MUST preventDefault on both touchstart and touchmove
    const s2 = makeTouch('touchstart', [[80, 200], [160, 200]], 100);
    el.dispatchEvent(s2);
    expect(s2.defaultPrevented).toBe(true);
    const m2 = makeTouch('touchmove', [[70, 180], [170, 180]], 116);
    el.dispatchEvent(m2);
    expect(m2.defaultPrevented).toBe(true);
    el.dispatchEvent(makeTouch('touchend', [], 132));

    // Active continuous gesture (e.g. hold -> pan) MUST preventDefault on 1F touchmove
    const sHold = makeTouch('touchstart', [[100, 200]], 300);
    el.dispatchEvent(sHold);
    expect(sHold.defaultPrevented).toBe(false);
    lease.setActive(true);
    const mHold = makeTouch('touchmove', [[100, 160]], 560);
    el.dispatchEvent(mHold);
    expect(mHold.defaultPrevented).toBe(true);
    lease.setActive(false);
    el.dispatchEvent(makeTouch('touchend', [], 600));

    // Tap-and-a-half (quickScale): quick tap #1 followed within 300ms by tap #2 leaves touchstart unprevented but prevents touchmove!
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
});
