import { expect, test } from '@playwright/test';
import { getGesturesBrowserBundle } from '../harness/cdp-driver.js';

let bundleJs = '';

test.beforeAll(async () => {
  bundleJs = await getGesturesBrowserBundle();
});

test('self-transforming element with elementProjector stays jump-free across 1F pan -> staggered 2F pinch/rotate in real Chromium', { tag: '@cdp' }, async ({
  page,
}) => {
  await page.setContent(`
    <div id="stage" style="position:relative;width:520px;height:420px;margin:20px;background:#f8fafc;">
      <div id="card" style="position:absolute;left:100px;top:100px;width:240px;height:200px;background:#0ea5e9;"></div>
    </div>
  `);
  await page.addScriptTag({ content: bundleJs });

  await page.evaluate(() => {
    const g = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
    const card = document.getElementById('card') as HTMLElement;
    const state = { tx: 0, ty: 0, scale: 1, maxSingleStepX: 0, pinchUpdates: 0, finalScale: 1 };
    (window as unknown as { __ST: typeof state }).__ST = state;

    const apply = () => {
      card.style.transform = `translate3d(${state.tx}px, ${state.ty}px, 0) scale(${state.scale})`;
    };

    g['dom']?.['attachSurface']?.(card, {
      projector: g['domProjectors']?.['elementProjector']?.(card),
      gestures: [
        g['dom']?.['simultaneous']?.(
          g['recognizers']?.['pan']?.({
            axis: 'both',
            slopPx: 4,
            onChange: (p: { deltaX: number; deltaY: number }) => {
              state.tx += p.deltaX;
              state.ty += p.deltaY;
              state.maxSingleStepX = Math.max(state.maxSingleStepX, Math.abs(p.deltaX));
              apply();
            },
          }),
          g['recognizers']?.['pinch']?.({
            scaleSlop: 0.02,
            onChange: (p: { deltaScale: number; scale: number }) => {
              state.scale *= p.deltaScale;
              state.finalScale = p.scale;
              state.pinchUpdates++;
              apply();
            },
          }),
          g['recognizers']?.['rotate']?.({}),
        ),
      ],
    });
  });

  const cdp = await page.context().newCDPSession(page);
  try {
    // Finger 1 lands inside card (left ~120, top ~120) and pans right by +60px -> card translates +60px
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: 180, y: 200 }] });
    for (let i = 1; i <= 4; i++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ id: 1, x: 180 + i * 15, y: 200 }],
      });
    }
    const before2F = await page.evaluate(() => (window as unknown as { __ST: { tx: number } }).__ST.tx);
    expect(before2F).toBeGreaterThanOrEqual(40);

    // Finger 2 lands mid-stroke at x=300 (60px right of Finger 1 at x=240) -> spread symmetrically 60px -> 120px
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [
        { id: 1, x: 240, y: 200 },
        { id: 2, x: 300, y: 200 },
      ],
    });
    for (let i = 1; i <= 3; i++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [
          { id: 1, x: 240 - i * 10, y: 200 },
          { id: 2, x: 300 + i * 10, y: 200 },
        ],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

    const st = await page.evaluate(() => (window as unknown as { __ST: { tx: number; maxSingleStepX: number; pinchUpdates: number; finalScale: number } }).__ST);
    // Zero teleport jump when Finger 2 joined on the translated element, and clean ~2x pinch zoom
    expect(Math.abs(st.tx - before2F)).toBeLessThan(20);
    expect(st.maxSingleStepX).toBeLessThan(35);
    expect(st.pinchUpdates).toBeGreaterThan(0);
    expect(st.finalScale).toBeGreaterThan(1.6);
    expect(st.finalScale).toBeLessThan(2.4);
  } finally {
    await cdp.detach().catch(() => {});
  }
});

