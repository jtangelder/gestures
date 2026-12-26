import { expect, test } from '@playwright/test';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const PLAYGROUND_URL = pathToFileURL(resolve(process.cwd(), 'playground/dist/index.html')).href;

test('playground loads with zero errors, switches presets, shows detected gestures, event payload JSON, and supports CDP multi-touch + keyboard', async ({ page, browserName }) => {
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

  // 2. Drag on stage -> detected gesture banner & JSON event payload clearly update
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

  // 3. Child Button click & Popover light-dismiss preserved by deferred setPointerCapture
  await page.locator('#childButton').click();
  await expect(page.locator('#childClickCount')).toHaveText('1');

  await page.locator('#popoverTrigger').click();
  await expect(page.locator('#testPopover')).toBeVisible();
  const stageBoxNow = await page.locator('#stage').boundingBox();
  expect(stageBoxNow).not.toBeNull();
  const dismissX = (stageBoxNow?.x ?? 0) + (stageBoxNow?.width ?? 300) * 0.35;
  const dismissY = (stageBoxNow?.y ?? 0) + (stageBoxNow?.height ?? 300) * 0.65;
  const expectedLocalX = dismissX - (stageBoxNow?.x ?? 0);
  const expectedLocalY = dismissY - (stageBoxNow?.y ?? 0);
  await page.mouse.click(dismissX, dismissY);
  await expect(page.locator('#testPopover')).not.toBeVisible();
  await expect
    .poll(async () => {
      const name = (await page.locator('#hudGestureName').textContent()) ?? '';
      if (!name.includes('Single Tap')) return false;
      try {
        const data = JSON.parse((await page.locator('#payloadCode').textContent()) ?? '{}') as {
          payload?: { x?: number; y?: number };
        };
        const px = data.payload?.x;
        const py = data.payload?.y;
        return (
          typeof px === 'number' &&
          typeof py === 'number' &&
          Math.hypot(px - expectedLocalX, py - expectedLocalY) < 10
        );
      } catch {
        return false;
      }
    })
    .toBe(true);

  // 4. WCAG 2.2 keyboard operation via A11ySensor + single-pointer button controls
  await page.locator('#stage').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#hudGestureName')).toContainText('Pan');
  await expect(page.locator('#payloadCode')).toContainText('"modality": "semantic"');

  await page.locator('[data-stage-action="zoom-in"]').click();
  await expect(page.locator('#hudGestureName')).toContainText('Pinch');

  if (browserName === 'chromium') {
    // 5. CDP real multi-touch drag & 2-finger pinch starting directly on the center card (#cardGestureLabel)
    const cardBox = await page.locator('#cardGestureLabel').boundingBox();
    expect(cardBox).not.toBeNull();
    const cdp = await page.context().newCDPSession(page);
    try {
      const cxCard = Math.round((cardBox?.x ?? 0) + (cardBox?.width ?? 100) * 0.5);
      const cyCard = Math.round((cardBox?.y ?? 0) + (cardBox?.height ?? 20) * 0.5);

      // Use deterministic CDP virtual timestamps so trace snapshots cannot inject >40ms velocity stalls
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
      tSec = Math.max(tSec + 0.2, Date.now() / 1000);
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        timestamp: tSec,
        touchPoints: [{ id: 1, x: cxCard, y: cyCard }],
      });
      tSec += 0.016;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        timestamp: tSec,
        touchPoints: [{ id: 1, x: cxCard + 60, y: cyCard }],
      });
      await page.waitForTimeout(100);
      tSec += 0.1;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', timestamp: tSec, touchPoints: [] });
      await expect(page.locator('#hudGestureName')).toContainText('Pan');
      await expect(page.locator('#hudStatePill')).toHaveText('ended');

      // 2-finger pinch starting on center card
      await page.locator('.preset-chip[data-preset="zoom-only"]').click();
      tSec = Math.max(tSec + 0.1, Date.now() / 1000);
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        timestamp: tSec,
        touchPoints: [
          { id: 1, x: cxCard - 30, y: cyCard },
          { id: 2, x: cxCard + 30, y: cyCard },
        ],
      });
      tSec += 0.016;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        timestamp: tSec,
        touchPoints: [
          { id: 1, x: cxCard - 90, y: cyCard },
          { id: 2, x: cxCard + 90, y: cyCard },
        ],
      });
      await expect(page.locator('#hudGestureName')).toHaveText('Pinch');
      await expect(page.locator('#pointerOverlay circle').first()).toBeVisible();
      await expect(page.locator('#payloadCode')).toContainText('"scale"');
      tSec += 0.016;
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', timestamp: tSec, touchPoints: [] });

      // 6. Unified 2D Transform preset: centered pinch/rotate keep position pinned, off-center pinch pins focal point, zero TypeErrors
      await page.locator('.preset-chip[data-preset="canvas-transform"]').click();
      await expect(page.locator('#activePresetTag')).toHaveText('canvas-transform');
      await page.locator('#persistToggle').check();
      await page.locator('#centerBtn').click();
      await expect(page.locator('#cardTransformMeta')).toHaveText('(0, 0) px · 1.00× · 0.0°');

      const transformCardBox = await page.locator('#transformCard').boundingBox();
      expect(transformCardBox).not.toBeNull();
      const cardCx = Math.round((transformCardBox?.x ?? 0) + (transformCardBox?.width ?? 200) * 0.5);
      const cardCy = Math.round((transformCardBox?.y ?? 0) + (transformCardBox?.height ?? 100) * 0.5);

      // 6a. 2-finger 2x pinch right at card center -> scale ~2.00x with ~0px position drift
      tSec = Math.max(tSec + 0.5, Date.now() / 1000 + 1);
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        timestamp: tSec,
        touchPoints: [
          { id: 10, x: cardCx - 40, y: cardCy },
          { id: 11, x: cardCx + 40, y: cardCy },
        ],
      });
      tSec += 0.02;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        timestamp: tSec,
        touchPoints: [
          { id: 10, x: cardCx - 80, y: cardCy },
          { id: 11, x: cardCx + 80, y: cardCy },
        ],
      });
      await expect(page.locator('#hudGestureName')).toContainText('Transform');
      await expect(page.locator('#payloadCode')).toContainText('"rotationDeg"');
      await expect(page.locator('#cardTransformMeta')).toHaveText(/^\(-?[0-2], -?[0-2]\) px · 2\.00× · 0\.0°$/);

      // 6b. 2-finger 90deg rotate right at card center -> ~0px position drift and 90.0deg
      tSec += 0.02;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        timestamp: tSec,
        touchPoints: [
          { id: 10, x: cardCx, y: cardCy - 80 },
          { id: 11, x: cardCx, y: cardCy + 80 },
        ],
      });
      await expect(page.locator('#cardTransformMeta')).toHaveText(/^\(-?[0-2], -?[0-2]\) px · 2\.00× · 90\.0°$/);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', timestamp: tSec + 0.02, touchPoints: [] });

      // 6c. Reset via centerBtn (syncs via getState), then off-center 2x pinch at (+80, 0) pins focal -> (-80, 0)
      await page.locator('#centerBtn').click();
      await expect(page.locator('#cardTransformMeta')).toHaveText('(0, 0) px · 1.00× · 0.0°');
      tSec += 0.5;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        timestamp: tSec,
        touchPoints: [
          { id: 12, x: cardCx + 40, y: cardCy },
          { id: 13, x: cardCx + 120, y: cardCy },
        ],
      });
      tSec += 0.02;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        timestamp: tSec,
        touchPoints: [
          { id: 12, x: cardCx, y: cardCy },
          { id: 13, x: cardCx + 160, y: cardCy },
        ],
      });
      await expect(page.locator('#cardTransformMeta')).toHaveText(/^\(-(79|80|81), -?[0-2]\) px · 2\.00× · 0\.0°$/);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', timestamp: tSec + 0.02, touchPoints: [] });
    } finally {
      await cdp.detach().catch(() => {});
    }
  }

  expect(errors).toEqual([]);
});
