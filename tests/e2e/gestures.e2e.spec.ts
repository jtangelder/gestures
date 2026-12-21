import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { resolve } from 'node:path';
import { sleep } from '../harness/sleep.js';

let bundleJs = '';

test.beforeAll(async () => {
  const root = process.cwd();
  const result = await build({
    stdin: {
      contents: `
        import * as core from '@gestures/core';
        import * as recognizers from '@gestures/recognizers';
        import * as dom from '@gestures/dom';
        import * as projectors from '@gestures/dom/projectors';
        import * as devtools from '@gestures/devtools';
        window.__G = { core, recognizers, dom, projectors, devtools };
      `,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    format: 'iife',
    target: 'es2022',
    write: false,
    alias: {
      '@gestures/core/algebra': resolve(root, 'packages/core/src/algebra.ts'),
      '@gestures/core/testing': resolve(root, 'packages/core/src/testing.ts'),
      '@gestures/core/geometry': resolve(root, 'packages/core/src/geometry.ts'),
      '@gestures/core/velocity': resolve(root, 'packages/core/src/velocity.ts'),
      '@gestures/core': resolve(root, 'packages/core/src/index.ts'),
      '@gestures/recognizers': resolve(root, 'packages/recognizers/src/index.ts'),
      '@gestures/dom/projectors': resolve(root, 'packages/dom/src/projectors.ts'),
      '@gestures/dom/helpers': resolve(root, 'packages/dom/src/helpers.ts'),
      '@gestures/dom': resolve(root, 'packages/dom/src/index.ts'),
      '@gestures/devtools/trace': resolve(root, 'packages/devtools/src/trace.ts'),
      '@gestures/devtools': resolve(root, 'packages/devtools/src/index.ts'),
    },
  });
  bundleJs = result.outputFiles[0]?.text ?? '';
});

test('CDP multi-touch pinch recognizes real trusted 2-finger spread with touch-action: none', { tag: '@cdp' }, async ({ page }) => {
  await page.setContent(`
    <div id="surface" style="width:400px;height:400px;background:#eee;"></div>
  `);
  await page.addScriptTag({ content: bundleJs });

  await page.evaluate(() => {
    const g = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
    const el = document.getElementById('surface') as HTMLElement;
    const w = window as unknown as { __scales: number[]; __trusted: boolean[] };
    w.__scales = [];
    w.__trusted = [];
    g['dom']?.['attach']?.(el, {
      sensors: [g['dom']?.['pointerSensor']?.()],
      gestures: [
        g['recognizers']?.['pinch']?.({
          onChange: (p: { scale: number; isTrusted: boolean }) => { w.__scales.push(p.scale); w.__trusted.push(p.isTrusted); },
        }),
      ],
    });
  });

  const ta = await page.locator('#surface').evaluate((el) => getComputedStyle(el).touchAction);
  expect(ta).toBe('none');

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [
      { id: 1, x: 160, y: 200 },
      { id: 2, x: 240, y: 200 },
    ],
  });
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [
      { id: 1, x: 130, y: 200 },
      { id: 2, x: 270, y: 200 },
    ],
  });
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [
      { id: 1, x: 100, y: 200 },
      { id: 2, x: 300, y: 200 },
    ],
  });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  const { scales, trusted } = await page.evaluate(() => {
    const w = window as unknown as { __scales: number[]; __trusted: boolean[] };
    return { scales: w.__scales, trusted: w.__trusted };
  });
  expect(scales.length).toBeGreaterThan(0);
  expect(scales.at(-1)).toBeCloseTo(2.5, 1);
  expect(trusted.every(Boolean)).toBe(true);
});

