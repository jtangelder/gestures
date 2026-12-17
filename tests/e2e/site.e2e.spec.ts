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

  await expect(page.locator('h1')).toContainText('Gestures for touch, trackpad');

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

  // Interactive hero stage: Quick Scale (tap, then tap-down + angled vertical drag) scales the card instead of panning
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

  // Gestures & Composition section: 9 recognizer cards + 2 adapters + all 4 live combinators
  expect(await page.locator('#gestures .rec-card').count()).toBe(11);
  await page.locator('[data-comp-action="sim-pan-flick"]').click();
  await expect(page.locator('#compStatus')).toContainText('swipe(right)');

  await page.locator('[data-comp-mode="exclusive"]').click();
  await page.locator('[data-comp-action="sim-double-tap"]').click();
  await expect(page.locator('#compStatus')).toContainText('Double Tap won');

  await page.locator('[data-comp-mode="sequence"]').click();
  await page.locator('[data-comp-action="sim-hold-drag"]').click();
  await expect(page.locator('#compStatus')).toContainText('Sequence completed');

  await page.locator('[data-comp-mode="race"]').click();
  await page.locator('[data-comp-action="sim-race-x"]').click();
  await expect(page.locator('#compStatus')).toContainText('pan(x) committed first');

  // Interactive Physics Lab: Spring curve, fling projection, presets, and OneEuroFilter2D jitter filter
  await expect(page.locator('#physCurvePath')).toHaveAttribute('d', /^M/);
  await page.locator('[data-phys-action="fling-right"]').click();
  await expect(page.locator('#physMetDecay')).toContainText('px');
  await expect(page.locator('#physMetSpline')).toContainText('ms');
  await expect(page.locator('#physMetWall')).toContainText(/Wall in|Stops inside/);

  await page.locator('[data-spring-preset="bouncy"]').click();
  await expect(page.locator('#physBounceVal')).toHaveText('0.30');

  await page.locator('#physModeFilterBtn').click();
  await expect(page.locator('#physFilterPane')).toBeVisible();
  await page.locator('#physSimStrokeBtn').click();
  await expect(page.locator('#physRawLine')).toHaveAttribute('points', /\d/);
  await expect(page.locator('#physFiltLine')).toHaveAttribute('points', /\d/);
  await expect(page.locator('#physFilterStatus')).toContainText('90-point stroke');

  // DOM-less & Headless Engine demo: 2F Pinch+Rotate, Hold->Pan ManualClock, Exclusive Tap step, JSONL Trace Replay
  await expect(page.locator('#headlessProofBadge')).toContainText('0 DOM listeners');
  await expect(page.locator('#headlessLog')).toContainText('pinch →');
  await expect(page.locator('#headlessLog')).toContainText('rotate →');

  await page.locator('[data-headless-scenario="hold-sequence"]').click();
  await expect(page.locator('#headlessLog')).toContainText('clock.advance(200 ms)');
  await expect(page.locator('#headlessLog')).toContainText('hold → began');
  await expect(page.locator('#headlessLog')).toContainText('swipe → ended');

  await page.locator('[data-headless-scenario="exclusive-tap"]').click();
  await page.locator('#headlessResetBtn').click();
  await expect(page.locator('#headlessClockBadge')).toContainText('Step 0/4');
  await page.locator('#headlessStepBtn').click();
  await expect(page.locator('#headlessClockBadge')).toContainText('Step 1/4');
  await page.locator('#headlessRunBtn').click();
  await expect(page.locator('#headlessLog')).toContainText('tap[single-tap] → ended');

  await page.locator('[data-headless-scenario="jsonl-replay"]').click();
  await expect(page.locator('#headlessLog')).toContainText('serializeTrace(');
  await expect(page.locator('#headlessLog')).toContainText('swipe → ended');
  await page.locator('#headlessViewJsonlBtn').click();
  await expect(page.locator('#headlessLog')).toContainText('"v":');

  // Accessible Quick Start tabs: click + keyboard ArrowRight across all 5 tabs
  const tabs = page.locator('#codeTabsRoot [role="tab"]');
  expect(await tabs.count()).toBe(5);
  const seqTab = tabs.nth(1);
  await seqTab.click();
  await expect(seqTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#qs-panel-sequence')).toBeVisible();
  await seqTab.press('ArrowRight');
  await expect(tabs.nth(2)).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#qs-panel-react')).toBeVisible();
  await tabs.nth(2).press('ArrowRight');
  await expect(tabs.nth(3)).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#qs-panel-headless')).toBeVisible();
  await tabs.nth(3).press('ArrowRight');
  await expect(tabs.nth(4)).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#qs-panel-physics')).toBeVisible();

  // Verify responsive mobile layout (375px) has zero horizontal overflow and zero physics status-bar vertical shift
  await page.setViewportSize({ width: 375, height: 812 });
  const mobileOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(mobileOverflow).toBeLessThanOrEqual(1);

  await page.locator('#physModeKinBtn').click();
  const readTrackDocY = () =>
    page.evaluate(() => {
      const track = document.getElementById('physTrack');
      const bar = document.getElementById('physStatus')?.parentElement;
      return {
        y: track ? track.getBoundingClientRect().top + window.scrollY : 0,
        barHeight: bar ? bar.getBoundingClientRect().height : 0,
      };
    });
  const before = await readTrackDocY();
  await page.locator('[data-phys-action="fling-right"]').click();
  await page.waitForTimeout(160);
  const during = await readTrackDocY();
  expect(Math.abs(during.barHeight - before.barHeight)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(during.y - before.y)).toBeLessThanOrEqual(0.5);

  // Follow playground link and verify V1 playground loads cleanly
  await page.locator('a[href="./playground.html"]').first().click();
  await expect(page.locator('#stage')).toBeVisible();
  await expect(page.locator('#hudGestureName')).toBeVisible();

  expect(errors).toEqual([]);
});
