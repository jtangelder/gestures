// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { asContactEpoch, asSurfaceId } from '@gestures/core';
import { attach } from '../src/attach.js';
import { getDocumentCoordinator } from '../src/coordinator.js';
import { observeDevicePixelRatio, observeReducedMotion } from '../src/motion.js';
import { applySurfacePolicy } from '../src/policy.js';
import { applyOrRestoreProp, setRootSelectionLock } from '../src/policy-root-lock.js';
import { elementProjector } from '../src/projectors/element.js';
import {
  acquireKeyModifiers,
  getDocumentPenCount,
  getDocumentSafariGestureCount,
  getLastDocumentSafariGestureEndTime,
  resolveElement,
} from '../src/sensor-state.js';
import { pointerSensor } from '../src/sensors/pointer.js';
import { webkitGestureSensor } from '../src/sensors/webkit-gesture.js';
import { syncElementTouchAction } from '../src/touch-action.js';
import { makePointer } from './dom-test-helpers.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  document.body.innerHTML = '';
});

describe('dom review regressions', () => {
  it('resolveElement returns ShadowRoot host for direct Text node children', () => {
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const text = document.createTextNode('hello');
    shadow.appendChild(text);
    document.body.appendChild(host);
    expect(resolveElement(text)).toBe(host);
  });

  it('acquireKeyModifiers maps Meta with AltLeft/AltRight code to ALT_BIT and reconciles trusted keyup', () => {
    const [getMask, release] = acquireKeyModifiers(document);
    cleanups.push(release);
    const down = new KeyboardEvent('keydown', { key: 'Meta', code: 'AltLeft', altKey: false, metaKey: true });
    Object.defineProperty(down, 'isTrusted', { value: true });
    window.dispatchEvent(down);
    expect(getMask() & 4).toBe(4);
    const up = new KeyboardEvent('keyup', { key: 'Shift', shiftKey: false, altKey: false, metaKey: false });
    Object.defineProperty(up, 'isTrusted', { value: true });
    window.dispatchEvent(up);
    expect(getMask()).toBe(0);
  });

  it('handle.trigger preserves default deltaX/deltaY when caller passes undefined', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const frames: unknown[] = [];
    const handle = attach(el, {
      gestures: [],
      sensors: [],
      onFrame: (f) => frames.push(f),
    });
    cleanups.push(() => handle.dispose());
    handle.trigger({ action: 'nudge', deltaX: undefined, deltaY: undefined } as unknown as Parameters<typeof handle.trigger>[0]);
    expect(frames[0]).toMatchObject({ kind: 'semantic', action: 'nudge', deltaX: 0, deltaY: 0 });
  });

  it('observeReducedMotion isolates listener throws and continues notifying remaining subscribers', () => {
    const listeners = new Set<(ev: MediaQueryListEvent) => void>();
    const mq = {
      matches: false,
      addEventListener: (_t: string, fn: (ev: MediaQueryListEvent) => void) => listeners.add(fn),
      removeEventListener: (_t: string, fn: (ev: MediaQueryListEvent) => void) => listeners.delete(fn),
    };
    const fakeWin = { matchMedia: () => mq as unknown as MediaQueryList };
    const second = vi.fn();
    cleanups.push(
      observeReducedMotion(fakeWin, (v) => {
        if (v) throw new Error('boom');
      }),
    );
    cleanups.push(observeReducedMotion(fakeWin, second));
    second.mockClear();
    expect(() => {
      for (const fn of [...listeners]) fn({ matches: true } as MediaQueryListEvent);
    }).toThrow('boom');
    expect(second).toHaveBeenCalledWith(true);
  });

  it('observeDevicePixelRatio passes live DPR and isolates listener throws while re-arming', () => {
    let fire: (() => void) | null = null;
    const mq = {
      matches: true,
      addEventListener: (_t: string, fn: () => void) => {
        fire = fn;
      },
      removeEventListener: () => {
        fire = null;
      },
    };
    const fakeWin = {
      devicePixelRatio: 1,
      matchMedia: () => mq as unknown as MediaQueryList,
    };
    const second = vi.fn();
    cleanups.push(
      observeDevicePixelRatio(fakeWin, (dpr) => {
        if (dpr === 2) throw new Error('dpr boom');
      }),
    );
    cleanups.push(observeDevicePixelRatio(fakeWin, second));
    second.mockClear();
    fakeWin.devicePixelRatio = 2;
    expect(() => fire?.()).toThrow('dpr boom');
    expect(second).toHaveBeenCalledWith(2);
    expect(fire).not.toBeNull();
  });

  it('syncElementTouchAction intersects allowed axes across multiple leases', () => {
    const el = document.createElement('div');
    const elState = {};
    const ownerA = {};
    const ownerB = {};
    // panX claim -> allows pan-y; panY claim -> allows pan-x; intersection -> none
    syncElementTouchAction(el.style, elState, ownerA, { policy: { claimPanX: true }, mode: 'auto' }, false);
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');
    syncElementTouchAction(el.style, elState, ownerB, { policy: { claimPanY: true }, mode: 'pan-x' }, false);
    expect(el.style.getPropertyValue('touch-action')).toBe('none');
  });

  it('applyOrRestoreProp preserves original priority when writing the same value', () => {
    const el = document.createElement('div');
    el.style.setProperty('user-select', 'text', 'important');
    const saved = new Map<string, readonly [string, string]>([['user-select', ['text', 'important']]]);
    const changed = applyOrRestoreProp(el.style, saved, 'user-select', 'text');
    expect(changed).toBe(false);
    expect(el.style.getPropertyPriority('user-select')).toBe('important');
  });

  it('setRootSelectionLock releases cleanly even if documentElement is missing', () => {
    const holder = { rootLockDoc: document };
    setRootSelectionLock(document, holder, true);
    expect(document.documentElement.style.getPropertyValue('user-select')).toBe('none');
    setRootSelectionLock(document, holder, false);
    expect(document.documentElement.style.getPropertyValue('user-select')).toBe('');
  });

  it('applySurfacePolicy lazily snapshots properties and does not clobber unrelated inline styles', () => {
    const el = document.createElement('div');
    const setSpy = vi.spyOn(el.style, 'setProperty');
    const removeSpy = vi.spyOn(el.style, 'removeProperty');
    const lease = applySurfacePolicy(el, { suppressSelection: 'surface' });
    lease.release();
    expect(setSpy).not.toHaveBeenCalledWith('-webkit-touch-callout', expect.anything(), expect.anything());
    expect(removeSpy).not.toHaveBeenCalledWith('-webkit-touch-callout');
    expect(setSpy).not.toHaveBeenCalledWith('-webkit-user-drag', expect.anything(), expect.anything());
    expect(removeSpy).not.toHaveBeenCalledWith('-webkit-user-drag');
    setSpy.mockRestore();
    removeSpy.mockRestore();
  });

  it('elementProjector keeps dirty = true on zero rect so later layout syncs succeed', () => {
    const el = document.createElement('div');
    const rectSpy = vi
      .spyOn(el, 'getBoundingClientRect')
      .mockReturnValueOnce({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) })
      .mockReturnValueOnce({ left: 40, top: 20, right: 140, bottom: 120, width: 100, height: 100, x: 40, y: 20, toJSON: () => ({}) });
    const proj = elementProjector(el);
    proj.sync?.();
    expect(proj.projectPoint(50, 30)).toEqual({ x: 10, y: 10 });
    rectSpy.mockRestore();
  });

  it('coordinator.claim handles owner re-claim under third-party barrier and yieldBoundary accepts preempted ancestors', () => {
    const coord = getDocumentCoordinator(document);
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);
    const ep = asContactEpoch(99);
    const sParent = asSurfaceId(901);
    const sChild = asSurfaceId(902);
    const sBarrier = asSurfaceId(903);
    const onDenyParent = vi.fn();
    const onYieldParent = vi.fn(() => true);
    cleanups.push(
      coord.registerSurface(parent, sParent, { onDeny: onDenyParent, onPreempt: () => {}, onYieldReceive: onYieldParent }),
    );
    cleanups.push(coord.registerSurface(child, sChild, { onDeny: () => {}, onPreempt: () => {}, onYieldReceive: () => false }));
    coord.observe(ep, sParent);
    expect(coord.claim(ep, sParent)).toBe('claimed');
    // Escalate to child (marks parent preempted)
    expect(coord.claim(ep, sChild, { minContacts: 2 })).toBe('claimed');
    // Child yields back to preempted parent
    expect(coord.yieldBoundary(ep, child, 10, 0, 100, true, sChild)).toBe(true);
    expect(onYieldParent).toHaveBeenCalledTimes(1);
    // Owner re-claim stays 'claimed' under third-party barrier; non-owner receives 'waiting-barrier'
    coord.registerBarrier(ep, sBarrier);
    expect(coord.claim(ep, sParent)).toBe('claimed');
    expect(coord.claim(ep, sChild)).toBe('waiting-barrier');
    coord.releaseBarrier(ep, sBarrier);
    coord.leaveEpoch(ep, sParent);
    coord.leaveEpoch(ep, sChild);
    coord.leaveEpoch(ep, sBarrier);
  });

  it('pointerSensor tracks document-level active pen count', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    pointerSensor().connect(el, () => {}, ac.signal);
    const before = getDocumentPenCount(document);
    el.dispatchEvent(makePointer('pointerdown', { pointerType: 'pen', pointerId: 7, buttons: 1, button: 0 }));
    expect(getDocumentPenCount(document)).toBe(before + 1);
    el.dispatchEvent(makePointer('pointerup', { pointerType: 'pen', pointerId: 7, buttons: 0, button: 0 }));
    expect(getDocumentPenCount(document)).toBe(before);
    ac.abort();
  });

  it('webkitGestureSensor tracks document-level Safari gesture count and end time', () => {
    const prev = (window as unknown as { GestureEvent?: unknown }).GestureEvent;
    (window as unknown as { GestureEvent?: unknown }).GestureEvent = () => {};
    try {
      const el = document.createElement('div');
      document.body.appendChild(el);
      const ac = new AbortController();
      webkitGestureSensor().connect(el, () => {}, ac.signal);
      const makeGest = (type: string, t: number) => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.assign(ev, { scale: 1.2, rotation: 0, clientX: 10, clientY: 10 });
        Object.defineProperty(ev, 'timeStamp', { value: t });
        return ev;
      };
      const before = getDocumentSafariGestureCount(document);
      el.dispatchEvent(makeGest('gesturestart', 100));
      expect(getDocumentSafariGestureCount(document)).toBe(before + 1);
      el.dispatchEvent(makeGest('gestureend', 250));
      expect(getDocumentSafariGestureCount(document)).toBe(before);
      expect(getLastDocumentSafariGestureEndTime(document)).toBeGreaterThanOrEqual(250);
      ac.abort();
    } finally {
      if (prev === undefined) delete (window as unknown as { GestureEvent?: unknown }).GestureEvent;
      else (window as unknown as { GestureEvent?: unknown }).GestureEvent = prev;
    }
  });
});