test('deferred setPointerCapture preserves child <button> click and popover="auto" light-dismiss', async ({ page }) => {
  await page.setContent(`
    <div id="surface" style="width:400px;height:300px;">
      <button id="btn" type="button" style="width:100px;height:40px;">Click me</button>
      <div id="pop" popover="auto" style="width:100px;height:50px;">Popover</div>
    </div>
  `);
  await page.addScriptTag({ content: bundleJs });

  await page.evaluate(() => {
    const g = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
    const el = document.getElementById('surface') as HTMLElement;
    const pop = document.getElementById('pop') as HTMLElement & { showPopover(): void };
    pop.showPopover();
    const w = window as unknown as { __btnClicks: number };
    w.__btnClicks = 0;
    document.getElementById('btn')?.addEventListener('click', () => { w.__btnClicks++; });
    g['dom']?.['attach']?.(el, {
      sensors: [g['dom']?.['pointerSensor']?.()],
      gestures: [
        g['recognizers']?.['pan']?.({ axis: 'x' }),
        g['recognizers']?.['tap']?.({}),
      ],
    });
  });

  // Click child button: deferred capture must NOT swallow child button click AND light-dismisses popover!
  await page.locator('#btn').click();
  const res = await page.evaluate(() => ({
    clicks: (window as unknown as { __btnClicks: number }).__btnClicks,
    popOpen: document.getElementById('pop')?.matches(':popover-open') ?? false,
  }));
  expect(res.clicks).toBe(1);
  expect(res.popOpen).toBe(false);
});

