import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sleep } from '../harness/sleep.js';

const siteDir = resolve(process.cwd(), 'site/dist');
const siteIndex = resolve(siteDir, 'index.html');
const sitePlayground = resolve(siteDir, 'playground.html');
const siteApi = resolve(siteDir, 'api/index.html');

test.beforeAll(() => {
  execFileSync(process.execPath, [resolve(process.cwd(), 'scripts/build-site.mjs')], { stdio: 'inherit' });
});

test('landing page loads cleanly, runs 3-mode showcase (Canvas, Hold -> Drag, Fling), switches code tabs, guarantees zero layout shift on Pixel 10, and links to playground', async ({
  page,
  browserName,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });

  expect(existsSync(siteIndex)).toBe(true);
  expect(existsSync(sitePlayground)).toBe(true);
  expect(existsSync(siteApi)).toBe(true);
  expect(existsSync(resolve(siteDir, '.nojekyll'))).toBe(true);

  await page.setViewportSize({ width: 1280, height: 840 });
  await page.goto(pathToFileURL(siteIndex).href);

  await expect(page.locator('h1')).toContainText('Gestures for every input.');

  // Verify zero horizontal page overflow on desktop
  const desktopOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(desktopOverflow).toBeLessThanOrEqual(1);

  // Interactive Canvas mode: slow pan with brief pause ends as Pan (below swipe velocity bar)
  const stage = page.locator('#heroStage');
  const box = await stage.boundingBox();
  expect(box).not.toBeNull();
  const cx = (box?.x ?? 0) + (box?.width ?? 200) / 2;
  const cy = (box?.y ?? 0) + (box?.height ?? 200) / 2;

  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 60, cy + 20, { steps: 6 });
  await expect(page.locator('#heroGestureLabel')).toContainText(/Pan/i);
  await page.waitForTimeout(110);
  await page.mouse.up();
  await expect(page.locator('#heroGestureLabel')).toContainText(/Pan ended/i);

  if (browserName === 'chromium') {
    // Interactive Canvas mode: pan around then fast flick triggers Swipe right on release
    const cdp = await page.context().newCDPSession(page);
    try {
      let tSec = Date.now() / 1000;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        timestamp: tSec,
        touchPoints: [{ id: 1, x: cx, y: cy }],
      });
      tSec += 0.016;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        timestamp: tSec,
        touchPoints: [{ id: 1, x: cx - 50, y: cy }],
      });
      await expect(page.locator('#heroGestureLabel')).toContainText(/Pan/i);
      for (let i = 1; i <= 4; i++) {
        tSec += 0.014;
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          timestamp: tSec,
          touchPoints: [{ id: 1, x: cx - 50 + i * 32, y: cy }],
        });
      }
      tSec += 0.008;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', timestamp: tSec, touchPoints: [] });
      await expect(page.locator('#heroGestureLabel')).toContainText(/Swipe right/i);
      await expect(page.locator('#heroCardTitle')).toHaveText('Swipe right');

      // Interactive Canvas mode: Quick Scale (tap, then tap-down + angled vertical drag) scales card
      tSec = Date.now() / 1000 + 0.6;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        timestamp: tSec,
        touchPoints: [{ id: 1, x: cx, y: cy }],
      });
      tSec += 0.04;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', timestamp: tSec, touchPoints: [] });
      tSec += 0.1;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        timestamp: tSec,
        touchPoints: [{ id: 1, x: cx, y: cy }],
      });
      for (let i = 1; i <= 6; i++) {
        tSec += 0.016;
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          timestamp: tSec,
          touchPoints: [{ id: 1, x: cx + i * 1.5, y: cy + i * 7.8 }],
        });
      }
      await expect(page.locator('#heroGestureLabel')).toContainText(/Quick Scale/i);
      await expect(page.locator('#heroCardTitle')).toContainText(/Quick Scale/i);
      tSec += 0.016;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', timestamp: tSec, touchPoints: [] });
      await expect(page.locator('#heroGestureLabel')).toContainText(/Quick Scale ended/i);

      // Keyboard WCAG 2.2 AA nudge on hero stage
      await stage.focus();
      await page.keyboard.press('ArrowRight');
      await expect(page.locator('#heroCardMeta')).not.toHaveText('(0, 0) · 1.00× · 0°');

      // Switch showcase to Hold -> Drag Sequence and verify sequence pan + flick swipe
      await page.locator('#modeSequenceBtn').click();
      await expect(page.locator('#modeSequenceBtn')).toHaveAttribute('aria-pressed', 'true');
      tSec = Date.now() / 1000;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        timestamp: tSec,
        touchPoints: [{ id: 1, x: cx, y: cy }],
      });
      await sleep(360);
      await expect(page.locator('#heroCard')).toHaveAttribute('data-hold', 'lifted');
      tSec = Date.now() / 1000;
      for (let i = 1; i <= 3; i++) {
        tSec += 0.014;
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          timestamp: tSec,
          touchPoints: [{ id: 1, x: cx + i * 24, y: cy + 5 }],
        });
      }
      await expect(page.locator('#heroGestureLabel')).toContainText(/Sequence Pan/i);
      for (let i = 4; i <= 6; i++) {
        tSec += 0.014;
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          timestamp: tSec,
          touchPoints: [{ id: 1, x: cx + i * 32, y: cy + 5 }],
        });
      }
      tSec += 0.008;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', timestamp: tSec, touchPoints: [] });
      await expect(page.locator('#heroGestureLabel')).toContainText(/Hold → Swipe right/i);
    } finally {
      await cdp.detach().catch(() => {});
    }
  } else {
    // Keyboard WCAG 2.2 AA nudge + Hold -> Drag via mouse on non-Chromium engines
    await stage.focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#heroCardMeta')).not.toHaveText('(0, 0) · 1.00× · 0°');

    await page.locator('#modeSequenceBtn').click();
    await expect(page.locator('#modeSequenceBtn')).toHaveAttribute('aria-pressed', 'true');
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await sleep(360);
    await expect(page.locator('#heroCard')).toHaveAttribute('data-hold', 'lifted');
    await page.mouse.move(cx + 90, cy + 5, { steps: 5 });
    await expect(page.locator('#heroGestureLabel')).toContainText(/Sequence Pan/i);
    await page.mouse.up();
  }

  // Switch showcase to Fling mode and verify physics drag + impulse + readout
  await page.locator('#modeFlingBtn').click();
  await expect(page.locator('#flingPane')).toBeVisible();
  const trackBox = await page.locator('#flingTrack').boundingBox();
  expect(trackBox).not.toBeNull();
  const tx = (trackBox?.x ?? 0) + (trackBox?.width ?? 200) / 2;
  const ty = (trackBox?.y ?? 0) + (trackBox?.height ?? 80) / 2;
  await page.mouse.move(tx, ty);
  await page.mouse.down();
  await page.mouse.move(tx + 90, ty, { steps: 6 });
  await expect(page.locator('#heroGestureLabel')).toContainText(/Dragging puck|Overscroll/);
  await page.mouse.up();
  await page.locator('[data-fling-action="right"]').click();
  await expect(page.locator('#heroGestureLabel')).toContainText(/Fling|Wall bounce|Decay|Settled|Stopped/);
  await expect(page.locator('#flingReadout')).toContainText('px');

  // Gestures & combinators reference lists all 11 recognizers + 5 combinators/wrappers
  expect(await page.locator('#gestures .ref-row').count()).toBe(16);

  // Accessible Quick Start tabs: click + keyboard ArrowRight across all 9 tabs
  const tabs = page.locator('#codeTabsRoot [role="tab"]');
  expect(await tabs.count()).toBe(9);
  const seqTab = tabs.nth(1);
  await seqTab.click();
  await expect(seqTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#qs-panel-sequence')).toBeVisible();
  await seqTab.press('ArrowRight');
  await expect(tabs.nth(2)).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#qs-panel-physics')).toBeVisible();
  await expect(page.locator('#qs-panel-physics')).toContainText('withPhysics');
  await tabs.nth(2).press('ArrowRight');
  await expect(tabs.nth(3)).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#qs-panel-no-mouse')).toBeVisible();
  await expect(page.locator('#qs-panel-no-mouse')).toContainText('allowedDeviceKinds');
  await expect(page.locator('#qs-panel-no-mouse')).toContainText('pointerSensor');
  await tabs.nth(3).press('ArrowRight');
  await expect(tabs.nth(4)).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#qs-panel-react')).toBeVisible();
  await expect(page.locator('#qs-panel-react')).toContainText('useSurface');
  await expect(page.locator('#qs-panel-react')).toContainText('useDrag');
  await tabs.nth(4).press('ArrowRight');
  await expect(tabs.nth(5)).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#qs-panel-headless')).toBeVisible();
  await tabs.nth(5).press('ArrowRight');
  await expect(tabs.nth(6)).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#qs-panel-vue')).toBeVisible();
  await tabs.nth(6).press('ArrowRight');
  await expect(tabs.nth(7)).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#qs-panel-svelte')).toBeVisible();
  await tabs.nth(7).press('ArrowRight');
  await expect(tabs.nth(8)).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#qs-panel-replay')).toBeVisible();
  await expect(page.locator('#qs-panel-replay')).toContainText('replayTrace');

  // Verify responsive Pixel 10 layout (412x915): zero overflow, zero tab clipping, zero layout jumps
  await page.setViewportSize({ width: 412, height: 915 });
  await page.locator('#modeCanvasBtn').click();

  const readLayout = () =>
    page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      modeTabsOverflow:
        (document.querySelector('.mode-tabs')?.scrollWidth ?? 0) -
        (document.querySelector('.mode-tabs')?.clientWidth ?? 0),
      codeTabsOverflow:
        (document.querySelector('.tablist-wrap')?.scrollWidth ?? 0) -
        (document.querySelector('.tablist-wrap')?.clientWidth ?? 0),
      showcaseTop: (document.querySelector('.showcase')?.getBoundingClientRect().top ?? 0) + window.scrollY,
      howTop: (document.getElementById('how-it-works')?.getBoundingClientRect().top ?? 0) + window.scrollY,
      gesturesTop: (document.getElementById('gestures')?.getBoundingClientRect().top ?? 0) + window.scrollY,
      hudHeight: document.getElementById('heroHud')?.getBoundingClientRect().height ?? 0,
    }));

  const baseline = await readLayout();
  expect(baseline.overflow).toBeLessThanOrEqual(1);
  expect(baseline.modeTabsOverflow).toBeLessThanOrEqual(1);
  expect(baseline.codeTabsOverflow).toBeLessThanOrEqual(1);

  // Copy button click must not shift layout
  await page.locator('#heroCopyInstallBtn').click();
  const afterCopy = await readLayout();
  expect(Math.abs(afterCopy.showcaseTop - baseline.showcaseTop)).toBeLessThanOrEqual(0.5);

  // Switching all 3 showcase modes + firing a fling must not shift layout or status bar height
  await page.locator('#modeSequenceBtn').click();
  const afterSeq = await readLayout();
  expect(Math.abs(afterSeq.howTop - baseline.howTop)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(afterSeq.hudHeight - baseline.hudHeight)).toBeLessThanOrEqual(0.5);

  await page.locator('#modeFlingBtn').click();
  const afterFlingTab = await readLayout();
  expect(Math.abs(afterFlingTab.howTop - baseline.howTop)).toBeLessThanOrEqual(0.5);

  const trackBefore = await page.evaluate(
    () => (document.getElementById('flingTrack')?.getBoundingClientRect().top ?? 0) + window.scrollY,
  );
  await page.locator('[data-fling-action="right"]').click();
  await page.waitForTimeout(160);
  const duringFling = await readLayout();
  const trackDuring = await page.evaluate(
    () => (document.getElementById('flingTrack')?.getBoundingClientRect().top ?? 0) + window.scrollY,
  );
  expect(Math.abs(duringFling.howTop - baseline.howTop)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(duringFling.hudHeight - baseline.hudHeight)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(trackDuring - trackBefore)).toBeLessThanOrEqual(0.5);

  // Switching all 9 Quick Start code tabs must not shift sections below
  for (let i = 0; i < 9; i++) {
    await tabs.nth(i).click();
    const afterTab = await readLayout();
    expect(Math.abs(afterTab.gesturesTop - baseline.gesturesTop)).toBeLessThanOrEqual(0.5);
  }

  // Follow playground link and verify V1 playground loads cleanly
  await page.locator('a[href="./playground.html"]').first().click();
  await expect(page).toHaveTitle(/Playground/);
  await expect(page.locator('#stage')).toBeVisible();

  // Verify generated TypeDoc reference loads over HTTP (matching GitHub Pages) with zero console errors
  const { createServer } = await import('node:http');
  const { readFile } = await import('node:fs/promises');
  const { extname, join } = await import('node:path');
  const mime: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.json': 'application/json',
  };
  const server = createServer(async (req, res) => {
    const reqPath = (req.url ?? '/').split('?')[0] ?? '/';
    if (reqPath === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    const resolved = join(siteDir, reqPath === '/' ? 'index.html' : reqPath);
    if (!resolved.startsWith(siteDir + '/') && resolved !== siteDir) {
      res.writeHead(403);
      res.end();
      return;
    }
    const filePath = resolved;
    try {
      const data = await readFile(filePath);
      res.writeHead(200, { 'content-type': mime[extname(filePath)] ?? 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    await page.goto(`http://127.0.0.1:${port}/index.html`);
    await page.locator('a[href="./api/index.html"]').first().click();
    await expect(page).toHaveTitle(/@gestures/);
    await expect(page.locator('body')).toContainText('@gestures/core');
    await expect(page.locator('body')).toContainText('@gestures/recognizers');
    await expect(page.locator('body')).toContainText('Use the navigation menu');

    // Verify nested API page links back to main site root (not api/index.html)
    await page.goto(`http://127.0.0.1:${port}/api/functions/_gestures_dom.pointerSensor.html`);
    await expect(page.locator('#tsd-toolbar-links a').first()).toHaveAttribute('href', '../../index.html');
    await expect(page.locator('.tsd-toolbar-contents .title')).toHaveAttribute('href', '../../index.html');
    await page.locator('#tsd-toolbar-links a').first().click();
    await expect(page.locator('h1')).toContainText('Gestures for every input.');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }

  expect(errors).toEqual([]);
});
