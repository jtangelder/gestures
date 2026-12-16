import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const siteDir = resolve(process.cwd(), 'site/dist');
const siteIndex = resolve(siteDir, 'index.html');
const sitePlayground = resolve(siteDir, 'playground.html');

test.beforeAll(() => {
  execFileSync(process.execPath, [resolve(process.cwd(), 'scripts/build-site.mjs')], { stdio: 'inherit' });
});

test('landing page loads cleanly, runs interactive hero + sequence demo, switches accessible Quick Start tabs, and links to playground', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });

  expect(existsSync(siteIndex)).toBe(true);
  expect(existsSync(sitePlayground)).toBe(true);
  expect(existsSync(resolve(siteDir, '.nojekyll'))).toBe(true);

  await page.setViewportSize({ width: 1280, height: 840 });
  await page.goto(pathToFileURL(siteIndex).href);

  await expect(page.locator('h1')).toContainText('Modern gesture recognition');

  // Verify zero horizontal page overflow on desktop
  const desktopOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(desktopOverflow).toBeLessThanOrEqual(1);

  // Interactive hero stage: slow pan with brief pause ends as Pan (below swipe velocity bar)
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

  // Interactive hero stage: pan around then fast flick triggers Swipe right on release
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const cdp = await page.context().newCDPSession(page);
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

  // Keyboard WCAG 2.2 AA nudge on hero stage
  await stage.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#heroCardMeta')).not.toHaveText('(0, 0) px · 1.00× · 0.0°');

  // Switch hero mode to Hold -> Drag Sequence and verify sequence pan + flick swipe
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
  await cdp.detach();

  // Accessible Quick Start tabs: click + keyboard ArrowRight
  const tabs = page.locator('#codeTabsRoot [role="tab"]');
  expect(await tabs.count()).toBe(8);
  const seqTab = tabs.nth(1);
  await seqTab.click();
  await expect(seqTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#qs-panel-sequence')).toBeVisible();
  await seqTab.press('ArrowRight');
  await expect(tabs.nth(2)).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#qs-panel-react')).toBeVisible();

  // Verify responsive mobile layout (375px) has zero horizontal overflow
  await page.setViewportSize({ width: 375, height: 812 });
  const mobileOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(mobileOverflow).toBeLessThanOrEqual(1);

  // Follow playground link and verify V1 playground loads cleanly
  await page.locator('a[href="./playground.html"]').first().click();
  await expect(page.locator('#stage')).toBeVisible();
  await expect(page.locator('#hudGestureName')).toBeVisible();

  expect(errors).toEqual([]);
});