test('Shadow DOM + CSS zoom: 2 projects coordinates via native currentCSSZoom and real planarHomographyProjector(el) inverts CSS 3D transform', async ({ page }) => {
  await page.setContent(`
    <div id="host" style="zoom:2;"></div>
    <div id="stage3d" style="width:200px;height:200px;margin:80px;transform:perspective(600px) rotateY(25deg) scale(1.2);transform-origin:center;background:#ddd;"></div>
  `);
  await page.addScriptTag({ content: bundleJs });

  const localPt = await page.evaluate(() => {
    const g = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
    const host = document.getElementById('host') as HTMLElement;
    const sr = host.attachShadow({ mode: 'open' });
    const inner = document.createElement('div');
    inner.style.cssText = 'width:100px;height:100px;';
    sr.appendChild(inner);
    const zoomProj = g['projectors']?.['planarHomographyProjector']?.(inner, {
      getMatrix: () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    }) as { projectDelta(a: number, b: number, c: number, d: number): { dx: number; dy: number } };

    // Real planarHomographyProjector(el) WITHOUT mocked getMatrix on a CSS 3D perspective + rotateY + scale element
    const stage3d = document.getElementById('stage3d') as HTMLElement;
    const rect3d = stage3d.getBoundingClientRect();
    const realProj = g['projectors']?.['planarHomographyProjector']?.(stage3d) as {
      projectPoint(x: number, y: number): { x: number; y: number } | null;
    };
    const center = realProj.projectPoint(rect3d.left + rect3d.width / 2, rect3d.top + rect3d.height / 2);
    const rightPt = realProj.projectPoint(rect3d.left + rect3d.width * 0.75, rect3d.top + rect3d.height / 2);

    return {
      nativeZoom: (inner as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom,
      delta: zoomProj.projectDelta(0, 0, 100, 60),
      center,
      rightPt,
    };
  });

  if (localPt.nativeZoom !== undefined) {
    expect(localPt.nativeZoom).toBe(2);
  }
  expect(localPt.delta.dx).toBeCloseTo(50, 3);
  expect(localPt.delta.dy).toBeCloseTo(30, 3);
  expect(localPt.center).not.toBeNull();
  expect(localPt.rightPt).not.toBeNull();
  expect((localPt.center?.x ?? -1)).toBeGreaterThan(70);
  expect((localPt.center?.x ?? 999)).toBeLessThan(130);
  expect((localPt.rightPt?.x ?? 0)).toBeGreaterThan(localPt.center?.x ?? 999);
});

test('popover drag-out light-dismiss & cross-iframe pointer capture continuity', async ({ page }) => {
  await page.setContent(`
    <div id="surface" style="width:420px;height:260px;background:#f4f4f5;position:relative;">
      <div id="pop" popover="auto" style="width:120px;height:60px;">Open popover</div>
      <iframe id="childFrame" sandbox="allow-same-origin" srcdoc="<body style='margin:0;background:#e2e8f0;height:100%'>iframe</body>" style="position:absolute;left:180px;top:60px;width:180px;height:120px;border:1px solid #94a3b8;"></iframe>
    </div>
  `);
  await page.addScriptTag({ content: bundleJs });

  await page.evaluate(() => {
    const g = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
    const el = document.getElementById('surface') as HTMLElement;
    const w = window as unknown as { __panMaxX: number; __panEnded: boolean; __cancelReasons: string[] };
    w.__panMaxX = 0;
    w.__panEnded = false;
    w.__cancelReasons = [];
    g['dom']?.['attach']?.(el, {
      sensors: [g['dom']?.['pointerSensor']?.()],
      plugins: g['dom']?.['standardPlugins']?.(),
      gestures: [
        g['recognizers']?.['pan']?.({
          axis: 'both',
          slopPx: 5,
          onChange: (p: { totalX: number }) => {
            w.__panMaxX = Math.max(w.__panMaxX, p.totalX);
          },
          onEnd: () => {
            w.__panEnded = true;
          },
          onCancel: (c: { reason: string }) => {
            w.__cancelReasons.push(c.reason);
          },
        }),
      ],
    });
  });

  // 1. Popover open -> drag starting on surface dismisses popover cleanly and completes drag
  await page.evaluate(() => {
    (document.getElementById('pop') as HTMLElement & { showPopover(): void }).showPopover();
  });
  await expect(page.locator('#pop')).toBeVisible();
  const box = await page.locator('#surface').boundingBox();
  expect(box).not.toBeNull();
  const sx = (box?.x ?? 0) + 40;
  const sy = (box?.y ?? 0) + 120;

  // 2. Drag from surface across the sandboxed iframe boundary: deferred setPointerCapture keeps drag tracking!
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(sx + 260, sy, { steps: 10 });
  await page.mouse.up();

  const res = await page.evaluate(() => {
    const w = window as unknown as { __panMaxX: number; __panEnded: boolean };
    return {
      panMaxX: w.__panMaxX,
      panEnded: w.__panEnded,
      popOpen: document.getElementById('pop')?.matches(':popover-open') ?? false,
    };
  });
  expect(res.popOpen).toBe(false);
  expect(res.panEnded).toBe(true);
  expect(res.panMaxX).toBeGreaterThan(200);
});

test('1,000-move hot-path benchmark < 0.2ms/move with standardPlugins() and zero forced style/layout in LoAF across dirty-DOM moves, mid-drag scroll, and pointerup', async ({ page }) => {
  await page.setContent(`<div id="surface" style="width:600px;height:400px;will-change:transform;"></div>`);
  await page.addScriptTag({ content: bundleJs });

  const metrics = await page.evaluate(async () => {
    const g = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
    const el = document.getElementById('surface') as HTMLElement;

    const loafSupported =
      typeof PerformanceObserver === 'function' &&
      (PerformanceObserver.supportedEntryTypes ?? []).includes('long-animation-frame');
    let loafEntries = 0;
    let maxForcedLayout = 0;
    let gestureWindowEnd = Infinity;
    type LoafEntry = PerformanceEntry & {
      forcedStyleAndLayoutDuration?: number;
      scripts?: { forcedStyleAndLayoutDuration?: number }[];
    };
    const recordLoaf = (entries: readonly PerformanceEntry[]) => {
      for (const raw of entries) {
        const entry = raw as LoafEntry;
        // Only measure animation frames overlapping the active gesture (exclude post-gesture deferred idle rAFs)
        if (entry.startTime > gestureWindowEnd) continue;
        loafEntries++;
        if ((entry.forcedStyleAndLayoutDuration ?? 0) > maxForcedLayout) {
          maxForcedLayout = entry.forcedStyleAndLayoutDuration ?? 0;
        }
        for (const sc of entry.scripts ?? []) {
          if ((sc.forcedStyleAndLayoutDuration ?? 0) > maxForcedLayout) {
            maxForcedLayout = sc.forcedStyleAndLayoutDuration ?? 0;
          }
        }
      }
    };
    let obs: PerformanceObserver | null = null;

    // Arm style/layout-forcing getter spies (getBoundingClientRect, getComputedStyle, offsetWidth, offsetHeight, isContentEditable)
    let layoutReadCalls = 0;
    const origRect = Element.prototype.getBoundingClientRect;
    const origStyle = window.getComputedStyle;
    const origOffsetW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
    const origOffsetH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    const origEditable = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'isContentEditable');
    const armLayoutSpies = () => {
      Element.prototype.getBoundingClientRect = function (...args) {
        layoutReadCalls++;
        return origRect.apply(this, args);
      };
      window.getComputedStyle = function (...args: Parameters<typeof origStyle>) {
        layoutReadCalls++;
        return origStyle.apply(this, args);
      };
      const getW = origOffsetW?.get;
      if (getW) {
        Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
          configurable: true,
          get() {
            layoutReadCalls++;
            return getW.call(this);
          },
        });
      }
      const getH = origOffsetH?.get;
      if (getH) {
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
          configurable: true,
          get() {
            layoutReadCalls++;
            return getH.call(this);
          },
        });
      }
      const getEditable = origEditable?.get;
      if (getEditable) {
        Object.defineProperty(HTMLElement.prototype, 'isContentEditable', {
          configurable: true,
          get() {
            layoutReadCalls++;
            return getEditable.call(this);
          },
        });
      }
    };
    const restoreLayoutSpies = () => {
      Element.prototype.getBoundingClientRect = origRect;
      window.getComputedStyle = origStyle;
      if (origOffsetW) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', origOffsetW);
      if (origOffsetH) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetH);
      if (origEditable) Object.defineProperty(HTMLElement.prototype, 'isContentEditable', origEditable);
    };

    // 1. Pure 1,000-move hot-path throughput benchmark (< 0.2 ms/move) with spies armed from pointerdown through pointerup
    let moveCount = 0;
    const benchHandle = g['dom']?.['attach']?.(el, {
      sensors: [g['dom']?.['pointerSensor']?.()],
      plugins: g['dom']?.['standardPlugins']?.(),
      gestures: [g['recognizers']?.['pan']?.({ axis: 'both', slopPx: 4, onChange: () => { moveCount++; } })],
    }) as { dispose(): void };

    armLayoutSpies();
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 0, clientY: 0, buttons: 1 }));
    const t0 = performance.now();
    for (let i = 1; i <= 1000; i++) {
      document.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
          clientX: i * 0.5,
          clientY: i * 0.25,
          buttons: 1,
        }),
      );
    }
    const elapsed = performance.now() - t0;
    document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 500, clientY: 250, buttons: 0 }));
    restoreLayoutSpies();
    benchHandle.dispose();

    // 2. Dirty-DOM + mid-drag scroll + pointerup inside a >=60ms animation frame so LoAF deterministically records the gesture frame
    let dirtyMoves = 0;
    const loafHandle = g['dom']?.['attach']?.(el, {
      sensors: [g['dom']?.['pointerSensor']?.()],
      plugins: g['dom']?.['standardPlugins']?.(),
      gestures: [
        g['recognizers']?.['pan']?.({
          axis: 'both',
          slopPx: 4,
          onChange: (payload: unknown) => {
            const p = payload as { totalX: number; totalY: number };
            dirtyMoves++;
            // Mutate inline style so any accidental layout getter triggers a real forced style & layout recalc in LoAF
            el.style.transform = `translate3d(${p.totalX}px, ${p.totalY}px, 0)`;
          },
        }),
      ],
    }) as { dispose(): void };

    // Let mount-time inline style writes paint once before arming LoAF so buffered page-load/mount frames don't pollute gesture LoAF
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    if (loafSupported) {
      obs = new PerformanceObserver((list) => recordLoaf(list.getEntries()));
      obs.observe({ type: 'long-animation-frame' });
    }

    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        armLayoutSpies();
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 2, pointerType: 'touch', isPrimary: true, clientX: 0, clientY: 0, buttons: 1 }));
        const frameStart = performance.now();
        for (let step = 1; step <= 20; step++) {
          if (step === 10) {
            // Exercise viewportMetricsPlugin's mid-gesture scroll dirty flag prior to pointerup
            document.dispatchEvent(new Event('scroll'));
          }
          document.dispatchEvent(
            new PointerEvent('pointermove', {
              bubbles: true,
              pointerId: 2,
              pointerType: 'touch',
              isPrimary: true,
              clientX: step * 10,
              clientY: step * 5,
              buttons: 1,
            }),
          );
        }
        // Hold the animation frame > 50ms LoAF threshold while styles are dirty, then dispatch pointerup with spies STILL armed
        while (performance.now() - frameStart < 62) {
          // intentional CPU spin to emit a genuine PerformanceLongAnimationFrameTiming entry
        }
        document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 2, pointerType: 'touch', isPrimary: true, clientX: 200, clientY: 100, buttons: 0 }));
        gestureWindowEnd = performance.now();
        restoreLayoutSpies();
        resolve();
      });
    });

    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 30))));
    if (obs) {
      recordLoaf(obs.takeRecords());
      obs.disconnect();
    }
    loafHandle.dispose();
    return { moveCount, dirtyMoves, msPerMove: elapsed / 1000, loafSupported, loafEntries, maxForcedLayout, layoutReadCalls };
  });

  expect(metrics.moveCount).toBeGreaterThan(950);
  expect(metrics.dirtyMoves).toBeGreaterThan(15);
  expect(metrics.msPerMove).toBeLessThan(0.2);
  expect(metrics.layoutReadCalls).toBe(0);
  if (metrics.loafSupported) {
    expect(metrics.loafEntries).toBeGreaterThan(0);
  }
  expect(metrics.maxForcedLayout).toBe(0);
});