test('nested attachSurface parent canvas + child card arbitrate 1F tap/pan, 1F->2F escalation, and boundary yield without stopPropagation', { tag: '@cdp' }, async ({
  page,
}) => {
  await page.setContent(`
    <div id="parent" style="position:relative;width:460px;height:360px;margin:20px;background:#e2e8f0;">
      <div id="child" style="position:absolute;left:80px;top:80px;width:260px;height:180px;background:#38bdf8;"></div>
    </div>
  `);
  await page.addScriptTag({ content: bundleJs });

  await page.evaluate(() => {
    const g = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
    const parent = document.getElementById('parent') as HTMLElement;
    const child = document.getElementById('child') as HTMLElement;
    const log: string[] = [];
    let childX = 0;
    let parentYieldX = 0;
    (window as unknown as { __N: { log: string[]; childX: () => number; parentYieldX: () => number; reset: () => void } }).__N = {
      log,
      childX: () => childX,
      parentYieldX: () => parentYieldX,
      reset: () => {
        log.length = 0;
        childX = 0;
        parentYieldX = 0;
      },
    };

    g['dom']?.['attachSurface']?.(parent, {
      gestures: [
        g['recognizers']?.['tap']?.({ onRecognize: () => log.push('parent:tap') }),
        g['dom']?.['simultaneous']?.(
          g['recognizers']?.['pan']?.({
            axis: 'x',
            slopPx: 6,
            onStart: () => log.push('parent:pan:start'),
            onChange: (p: { modality: string; deltaX: number }) => {
              parentYieldX += p.deltaX;
            },
          }),
          g['recognizers']?.['pinch']?.({
            scaleSlop: 0.02,
            onStart: () => log.push('parent:pinch:start'),
            onEnd: () => log.push('parent:pinch:end'),
          }),
        ),
      ],
    });

    g['dom']?.['attachSurface']?.(child, {
      gestures: [
        g['recognizers']?.['tap']?.({ onRecognize: () => log.push('child:tap') }),
        g['recognizers']?.['pan']?.({
          axis: 'x',
          slopPx: 6,
          canConsume: (dx: number) => {
            const room = Math.max(0, 40 - childX);
            const consumedX = dx > 0 ? Math.min(dx, room) : dx;
            return { consumedX, consumedY: 0 };
          },
          onStart: () => log.push('child:pan:start'),
          onChange: (p: { deltaX: number }) => {
            childX += p.deltaX;
          },
          onEnd: () => log.push('child:pan:end'),
          onCancel: (r: { reason: string }) => log.push(`child:pan:cancel:${r.reason}`),
        }),
      ],
    });
  });

  const cdp = await page.context().newCDPSession(page);
  try {
    // 1. 1F tap on child -> ONLY child:tap fires (parent stays silent)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: 180, y: 180 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    expect(await page.evaluate(() => (window as unknown as { __N: { log: string[] } }).__N.log)).toEqual(['child:tap']);

    // 2. 1F horizontal drag on child hits child's 40px boundary -> yields overflow + seamlessly hands off direct drag to parent
    await page.evaluate(() => (window as unknown as { __N: { reset: () => void } }).__N.reset());
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: 150, y: 180 }] });
    for (let i = 1; i <= 8; i++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ id: 1, x: 150 + i * 12, y: 180 }],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

    const yieldRes = await page.evaluate(() => {
      const n = (window as unknown as { __N: { log: string[]; childX: () => number; parentYieldX: () => number } }).__N;
      return { log: [...n.log], childX: n.childX(), parentYieldX: n.parentYieldX() };
    });
    expect(yieldRes.log).toContain('child:pan:start');
    expect(yieldRes.log).toContain('child:pan:cancel:yielded');
    expect(yieldRes.log).toContain('parent:pan:start');
    expect(yieldRes.log).not.toContain('parent:tap');
    expect(yieldRes.childX).toBeGreaterThan(20);
    expect(yieldRes.childX).toBeLessThanOrEqual(45);
    expect(yieldRes.parentYieldX).toBeGreaterThan(25);

    // 3. 1F->2F escalation across nested surfaces: Finger 1 starts panning child, Finger 2 lands -> parent pinch preempts child
    await page.evaluate(() => (window as unknown as { __N: { reset: () => void } }).__N.reset());
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: 160, y: 180 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ id: 1, x: 180, y: 180 }] });
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [
        { id: 1, x: 180, y: 180 },
        { id: 2, x: 260, y: 180 },
      ],
    });
    for (let i = 1; i <= 3; i++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [
          { id: 1, x: 180 - i * 12, y: 180 },
          { id: 2, x: 260 + i * 12, y: 180 },
        ],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await cdp.detach().catch(() => {});
  }

  const escLog = await page.evaluate(() => (window as unknown as { __N: { log: string[] } }).__N.log);
  expect(escLog).toContain('child:pan:start');
  expect(escLog).toContain('child:pan:cancel:escalated');
  expect(escLog).toContain('parent:pinch:start');
  expect(escLog).toContain('parent:pinch:end');
});

