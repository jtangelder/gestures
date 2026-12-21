// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { ContactEpoch, SurfaceId } from '@gestures/core';
import { pan, quickScale, tap } from '@gestures/recognizers';
import { attach } from '../src/attach.js';
import { DocumentCoordinator } from '../src/coordinator.js';
import { createDelegatedInkBridge } from '../src/ink.js';
import { observeDevicePixelRatio, onScrollEnd } from '../src/motion.js';
import { coordinatorPlugin } from '../src/plugins/coordinator-plugin.js';
import { surfacePolicyPlugin } from '../src/plugins/surface-policy.js';
import { applySurfacePolicy } from '../src/policy.js';
import { attachSurface } from '../src/presets.js';
import { contentRectProjector } from '../src/projectors/content-rect.js';
import { planarHomographyProjector } from '../src/projectors/homography.js';
import { isPointInOrNearActiveSelection, selectionArbiterPlugin } from '../src/selection.js';
import { pointerSensor } from '../src/sensors/pointer.js';
import { createViewportKeyboardStabilizer } from '../src/viewport-stabilizer.js';

function makePointer(
  type: string,
  init: PointerEventInit & { timeStamp?: number; isTrusted?: boolean },
): PointerEvent {
  const { timeStamp, isTrusted, ...rest } = init;
  const ev = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true,
    buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
    button: 0,
    ...rest,
  });
  if (timeStamp !== undefined) Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
  if (isTrusted !== undefined) Object.defineProperty(ev, 'isTrusted', { value: isTrusted, configurable: true });
  return ev;
}