test('touchActionMode: pan-y preserves native 1F vertical page scroll while recognizing 2F pinch, Hold->Pan, and QuickScale', { tag: '@cdp' }, async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 600 });
  await page.setContent(`
    <style>
      body { margin: 0; height: 2400px; }
      #surface { width: 360px; height: 320px; margin: 40px auto; background: #eee; }
    </style>
    <div id="surface"></div>
  `);
  await page.addScriptTag({ content: bundleJs });

  await page.evaluate(() => {
    const g = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
    const el = document.getElementById('surface') as HTMLElement;
    const w = window as unknown as { __log: { pinch: number[]; panY: number[]; qs: number[] } };
    w.__log = { pinch: [], panY: [], qs: [] };
    const core = g['core'];
    const rec = g['recognizers'];
    g['dom']?.['attachSurface']?.(el, {
      touchActionMode: 'pan-y',
      gestures: core?.['race']?.(
        rec?.['quickScale']?.({ onChange: (p: { scale: number }) => w.__log.qs.push(p.scale) }),
        core?.['sequence']?.(
          rec?.['hold']?.({ delayMs: 220 }),
          rec?.['pan']?.({ axis: 'both', onChange: (p: { totalY: number }) => w.__log.panY.push(p.totalY) }),
        ),
        core?.['simultaneous']?.(
          rec?.['pinch']?.({ onChange: (p: { scale: number }) => w.__log.pinch.push(p.scale) }),
          rec?.['rotate']?.({}),
        ),
      ),
    });
  });

  // 1. Computed touch-action MUST be pan-y (never none!)
  const ta = await page.locator('#surface').evaluate((el) => getComputedStyle(el).touchAction);
  expect(ta).toBe('pan-y');

  const cdp = await page.context().newCDPSession(page);

  // 2. Staggered 2F pinch + vertical drift MUST recognize pinch WITHOUT scrolling the page!
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: 160, y: 200 }] });
  await sleep(18);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [
      { id: 1, x: 160, y: 200 },
      { id: 2, x: 230, y: 200 },
    ],
  });
  for (let i = 1; i <= 5; i++) {
    await sleep(16);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { id: 1, x: 160 - i * 10, y: 200 - i * 14 },
        { id: 2, x: 230 + i * 10, y: 200 - i * 14 },
      ],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(80);
  const resPinch = await page.evaluate(() => ({
    y: window.scrollY,
    pinch: (window as unknown as { __log: { pinch: number[] } }).__log.pinch,
  }));
  expect(resPinch.y).toBe(0);
  expect(resPinch.pinch.at(-1)).toBeGreaterThan(1.8);

  // 3. 1F Hold (260ms) -> vertical drag MUST recognize pan WITHOUT scrolling the page!
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: 195, y: 240 }] });
  await sleep(260);
  for (let i = 1; i <= 5; i++) {
    await sleep(16);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ id: 1, x: 195, y: 240 - i * 18 }],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(80);
  const resHold = await page.evaluate(() => ({
    y: window.scrollY,
    panY: (window as unknown as { __log: { panY: number[] } }).__log.panY,
  }));
  expect(resHold.y).toBe(0);
  expect(Math.abs(resHold.panY.at(-1) ?? 0)).toBeGreaterThan(50);

  // 4. 1F QuickScale (tap + tap-down + angled vertical drag) MUST zoom WITHOUT scrolling the page!
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: 195, y: 200 }] });
  await sleep(40);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(90);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: 195, y: 200 }] });
  for (let i = 1; i <= 6; i++) {
    await sleep(16);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ id: 1, x: 195 + i * 1.5, y: 200 + i * 14 }],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(80);
  const resQs = await page.evaluate(() => ({
    y: window.scrollY,
    qs: (window as unknown as { __log: { qs: number[] } }).__log.qs,
  }));
  expect(resQs.y).toBe(0);
  expect(resQs.qs.at(-1)).toBeGreaterThan(1.3);

  // 5. Normal 1F vertical swipe MUST scroll the page natively!
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: 195, y: 240 }] });
  for (let i = 1; i <= 6; i++) {
    await sleep(16);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ id: 1, x: 195, y: 240 - i * 24 }],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(140);
  const scrollAfter1F = await page.evaluate(() => window.scrollY);
  expect(scrollAfter1F).toBeGreaterThan(80);
  await cdp.detach();
});