test('interactive <input> text selection and child <button> touch tap vs drag inside an attachSurface card', { tag: '@cdp' }, async ({
  page,
}) => {
  await page.setContent(`
    <div id="card" style="width:360px;height:220px;margin:20px;padding:16px;background:#f1f5f9;">
      <input id="field" type="text" value="hello world text" style="width:220px;height:36px;font-size:16px;" />
      <button id="btn" type="button" style="display:block;margin-top:20px;width:140px;height:44px;">Action</button>
    </div>
  `);
  await page.addScriptTag({ content: bundleJs });

  await page.evaluate(() => {
    const g = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
    const card = document.getElementById('card') as HTMLElement;
    const btn = document.getElementById('btn') as HTMLElement;
    const res = { pans: 0, btnClicks: 0 };
    (window as unknown as { __CTL: typeof res }).__CTL = res;
    btn.addEventListener('click', () => res.btnClicks++);

    g['dom']?.['attachSurface']?.(card, {
      gestures: [
        g['recognizers']?.['pan']?.({
          axis: 'both',
          slopPx: 8,
          onStart: () => res.pans++,
        }),
      ],
    });
  });

  // 1. Mouse drag across <input> selects text inside <input> and must not trigger card pan
  const fieldBox = await page.locator('#field').boundingBox();
  if (!fieldBox) throw new Error('missing field box');
  await page.mouse.move(fieldBox.x + 12, fieldBox.y + fieldBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(fieldBox.x + 130, fieldBox.y + fieldBox.height / 2, { steps: 6 });
  await page.mouse.up();

  const afterInputDrag = await page.evaluate(() => {
    const input = document.getElementById('field') as HTMLInputElement;
    const res = (window as unknown as { __CTL: { pans: number; btnClicks: number } }).__CTL;
    return {
      pans: res.pans,
      selLen: (input.selectionEnd ?? 0) - (input.selectionStart ?? 0),
    };
  });
  expect(afterInputDrag.pans).toBe(0);
  expect(afterInputDrag.selLen).toBeGreaterThan(2);

  // 2. Touch tap on child <button> fires button click (and 0 pans); touch drag starting on child <button> pans card cleanly
  const btnBox = await page.locator('#btn').boundingBox();
  if (!btnBox) throw new Error('missing button box');
  const bx = Math.round(btnBox.x + btnBox.width / 2);
  const by = Math.round(btnBox.y + btnBox.height / 2);

  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: bx, y: by }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(50);

    let ctl = await page.evaluate(() => ({ ...(window as unknown as { __CTL: { pans: number; btnClicks: number } }).__CTL }));
    expect(ctl.btnClicks).toBe(1);
    expect(ctl.pans).toBe(0);

    // Touch drag starting on the button pans card without firing a second button click
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 2, x: bx, y: by }] });
    for (let i = 1; i <= 5; i++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ id: 2, x: bx + i * 16, y: by }],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(50);

    ctl = await page.evaluate(() => ({ ...(window as unknown as { __CTL: { pans: number; btnClicks: number } }).__CTL }));
    expect(ctl.pans).toBe(1);
    expect(ctl.btnClicks).toBe(1);
  } finally {
    await cdp.detach().catch(() => {});
  }
});

