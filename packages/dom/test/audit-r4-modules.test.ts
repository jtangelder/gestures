// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { ContactEpoch, DirectContactFrame, SurfaceId } from '@gestures/core';
import { pan, quickScale } from '@gestures/recognizers';
import { attach, computeTouchAction, pointerSensor } from '../src/index.js';
import { DocumentCoordinator } from '../src/coordinator.js';
import { createDelegatedInkBridge } from '../src/ink.js';
import { observeDevicePixelRatio, releaseAnimation, scrubAnimation } from '../src/motion.js';
import { applySurfacePolicy } from '../src/policy.js';
import { contentRectProjector } from '../src/projectors/content-rect.js';
import { planarHomographyProjector } from '../src/projectors/homography.js';
import {
  isPointDirectlyOnTextGlyph,
  isPointInOrNearActiveSelection,
  selectionArbiterPlugin,
} from '../src/selection.js';
import {
  createViewportKeyboardStabilizer,
  dismissKeyboardWithoutJump,
  viewportStabilizerPlugin,
} from '../src/viewport-stabilizer.js';

describe('Round-4 DOM module, projector, coordinator & policy audit regressions (M1–M16)', () => {
  it('M1: planarHomographyProjector accounts for descendant layout offset under CSS perspective ancestor', () => {
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    // Parent: 400x400 with perspective: 500px; perspective-origin: 200px 200px (center).
    // Child: 100x100 placed at offsetLeft=200, offsetTop=100 (shifted right of perspective-origin!), rotated 45deg around Y!
    Object.defineProperty(parent, 'offsetWidth', { value: 400, configurable: true });
    Object.defineProperty(parent, 'offsetHeight', { value: 400, configurable: true });
    Object.defineProperty(child, 'offsetWidth', { value: 100, configurable: true });
    Object.defineProperty(child, 'offsetHeight', { value: 100, configurable: true });
    Object.defineProperty(child, 'offsetLeft', { value: 200, configurable: true });
    Object.defineProperty(child, 'offsetTop', { value: 100, configurable: true });
    Object.defineProperty(child, 'offsetParent', { value: parent, configurable: true });

    // Ground-truth CSS 3D projection:
    // M = T(200,200) * P(-1/500) * T(-200,-200) * T(200,100) * T(50,50) * RotY(45deg) * T(-50,-50)
    const pMat = new DOMMatrix();
    pMat.m34 = -1 / 500;
    const trueMat = new DOMMatrix()
      .translate(200, 200, 0)
      .multiply(pMat)
      .translate(-200, -200, 0)
      .translate(200, 100, 0)
      .translate(50, 50, 0)
      .rotateAxisAngle(0, 1, 0, 45)
      .translate(-50, -50, 0);
    const projectTrue = (u: number, v: number) => {
      const w = trueMat.m14 * u + trueMat.m24 * v + trueMat.m44;
      return {
        x: (trueMat.m11 * u + trueMat.m21 * v + trueMat.m41) / w,
        y: (trueMat.m12 * u + trueMat.m22 * v + trueMat.m42) / w,
      };
    };
    const corners = [projectTrue(0, 0), projectTrue(100, 0), projectTrue(0, 100), projectTrue(100, 100)];
    const minX = Math.min(...corners.map((c) => c.x));
    const maxX = Math.max(...corners.map((c) => c.x));
    const minY = Math.min(...corners.map((c) => c.y));
    const maxY = Math.max(...corners.map((c) => c.y));

    child.getBoundingClientRect = () =>
      ({ left: minX, top: minY, right: maxX, bottom: maxY, width: maxX - minX, height: maxY - minY, x: minX, y: minY, toJSON() {} }) as DOMRect;

    const origGCS = window.getComputedStyle.bind(window);
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el) => {
      if (el === parent) {
        return {
          transform: 'none',
          translate: 'none',
          rotate: 'none',
          scale: 'none',
          transformOrigin: '200px 200px',
          transformStyle: 'preserve-3d',
          perspective: '500px',
          perspectiveOrigin: '200px 200px',
        } as unknown as CSSStyleDeclaration;
      }
      if (el === child) {
        return {
          transform: `matrix3d(${new DOMMatrix().rotateAxisAngle(0, 1, 0, 45).toFloat64Array().join(',')})`,
          translate: 'none',
          rotate: 'none',
          scale: 'none',
          transformOrigin: '50px 50px',
          transformStyle: 'flat',
          perspective: 'none',
          perspectiveOrigin: '50% 50%',
        } as unknown as CSSStyleDeclaration;
      }
      return origGCS(el);
    });
    try {
      const proj = planarHomographyProjector(child);
      // Project true screen position of child's bottom-right corner (100, 100) back to local coords -> MUST recover (100, 100)!
      const screenBR = projectTrue(100, 100);
      const localBR = proj.projectPoint(screenBR.x, screenBR.y);
      expect(localBR).not.toBeNull();
      expect(localBR?.x).toBeCloseTo(100, 1);
      expect(localBR?.y).toBeCloseTo(100, 1);
    } finally {
      spy.mockRestore();
      parent.remove();
    }
  });

  it('M2 & M3: DocumentCoordinator upgrades ownerMinContacts on same-surface 1F->2F escalation and returns real state after re-entrant preemption', () => {
    const coord = new DocumentCoordinator();
    const el1 = document.createElement('div');
    const el2 = document.createElement('div');
    const s1 = 1 as SurfaceId;
    const s2 = 2 as SurfaceId;
    const ep = 10 as ContactEpoch;

    // M2: s1 claims with minContacts=1, then escalates to minContacts=2 -> s2 with minContacts=2 MUST be denied!
    coord.registerSurface(el1, s1, { onDeny: () => {}, onPreempt: () => {} });
    coord.registerSurface(el2, s2, { onDeny: () => {}, onPreempt: () => {} });
    coord.observe(ep, s1);
    coord.observe(ep, s2);
    expect(coord.claim(ep, s1, { minContacts: 1 })).toBe('claimed');
    expect(coord.claim(ep, s1, { minContacts: 2 })).toBe('claimed');
    expect(coord.claim(ep, s2, { minContacts: 2 })).toBe('denied');

    // M3: re-entrant onPreempt calling leaveEpoch(ep, s2) must cause claim() to return non-'claimed' state
    const ep2 = 11 as ContactEpoch;
    const el3 = document.createElement('div');
    const el4 = document.createElement('div');
    const s3 = 3 as SurfaceId;
    const s4 = 4 as SurfaceId;
    coord.registerSurface(el3, s3, {
      onDeny: () => {},
      onPreempt: () => {
        // Re-entrantly remove caller s4 from epoch!
        coord.leaveEpoch(ep2, s4);
      },
    });
    coord.registerSurface(el4, s4, { onDeny: () => {}, onPreempt: () => {} });
    coord.observe(ep2, s3);
    coord.observe(ep2, s4);
    expect(coord.claim(ep2, s3, { minContacts: 1 })).toBe('claimed');
    expect(coord.claim(ep2, s4, { minContacts: 2 })).not.toBe('claimed');
  });

  it('M4: isPointDirectlyOnTextGlyph checks preceding glyph [offset-1, offset) when caret lands on right half of wide glyph or line end', () => {
    const text = document.createTextNode('WW');
    const div = document.createElement('div');
    div.appendChild(text);
    document.body.appendChild(div);

    // Clicking at x=26 (right half of first 'W' spanning [10..30]; second 'W' spans [30..50]):
    // caretPositionFromPoint returns offset = 1 (caret boundary between glyph 0 and glyph 1).
    const docAny = document as unknown as Record<string, unknown>;
    const origCaret = docAny['caretPositionFromPoint'];
    const origCreateRange = document.createRange.bind(document);
    docAny['caretPositionFromPoint'] = () => ({ offsetNode: text, offset: 1 });
    const rangeSpy = vi.spyOn(document, 'createRange').mockImplementation(() => {
      let s = 0;
      let e = 0;
      const r = origCreateRange();
      r.setStart = (_n: Node, off: number) => { s = off; };
      r.setEnd = (_n: Node, off: number) => { e = off; };
      r.getBoundingClientRect = () =>
        (s === 0 && e === 1
          ? { left: 10, right: 30, top: 10, bottom: 30, width: 20, height: 20, x: 10, y: 10, toJSON() {} }
          : s === 1 && e === 2
            ? { left: 30, right: 50, top: 10, bottom: 30, width: 20, height: 20, x: 30, y: 10, toJSON() {} }
            : { left: 50, right: 50, top: 10, bottom: 30, width: 0, height: 20, x: 50, y: 10, toJSON() {} }) as DOMRect;
      return r;
    });
    try {
      // Clicking at x=26 on first 'W' (offset=1) -> MUST return true (via [offset-1, offset))!
      expect(isPointDirectlyOnTextGlyph(document, 26, 20)).toBe(true);
      // Clicking far in whitespace at x=80 -> MUST return false!
      expect(isPointDirectlyOnTextGlyph(document, 80, 20)).toBe(false);
    } finally {
      rangeSpy.mockRestore();
      if (origCaret === undefined) delete docAny['caretPositionFromPoint'];
      else docAny['caretPositionFromPoint'] = origCaret;
      div.remove();
    }
  });

  it('M5: isPointInOrNearActiveSelection checks getComposedRanges before sel.isCollapsed for Shadow DOM selections', () => {
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const text = document.createTextNode('Shadow Text');
    const span = document.createElement('span');
    span.appendChild(text);
    shadow.appendChild(span);
    document.body.appendChild(host);

    const mockSel = {
      // Standard browser behavior: document.getSelection().isCollapsed is TRUE when selection is confined inside a ShadowRoot!
      isCollapsed: true,
      rangeCount: 0,
      getComposedRanges: () => [
        { startContainer: text, startOffset: 0, endContainer: text, endOffset: 6, collapsed: false },
      ],
    };
    const selSpy = vi.spyOn(window, 'getSelection').mockReturnValue(mockSel as unknown as Selection);
    const origCreateRange = document.createRange.bind(document);
    const rangeSpy = vi.spyOn(document, 'createRange').mockImplementation(() => {
      const r = origCreateRange();
      r.getClientRects = () =>
        [{ left: 20, right: 80, top: 20, bottom: 40, width: 60, height: 20, x: 20, y: 20, toJSON() {} }] as unknown as DOMRectList;
      return r;
    });
    try {
      expect(isPointInOrNearActiveSelection(document, 50, 30, { shadowRoots: [shadow] })).toBe(true);
    } finally {
      selSpy.mockRestore();
      rangeSpy.mockRestore();
      host.remove();
    }
  });

  it('M6: attach() bindRealm stops mounting remaining plugins and sensors if a plugin aborts signal or disposes re-entrantly', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const ac = new AbortController();
    let secondPluginRan = false;
    let sensorConnected = false;

    const handle = attach(el, {
      gestures: pan(),
      signal: ac.signal,
      plugins: [
        () => {
          ac.abort();
        },
        () => {
          secondPluginRan = true;
        },
      ],
      sensors: [
        {
          id: 'probe',
          connect() {
            sensorConnected = true;
          },
        },
      ],
    });

    expect(secondPluginRan).toBe(false);
    expect(sensorConnected).toBe(false);
    handle.dispose();
    el.remove();
  });

  it('M7: releaseAnimation does not call anim.play() when scrubbed to boundary in playback direction (prevents WAAPI auto-rewind)', () => {
    let playCount = 0;
    let pauseCount = 0;
    const mockAnim = {
      playbackRate: 1,
      currentTime: 0,
      effect: { getTiming: () => ({ duration: 1000 }) },
      pause() { pauseCount++; },
      play() { playCount++; },
    } as unknown as Animation;

    // Scrub to 1.0 (end) and release forward (+1) -> MUST NOT call play() (which would rewind to 0 in WAAPI!)
    scrubAnimation(mockAnim, 1);
    releaseAnimation(mockAnim, 1);
    expect(playCount).toBe(0);

    // Scrub to 0.0 (start) and release backward (-1) -> MUST NOT call play() (which would rewind to 1000!)
    scrubAnimation(mockAnim, 0);
    releaseAnimation(mockAnim, -1);
    expect(playCount).toBe(0);

    // Scrub to 0.5 and release forward (+1) -> MUST call play()!
    scrubAnimation(mockAnim, 0.5);
    releaseAnimation(mockAnim, 1);
    expect(playCount).toBe(1);
    expect(pauseCount).toBeGreaterThanOrEqual(3);
  });

  it('M8: contentRectProjector under fit:"cover" with clamp=true clamps to visible container intrinsic range and returns 0 delta when collapsed', () => {
    const el = document.createElement('div');
    el.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100, x: 0, y: 0, toJSON() {} }) as DOMRect;
    // 200x100 intrinsic inside 100x100 cover -> scale=1, geom.x=-50, visible intrinsic X is [50, 150]
    const proj = contentRectProjector(el, { fit: 'cover', intrinsicWidth: 200, intrinsicHeight: 100 });
    const leftClamped = proj.projectPoint(-20, 50, true);
    const rightClamped = proj.projectPoint(120, 50, true);
    expect(leftClamped).toEqual({ x: 50, y: 50 });
    expect(rightClamped).toEqual({ x: 150, y: 50 });

    // Collapsed 0x0 element -> projectDelta must return { dx: 0, dy: 0 }
    el.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
    proj.invalidate();
    proj.sync?.();
    expect(proj.projectDelta(0, 0, 50, 50)).toEqual({ dx: 0, dy: 0 });
  });

  it('M9: computeTouchAction does not append pinch-zoom when claimPinchZoom and preservePinchZoom are both true', () => {
    const ta = computeTouchAction({ claimPinchZoom: true, preservePinchZoom: true }, 'pan-y');
    expect(ta).toBe('pan-y');
  });

  it('M10: policy.ts clears stale lastTapEnd on non-tap2 touchstart and refreshes lastTapEnd when quickScale re-arms', () => {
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
    // Distant touchstart at (250, 250) t=80 (NOT a tap2!) moves >12px so tap1Down clears, then lifts -> MUST have cleared stale lastTapEnd!
    el.dispatchEvent(makeTouchEv('touchstart', 250, 250, 80, 1));
    el.dispatchEvent(makeTouchEv('touchmove', 280, 250, 90, 1));
    el.dispatchEvent(makeTouchEv('touchend', 280, 250, 100, 0));
    // Now a fresh touch at (10, 10) t=150 (within 300ms of old Tap 1!) MUST NOT falsely trigger touchLock!
    el.dispatchEvent(makeTouchEv('touchstart', 10, 10, 150, 1));
    const mv = makeTouchEv('touchmove', 10, 40, 160, 1);
    el.dispatchEvent(mv);
    expect(mv.defaultPrevented).toBe(false);

    lease.release();
    el.remove();
  });

  it('M11: policy.ts clears stuck rightButtonDown on pointermove when right mouse button is no longer held', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const lease = applySurfacePolicy(el, { minContacts: 1 }, { suppressRightDragContextMenu: true });

    // Right mouse button pressed, then released outside the window (no pointerup delivered)
    el.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse', button: 2, buttons: 2, bubbles: true }));
    // Mouse moves back into document with buttons: 0 -> MUST clear rightButtonDown
    document.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse', buttons: 0, bubbles: true }));
    // Subsequent keyboard/stationary contextmenu MUST NOT be suppressed!
    const ctxEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    el.dispatchEvent(ctxEv);
    expect(ctxEv.defaultPrevented).toBe(false);

    lease.release();
    el.remove();
  });

  it('M12: selectionArbiterPlugin clears selectionYielded when programmatic selection collapses', () => {
    const el = document.createElement('div');
    const txt = document.createTextNode('Selectable text');
    el.appendChild(txt);
    document.body.appendChild(el);

    const handle = attach(el, {
      gestures: pan({ axis: 'x', slopPx: 5 }),
      sensors: [pointerSensor()],
      plugins: [selectionArbiterPlugin({ allowTouchSwipeOnText: true })],
    });
    const lease = applySurfacePolicy(el, { suppressNativeDrag: 'surface' });

    // Programmatic selection inside target triggers selectionchange -> sets selectionYielded = true
    let collapsed = false;
    const selSpy = vi.spyOn(window, 'getSelection').mockImplementation(
      () =>
        ({
          get isCollapsed() { return collapsed; },
          anchorNode: collapsed ? null : txt,
          focusNode: collapsed ? null : txt,
          rangeCount: collapsed ? 0 : 1,
          getRangeAt: () => ({ intersectsNode: () => !collapsed }),
        }) as unknown as Selection,
    );
    try {
      document.dispatchEvent(new Event('selectionchange'));
      // While yielded, dragstart is NOT prevented (selection yielded!)
      const dragWhileSelected = new Event('dragstart', { bubbles: true, cancelable: true });
      el.dispatchEvent(dragWhileSelected);
      expect(dragWhileSelected.defaultPrevented).toBe(false);

      // Programmatic collapse clears selection -> selectionchange MUST clear selectionYielded immediately!
      collapsed = true;
      document.dispatchEvent(new Event('selectionchange'));
      const dragAfterCollapse = new Event('dragstart', { bubbles: true, cancelable: true });
      el.dispatchEvent(dragAfterCollapse);
      expect(dragAfterCollapse.defaultPrevented).toBe(true);
    } finally {
      selSpy.mockRestore();
      lease.release();
      handle.dispose();
      el.remove();
    }
  });

  it('M13: createViewportKeyboardStabilizer recovers rotated layout height when window.resize arrives after visualViewport.resize', () => {
    const mockVv = Object.assign(new EventTarget(), { width: 390, height: 844, scale: 1, offsetLeft: 0, offsetTop: 0 });
    const mockWin = Object.assign(new EventTarget(), {
      innerWidth: 390,
      innerHeight: 844,
      visualViewport: mockVv,
      navigator: {},
    }) as unknown as Window;

    const stab = createViewportKeyboardStabilizer(mockWin);
    // Rotate to landscape (844x390) with keyboard open (170px -> vv.height = 220):
    // Step 1: vv.resize fires FIRST while win.innerWidth is still 390!
    mockVv.width = 844;
    mockVv.height = 220;
    mockVv.dispatchEvent(new Event('resize'));
    // Step 2: window.resize fires next with rotated layout 844x390
    (mockWin as unknown as { innerWidth: number; innerHeight: number }).innerWidth = 844;
    (mockWin as unknown as { innerWidth: number; innerHeight: number }).innerHeight = 390;
    mockWin.dispatchEvent(new Event('resize'));

    expect(stab.state.isKeyboardOpen).toBe(true);
    expect(stab.state.keyboardHeight).toBe(170);
    stab.dispose();
  });

  it('M14: viewportStabilizerPlugin ignores hover frames so hover never steals suppressVelocity from shifted drag', () => {
    const mockVv = Object.assign(new EventTarget(), { width: 400, height: 800, scale: 1, offsetLeft: 0, offsetTop: 0 });
    const prevVvDesc = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    Object.defineProperty(window, 'visualViewport', { value: mockVv, configurable: true });
    try {
      const el = document.createElement('div');
      document.body.appendChild(el);
      const seen: DirectContactFrame[] = [];
      let sinkRef!: (f: DirectContactFrame) => void;
      const customSensor = {
        id: 'test-direct',
        connect(_t: Element, sink: (f: DirectContactFrame) => void) {
          sinkRef = sink;
        },
      };
      const handle = attach(el, {
        gestures: pan({ axis: 'y' }),
        sensors: [customSensor as never],
        plugins: [viewportStabilizerPlugin()],
        onFrame: (f) => {
          if (f.kind === 'direct') seen.push(f);
        },
      });

      const mk = (phase: DirectContactFrame['phase'], id: number, x: number, y: number, ts: number): DirectContactFrame => ({
        kind: 'direct',
        phase,
        timeStamp: ts,
        active: [{ pointerId: 1, epoch: 1 as ContactEpoch, deviceKind: 'touch', x, y, clientX: x, clientY: y, width: 10, height: 10, pressure: 0.5, hasPressure: true, tiltX: 0, tiltY: 0, twist: 0, button: 0, buttons: 1, isPrimary: true, isTrusted: true, isEraser: false, timeStamp: ts }],
        changed: [{ pointerId: id, epoch: id as ContactEpoch, deviceKind: phase === 'hover' ? 'pen' : 'touch', x, y, clientX: x, clientY: y, width: 10, height: 10, pressure: phase === 'hover' ? 0 : 0.5, hasPressure: true, tiltX: 0, tiltY: 0, twist: 0, button: 0, buttons: phase === 'hover' ? 0 : 1, isPrimary: id === 1, isTrusted: true, isEraser: false, timeStamp: ts }],
        coalesced: [],
        predicted: [],
        isTrusted: true,
        modifiers: 0,
      });

      sinkRef(mk('down', 1, 50, 100, 0));
      // VisualViewport shifts +80px mid-drag (sets shiftDirty = true)
      mockVv.offsetTop = 80;
      mockVv.dispatchEvent(new Event('scroll'));
      // Pen hover arrives BEFORE next touch move -> MUST NOT steal shiftDirty!
      sinkRef(mk('hover', 2, 20, 20, 8));
      // Touch move arrives -> MUST receive suppressVelocity: true and shifted y!
      sinkRef(mk('move', 1, 50, 185, 16));

      const touchMove = seen.find((f) => f.phase === 'move');
      expect(touchMove?.suppressVelocity).toBe(true);
      expect(touchMove?.changed[0]?.y).toBe(105);

      handle.dispose();
      el.remove();
    } finally {
      if (prevVvDesc) Object.defineProperty(window, 'visualViewport', prevVvDesc);
      else delete (window as unknown as Record<string, unknown>)['visualViewport'];
    }
  });

  it('M15: dismissKeyboardWithoutJump descends open Shadow DOM to blur focused inner input', () => {
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const input = document.createElement('input');
    shadow.appendChild(input);
    document.body.appendChild(host);

    let blurred = false;
    input.blur = () => { blurred = true; };
    const docSpy = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(host);
    const shadowSpy = vi.spyOn(shadow, 'activeElement', 'get').mockReturnValue(input);
    try {
      expect(dismissKeyboardWithoutJump(document)).toBe(true);
      expect(blurred).toBe(true);
    } finally {
      docSpy.mockRestore();
      shadowSpy.mockRestore();
      host.remove();
    }
  });

  it('M16 & ink: observeDevicePixelRatio guards non-finite DPR + Safari 15 -webkit-device-pixel-ratio fallback, and ink nulls stale presenter when API unavailable', async () => {
    // M16a: non-finite DPR falls back to 1
    const seen: number[] = [];
    const queries: string[] = [];
    const listeners = new Map<string, () => void>();
    const mockWin = {
      devicePixelRatio: Number.NaN,
      matchMedia: (q: string) => {
        queries.push(q);
        const isWebkit = q.includes('-webkit-device-pixel-ratio');
        return {
          matches: isWebkit,
          addEventListener: (_t: string, fn: () => void) => { listeners.set(q, fn); },
          removeEventListener: () => {},
        } as unknown as MediaQueryList;
      },
    };
    const stop = observeDevicePixelRatio(mockWin, (d) => seen.push(d));
    expect(seen).toEqual([1]);
    // Because standard (resolution: 1dppx) did not match, Safari 15 fallback (-webkit-device-pixel-ratio: 1) MUST be subscribed!
    expect(listeners.has('(-webkit-device-pixel-ratio: 1)')).toBe(true);
    stop();

    // Ink minor: re-attaching after detachment where navigator.ink is unavailable clears stale presenter
    const canvas = document.createElement('canvas');
    let inkAvailable = true;
    const fakePresenter = { updateInkTrailStartPoint: vi.fn() };
    const bridge = createDelegatedInkBridge(canvas, {
      inkApi: undefined,
    });
    // First attach with a mock navigator.ink on ownerDocument.defaultView
    const navAny = window.navigator as unknown as Record<string, unknown>;
    const origInk = navAny['ink'];
    Object.defineProperty(window.navigator, 'ink', {
      configurable: true,
      get: () => (inkAvailable ? { requestPresenter: async () => fakePresenter } : undefined),
    });
    try {
      expect(await bridge.attach()).toBe(true);
      expect(bridge.isActive).toBe(true);
      inkAvailable = false;
      expect(await bridge.attach()).toBe(false);
      expect(bridge.isActive).toBe(false);
    } finally {
      if (origInk === undefined) delete navAny['ink'];
      else Object.defineProperty(window.navigator, 'ink', { value: origInk, configurable: true });
      bridge.dispose();
    }
  });
});
