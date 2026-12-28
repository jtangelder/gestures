// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { asContactEpoch, type ContactEpoch, type InputFrame, type SurfaceId } from '@gestures/core';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
import {
  hold,
  pan,
  quickScale,
  swipe,
  tap,
} from '@gestures/recognizers';
import {
  a11ySensor,
  attach,
  attachSurface,
  computeTouchAction,
  coordinatorPlugin,
  inputGuardsPlugin,
  pointerSensor,
  standardPlugins,
  standardSensors,
  surfacePolicyPlugin,
  trackpadSensor,
} from '../src/index.js';
import { DocumentCoordinator, getDocumentCoordinator } from '../src/coordinator.js';
import { applySurfacePolicy } from '../src/policy.js';
import { getElementState } from '../src/sensor-state.js';
import { makePointer, pe, touchPe } from './dom-test-helpers.js';

describe('SurfacePolicy, inputGuardsPlugin, and DocumentCoordinator edge cases', () => {
  it('inputGuardsPlugin guards el.matches(":modal") throwing SyntaxError on baseline browsers', () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const handle = attach(target, {
      gestures: [tap()],
      sensors: [pointerSensor()],
      plugins: [inputGuardsPlugin()],
    });

    const dialog = document.createElement('dialog');
    dialog.matches = () => {
      throw new DOMException('not a valid selector', 'SyntaxError');
    };
    document.body.appendChild(dialog);

    expect(() => {
      const toggleEv = new Event('toggle', { bubbles: false });
      dialog.dispatchEvent(toggleEv);
    }).not.toThrow();

    dialog.remove();
    handle.dispose();
    target.remove();
  });

  it('policy.ts cancels touchActionRafId on the scheduling window even after ownerDocument changes', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const origCssDesc = Object.getOwnPropertyDescriptor(globalThis, 'CSS');
    const cancelSpy = vi.fn();
    const origRaf = window.requestAnimationFrame;
    const origCaf = window.cancelAnimationFrame;

    try {
      // Simulate WebKit touch engine so post-mount touch-action update schedules rAF
      if (!globalThis.CSS) {
        Object.defineProperty(globalThis, 'CSS', { value: { supports: () => true }, configurable: true });
      } else {
        vi.spyOn(globalThis.CSS, 'supports').mockImplementation((prop) => prop === '-webkit-touch-callout');
      }
      window.requestAnimationFrame = () => 4242;
      window.cancelAnimationFrame = cancelSpy;

      const lease = applySurfacePolicy(el, { claimPanX: true });
      lease.update({ claimPanX: true, claimPanY: true });

      // Simulate adoption into a detached document whose defaultView is null
      const otherDoc = document.implementation.createHTMLDocument('other');
      otherDoc.adoptNode(el);
      lease.release();

      expect(cancelSpy).toHaveBeenCalledWith(4242);
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCaf;
      vi.restoreAllMocks();
      if (origCssDesc) Object.defineProperty(globalThis, 'CSS', origCssDesc);
      else delete (globalThis as unknown as Record<string, unknown>)['CSS'];
      el.remove();
    }
  });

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
      plugins: [...standardPlugins()],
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

    // 1. Desktop mouse drag -> post-drag physical click (detail: 1) must be suppressed
    childBtn.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, button: 0, buttons: 1, timeStamp: 10 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, buttons: 1, timeStamp: 26 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, button: 0, buttons: 0, timeStamp: 42 }));

    const postDragClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
    childBtn.dispatchEvent(postDragClick);
    expect(postDragClick.defaultPrevented).toBe(true);
    expect(clicks).toEqual([]);

    // 2. Drag starting inside `el` and releasing outside `el` on `outsideSibling` synthesizes click on common ancestor `link` -> must be suppressed
    childBtn.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, button: 0, buttons: 1, timeStamp: 60 }));
    document.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 40, clientY: 0, buttons: 1, timeStamp: 76 }));
    document.dispatchEvent(pe('pointerup', { pointerId: 2, pointerType: 'mouse', isPrimary: true, clientX: 40, clientY: 0, button: 0, buttons: 0, timeStamp: 92 }));
    const ancestorClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
    link.dispatchEvent(ancestorClick);
    expect(ancestorClick.defaultPrevented).toBe(true);
    expect(linkClicks).toEqual([]);

    // 3. Keyboard click (detail: 0) is never swallowed, and macrotask disarms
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

    // 4. macOS/Linux fires `contextmenu` synchronously on `pointerdown(button: 2)` before slop is crossed;
    // preventing it while right button is pressed avoids DocumentDispatcher's unprevented-contextmenu cancel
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

  it('coordinatorPlugin isolates semantic/indirect emits from direct epoch and re-anchors same-ms boundary yields; surfacePolicyPlugin does not suppress click on denied swipe', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    let hParent: ReturnType<typeof attach> | undefined;
    let hChild: ReturnType<typeof attach> | undefined;
    let hAnc: ReturnType<typeof attach> | undefined;
    let hDesc: ReturnType<typeof attach> | undefined;
    let hSwipe: ReturnType<typeof attach> | undefined;
    let unsubBlocker: (() => void) | undefined;
    let claimSpy: ReturnType<typeof vi.spyOn> | undefined;
    let observedEpoch: ContactEpoch | undefined;
    const coord = getDocumentCoordinator(document);
    let blockerId: SurfaceId | undefined;
    try {
      // semantic/indirect gesture on parent must not be denied by a held touch claimed by child
      let semanticTaps = 0;
      hParent = attach(parent, {
        gestures: tap({ onRecognize: () => { semanticTaps++; } }),
        sensors: [pointerSensor(), a11ySensor()],
        plugins: [coordinatorPlugin()],
      });
      hChild = attach(child, {
        gestures: pan({ slopPx: 0 }),
        sensors: [pointerSensor()],
        plugins: [coordinatorPlugin()],
      });
      child.dispatchEvent(makePointer('pointerdown', { pointerType: 'touch', clientX: 0, clientY: 0, timeStamp: 10 }));
      document.dispatchEvent(makePointer('pointermove', { pointerType: 'touch', clientX: 20, clientY: 0, timeStamp: 20 }));
      // Child now owns the touch epoch; trigger semantic keyboard tap on parent
      parent.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      expect(semanticTaps).toBe(1);
      document.dispatchEvent(makePointer('pointerup', { pointerType: 'touch', clientX: 20, clientY: 0, timeStamp: 30 }));
      hChild.dispose();
      hParent.dispose();

      // same-timestamp pointerdown + yielding pointermove re-anchors without double-counting
      const parentPanDeltas: number[] = [];
      hAnc = attach(parent, {
        gestures: pan({ axis: 'x', slopPx: 0, onChange: (p) => parentPanDeltas.push(p.deltaX) }),
        sensors: [pointerSensor()],
        plugins: [coordinatorPlugin()],
      });
      const yieldingChild = {
        id: 'yield-child' as never,
        kind: 'yield-child',
        policy: {},
        reset() {},
        onCancel() {},
        onFrame(frame: InputFrame, ctx: { yieldBoundary(dx: number, dy: number, t?: number, trusted?: boolean): boolean }) {
          if (frame.kind === 'direct' && frame.phase === 'move') {
            const c = frame.active[0];
            if (c) ctx.yieldBoundary(c.x, c.y, frame.timeStamp, frame.isTrusted);
            return { state: 'failed' as const };
          }
          return { state: 'possible' as const };
        },
      };
      hDesc = attach(child, {
        gestures: yieldingChild,
        sensors: [pointerSensor()],
        plugins: [coordinatorPlugin()],
      });
      child.dispatchEvent(makePointer('pointerdown', { pointerType: 'mouse', clientX: 0, clientY: 0, timeStamp: 100 }));
      // Move with IDENTICAL timestamp 100ms triggers boundary yield from child -> ancestor
      document.dispatchEvent(makePointer('pointermove', { pointerType: 'mouse', clientX: 30, clientY: 0, timeStamp: 100 }));
      // Total accumulated delta on ancestor should be 30 (from the semantic yield), not 60 (double-counted)
      expect(parentPanDeltas.reduce((a, b) => a + b, 0)).toBe(30);
      // Subsequent move to x=45 should add only +15 (total 45)
      document.dispatchEvent(makePointer('pointermove', { pointerType: 'mouse', clientX: 45, clientY: 0, timeStamp: 110 }));
      expect(parentPanDeltas.reduce((a, b) => a + b, 0)).toBe(45);
      document.dispatchEvent(makePointer('pointerup', { pointerType: 'mouse', clientX: 45, clientY: 0, timeStamp: 120 }));
      hDesc.dispose();
      hAnc.dispose();

      // denied discrete swipe must not suppress trailing mouse click
      let swipeRecognized = false;
      hSwipe = attach(child, {
        gestures: swipe({
          directions: ['right'],
          minDistancePx: 10,
          minVelocityPxPerSec: 50,
          onRecognize: () => {
            swipeRecognized = true;
          },
        }),
        sensors: [pointerSensor()],
        plugins: [coordinatorPlugin(), surfacePolicyPlugin()],
      });
      // Register a barrier on the stroke's epoch so hSwipe's discrete swipe on pointerup actually emits 'ended'
      // and gets denied by coordinatorPlugin (setting elState.emitDenied = true so surfacePolicyPlugin skips armClickSuppress).
      const swipeSurfaceId = hSwipe.session.surfaceId;
      blockerId = 9999 as typeof swipeSurfaceId;
      unsubBlocker = coord.registerSurface(parent, blockerId, {
        onDeny: () => {},
        onPreempt: () => {},
        onYieldReceive: () => {},
      });
      const origClaim = coord.claim.bind(coord);
      const activeBlockerId = blockerId;
      claimSpy = vi.spyOn(coord, 'claim').mockImplementation((ep, sId, opts) => {
        if (sId === swipeSurfaceId) {
          observedEpoch = ep;
          coord.registerBarrier(ep, activeBlockerId);
        }
        return origClaim(ep, sId, opts);
      });
      child.dispatchEvent(makePointer('pointerdown', { pointerType: 'mouse', clientX: 0, clientY: 0, timeStamp: 300 }));
      document.dispatchEvent(makePointer('pointermove', { pointerType: 'mouse', clientX: 50, clientY: 0, timeStamp: 320 }));
      document.dispatchEvent(makePointer('pointerup', { pointerType: 'mouse', clientX: 80, clientY: 0, timeStamp: 340 }));
      claimSpy.mockRestore();
      expect(observedEpoch).toBeDefined();
      expect(swipeRecognized).toBe(false);
      // Click on child should not be suppressed by hSwipe (whose discrete swipe was denied by the barrier)
      let clickSawDefaultPrevented = false;
      const clickEv = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
      parent.addEventListener('click', (e) => {
        clickSawDefaultPrevented = e.defaultPrevented;
      });
      child.dispatchEvent(clickEv);
      expect(clickSawDefaultPrevented).toBe(false);
      expect(clickEv.defaultPrevented).toBe(false);
    } finally {
      claimSpy?.mockRestore();
      if (observedEpoch !== undefined && blockerId !== undefined) coord.releaseBarrier(observedEpoch, blockerId);
      unsubBlocker?.();
      hSwipe?.dispose();
      hDesc?.dispose();
      hAnc?.dispose();
      hChild?.dispose();
      hParent?.dispose();
      parent.remove();
    }
  });

  it('DocumentCoordinator handles re-entrant onPreempt disposal safely and resets ownerMinContacts on yieldBoundary', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    // re-entrant leaveEpoch/dispose inside onPreempt must not resurrect disposed claimer
    const coord = new DocumentCoordinator();
    const epoch = 1 as ContactEpoch;
    const s1 = 101 as SurfaceId;
    const s2 = 102 as SurfaceId;
    const s3 = 103 as SurfaceId;
    let unsub2: (() => void) | null = null;
    let s3Denied = false;

    const unsub1 = coord.registerSurface(child, s1, {
      onDeny: () => {},
      onPreempt: () => {
        // Re-entrantly dispose s2 during s1's preemption
        unsub2?.();
      },
      onYieldReceive: () => {},
    });
    unsub2 = coord.registerSurface(parent, s2, {
      onDeny: () => {},
      onPreempt: () => {},
      onYieldReceive: () => {},
    });
    const unsub3 = coord.registerSurface(parent, s3, {
      onDeny: () => {
        s3Denied = true;
      },
      onPreempt: () => {},
      onYieldReceive: () => {},
    });

    coord.observe(epoch, s1);
    coord.observe(epoch, s2);
    expect(coord.claim(epoch, s1, { minContacts: 1 })).toBe('claimed');
    coord.observe(epoch, s3);
    // s2 escalates (2F), preempting s1, which synchronously disposes s2
    coord.claim(epoch, s2, { minContacts: 2 });
    // s2 was disposed during onPreempt, so s3 must not have been denied by dead s2 and s3 can now claim cleanly
    expect(s3Denied).toBe(false);
    expect(coord.claim(epoch, s3, { minContacts: 1 })).toBe('claimed');
    unsub1();
    unsub3();

    // yieldBoundary from 2F owner to ancestor resets ownerMinContacts so subsequent 2F escalation works
    const epoch2 = 2 as ContactEpoch;
    const childId = 201 as SurfaceId;
    const ancId = 202 as SurfaceId;
    const escId = 203 as SurfaceId;
    const uC = coord.registerSurface(child, childId, { onDeny: () => {}, onPreempt: () => {}, onYieldReceive: () => {} });
    const uA = coord.registerSurface(parent, ancId, { onDeny: () => {}, onPreempt: () => {}, onYieldReceive: () => {} });
    const uE = coord.registerSurface(parent, escId, { onDeny: () => {}, onPreempt: () => {}, onYieldReceive: () => {} });
    coord.observe(epoch2, childId);
    coord.observe(epoch2, ancId);
    coord.observe(epoch2, escId);
    expect(coord.claim(epoch2, childId, { minContacts: 2 })).toBe('claimed');
    expect(coord.yieldBoundary(epoch2, child, 10, 0)).toBe(true);
    // Ancestor now owns with minContacts reset to 1 -> 2F escalator can preempt it
    expect(coord.claim(epoch2, escId, { minContacts: 2 })).toBe('claimed');
    uC();
    uA();
    uE();
    parent.remove();
  });

  it('policy.ts preserves editable contextmenu and -webkit-touch-callout, ignores non-mouse/left release on rightButtonDown, and avoids seeding NaN tap coords from mouse clicks', () => {
    const surface = document.createElement('div');
    const input = document.createElement('input');
    surface.appendChild(input);
    document.body.appendChild(surface);

    // contextmenu inside nested editable control must not be prevented
    const lease = applySurfacePolicy(surface, { suppressTouchContextMenu: true }, { suppressRightDragContextMenu: true });
    const ctxEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    Object.defineProperty(ctxEv, 'pointerType', { value: 'touch' });
    input.dispatchEvent(ctxEv);
    expect(ctxEv.defaultPrevented).toBe(false);

    // stray touch or left-button pointerup while right button (buttons & 2) is held must not clear rightButtonDown
    surface.dispatchEvent(makePointer('pointerdown', { pointerType: 'mouse', button: 2, buttons: 2 }));
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'touch', button: 0, buttons: 0 }));
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'mouse', button: 0, buttons: 2 }));
    const rCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    Object.defineProperty(rCtx, 'pointerType', { value: 'mouse' });
    surface.dispatchEvent(rCtx);
    expect(rCtx.defaultPrevented).toBe(true);
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'mouse', button: 2, buttons: 0 }));
    lease.release();

    // editable element must not receive -webkit-touch-callout: none
    const edLease = applySurfacePolicy(input, { suppressCallout: true });
    expect(input.style.getPropertyValue('-webkit-touch-callout')).toBe('');
    edLease.release();

    // quickScale touch Tap #1 records exact coords (not NaN), so touch 700px away does not lock native scroll, and mouse click never seeds touch Tap #2 lock
    const qsEl = document.createElement('div');
    document.body.appendChild(qsEl);
    const hQs = attachSurface(qsEl, { gestures: quickScale(), touchActionMode: 'pan-y' });
    // Tap #1 at (50, 50)
    qsEl.dispatchEvent(makePointer('pointerdown', { pointerType: 'touch', clientX: 50, clientY: 50, timeStamp: 100 }));
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'touch', clientX: 50, clientY: 50, timeStamp: 130 }));
    // Touch 700px away at (750, 50) within 300ms must not lock touchmove
    const tsFar = new Event('touchstart', { bubbles: true, cancelable: true });
    Object.defineProperty(tsFar, 'touches', { value: [{ clientX: 750, clientY: 50 }] });
    Object.defineProperty(tsFar, 'timeStamp', { value: 200 });
    qsEl.dispatchEvent(tsFar);
    const tmFar = new Event('touchmove', { bubbles: true, cancelable: true });
    Object.defineProperty(tmFar, 'touches', { value: [{ clientX: 750, clientY: 90 }] });
    Object.defineProperty(tmFar, 'timeStamp', { value: 220 });
    qsEl.dispatchEvent(tmFar);
    expect(tmFar.defaultPrevented).toBe(false);
    hQs.dispose();
    qsEl.remove();
    surface.remove();
  });

  it('DocumentCoordinator upgrades ownerMinContacts on same-surface 1F->2F escalation and returns real state after re-entrant preemption', () => {
    const coord = new DocumentCoordinator();
    const el1 = document.createElement('div');
    const el2 = document.createElement('div');
    const s1 = 1 as SurfaceId;
    const s2 = 2 as SurfaceId;
    const ep = 10 as ContactEpoch;

    // s1 claims with minContacts=1, then escalates to minContacts=2 -> s2 with minContacts=2 must be denied
    coord.registerSurface(el1, s1, { onDeny: () => {}, onPreempt: () => {}, onYieldReceive: () => {} });
    coord.registerSurface(el2, s2, { onDeny: () => {}, onPreempt: () => {}, onYieldReceive: () => {} });
    coord.observe(ep, s1);
    coord.observe(ep, s2);
    expect(coord.claim(ep, s1, { minContacts: 1 })).toBe('claimed');
    expect(coord.claim(ep, s1, { minContacts: 2 })).toBe('claimed');
    expect(coord.claim(ep, s2, { minContacts: 2 })).toBe('denied');

    // re-entrant onPreempt calling leaveEpoch(ep, s2) must cause claim() to return non-'claimed' state
    const ep2 = 11 as ContactEpoch;
    const el3 = document.createElement('div');
    const el4 = document.createElement('div');
    const s3 = 3 as SurfaceId;
    const s4 = 4 as SurfaceId;
    coord.registerSurface(el3, s3, {
      onDeny: () => {},
      onPreempt: () => {
        // Re-entrantly remove caller s4 from epoch
        coord.leaveEpoch(ep2, s4);
      },
      onYieldReceive: () => {},
    });
    coord.registerSurface(el4, s4, { onDeny: () => {}, onPreempt: () => {}, onYieldReceive: () => {} });
    coord.observe(ep2, s3);
    coord.observe(ep2, s4);
    expect(coord.claim(ep2, s3, { minContacts: 1 })).toBe('claimed');
    expect(coord.claim(ep2, s4, { minContacts: 2 })).not.toBe('claimed');
  });

  it('computeTouchAction does not append pinch-zoom when claimPinchZoom and preservePinchZoom are both true', () => {
    const ta = computeTouchAction({ claimPinchZoom: true, preservePinchZoom: true }, 'pan-y');
    expect(ta).toBe('pan-y');
  });

  it('policy.ts clears stale lastTapEnd on non-tap2 touchstart and refreshes lastTapEnd when quickScale re-arms', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const lease = applySurfacePolicy(el, quickScale().policy, { touchActionMode: 'pan-y' });
    // Force guard on by claiming pinchZoom
    lease.update({ claimPinchZoom: true, suppressDoubleTapZoom: true }, { touchActionMode: 'pan-y' });

    const makeTouchEv = (type: string, x: number, y: number, ts: number, count = 1) => {
      const ev = new Event(type, { bubbles: true, cancelable: true }) as unknown as TouchEvent;
      const list = count > 0 ? [{ clientX: x, clientY: y }] : [];
      Object.defineProperty(ev, 'touches', { value: list });
      Object.defineProperty(ev, 'timeStamp', { value: ts });
      return ev;
    };

    // Tap 1 at (10, 10) t=0..20 sets lastTapEnd={10,10,t=20}
    el.dispatchEvent(makeTouchEv('touchstart', 10, 10, 0, 1));
    el.dispatchEvent(makeTouchEv('touchend', 10, 10, 20, 0));
    // Distant touchstart at (250, 250) t=80 (not a tap2!) moves >12px so tap1Down clears, then lifts -> must have cleared stale lastTapEnd
    el.dispatchEvent(makeTouchEv('touchstart', 250, 250, 80, 1));
    el.dispatchEvent(makeTouchEv('touchmove', 280, 250, 90, 1));
    el.dispatchEvent(makeTouchEv('touchend', 280, 250, 100, 0));
    // Now a fresh touch at (10, 10) t=150 (within 300ms of old Tap 1!) must not falsely trigger touchLock
    el.dispatchEvent(makeTouchEv('touchstart', 10, 10, 150, 1));
    const mv = makeTouchEv('touchmove', 10, 40, 160, 1);
    el.dispatchEvent(mv);
    expect(mv.defaultPrevented).toBe(false);

    lease.release();
    el.remove();
  });

  it('policy.ts clears stuck rightButtonDown on pointermove when right mouse button is no longer held', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const lease = applySurfacePolicy(el, { minContacts: 1 }, { suppressRightDragContextMenu: true });

    // Right mouse button pressed, then released outside the window (no pointerup delivered)
    el.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse', button: 2, buttons: 2, bubbles: true }));
    // Mouse moves back into document with buttons: 0 -> must clear rightButtonDown
    document.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse', buttons: 0, bubbles: true }));
    // Subsequent keyboard/stationary contextmenu must not be suppressed
    const ctxEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    el.dispatchEvent(ctxEv);
    expect(ctxEv.defaultPrevented).toBe(false);

    lease.release();
    el.remove();
  });

  it('surfacePolicyPlugin does not suppress legitimate mouse clicks during active wheel idle tail or hover', () => {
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

    // Legitimate mouse tap (down + up, no drag) during wheel idle tail -> trailing click must not be suppressed
    el.dispatchEvent(touchPe('pointerdown', { pointerType: 'mouse', pointerId: 1, button: 0, buttons: 1, clientX: 20, clientY: 20 }));
    el.dispatchEvent(touchPe('pointerup', { pointerType: 'mouse', pointerId: 1, button: 0, buttons: 0, clientX: 20, clientY: 20 }));

    let clicked = false;
    el.addEventListener('click', () => { clicked = true; });
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, button: 0 }));
    expect(clicked).toBe(true);

    handle.dispose();
    el.remove();
  });

  it('coordinatorPlugin tracks all active contact epochs so finger-walk on child retains ownership against parent pan', () => {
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
    parent.dispatchEvent(touchPe('pointerdown', { pointerId: 1, isPrimary: true, clientX: 0, clientY: 0 }));
    child.dispatchEvent(touchPe('pointerdown', { pointerId: 2, isPrimary: false, clientX: 50, clientY: 0 }));
    // Finger 1 lifts; Finger 2 now drags -> child owns Finger 2, parent must not also start on stale epoch 1
    parent.dispatchEvent(touchPe('pointerup', { pointerId: 1, isPrimary: true, buttons: 0, clientX: 0, clientY: 0 }));
    child.dispatchEvent(touchPe('pointermove', { pointerId: 2, isPrimary: false, clientX: 90, clientY: 0 }));
    expect(log).toEqual(['child:start']);

    child.dispatchEvent(touchPe('pointerup', { pointerId: 2, isPrimary: false, buttons: 0, clientX: 90, clientY: 0 }));
    expect(log).toEqual(['child:start', 'child:end']);

    hChild.dispose();
    hParent.dispose();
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

  it('respects third-party barriers in yieldBoundary, marks yield nudges nonDirect, and restores emitDenied on throwing onEmit', () => {
    // 1. yieldBoundary must not promote ancestor while a third-party peer holds an active barrier
    const doc = document;
    const coord = getDocumentCoordinator(doc);
    const parent = doc.createElement('div');
    const child = doc.createElement('div');
    const peer = doc.createElement('div');
    parent.appendChild(child);
    doc.body.append(parent, peer);

    const idParent = 301 as SurfaceId;
    const idChild = 302 as SurfaceId;
    const idPeer = 303 as SurfaceId;
    let parentYields = 0;
    const uP = coord.registerSurface(parent, idParent, {
      onDeny() {},
      onPreempt() {},
      onYieldReceive: () => {
        parentYields++;
      },
    });
    const uC = coord.registerSurface(child, idChild, { onDeny() {}, onPreempt() {}, onYieldReceive() {} });
    const uB = coord.registerSurface(peer, idPeer, { onDeny() {}, onPreempt() {}, onYieldReceive() {} });

    const ep = asContactEpoch(9001);
    coord.observe(ep, idParent);
    coord.observe(ep, idChild);
    expect(coord.claim(ep, idChild)).toBe('claimed');
    // Third-party peer installs a capture barrier on the epoch
    coord.registerBarrier(ep, idPeer);
    expect(coord.yieldBoundary(ep, child, 10, 0)).toBe(false);
    expect(parentYields).toBe(0);
    // Once peer releases its barrier, yieldBoundary succeeds
    coord.releaseBarrier(ep, idPeer);
    expect(coord.yieldBoundary(ep, child, 10, 0)).toBe(true);
    expect(parentYields).toBe(1);
    uP();
    uC();
    uB();

    // 2. onYieldReceive semantic nudge runs under nonDirectDispatch so discrete/claim arbitration does not deny it
    const outer = doc.createElement('div');
    const inner = doc.createElement('div');
    outer.appendChild(inner);
    doc.body.appendChild(outer);
    const outerEvents: string[] = [];
    const hOuter = attach(outer, {
      sensors: [pointerSensor()],
      plugins: [coordinatorPlugin()],
      gestures: pan({
        axis: 'x',
        slopPx: 5,
        onChange: (p) => outerEvents.push(`outer:${p.deltaX}`),
      }),
    });
    let liveEpoch: ContactEpoch | null = null;
    const hInner = attach(inner, {
      sensors: [pointerSensor()],
      plugins: [coordinatorPlugin()],
      onFrame: (f) => {
        if (f.kind === 'direct' && f.active[0]) liveEpoch = f.active[0].epoch;
      },
      gestures: pan({
        axis: 'x',
        slopPx: 5,
      }),
    });
    const claimSpy = vi.spyOn(coord, 'claim');
    inner.dispatchEvent(pe('pointerdown', { pointerId: 11, pointerType: 'touch', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 10 }));
    inner.dispatchEvent(pe('pointermove', { pointerId: 11, pointerType: 'touch', isPrimary: true, clientX: 20, clientY: 0, buttons: 1, timeStamp: 20 }));
    expect(liveEpoch).not.toBeNull();
    if (liveEpoch === null) throw new Error('expected liveEpoch');
    claimSpy.mockClear();
    // Trigger boundary yield from inner to outer -> outer's semantic nudge must not invoke coordinator.claim()
    expect(coord.yieldBoundary(liveEpoch, inner, 15, 0, 20, true)).toBe(true);
    expect(claimSpy).not.toHaveBeenCalled();
    expect(outerEvents).toContain('outer:15');
    claimSpy.mockRestore();
    hInner.dispose();
    hOuter.dispose();
    outer.remove();

    // 3. surfacePolicyPlugin restores elState.emitDenied even if user onEmit throws
    const spEl = doc.createElement('div');
    doc.body.appendChild(spEl);
    let throwOnce = true;
    const hSp = attachSurface(spEl, {
      gestures: tap(),
      onEmit: () => {
        if (throwOnce) {
          throwOnce = false;
          getElementState(spEl).emitDenied = true;
          throw new Error('emit boom');
        }
      },
    });
    expect(() => {
      spEl.dispatchEvent(pe('pointerdown', { pointerId: 12, pointerType: 'mouse', isPrimary: true, clientX: 5, clientY: 5, button: 0, buttons: 1, timeStamp: 100 }));
      doc.dispatchEvent(pe('pointerup', { pointerId: 12, pointerType: 'mouse', isPrimary: true, clientX: 5, clientY: 5, button: 0, buttons: 0, timeStamp: 120 }));
    }).toThrow('emit boom');
    expect(getElementState(spEl).emitDenied).toBe(false);
    hSp.dispose();
    spEl.remove();
    parent.remove();
    peer.remove();
  });

  it('still suppresses trailing post-drag mouse click when onEnd calls handle.dispose()', () => {
    vi.useFakeTimers();
    const link = document.createElement('a');
    link.href = '#';
    const card = document.createElement('div');
    link.appendChild(card);
    document.body.appendChild(link);

    const clicksSeen: number[] = [];
    const onLinkClick = () => {
      clicksSeen.push(1);
    };
    link.addEventListener('click', onLinkClick);

    const handle = attachSurface(card, {
      gestures: pan({
        axis: 'x',
        slopPx: 5,
        onEnd: () => handle.dispose(),
      }),
    });

    try {
      card.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, button: 0, buttons: 1, timeStamp: 10 }));
      document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, button: 0, buttons: 1, timeStamp: 26 }));
      document.dispatchEvent(pe('pointerup', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 30, clientY: 0, button: 0, buttons: 0, timeStamp: 42 }));
      expect(handle.isDisposed).toBe(true);

      const trailingClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
      card.dispatchEvent(trailingClick);
      expect(trailingClick.defaultPrevented).toBe(true);
      expect(clicksSeen).toHaveLength(0);

      // Next normal click after setTimeout(0) passes unsuppressed
      vi.advanceTimersByTime(10);
      const laterClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
      card.dispatchEvent(laterClick);
      expect(laterClick.defaultPrevented).toBe(false);
      expect(clicksSeen).toHaveLength(1);
    } finally {
      handle.dispose();
      link.removeEventListener('click', onLinkClick);
      link.remove();
      vi.useRealTimers();
    }
  });

  it('records coordinator preemption/denial cancels on onFrame as semantic cancel frames with exact reason', () => {
    const outer = document.createElement('div');
    const inner = document.createElement('div');
    outer.appendChild(inner);
    document.body.appendChild(outer);

    const childFrames: InputFrame[] = [];
    const outerFrames: InputFrame[] = [];
    const childCancels: string[] = [];
    const hOuter = attachSurface(outer, {
      onFrame: (f) => outerFrames.push(f),
      gestures: pan({ pointers: 2, slopPx: 0 }),
    });
    const hInner = attachSurface(inner, {
      onFrame: (f) => childFrames.push(f),
      gestures: pan({
        pointers: 1,
        slopPx: 0,
        onCancel: (p) => childCancels.push(p.reason),
      }),
    });

    try {
      const f1 = pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 10 });
      inner.dispatchEvent(f1);
      document.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 30, clientY: 10, buttons: 1, timeStamp: 20 }));
      // Idle 2F-only outer must NOT record a spurious semantic cancel when 1F inner claims ep1
      expect(outerFrames.filter((f) => f.kind === 'semantic' && f.action === 'cancel')).toHaveLength(0);

      const f2 = pe('pointerdown', { pointerId: 2, pointerType: 'touch', isPrimary: false, clientX: 80, clientY: 10, buttons: 1, timeStamp: 30 });
      inner.dispatchEvent(f2);
      document.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'touch', isPrimary: false, clientX: 120, clientY: 10, buttons: 1, timeStamp: 40 }));

      expect(childCancels).toEqual(['escalated']);
      // Multi-epoch 2F preemption must record EXACTLY ONE semantic cancel frame (not 1 per epoch)
      const recordedCancels = childFrames.filter((f) => f.kind === 'semantic' && f.action === 'cancel');
      expect(recordedCancels).toHaveLength(1);
      const recordedCancel = recordedCancels[0];
      expect(recordedCancel && recordedCancel.kind === 'semantic' && recordedCancel.action === 'cancel' ? recordedCancel.reason : undefined).toBe('escalated');
    } finally {
      hInner.dispose();
      hOuter.dispose();
      outer.remove();
    }

    // Throwing userOnFrame during coordinator cancel must still execute session.cancelAll()
    const outer2 = document.createElement('div');
    const inner2 = document.createElement('div');
    outer2.appendChild(inner2);
    document.body.appendChild(outer2);
    let inner2Cancelled = false;
    const hOuter2 = attachSurface(outer2, { gestures: pan({ pointers: 2, slopPx: 0 }) });
    const hInner2 = attachSurface(inner2, {
      onFrame: (f) => {
        if (f.kind === 'semantic' && f.action === 'cancel') throw new Error('recorder boom');
      },
      gestures: pan({
        pointers: 1,
        slopPx: 0,
        onCancel: () => { inner2Cancelled = true; },
      }),
    });
    try {
      inner2.dispatchEvent(pe('pointerdown', { pointerId: 11, pointerType: 'touch', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 100 }));
      document.dispatchEvent(pe('pointermove', { pointerId: 11, pointerType: 'touch', isPrimary: true, clientX: 30, clientY: 10, buttons: 1, timeStamp: 110 }));
      inner2.dispatchEvent(pe('pointerdown', { pointerId: 12, pointerType: 'touch', isPrimary: false, clientX: 80, clientY: 10, buttons: 1, timeStamp: 120 }));
      let err: unknown;
      try {
        document.dispatchEvent(pe('pointermove', { pointerId: 12, pointerType: 'touch', isPrimary: false, clientX: 120, clientY: 10, buttons: 1, timeStamp: 130 }));
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Error);
      expect(inner2Cancelled).toBe(true);
      expect(hInner2.session.isActive).toBe(false);
    } finally {
      hInner2.dispose();
      hOuter2.dispose();
      outer2.remove();
    }
  });
});