test('quickScale under default auto touchActionMode keeps scroll unlocked until Tap #1 lifts, locks to none for Tap #2, and restores after zoom or timeout', { tag: '@cdp' }, async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 600 });
  await page.setContent(`
    <style>
      body { margin: 0; height: 2400px; }
      #surface { width: 360px; height: 320px; margin: 40px auto; background: #eee; }
    </style>
    <div id="surface"></div>
  `);
  await page.addScriptTag({ content: bundleJs });

  await page.evaluate(() => {
    const g = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
    const el = document.getElementById('surface') as HTMLElement;
    const w = window as unknown as { __scales: number[] };
    w.__scales = [];
    g['dom']?.['attachSurface']?.(el, {
      gestures: g['recognizers']?.['quickScale']?.({
        onChange: (p: { scale: number }) => w.__scales.push(p.scale),
      }),
    });
  });

  const getTA = () => page.locator('#surface').evaluate((el) => getComputedStyle(el).touchAction);
  const cdp = await page.context().newCDPSession(page);

  // 1. Idle touch-action MUST be manipulation (NOT none!) so 1F scroll is completely unlocked
  expect(await getTA()).toBe('manipulation');

  // 2. Tap #1 lifts -> touch-action narrows to none immediately for the Tap #2 window, then restores after 300ms timeout
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: 195, y: 200 }] });
  await sleep(35);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  expect(await getTA()).toBe('none');
  await sleep(340);
  expect(await getTA()).toBe('manipulation');

  // 3. Tap #1 -> 70ms ITI -> Tap #2 + vertical drag zooms cleanly with 0 page scroll and restores manipulation on lift
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: 195, y: 200 }] });
  await sleep(35);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  expect(await getTA()).toBe('none');
  await sleep(70);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: 195, y: 200 }] });
  for (let i = 1; i <= 6; i++) {
    await sleep(16);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ id: 1, x: 195 + i * 1.2, y: 200 + i * 15 }],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(60);
  expect(await getTA()).toBe('manipulation');
  const resQs = await page.evaluate(() => ({
    y: window.scrollY,
    scales: (window as unknown as { __scales: number[] }).__scales,
  }));
  expect(resQs.y).toBe(0);
  expect(resQs.scales.at(-1)).toBeGreaterThan(1.3);

  // 4. Normal 1F vertical swipe scrolls the page natively under manipulation!
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: 195, y: 240 }] });
  for (let i = 1; i <= 6; i++) {
    await sleep(16);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ id: 1, x: 195, y: 240 - i * 24 }],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(140);
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(80);
  await cdp.detach();
});