test('pinch interrupts quickScale cleanly, standalone quickScale restores touch-action, and 3-way exclusive(triple, double, single) + pan handles double-click->drag & triple-click', { tag: '@cdp' }, async ({
  page,
}) => {
  await page.setContent(`
    <div id="map" style="width:360px;height:200px;margin:16px;background:#dbeafe;"></div>
    <div id="qs" style="width:360px;height:120px;margin:16px;background:#dcfce7;"></div>
    <div id="doc" style="width:360px;height:180px;margin:16px;background:#fef3c7;"></div>
  `);
  await page.addScriptTag({ content: bundleJs });

  await page.evaluate(() => {
    const g = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
    const map = document.getElementById('map') as HTMLElement;
    const qs = document.getElementById('qs') as HTMLElement;
    const doc = document.getElementById('doc') as HTMLElement;
    const out = { mapLog: [] as string[], docLog: [] as string[] };
    (window as unknown as { __OUT: typeof out }).__OUT = out;

    g['dom']?.['attachSurface']?.(map, {
      gestures: [
        g['recognizers']?.['quickScale']?.({ onStart: () => out.mapLog.push('qs:start') }),
        g['recognizers']?.['pinch']?.({
          scaleSlop: 0.02,
          onStart: () => out.mapLog.push('pinch:start'),
          onEnd: () => out.mapLog.push('pinch:end'),
        }),
      ],
    });

    g['dom']?.['attachSurface']?.(qs, {
      gestures: [g['recognizers']?.['quickScale']?.({ maxIntervalMs: 250 })],
    });

    g['dom']?.['attachSurface']?.(doc, {
      gestures: [
        g['dom']?.['exclusive']?.(
          g['recognizers']?.['tap']?.({ id: 'triple', taps: 3, maxIntervalMs: 250, onRecognize: () => out.docLog.push('triple') }),
          g['recognizers']?.['tap']?.({ id: 'double', taps: 2, maxIntervalMs: 250, onRecognize: () => out.docLog.push('double') }),
          g['recognizers']?.['tap']?.({ id: 'single', taps: 1, maxIntervalMs: 250, onRecognize: () => out.docLog.push('single') }),
        ),
        g['recognizers']?.['pan']?.({
          axis: 'both',
          slopPx: 6,
          onStart: () => out.docLog.push('pan:start'),
          onEnd: () => out.docLog.push('pan:end'),
        }),
      ],
    });
  });

  // 1. Tap #1 on map arms quickScale, then 2F pinch interrupts cleanly
  const mapBox = await page.locator('#map').boundingBox();
  if (!mapBox) throw new Error('missing map box');
  const mx = Math.round(mapBox.x + mapBox.width / 2);
  const my = Math.round(mapBox.y + mapBox.height / 2);

  const qsBox = await page.locator('#qs').boundingBox();
  if (!qsBox) throw new Error('missing qs box');
  const qx = Math.round(qsBox.x + qsBox.width / 2);
  const qy = Math.round(qsBox.y + qsBox.height / 2);

  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: mx, y: my }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(80);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [
        { id: 2, x: mx - 35, y: my },
        { id: 3, x: mx + 35, y: my },
      ],
    });
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { id: 2, x: mx - 80, y: my },
        { id: 3, x: mx + 80, y: my },
      ],
    });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

    // 1b. Standalone quickScale toggles touch-action: manipulation -> none (armed) -> manipulation (expired)
    expect(await page.evaluate(() => getComputedStyle(document.getElementById('qs') as HTMLElement).touchAction)).toBe('manipulation');
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 4, x: qx, y: qy }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    expect(await page.evaluate(() => getComputedStyle(document.getElementById('qs') as HTMLElement).touchAction)).toBe('none');
    await expect
      .poll(() => page.evaluate(() => getComputedStyle(document.getElementById('qs') as HTMLElement).touchAction))
      .toBe('manipulation');
  } finally {
    await cdp.detach().catch(() => {});
  }

  const mapLog = await page.evaluate(() => (window as unknown as { __OUT: { mapLog: string[] } }).__OUT.mapLog);
  expect(mapLog).toEqual(['pinch:start', 'pinch:end']);
  // #map also mounts pinch(), which permanently claims pinch-zoom (touch-action: none)
  const mapTouchAction = await page.evaluate(() => getComputedStyle(document.getElementById('map') as HTMLElement).touchAction);
  expect(mapTouchAction).toBe('none');

  // 2. Real mouse double-click -> immediate drag on #doc -> ONLY double + pan (zero single)
  const docBox = await page.locator('#doc').boundingBox();
  if (!docBox) throw new Error('missing doc box');
  const dx = Math.round(docBox.x + 80);
  const dy = Math.round(docBox.y + 80);

  await page.mouse.click(dx, dy);
  await page.waitForTimeout(50);
  await page.mouse.click(dx, dy);
  await page.waitForTimeout(50);
  await page.mouse.move(dx, dy);
  await page.mouse.down();
  await page.mouse.move(dx + 80, dy, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(300);

  let docLog = await page.evaluate(() => [...(window as unknown as { __OUT: { docLog: string[] } }).__OUT.docLog]);
  expect(docLog).toEqual(['double', 'pan:start', 'pan:end']);

  // 3. Real mouse triple-click on #doc -> ONLY triple
  await page.evaluate(() => {
    (window as unknown as { __OUT: { docLog: string[] } }).__OUT.docLog.length = 0;
  });
  await page.mouse.click(dx, dy);
  await page.waitForTimeout(50);
  await page.mouse.click(dx, dy);
  await page.waitForTimeout(50);
  await page.mouse.click(dx, dy);
  await page.waitForTimeout(300);

  docLog = await page.evaluate(() => [...(window as unknown as { __OUT: { docLog: string[] } }).__OUT.docLog]);
  expect(docLog).toEqual(['triple']);
});

