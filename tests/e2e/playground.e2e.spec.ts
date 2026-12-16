import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const PLAYGROUND_URL = pathToFileURL(resolve(process.cwd(), 'playground/dist/index.html')).href;

test.beforeAll(() => {
  execFileSync(process.execPath, [resolve(process.cwd(), 'scripts/build-playground.mjs')], { stdio: 'inherit' });
});

test('playground loads with zero errors, switches presets, shows detected gestures, event payload JSON, and supports CDP multi-touch + keyboard', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });

  await page.goto(PLAYGROUND_URL);
  await expect(page.locator('h1')).toContainText('@gestures');
  await expect(page.locator('#appliedTouchAction')).toHaveText('none');

  // 1. Switch between different setup presets and verify touch-action + UI updates
  await page.locator('#presetSelect').selectOption('carousel');
  await expect(page.locator('#appliedTouchAction')).toHaveText('pan-y');
  await expect(page.locator('#activePresetTag')).toHaveText('carousel');

  await page.locator('#presetSelect').selectOption('carousel-wcag');
  await expect(page.locator('#appliedTouchAction')).toHaveText('pan-y pinch-zoom');

  await page.locator('#presetSelect').selectOption('drawer');
  await expect(page.locator('#appliedTouchAction')).toHaveText('pan-x');

  await page.locator('#presetSelect').selectOption('feed-card');
  await expect(page.locator('#appliedTouchAction')).toHaveText('manipulation');

  await page.locator('.preset-chip[data-preset="all"]').click();
  await expect(page.locator('#appliedTouchAction')).toHaveText('none');

  // 2. Drag on stage -> detected gesture banner & JSON event payload clearly update!
  const box = await page.locator('#stage').boundingBox();
  expect(box).not.toBeNull();
  const cx = (box?.x ?? 0) + (box?.width ?? 300) * 0.35;
  const cy = (box?.y ?? 0) + (box?.height ?? 300) * 0.65;

  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 80, cy + 20, { steps: 6 });
  await expect(page.locator('#hudGestureName')).toContainText('Pan');
  await expect(page.locator('#payloadCode')).toContainText('"totalX"');
  await page.mouse.up();

  // 3. Child Button click & Popover light-dismiss preserved by deferred setPointerCapture (W72)
  await page.locator('#childButton').click();
  await expect(page.locator('#childClickCount')).toHaveText('1');

  await page.locator('#popoverTrigger').click();
  await expect(page.locator('#testPopover')).toBeVisible();
  await page.mouse.click(cx, cy);
  await expect(page.locator('#testPopover')).not.toBeVisible();
  await expect(page.locator('#hudGestureName')).toContainText('Single Tap');

  // 4. WCAG 2.2 keyboard operation via A11ySensor + single-pointer button controls
  await page.locator('#stage').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#hudGestureName')).toContainText('Pan');
  await expect(page.locator('#payloadCode')).toContainText('"modality": "semantic"');

  await page.locator('[data-stage-action="zoom-in"]').click();
  await expect(page.locator('#hudGestureName')).toContainText('Pinch');

  // 5. CDP real multi-touch drag & 2-finger pinch starting directly on the center card (#cardGestureLabel)
  const cardBox = await page.locator('#cardGestureLabel').boundingBox();
  expect(cardBox).not.toBeNull();
  const cdp = await page.context().newCDPSession(page);
  const cxCard = Math.round((cardBox?.x ?? 0) + (cardBox?.width ?? 100) * 0.5);
  const cyCard = Math.round((cardBox?.y ?? 0) + (cardBox?.height ?? 20) * 0.5);

  // Use deterministic CDP virtual timestamps so trace snapshots cannot inject >40ms velocity stalls (Ch. 37 §38.1.3)
  let tSec = Date.now() / 1000;
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    timestamp: tSec,
    touchPoints: [{ id: 1, x: cxCard, y: cyCard }],
  });
  for (let i = 1; i <= 4; i++) {
    tSec += 0.014;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      timestamp: tSec,
      touchPoints: [{ id: 1, x: cxCard + i * 24, y: cyCard }],
    });
  }
  await expect(page.locator('#hudGestureName')).toContainText('Pan');
  await expect(page.locator('#hudStatePill')).toHaveText('changed');
  for (let i = 5; i <= 7; i++) {
    tSec += 0.014;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      timestamp: tSec,
      touchPoints: [{ id: 1, x: cxCard + i * 28, y: cyCard }],
    });
  }
  tSec += 0.008;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', timestamp: tSec, touchPoints: [] });
  await expect(page.locator('#hudStatePill')).toHaveText('ended');
  await expect(page.locator('#hudGestureName')).toHaveText('Swipe (right)');
  await expect(page.locator('#payloadCode')).toContainText('"direction": "right"');
  await expect(page.locator('#eventLogCode')).toContainText('Pan:start');
  await expect(page.locator('#eventLogCode')).toContainText('Swipe:right');

  // Slow pan with pause before lift ends as Pan without firing Swipe
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ id: 1, x: cxCard, y: cyCard }],
  });
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [{ id: 1, x: cxCard + 60, y: cyCard }],
  });
  await page.waitForTimeout(100);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(page.locator('#hudGestureName')).toContainText('Pan');
  await expect(page.locator('#hudStatePill')).toHaveText('ended');

  // 2-finger pinch starting on center card
  await page.locator('.preset-chip[data-preset="zoom-only"]').click();
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [
      { id: 1, x: cxCard - 30, y: cyCard },
      { id: 2, x: cxCard + 30, y: cyCard },
    ],
  });
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchMove',
    touchPoints: [
      { id: 1, x: cxCard - 90, y: cyCard },
      { id: 2, x: cxCard + 90, y: cyCard },
    ],
  });
  await expect(page.locator('#hudGestureName')).toHaveText('Pinch');
  await expect(page.locator('#pointerOverlay circle').first()).toBeVisible();
  await expect(page.locator('#payloadCode')).toContainText('"scale"');
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

  expect(errors).toEqual([]);
});