test('sequence(hold, pan) under default auto touchActionMode leaves vertical scroll unlocked until hold activates, then pans cleanly without scrolling', { tag: '@cdp' }, async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 600 });
  for (const mode of ['attachSurface', 'attach'] as const) {
    await page.goto('about:blank');
    await page.setContent(`
      <style>
        body { margin: 0; height: 2400px; }
        #surface { width: 360px; height: 320px; margin: 40px auto; background: #eee; }
      </style>
      <div id="surface"></div>
    `);
    await page.addScriptTag({ content: bundleJs });

    await page.evaluate((attachName) => {
      const g = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
      const el = document.getElementById('surface') as HTMLElement;
      const w = window as unknown as { __holds: number; __panY: number };
      w.__holds = 0;
      w.__panY = 0;
      g['dom']?.[attachName]?.(el, {
        gestures: g['core']?.['sequence']?.(
          g['recognizers']?.['hold']?.({ delayMs: 220, onStart: () => { w.__holds++; } }),
          g['recognizers']?.['pan']?.({ axis: 'both', onChange: (p: { totalY: number }) => { w.__panY = p.totalY; } }),
        ),
      });
    }, mode);

    const getTA = () => page.locator('#surface').evaluate((el) => getComputedStyle(el).touchAction);
    const cdp = await page.context().newCDPSession(page);
  
    // 1. Idle touch-action MUST be auto (NOT none!) because pan is locked behind hold
    expect(await getTA()).toBe('auto');

    // 2. Hold 280ms -> drag vertically without lifting -> pans cleanly with 0 page scroll, then restores auto on lift
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: 195, y: 240 }] });
    await sleep(280);
    expect(await getTA()).toBe('none');
    for (let i = 1; i <= 6; i++) {
      await sleep(16);
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ id: 1, x: 195, y: 240 - i * 18 }],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(60);
    expect(await getTA()).toBe('auto');
    const afterHoldPan = await page.evaluate(() => ({
      y: window.scrollY,
      holds: (window as unknown as { __holds: number }).__holds,
      panY: (window as unknown as { __panY: number }).__panY,
    }));
    expect(afterHoldPan.holds).toBe(1);
    expect(Math.abs(afterHoldPan.panY)).toBeGreaterThan(50);
    expect(afterHoldPan.y).toBe(0);

    // 3. Normal 1F vertical swipe without holding -> scrolls the page natively!
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: 195, y: 240 }] });
    for (let i = 1; i <= 6; i++) {
      await sleep(16);
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ id: 1, x: 195, y: 240 - i * 24 }],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(140);
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(80);
    await cdp.detach();
  }
});