test('3D viewport multi-button mouse routing (left/middle/right drag + contextmenu preservation) and Ctrl+Wheel -> Wheel switch', async ({
  page,
}) => {
  await page.setContent(`
    <div id="viewport" style="width:420px;height:300px;margin:20px;background:#1e293b;"></div>
  `);
  await page.addScriptTag({ content: bundleJs });

  await page.evaluate(() => {
    const g = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
    const vp = document.getElementById('viewport') as HTMLElement;
    const state = {
      log: [] as string[],
      ctxPrevented: [] as boolean[],
      idleCtxPrevented: true,
      wheelPans: 0,
      wheelPinches: 0,
    };
    (window as unknown as { __VP: typeof state }).__VP = state;

    g['dom']?.['attachSurface']?.(vp, {
      pluginOptions: {
        surfacePolicy: { suppressRightDragContextMenu: true, suppressMiddleClickAutoscroll: true },
      },
      gestures: [
        g['recognizers']?.['pan']?.({
          id: 'left',
          buttons: [0],
          slopPx: 4,
          onStart: (p: { modality: string }) => {
            if (p.modality === 'wheel') state.wheelPans++;
            else state.log.push('left:start');
          },
          onEnd: (p: { modality: string }) => {
            if (p.modality !== 'wheel') state.log.push('left:end');
          },
        }),
        g['recognizers']?.['pan']?.({
          id: 'mid',
          buttons: [1],
          slopPx: 4,
          acceptWheel: false,
          onStart: () => state.log.push('mid:start'),
          onEnd: () => state.log.push('mid:end'),
        }),
        g['recognizers']?.['pan']?.({
          id: 'right',
          buttons: [2],
          slopPx: 4,
          acceptWheel: false,
          onStart: () => state.log.push('right:start'),
          onEnd: () => state.log.push('right:end'),
        }),
        g['recognizers']?.['pinch']?.({
          scaleSlop: 0.01,
          onChange: () => state.wheelPinches++,
        }),
      ],
    });

    // Register AFTER attachSurface so we observe surfacePolicy's preventDefault() decision
    vp.addEventListener('contextmenu', (ev) => {
      state.ctxPrevented.push(ev.defaultPrevented);
      // Prevent browser native menu in test runner without affecting our recorded defaultPrevented check
      ev.preventDefault();
    });
  });

  const box = await page.locator('#viewport').boundingBox();
  if (!box) throw new Error('missing viewport box');
  const cx = Math.round(box.x + box.width / 2);
  const cy = Math.round(box.y + box.height / 2);

  // Left drag, middle drag, right drag
  for (const btn of ['left', 'middle', 'right'] as const) {
    await page.mouse.move(cx, cy);
    await page.mouse.down({ button: btn });
    await page.mouse.move(cx + 50, cy, { steps: 4 });
    await page.mouse.up({ button: btn });
    await page.waitForTimeout(80);
  }

  // Idle keyboard/non-drag contextmenu (after right-drag timer clears) must not be prevented by policy
  await page.waitForTimeout(30);
  await page.evaluate(() => {
    const vp = document.getElementById('viewport') as HTMLElement;
    const w = window as unknown as { __VP: { ctxPrevented: boolean[]; idleCtxPrevented: boolean } };
    const before = w.__VP.ctxPrevented.length;
    vp.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    w.__VP.idleCtxPrevented = w.__VP.ctxPrevented[before] ?? true;
  });

  // Ctrl+Wheel zoom -> release Ctrl -> normal wheel pan (cross-browser via Playwright wheel)
  await page.mouse.move(cx, cy);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -120);
  await page.keyboard.up('Control');
  await page.mouse.wheel(0, 80);
  await page.waitForTimeout(40);

  const vp = await page.evaluate(
    () =>
      (
        window as unknown as {
          __VP: { log: string[]; ctxPrevented: boolean[]; idleCtxPrevented: boolean; wheelPans: number; wheelPinches: number };
        }
      ).__VP,
  );
  expect(vp.log).toEqual(['left:start', 'left:end', 'mid:start', 'mid:end', 'right:start', 'right:end']);
  // Right-drag contextmenu was prevented by policy; idle non-drag contextmenu was not prevented
  expect(vp.ctxPrevented[0]).toBe(true);
  expect(vp.idleCtxPrevented).toBe(false);
  expect(vp.wheelPinches).toBeGreaterThan(0);
  expect(vp.wheelPans).toBeGreaterThan(0);
});
