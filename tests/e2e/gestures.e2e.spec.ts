import { expect, test } from '@playwright/test';
import { build } from 'esbuild';
import { resolve } from 'node:path';

let bundleJs = '';

test.beforeAll(async () => {
  const root = process.cwd();
  const result = await build({
    stdin: {
      contents: `
        import * as core from '@gestures/core';
        import * as recognizers from '@gestures/recognizers';
        import * as dom from '@gestures/dom';
        import * as devtools from '@gestures/devtools';
        window.__G = { core, recognizers, dom, devtools };
      `,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    format: 'iife',
    target: 'es2022',
    write: false,
    alias: {
      '@gestures/core/testing': resolve(root, 'packages/core/src/testing.ts'),
      '@gestures/core/geometry': resolve(root, 'packages/core/src/geometry.ts'),
      '@gestures/core/velocity': resolve(root, 'packages/core/src/velocity.ts'),
      '@gestures/core': resolve(root, 'packages/core/src/index.ts'),
      '@gestures/recognizers': resolve(root, 'packages/recognizers/src/index.ts'),
      '@gestures/dom': resolve(root, 'packages/dom/src/index.ts'),
      '@gestures/devtools': resolve(root, 'packages/devtools/src/index.ts'),
    },
  });
  bundleJs = result.outputFiles[0]?.text ?? '';
});

test('CDP multi-touch pinch recognizes real trusted 2-finger spread with touch-action: none', async ({ page }) => {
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
          onStart: (p: { scale: number; isTrusted: boolean }) => { w.__scales.push(p.scale); w.__trusted.push(p.isTrusted); },
          onMove: (p: { scale: number; isTrusted: boolean }) => { w.__scales.push(p.scale); w.__trusted.push(p.isTrusted); },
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

test('W72: deferred setPointerCapture preserves child <button> click and popover="auto" light-dismiss', async ({ page }) => {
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

test('Shadow DOM + CSS zoom: 2 projects coordinates via native currentCSSZoom (T50)', async ({ page }) => {
  await page.setContent(`<div id="host" style="zoom:2;"></div>`);
  await page.addScriptTag({ content: bundleJs });

  const localPt = await page.evaluate(() => {
    const g = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
    const host = document.getElementById('host') as HTMLElement;
    const sr = host.attachShadow({ mode: 'open' });
    const inner = document.createElement('div');
    inner.style.cssText = 'width:100px;height:100px;';
    sr.appendChild(inner);
    const proj = g['dom']?.['planarHomographyProjector']?.(inner, {
      getMatrix: () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    }) as { projectDelta(a: number, b: number, c: number, d: number): { dx: number; dy: number } };
    return {
      nativeZoom: (inner as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom,
      delta: proj.projectDelta(0, 0, 100, 60),
    };
  });

  expect(localPt.nativeZoom).toBe(2);
  expect(localPt.delta.dx).toBeCloseTo(50, 3);
  expect(localPt.delta.dy).toBeCloseTo(30, 3);
});

test('T42: 1,000-move hot-path benchmark < 0.2ms/move and zero forced style/layout in LoAF', async ({ page }) => {
  await page.setContent(`<div id="surface" style="width:600px;height:400px;"></div>`);
  await page.addScriptTag({ content: bundleJs });

  const metrics = await page.evaluate(async () => {
    const g = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
    const el = document.getElementById('surface') as HTMLElement;

    let maxForcedLayout = 0;
    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as (PerformanceEntry & { scripts?: { forcedStyleAndLayoutDuration?: number }[] })[]) {
          for (const sc of entry.scripts ?? []) {
            if ((sc.forcedStyleAndLayoutDuration ?? 0) > maxForcedLayout) {
              maxForcedLayout = sc.forcedStyleAndLayoutDuration ?? 0;
            }
          }
        }
      });
      obs.observe({ type: 'long-animation-frame', buffered: true });
    } catch {
      // Older engines without LoAF
    }

    let moveCount = 0;
    const handle = g['dom']?.['attach']?.(el, {
      sensors: [g['dom']?.['pointerSensor']?.()],
      gestures: [g['recognizers']?.['pan']?.({ axis: 'both', slopPx: 4, onMove: () => { moveCount++; } })],
    }) as { dispose(): void };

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

    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    handle.dispose();
    return { moveCount, msPerMove: elapsed / 1000, maxForcedLayout };
  });

  expect(metrics.moveCount).toBeGreaterThan(950);
  expect(metrics.msPerMove).toBeLessThan(0.2);
  expect(metrics.maxForcedLayout).toBe(0);
});