describe('Round 4 DOM projectors, coordinator, policy, selection, stabilizer, attach, motion & ink regressions', () => {
  it('planarHomographyProjector rejects behind-camera w<=0 corners, preserves Safari <26.4 unscaled rect zoom fallback, and parses swapped/vertical transform-origin keywords', () => {
    // #45: behind-camera corner (w <= 0) must not corrupt anchor minX/minY
    const el = document.createElement('div');
    document.body.appendChild(el);
    Object.defineProperty(el, 'offsetWidth', { value: 200, configurable: true });
    Object.defineProperty(el, 'offsetHeight', { value: 100, configurable: true });
    el.getBoundingClientRect = () =>
      ({ left: 100, top: 100, width: 200, height: 100, right: 300, bottom: 200, x: 100, y: 100, toJSON() {} }) as DOMRect;
    const origGcs = window.getComputedStyle;
    // Perspective tilt where corner (200, 0) has w < 0 (behind camera), while (0, 0) has w = 1
    vi.spyOn(window, 'getComputedStyle').mockImplementation((node: Element) => {
      if (node === el) {
        return {
          translate: 'none',
          rotate: 'none',
          scale: 'none',
          // m14 = -0.01 -> at u=200, w = 1 - 2 = -1 < 0; at u=0, w = 1 > 0
          transform: 'matrix3d(1, 0, 0, -0.01, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)',
          transformOrigin: '0px 0px 0px',
          transformStyle: 'flat',
          perspective: 'none',
          perspectiveOrigin: '50% 50%',
          zoom: '1',
        } as unknown as CSSStyleDeclaration;
      }
      return origGcs.call(window, node);
    });
    const proj = planarHomographyProjector(el);
    const p0 = proj.projectPoint(100, 100);
    expect(p0).not.toBeNull();
    // Local origin (0,0) should anchor cleanly near (100, 100), not shifted by hundreds of px from the behind-camera corner
    expect(p0?.x).toBeCloseTo(0, 1);
    expect(p0?.y).toBeCloseTo(0, 1);

    // #46: Safari <26.4 fallback (no currentCSSZoom): getBoundingClientRect() is ALREADY unscaled, so must NOT divide rect by zoom!
    const safariEl = document.createElement('div');
    document.body.appendChild(safariEl);
    Object.defineProperty(safariEl, 'offsetWidth', { value: 100, configurable: true });
    Object.defineProperty(safariEl, 'offsetHeight', { value: 100, configurable: true });
    // Unscaled rect at (100, 100) under CSS zoom: 2 -> clientX=200 corresponds to local x=0 (sx = 200/2 = 100 = rLeft)
    safariEl.getBoundingClientRect = () =>
      ({ left: 100, top: 100, width: 100, height: 100, right: 200, bottom: 200, x: 100, y: 100, toJSON() {} }) as DOMRect;
    vi.mocked(window.getComputedStyle).mockImplementation((node: Element) => {
      if (node === safariEl) {
        return {
          translate: 'none',
          rotate: 'none',
          scale: 'none',
          transform: 'none',
          transformOrigin: '0px 0px',
          transformStyle: 'flat',
          perspective: 'none',
          perspectiveOrigin: '50% 50%',
          zoom: '2',
        } as unknown as CSSStyleDeclaration;
      }
      return origGcs.call(window, node);
    });
    const safariProj = planarHomographyProjector(safariEl);
    // Client (200, 200) at zoom=2 -> unscaled (100, 100) -> local (0, 0)
    const sp = safariProj.projectPoint(200, 200);
    expect(sp?.x).toBeCloseTo(0, 3);
    expect(sp?.y).toBeCloseTo(0, 3);

    // #51a: parseOrigin handles swapped keyword order ('bottom left') and single vertical keyword ('top')
    const rotEl = document.createElement('div');
    document.body.appendChild(rotEl);
    Object.defineProperty(rotEl, 'offsetWidth', { value: 100, configurable: true });
    Object.defineProperty(rotEl, 'offsetHeight', { value: 200, configurable: true });
    // Under scale(2) around 'bottom left' (0, 200), rect spans x:[0, 200], y:[-200, 200], so local (0, 200) maps to screen (0, 200)
    rotEl.getBoundingClientRect = () =>
      ({ left: 0, top: -200, width: 200, height: 400, right: 200, bottom: 200, x: 0, y: -200, toJSON() {} }) as DOMRect;
    vi.mocked(window.getComputedStyle).mockImplementation((node: Element) => {
      if (node === rotEl) {
        return {
          translate: 'none',
          rotate: 'none',
          scale: '2',
          transform: 'none',
          transformOrigin: 'bottom left',
          transformStyle: 'flat',
          perspective: 'none',
          perspectiveOrigin: '50% 50%',
          zoom: '1',
        } as unknown as CSSStyleDeclaration;
      }
      return origGcs.call(window, node);
    });
    const originProj = planarHomographyProjector(rotEl);
    // Screen (0, 200) -> local (0, 200) because bottom-left is the fixed pivot!
    const pivot = originProj.projectPoint(0, 200);
    expect(pivot?.x).toBeCloseTo(0, 2);
    expect(pivot?.y).toBeCloseTo(200, 2);

    vi.restoreAllMocks();
    el.remove();
    safariEl.remove();
    rotEl.remove();
  });

  it('contentRectProjector rejects NaN even with clamp=true and rejects out-of-container points under fit:cover', () => {
    const el = document.createElement('div');
    el.getBoundingClientRect = () =>
      ({ left: 100, top: 100, width: 200, height: 100, right: 300, bottom: 200, x: 100, y: 100, toJSON() {} }) as DOMRect;
    const proj = contentRectProjector(el, { fit: 'cover', intrinsicWidth: 100, intrinsicHeight: 100 });
    // NaN/Infinity must return null even when clamp=true
    expect(proj.projectPoint(Number.NaN, 150, true)).toBeNull();
    expect(proj.projectPoint(150, Number.POSITIVE_INFINITY, true)).toBeNull();
    // Under cover (200x100 box, 100x100 intrinsic): rendered box is 200x200 at y=[50..250].
    // Point at y=70 is INSIDE rendered media [50..250] but OUTSIDE visible container [100..200] -> must return null when clamp=false!
    expect(proj.projectPoint(150, 70, false)).toBeNull();
    expect(proj.projectPoint(150, 150, false)).not.toBeNull();
  });

  it('DocumentCoordinator handles re-entrant onPreempt disposal safely and resets ownerMinContacts on yieldBoundary', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    // #48a: re-entrant leaveEpoch/dispose inside onPreempt must not resurrect disposed claimer
    const coord = new DocumentCoordinator();
    const epoch = 1 as ContactEpoch;
    const s1 = 's1' as SurfaceId;
    const s2 = 's2' as SurfaceId;
    const s3 = 's3' as SurfaceId;
    let unsub2: (() => void) | null = null;
    let s3Denied = false;

    const unsub1 = coord.registerSurface(child, s1, {
      onDeny: () => {},
      onPreempt: () => {
        // Re-entrantly dispose s2 during s1's preemption!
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
    // s2 escalates (2F), preempting s1, which synchronously disposes s2!
    coord.claim(epoch, s2, { minContacts: 2 });
    // s2 was disposed during onPreempt, so s3 must NOT have been denied by dead s2 and s3 can now claim cleanly!
    expect(s3Denied).toBe(false);
    expect(coord.claim(epoch, s3, { minContacts: 1 })).toBe('claimed');
    unsub1();
    unsub3();

    // #48b: yieldBoundary from 2F owner to ancestor resets ownerMinContacts so subsequent 2F escalation works
    const epoch2 = 2 as ContactEpoch;
    const childId = 'child-2f' as SurfaceId;
    const ancId = 'anc-1f' as SurfaceId;
    const escId = 'esc-2f' as SurfaceId;
    const uC = coord.registerSurface(child, childId, { onDeny: () => {}, onPreempt: () => {}, onYieldReceive: () => {} });
    const uA = coord.registerSurface(parent, ancId, { onDeny: () => {}, onPreempt: () => {}, onYieldReceive: () => {} });
    const uE = coord.registerSurface(parent, escId, { onDeny: () => {}, onPreempt: () => {}, onYieldReceive: () => {} });
    coord.observe(epoch2, childId);
    coord.observe(epoch2, ancId);
    coord.observe(epoch2, escId);
    expect(coord.claim(epoch2, childId, { minContacts: 2 })).toBe('claimed');
    expect(coord.yieldBoundary(epoch2, child, 10, 0)).toBe(true);
    // Ancestor now owns with minContacts reset to 1 -> 2F escalator can preempt it!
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

    // #49a: contextmenu inside nested editable control must NOT be prevented
    const lease = applySurfacePolicy(surface, { suppressTouchContextMenu: true }, { suppressRightDragContextMenu: true });
    const ctxEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    Object.defineProperty(ctxEv, 'pointerType', { value: 'touch' });
    input.dispatchEvent(ctxEv);
    expect(ctxEv.defaultPrevented).toBe(false);

    // #49c: stray touch or left-button pointerup while right button (buttons & 2) is held must NOT clear rightButtonDown
    surface.dispatchEvent(makePointer('pointerdown', { pointerType: 'mouse', button: 2, buttons: 2 }));
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'touch', button: 0, buttons: 0 }));
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'mouse', button: 0, buttons: 2 }));
    const rCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    Object.defineProperty(rCtx, 'pointerType', { value: 'mouse' });
    surface.dispatchEvent(rCtx);
    expect(rCtx.defaultPrevented).toBe(true);
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'mouse', button: 2, buttons: 0 }));
    lease.release();

    // #49b: editable element must NOT receive -webkit-touch-callout: none
    const edLease = applySurfacePolicy(input, { suppressCallout: true });
    expect(input.style.getPropertyValue('-webkit-touch-callout')).toBe('');
    edLease.release();

    // #52: quickScale touch Tap #1 records exact coords (not NaN), so touch 700px away does NOT lock native scroll, and mouse click never seeds touch Tap #2 lock
    const qsEl = document.createElement('div');
    document.body.appendChild(qsEl);
    const hQs = attachSurface(qsEl, { gestures: quickScale(), touchActionMode: 'pan-y' });
    // Tap #1 at (50, 50)
    qsEl.dispatchEvent(makePointer('pointerdown', { pointerType: 'touch', clientX: 50, clientY: 50, timeStamp: 100 }));
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'touch', clientX: 50, clientY: 50, timeStamp: 130 }));
    // Touch 700px away at (750, 50) within 300ms must NOT lock touchmove!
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

  it('selectionArbiterPlugin scopes selectionchange to target, cleans up coordinator epoch on mid-stroke yield, and handles cross-shadow StaticRange', () => {
    const surface = document.createElement('div');
    const outside = document.createElement('p');
    outside.textContent = 'external text';
    const inside = document.createElement('p');
    inside.textContent = 'internal text';
    surface.appendChild(inside);
    document.body.append(surface, outside);

    // #50a part 1: selectionchange outside target must NOT cancel or yield gestures on target
    let taps = 0;
    const h = attach(surface, {
      gestures: tap({ onRecognize: () => { taps++; } }),
      sensors: [pointerSensor()],
      plugins: [coordinatorPlugin(), selectionArbiterPlugin()],
    });
    surface.dispatchEvent(makePointer('pointerdown', { pointerType: 'touch', clientX: 5, clientY: 5, timeStamp: 10 }));
    const origGetSel = window.getSelection;
    vi.spyOn(window, 'getSelection').mockReturnValue({
      isCollapsed: false,
      anchorNode: outside.firstChild,
      focusNode: outside.firstChild,
      rangeCount: 1,
      getRangeAt: () => ({ intersectsNode: (n: Node) => n === outside }),
    } as unknown as Selection);
    document.dispatchEvent(new Event('selectionchange'));
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'touch', clientX: 5, clientY: 5, timeStamp: 30 }));
    expect(taps).toBe(1);

    // #50a part 2: selectionchange INSIDE target yields mid-stroke AND releases coordinator epoch on pointerup
    surface.dispatchEvent(makePointer('pointerdown', { pointerType: 'touch', clientX: 5, clientY: 5, timeStamp: 100 }));
    vi.mocked(window.getSelection).mockReturnValue({
      isCollapsed: false,
      anchorNode: inside.firstChild,
      focusNode: inside.firstChild,
      rangeCount: 1,
      getRangeAt: () => ({ intersectsNode: (n: Node) => n === surface }),
    } as unknown as Selection);
    document.dispatchEvent(new Event('selectionchange'));
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'touch', clientX: 5, clientY: 5, timeStamp: 130 }));
    expect(taps).toBe(1); // yielded tap must NOT fire!
    // Next stroke must still work cleanly with zero stale epoch leaked in coordinator
    vi.mocked(window.getSelection).mockReturnValue({ isCollapsed: true, rangeCount: 0 } as unknown as Selection);
    surface.dispatchEvent(makePointer('pointerdown', { pointerType: 'touch', clientX: 5, clientY: 5, timeStamp: 200 }));
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'touch', clientX: 5, clientY: 5, timeStamp: 220 }));
    expect(taps).toBe(2);

    // #50b: cross-shadow StaticRange checks root-local sub-ranges instead of collapsing in doc.createRange()
    const host = document.createElement('div');
    const sr = host.attachShadow({ mode: 'open' });
    const shadowSpan = document.createElement('span');
    shadowSpan.textContent = 'shadow text';
    sr.appendChild(shadowSpan);
    document.body.appendChild(host);
    const lightText = outside.firstChild as Text;
    const shadowText = shadowSpan.firstChild as Text;
    const origCreateRange = document.createRange.bind(document);
    vi.spyOn(document, 'createRange').mockImplementation(() => {
      let sc: Node | null = null;
      let ec: Node | null = null;
      const r = origCreateRange();
      return {
        setStart(n: Node, o: number) {
          sc = n;
          r.setStart(n, o);
        },
        setEnd(n: Node, o: number) {
          ec = n;
          // Simulate WHATWG Range collapsing when startContainer and endContainer are in different trees
          if (sc && sc.getRootNode() !== n.getRootNode()) return;
          r.setEnd(n, o);
        },
        getClientRects() {
          if (sc && ec && sc.getRootNode() === ec.getRootNode()) {
            if (sc === shadowText) {
              return [{ left: 10, top: 10, right: 80, bottom: 30 }] as unknown as DOMRectList;
            }
          }
          return [] as unknown as DOMRectList;
        },
      } as unknown as Range;
    });
    vi.mocked(window.getSelection).mockReturnValue({
      isCollapsed: false,
      rangeCount: 0,
      getComposedRanges: () => [
        { collapsed: false, startContainer: shadowText, startOffset: 0, endContainer: lightText, endOffset: 5 },
      ],
    } as unknown as Selection);
    expect(isPointInOrNearActiveSelection(document, 20, 20, { shadowRoots: [sr], handleZonePx: 2 })).toBe(true);

    vi.restoreAllMocks();
    window.getSelection = origGetSel;
    h.dispose();
    host.remove();
    surface.remove();
    outside.remove();
  });

  it('viewportStabilizer handles meta overlays-content (overlaysContent:false with height>0) and preserves keyboard on rotation; attach handles mid-bind abort and adopt() touchActionMode; motion & ink edge cases', async () => {
    // #53a: VirtualKeyboard geometrychange with overlaysContent:false but boundingRect.height > 0 (meta interactive-widget=overlays-content)
    const vv = Object.assign(new EventTarget(), {
      width: 390,
      height: 844,
      offsetLeft: 0,
      offsetTop: 0,
      scale: 1,
    });
    const vk = Object.assign(new EventTarget(), {
      overlaysContent: false,
      boundingRect: { height: 260 },
    });
    const origVV = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    const origVK = Object.getOwnPropertyDescriptor(window.navigator, 'virtualKeyboard');
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    Object.defineProperty(window.navigator, 'virtualKeyboard', { value: vk, configurable: true });

    const stab = createViewportKeyboardStabilizer(window);
    vk.dispatchEvent(new Event('geometrychange'));
    expect(stab.state.isKeyboardOpen).toBe(true);
    expect(stab.state.keyboardHeight).toBe(260);
    expect(stab.state.tier).toBe('virtual-keyboard');
    // Closing keyboard (height -> 0) clears back to closed
    vk.boundingRect = { height: 0 };
    vk.dispatchEvent(new Event('geometrychange'));
    expect(stab.state.isKeyboardOpen).toBe(false);
    expect(stab.state.keyboardHeight).toBe(0);
    stab.dispose();

    // #53b: Rotating while keyboard is open (win.innerWidth matches rotated effWidth, win.innerHeight is full rotated height) preserves keyboardHeight
    const origIW = Object.getOwnPropertyDescriptor(window, 'innerWidth');
    const origIH = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true });
    vv.width = 390;
    vv.height = 844;
    const stabRot = createViewportKeyboardStabilizer(window);
    // Rotate to landscape (844x390) with keyboard open (effHeight = 190, win.innerWidth = 844, win.innerHeight = 390)
    Object.defineProperty(window, 'innerWidth', { value: 844, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 390, configurable: true });
    vv.width = 844;
    vv.height = 190;
    vv.dispatchEvent(new Event('resize'));
    expect(stabRot.state.isKeyboardOpen).toBe(true);
    expect(stabRot.state.keyboardHeight).toBe(200);
    stabRot.dispose();

    if (origIW) Object.defineProperty(window, 'innerWidth', origIW);
    if (origIH) Object.defineProperty(window, 'innerHeight', origIH);
    if (origVV) Object.defineProperty(window, 'visualViewport', origVV);
    else delete (window as { visualViewport?: unknown }).visualViewport;
    if (origVK) Object.defineProperty(window.navigator, 'virtualKeyboard', origVK);
    else delete (window.navigator as { virtualKeyboard?: unknown }).virtualKeyboard;

    // #54a: aborting options.signal synchronously inside a plugin during bindRealm() must dispose immediately
    const abEl = document.createElement('div');
    document.body.appendChild(abEl);
    const ac = new AbortController();
    const hAbort = attach(abEl, {
      gestures: pan(),
      signal: ac.signal,
      plugins: [
        () => {
          ac.abort();
        },
      ],
    });
    expect(hAbort.isDisposed).toBe(true);

    // #54b: handle.update({ touchActionMode: 'manual' }) survives handle.adopt() even when surfacePolicyPlugin received initial touchActionMode
    const adoptEl = document.createElement('div');
    document.body.appendChild(adoptEl);
    const hAdopt = attach(adoptEl, {
      gestures: pan({ axis: 'x' }),
      plugins: [surfacePolicyPlugin({ touchActionMode: 'pan-y' })],
    });
    expect(adoptEl.style.getPropertyValue('touch-action')).toBe('pan-y');
    hAdopt.update({ touchActionMode: 'manual' });
    expect(adoptEl.style.getPropertyValue('touch-action')).toBe('');
    hAdopt.adopt();
    expect(adoptEl.style.getPropertyValue('touch-action')).toBe('');
    hAdopt.dispose();
    abEl.remove();
    adoptEl.remove();

    // #55a: observeDevicePixelRatio checks disposed/aborted after synchronous onChange(dpr) before subscribing matchMedia
    let mqAdded = 0;
    const dprAc = new AbortController();
    const fakeWin = {
      devicePixelRatio: 2,
      matchMedia: () => ({
        addEventListener: () => {
          mqAdded++;
        },
        removeEventListener: () => {},
      }),
    } as unknown as Pick<Window, 'matchMedia'> & { devicePixelRatio: number };
    observeDevicePixelRatio(
      fakeWin,
      () => {
        dprAc.abort();
      },
      { signal: dprAc.signal },
    );
    expect(mqAdded).toBe(0);

    // #55b: onScrollEnd detects cross-realm VisualViewport structurally (does not falsely treat as window with onscrollend)
    vi.useFakeTimers();
    const crossRealmVV = Object.assign(new EventTarget(), { offsetTop: 0, pageTop: 0, scale: 1 });
    let scrollEnded = 0;
    const stopSe = onScrollEnd(crossRealmVV, () => {
      scrollEnded++;
    }, { fallbackMs: 50 });
    crossRealmVV.dispatchEvent(new Event('scroll'));
    vi.advanceTimersByTime(60);
    expect(scrollEnded).toBe(1);
    stopSe();
    vi.useRealTimers();

    // #56a: createDelegatedInkBridge returns false for detached element (defaultView === null) instead of falling back to global navigator
    const detachedDoc = document.implementation.createHTMLDocument('detached');
    const detachedEl = detachedDoc.createElement('canvas');
    const prevInk = (navigator as Navigator & { ink?: unknown }).ink;
    let globalInkCalled = false;
    Object.defineProperty(navigator, 'ink', {
      value: {
        requestPresenter: async () => {
          globalInkCalled = true;
          return { updateInkTrailStartPoint() {} };
        },
      },
      configurable: true,
    });
    const detBridge = createDelegatedInkBridge(detachedEl);
    expect(await detBridge.attach()).toBe(false);
    expect(globalInkCalled).toBe(false);
    if (prevInk === undefined) delete (navigator as { ink?: unknown }).ink;
    else Object.defineProperty(navigator, 'ink', { value: prevInk, configurable: true });

    // #56b: older in-flight attach() must not overwrite a newer attach() presenter
    let resolveFirst!: (p: { updateInkTrailStartPoint: () => void }) => void;
    let resolveSecond!: (p: { updateInkTrailStartPoint: () => void }) => void;
    let callIdx = 0;
    let used = '';
    const bridge = createDelegatedInkBridge(null, {
      inkApi: {
        requestPresenter: () =>
          new Promise((res) => {
            if (callIdx++ === 0) resolveFirst = res;
            else resolveSecond = res;
          }),
      },
    });
    const p1 = bridge.attach();
    const p2 = bridge.attach();
    resolveSecond({ updateInkTrailStartPoint: () => { used = 'second'; } });
    expect(await p2).toBe(true);
    resolveFirst({ updateInkTrailStartPoint: () => { used = 'first'; } });
    expect(await p1).toBe(false);
    bridge.update(makePointer('pointermove', { isTrusted: true }), '#000', 4);
    expect(used).toBe('second');
    bridge.dispose();
  });
});