test('mobile touch hold followed by native scrolling cancels hold cleanly in both highlight and held stages', { tag: '@cdp' }, async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);

  try {
    // 1. sequence(hold, pan): hold into highlight stage (140ms < 300ms) -> scroll vertically -> page scrolls & hold cancels cleanly
    await page.setContent(`
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <style>
        body { margin: 0; height: 2400px; }
        #surface { width: 360px; height: 320px; margin: 40px auto; background: #eee; }
      </style>
      <div id="surface"></div>
    `);
    await page.addScriptTag({ content: bundleJs });
    await page.evaluate(() => {
      const g = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
      const el = document.getElementById('surface') as HTMLElement;
      const w = window as unknown as { __events: string[]; __handle: { session: { isActive: boolean } } };
      w.__events = [];
      w.__handle = g['dom']?.['attachSurface']?.(el, {
        gestures: g['core']?.['sequence']?.(
          g['recognizers']?.['hold']?.({
            highlightDelayMs: 80,
            delayMs: 300,
            onHighlight: () => w.__events.push('highlight'),
            onStart: () => w.__events.push('start'),
            onEnd: () => w.__events.push('end'),
            onCancel: (c: { reason: string }) => w.__events.push(`cancel:${c.reason}`),
          }),
          g['recognizers']?.['pan']?.({ axis: 'both' }),
        ),
      }) as { session: { isActive: boolean } };
    });

    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: 195, y: 240 }] });
    await sleep(140);
    for (let i = 1; i <= 8; i++) {
      await sleep(16);
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ id: 1, x: 195, y: 240 - i * 22 }],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(220);

    const seqHighlightScroll = await page.evaluate(() => ({
      scrollY: window.scrollY,
      isActive: (window as unknown as { __handle: { session: { isActive: boolean } } }).__handle.session.isActive,
      events: (window as unknown as { __events: string[] }).__events,
      ta: getComputedStyle(document.getElementById('surface') as HTMLElement).touchAction,
    }));
    expect(seqHighlightScroll.scrollY).toBeGreaterThan(80);
    expect(seqHighlightScroll.isActive).toBe(false);
    expect(seqHighlightScroll.ta).toBe('auto');
    expect(seqHighlightScroll.events).toEqual(['highlight', 'cancel:platform-cancel']);

    // 2. Standalone hold(): hold past delayMs (300ms -> held) -> scroll vertically -> page scrolls & hold cancels cleanly
    await page.goto('about:blank');
    await page.setContent(`
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <style>
        body { margin: 0; height: 2400px; }
        #surface { width: 360px; height: 320px; margin: 40px auto; background: #eee; }
      </style>
      <div id="surface"></div>
    `);
    await page.addScriptTag({ content: bundleJs });
    await page.evaluate(() => {
      const g = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
      const el = document.getElementById('surface') as HTMLElement;
      const w = window as unknown as { __events: string[]; __handle: { session: { isActive: boolean } } };
      w.__events = [];
      w.__handle = g['dom']?.['attachSurface']?.(el, {
        gestures: g['recognizers']?.['hold']?.({
          highlightDelayMs: 80,
          delayMs: 240,
          onHighlight: () => w.__events.push('highlight'),
          onStart: () => w.__events.push('start'),
          onEnd: () => w.__events.push('end'),
          onCancel: (c: { reason: string }) => w.__events.push(`cancel:${c.reason}`),
        }),
      }) as { session: { isActive: boolean } };
    });

    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: 195, y: 240 }] });
    await sleep(300);
    for (let i = 1; i <= 8; i++) {
      await sleep(16);
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ id: 1, x: 195, y: 240 - i * 22 }],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await sleep(140);

    const standaloneHeldScroll = await page.evaluate(() => ({
      scrollY: window.scrollY,
      isActive: (window as unknown as { __handle: { session: { isActive: boolean } } }).__handle.session.isActive,
      events: (window as unknown as { __events: string[] }).__events,
    }));
    expect(standaloneHeldScroll.scrollY).toBeGreaterThan(80);
    expect(standaloneHeldScroll.isActive).toBe(false);
    expect(standaloneHeldScroll.events).toEqual(['highlight', 'start', 'cancel:platform-cancel']);
  } finally {
    await cdp.detach();
    await context.close();
  }
});
