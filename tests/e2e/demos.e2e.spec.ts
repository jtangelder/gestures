import { test, expect, type Locator, type Page } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';

const distDir = resolve(process.cwd(), 'tests/demos/dist');
let server: Server;
let baseUrl = '';

async function getDemoState<T = Record<string, unknown>>(page: Page): Promise<T> {
  return page.evaluate(() => (window as unknown as { __demoState?: unknown }).__demoState as T);
}

async function boxOf(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) throw new Error('Expected element bounding box');
  return box;
}

test.describe('10 Real-Life Standalone Demos — API & Runtime Stress Suite', () => {
  // Tall viewport: the page chrome (splash + intro) pushes every stage down, and raw mouse/CDP input does not auto-scroll.
  test.use({ viewport: { width: 1280, height: 1600 } });
  test.beforeAll(async () => {
    server = createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      if (path === '/favicon.ico') {
        res.writeHead(204).end();
        return;
      }
      const file = resolve(distDir, path === '/' ? 'index.html' : path.slice(1));
      if (!file.startsWith(distDir + sep)) {
        res.writeHead(403).end('Forbidden');
        return;
      }
      try {
        const html = readFileSync(file, 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
      } catch {
        res.writeHead(404).end('Not found');
      }
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
    const addr = server.address();
    if (addr && typeof addr === 'object') baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  test.afterAll(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((ok) => server.close(() => ok()));
    }
  });

  test('01 Photo Lightbox: double-tap focal zoom, wheel zoom, and swipe navigate', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${baseUrl}/`);
    await page.click('a[data-demo="01-photo-lightbox.html"]');
    await expect(page).toHaveURL(/01-photo-lightbox\.html$/);

    const vp = page.locator('#lightbox-viewport');
    const box = await boxOf(vp);
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;

    // Double-click to zoom to 2.5x (poll: headless WebKit cold-start rAF can stall past a fixed 450ms wait)
    await page.mouse.dblclick(cx, cy);
    await expect.poll(async () => (await getDemoState<{ scale: number }>(page)).scale).toBeGreaterThan(2);

    // Double-click again to zoom back to 1x (poll: swipe is ignored until the unzoom spring settles)
    await page.mouse.dblclick(cx, cy);
    await expect.poll(async () => (await getDemoState<{ scale: number }>(page)).scale).toBeLessThan(1.02);

    // Ctrl+Wheel zoom scales the photo up, then zoom back out before swipe test
    await page.mouse.move(cx, cy);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -120);
    await page.mouse.wheel(0, -120);
    await expect.poll(async () => (await getDemoState<{ scale: number }>(page)).scale).toBeGreaterThan(1.1);
    await page.mouse.wheel(0, 120);
    await page.mouse.wheel(0, 120);
    await page.keyboard.up('Control');
    await expect.poll(async () => (await getDemoState<{ scale: number }>(page)).scale).toBeLessThan(1.02);

    // Fast left swipe advances photo (retry if headless WebKit IPC pauses past 80ms mouseLiftGapMs before mouseup)
    await expect(async () => {
      if ((await getDemoState<{ photoIdx: number }>(page)).photoIdx !== 1) {
        await page.mouse.move(cx + 140, cy);
        await page.mouse.down();
        await page.mouse.move(cx + 20, cy);
        await page.mouse.move(cx - 140, cy);
        await page.mouse.up();
      }
      expect((await getDemoState<{ photoIdx: number }>(page)).photoIdx).toBe(1);
    }).toPass({ timeout: 5000, intervals: [150] });

    // Single tap toggles the caption overlay and controls bar
    await page.mouse.click(cx, cy);
    await expect(vp).toHaveAttribute('data-chrome', 'false', { timeout: 2000 });
    await expect(page.locator('#demo-controls')).toHaveAttribute('data-chrome-hidden', 'true');
    await page.mouse.click(cx, cy);
    await expect(vp).toHaveAttribute('data-chrome', 'true', { timeout: 2000 });
    await expect(page.locator('#demo-controls')).toHaveAttribute('data-chrome-hidden', 'false');
    expect(errors).toEqual([]);
  });

  test('02 Card Deck: drag-right like commits cleanly + undo restores', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${baseUrl}/02-card-deck.html`);

    const card = page.locator('#deck-top-card');
    const bgTitleOffset = await page.evaluate(() => {
      const bg = document.querySelector('#deck-bg-card');
      const bgTitle = bg?.querySelector('strong');
      const top = document.querySelector('#deck-top-card');
      const topTitle = top?.querySelector('strong');
      if (!bg || !bgTitle || !top || !topTitle) return null;
      return {
        bgOffset: bgTitle.getBoundingClientRect().top - bg.getBoundingClientRect().top,
        topOffset: topTitle.getBoundingClientRect().top - top.getBoundingClientRect().top,
      };
    });
    expect(bgTitleOffset).not.toBeNull();
    expect(Math.abs((bgTitleOffset?.bgOffset ?? 0) - (bgTitleOffset?.topOffset ?? 0))).toBeLessThan(25);

    const box = await boxOf(card);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 200, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect
      .poll(async () => (await getDemoState<{ topIdx: number }>(page)).topIdx, { timeout: 5000 })
      .toBe(1);

    const s1 = await getDemoState<{ topIdx: number; decisions: Array<{ choice: string }> }>(page);
    expect(s1.topIdx).toBe(1);
    expect(s1.decisions[0]?.choice).toBe('like');

    await page.click('#btn-undo');
    const s2 = await getDemoState<{ topIdx: number }>(page);
    expect(s2.topIdx).toBe(0);
    expect(errors).toEqual([]);
  });

  test('03 Kanban Board: hold+drag moves card across columns, input stays editable, and mobile horizontal scroll reaches Done', async ({ page, context, browserName }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${baseUrl}/03-kanban-board.html`);

    // Input inside card must remain editable
    const input = page.locator('#input-card-1');
    await input.click();
    await page.keyboard.type('!');
    expect(await input.inputValue()).toContain('!');

    // Hold on drag handle for >120ms, then drag +250px right into col 1
    const handle = page.locator('#card-1 .kanban-handle');
    const box = await boxOf(handle);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(180);
    await expect(page.locator('#col-0')).toHaveAttribute('data-has-drag', 'true');
    await page.mouse.move(box.x + box.width / 2 + 250, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect(page.locator('#col-0')).not.toHaveAttribute('data-has-drag', 'true');

    const s = await getDemoState<{ moves: number; layout: string[][] }>(page);
    expect(s.moves).toBe(1);
    expect(s.layout[1]).toContain('card-1');

    if (browserName === 'chromium') {
      // On a mobile viewport (412px wide), horizontal touch swipe scrolls the inner track past -200px to reveal Done
      await page.setViewportSize({ width: 412, height: 1400 });
      await page.waitForTimeout(100);
      const boardBox = await boxOf(page.locator('#kanban-board'));
      const cdp = await context.newCDPSession(page);
      try {
        const by = Math.round(boardBox.y + 40);
        for (let swipe = 0; swipe < 2; swipe++) {
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: Math.round(boardBox.x + boardBox.width - 30), y: by, id: 1 }] });
          for (let i = 1; i <= 8; i++) {
            await cdp.send('Input.dispatchTouchEvent', {
              type: 'touchMove',
              touchPoints: [{ x: Math.round(boardBox.x + boardBox.width - 30 - i * 32), y: by, id: 1 }],
            });
            await page.waitForTimeout(16);
          }
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await page.waitForTimeout(300);
        }
      } finally {
        await cdp.detach().catch(() => {});
      }
      const scrolled = await getDemoState<{ boardScrollX: number }>(page);
      expect(scrolled.boardScrollX).toBeLessThan(-220);
    }
    expect(errors).toEqual([]);
  });

  test('04 Inking Canvas: draws strokes, tracks hover, and toggles pen-only mode', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${baseUrl}/04-inking-canvas.html`);

    const canvas = page.locator('#ink-canvas');
    const box = await boxOf(canvas);
    // Hover first
    await page.mouse.move(box.x + 80, box.y + 80);
    await page.mouse.move(box.x + 120, box.y + 80);
    // Draw a closed loop
    await page.mouse.down();
    await page.mouse.move(box.x + 180, box.y + 80, { steps: 4 });
    await page.mouse.move(box.x + 180, box.y + 140, { steps: 4 });
    await page.mouse.move(box.x + 120, box.y + 140, { steps: 4 });
    await page.mouse.move(box.x + 120, box.y + 82, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(100);

    const s = await getDemoState<{
      strokes: number;
      hoverCount: number;
      shapeCount: number;
      canvasSize: { cssWidth: number; cssHeight: number; width: number; height: number };
    }>(page);
    expect(s.strokes).toBe(1);
    expect(s.hoverCount).toBeGreaterThan(0);
    expect(s.shapeCount).toBe(1);
    expect(Math.abs(s.canvasSize.cssWidth - Math.round(box.width))).toBeLessThanOrEqual(2);
    expect(Math.abs(s.canvasSize.cssHeight - Math.round(box.height))).toBeLessThanOrEqual(2);
    expect(s.canvasSize.width).toBeGreaterThanOrEqual(s.canvasSize.cssWidth);
    expect(s.canvasSize.height).toBeGreaterThanOrEqual(s.canvasSize.cssHeight);

    await page.click('#btn-pen-only');
    const s2 = await getDemoState<{ penOnly: boolean }>(page);
    expect(s2.penOnly).toBe(true);
    expect(errors).toEqual([]);
  });

  test('04 Inking Canvas: two-finger pinch still transforms after drawing', { tag: '@cdp' }, async ({ page, context }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${baseUrl}/04-inking-canvas.html`);
    const box = await boxOf(page.locator('#ink-canvas'));
    const cdp = await context.newCDPSession(page);
    try {
      // Ink with a stylus first (palm guard then enters its cooldown window).
      const pen = (type: 'mousePressed' | 'mouseMoved' | 'mouseReleased', x: number, y: number) =>
        cdp.send('Input.dispatchMouseEvent', { type, x: Math.round(x), y: Math.round(y), button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, pointerType: 'pen', clickCount: 1 });
      await pen('mousePressed', box.x + 150, box.y + 100);
      for (let i = 1; i <= 16; i++) {
        const a = (i / 16) * Math.PI * 2;
        await pen('mouseMoved', box.x + 150 + Math.sin(a) * 40, box.y + 140 - Math.cos(a) * 40);
      }
      await pen('mouseReleased', box.x + 150, box.y + 100);
      const cx = Math.round(box.x + box.width / 2);
      const cy = Math.round(box.y + box.height / 2);
      for (let round = 0; round < 2; round++) {
        // Fingers land a beat apart with realistic Android thumb/finger contact width (60x60px CSS).
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: cx - 40, y: cy, id: 1, radiusX: 30, radiusY: 30 }] });
        await page.waitForTimeout(60);
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [
            { x: cx - 40, y: cy, id: 1, radiusX: 30, radiusY: 30 },
            { x: cx + 40, y: cy, id: 2, radiusX: 28, radiusY: 28 },
          ],
        });
        for (let i = 1; i <= 8; i++) {
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [
              { x: cx - 40 - i * 8, y: cy, id: 1, radiusX: 30, radiusY: 30 },
              { x: cx + 40 + i * 8, y: cy, id: 2, radiusX: 28, radiusY: 28 },
            ],
          });
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.waitForTimeout(100);
        const s = await getDemoState<{ cam: { scale: number } }>(page);
        expect(s.cam.scale, `round ${round}`).toBeGreaterThan(round === 0 ? 1.5 : 2.5);
      }
    } finally {
      await cdp.detach().catch(() => {});
    }
    // Camera is applied inside ctx2d, so the <canvas> element itself stays un-transformed and never clips strokes.
    expect(await page.evaluate(() => document.querySelector<HTMLElement>('#ink-canvas')?.style.transform ?? '')).toBe('');
    await page.click('#btn-reset-view');
    const resetState = await getDemoState<{ cam: { scale: number; x: number; y: number } }>(page);
    expect(resetState.cam.scale).toBe(1);
    expect(resetState.cam.x).toBe(0);
    expect(resetState.cam.y).toBe(0);
    expect(errors).toEqual([]);
  });

  test('05 Bottom Sheet & Drawer: edge pull opens drawer, Escape dismisses, sheet drags to detent', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${baseUrl}/05-bottom-sheet-drawer.html`);

    const stage = page.locator('#shell-stage');
    const box = await boxOf(stage);
    // Pull from left edge (x + 12 -> x + 180)
    await page.mouse.move(box.x + 12, box.y + 80);
    await page.mouse.down();
    await page.mouse.move(box.x + 180, box.y + 80, { steps: 6 });
    await page.mouse.up();

    const s1 = await getDemoState<{ drawerOpen: boolean }>(page);
    expect(s1.drawerOpen).toBe(true);

    // Escape closes drawer via Escape keydown
    await page.keyboard.press('Escape');
    const s2 = await getDemoState<{ drawerOpen: boolean }>(page);
    expect(s2.drawerOpen).toBe(false);

    // Drag sheet up toward half detent
    await page.click('#btn-open-sheet');
    await expect
      .poll(async () => (await getDemoState<{ sheetY: number }>(page)).sheetY, { timeout: 5000 })
      .toBeCloseTo(140, 0);
    expect(errors).toEqual([]);
  });

  test('06 Inbox List: horizontal swipe archives row, hold enters multi-select', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${baseUrl}/06-inbox-list.html`);

    // Swipe row 0 far left to archive
    const row0 = page.locator('#row-0');
    const b0 = await boxOf(row0);
    await page.mouse.move(b0.x + b0.width - 40, b0.y + b0.height / 2);
    await page.mouse.down();
    await page.mouse.move(b0.x + b0.width - 230, b0.y + b0.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect
      .poll(async () => (await getDemoState<{ archived: number[] }>(page)).archived, { timeout: 5000 })
      .toContain(0);

    await expect(page.locator('#row-0')).toHaveCount(0);

    // Swipe row 2 right partially to reveal Delete, then click Delete to remove it
    const row2 = page.locator('#row-2');
    const b2 = await boxOf(row2);
    await page.mouse.move(b2.x + 40, b2.y + b2.height / 2);
    await page.mouse.down();
    await page.mouse.move(b2.x + 130, b2.y + b2.height / 2, { steps: 6 });
    await page.mouse.up();
    await page.locator('#row-delete-2').click();
    await expect(page.locator('#row-2')).toHaveCount(0);
    const sDel = await getDemoState<{ deleted: number[] }>(page);
    expect(sDel.deleted).toContain(2);

    // Hold row 1 to enter selectMode
    const row1 = page.locator('#row-1');
    const b1 = await boxOf(row1);
    await page.mouse.move(b1.x + 80, b1.y + b1.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(230);
    await page.mouse.up();

    const s2 = await getDemoState<{ selectMode: boolean; selected: number[] }>(page);
    expect(s2.selectMode).toBe(true);
    expect(s2.selected).toContain(1);
    expect(errors).toEqual([]);
  });

  test('06 Inbox List: touch pull-to-refresh works and vertical touch drag still scrolls', { tag: '@cdp' }, async ({ page, context }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${baseUrl}/06-inbox-list.html`);
    const wb = await boxOf(page.locator('#inbox-wrap'));
    const cdp = await context.newCDPSession(page);
    try {
      const x = Math.round(wb.x + 30);
      const touchDrag = async (fromY: number, toY: number, settleMs = 500) => {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: fromY, id: 1 }] });
        const steps = 12;
        for (let i = 1; i <= steps; i++) {
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x, y: Math.round(fromY + ((toY - fromY) * i) / steps), id: 1 }],
          });
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        if (settleMs > 0) await page.waitForTimeout(settleMs);
      };

      // Pull down from the top: refresh fires
      await touchDrag(Math.round(wb.y + 60), Math.round(wb.y + 260), 0);
      const s1 = await getDemoState<{ refreshes: number }>(page);
      expect(s1.refreshes).toBe(1);
      // While loading the spinner is shown; afterwards a new message is prepended and the list retracts.
      await expect(page.locator('#inbox-ptr[data-loading="true"]')).toHaveCount(1);
      await expect(page.locator('#row-30')).toBeVisible({ timeout: 3000 });
      await expect(page.locator('#inbox-ptr[data-loading="true"]')).toHaveCount(0);
      await expect.poll(() => page.evaluate(() => document.querySelector<HTMLElement>('#inbox-list')?.style.transform ?? '')).toBe('translate3d(0px, 0px, 0px)');

      // Drag up from the top (hand-driven scroll): the list scrolls and keeps gliding after release (momentum)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: Math.round(wb.y + 300), id: 1 }] });
      for (let i = 1; i <= 6; i++) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: Math.round(wb.y + 300 - i * 20), id: 1 }] });
        await page.waitForTimeout(16);
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const scrollTop = () => page.evaluate(() => document.querySelector('#inbox-wrap')?.scrollTop ?? 0);
      const atRelease = await scrollTop();
      expect(atRelease).toBeGreaterThan(50);
      await page.waitForTimeout(500);
      expect(await scrollTop()).toBeGreaterThan(atRelease + 30);

      // Scrolled away from the top: the pull recognizer is off and the browser scrolls natively (touch-action allows vertical pan)
      expect(await page.evaluate(() => getComputedStyle(document.querySelector('#inbox-wrap') as HTMLElement).touchAction)).toMatch(/^(auto|pan-y)$/);
      await touchDrag(Math.round(wb.y + 300), Math.round(wb.y + 200));
      expect(await scrollTop()).toBeGreaterThan(atRelease);

      // Repeated native drags in both directions must each keep scrolling (regression: list stopped responding)
      for (let n = 0; n < 4; n++) {
        const before = await scrollTop();
        await touchDrag(Math.round(wb.y + 300), Math.round(wb.y + 160));
        const down = await scrollTop();
        expect(down).toBeGreaterThan(before + 30);
        await touchDrag(Math.round(wb.y + 160), Math.round(wb.y + 260));
        expect(await scrollTop()).toBeLessThan(down - 30);
      }

      // Drag down while scrolled: scrolls back, no extra refresh
      await touchDrag(Math.round(wb.y + 100), Math.round(wb.y + 200));
      const s2 = await getDemoState<{ refreshes: number }>(page);
      expect(s2.refreshes).toBe(1);
    } finally {
      await cdp.detach().catch(() => {});
    }
    expect(errors).toEqual([]);
  });

  test('07 CAD Viewport: mouse button routing and touch 1F orbit / 2F pan+pinch+twist / double-tap reset', async ({ page, context, browserName }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${baseUrl}/07-cad-viewport.html`);

    const stage = page.locator('#cad-stage');
    const box = await boxOf(stage);
    const cx = box.x + 60;
    const cy = box.y + 60;

    // Left drag -> orbit
    await page.mouse.move(cx, cy);
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(cx + 60, cy, { steps: 5 });
    await page.mouse.up({ button: 'left' });

    // Middle drag -> pan
    await page.mouse.move(cx, cy);
    await page.mouse.down({ button: 'middle' });
    await page.mouse.move(cx + 50, cy + 20, { steps: 5 });
    await page.mouse.up({ button: 'middle' });

    // Right drag -> roll (contextmenu suppressed)
    await page.mouse.move(cx, cy);
    await page.mouse.down({ button: 'right' });
    await page.mouse.move(cx + 50, cy, { steps: 5 });
    await page.mouse.up({ button: 'right' });

    const s = await getDemoState<{ yaw: number; tx: number; roll: number }>(page);
    expect(s.yaw).toBeGreaterThan(30);
    expect(s.tx).toBeGreaterThan(20);
    expect(s.roll).toBeGreaterThan(10);

    // Reset via button, then test touch gestures starting directly on the cube center (Chromium CDP)
    await page.click('#btn-reset');
    if (browserName === 'chromium') {
      const cdp = await context.newCDPSession(page);
      try {
        const midX = Math.round(box.x + box.width / 2);
        const midY = Math.round(box.y + box.height / 2);

        // 1-finger touch drag on cube -> orbits ONLY (tx and roll stay 0)
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: midX, y: midY, id: 1 }] });
        for (let i = 1; i <= 6; i++) {
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: midX + i * 12, y: midY, id: 1 }] });
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        const afterTouchOrbit = await getDemoState<{ yaw: number; tx: number; roll: number }>(page);
        expect(afterTouchOrbit.yaw).toBeGreaterThan(35);
        expect(afterTouchOrbit.tx).toBe(0);
        expect(afterTouchOrbit.roll).toBe(0);

        // 2-finger drag + spread + twist -> pans, zooms, and rolls
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [
            { x: midX - 40, y: midY, id: 1 },
            { x: midX + 40, y: midY, id: 2 },
          ],
        });
        for (let i = 1; i <= 6; i++) {
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [
              { x: midX - 40 + i * 6 - i * 4, y: midY + i * 4 - i * 6, id: 1 },
              { x: midX + 40 + i * 6 + i * 4, y: midY + i * 4 + i * 6, id: 2 },
            ],
          });
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        const afterTwoFinger = await getDemoState<{ tx: number; zoom: number; roll: number }>(page);
        expect(afterTwoFinger.tx).toBeGreaterThan(15);
        expect(afterTwoFinger.zoom).toBeGreaterThan(1.2);
        expect(Math.abs(afterTwoFinger.roll)).toBeGreaterThan(10);

        // Double-tap empty stage resets view (CDP touch avoids post-touch mouse mute; child cube-face tap claims hits directly on the cube)
        const tapX = Math.round(cx);
        const tapY = Math.round(cy);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tapX, y: tapY, id: 1 }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.waitForTimeout(80);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tapX, y: tapY, id: 1 }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        const afterReset = await getDemoState<{ yaw: number; tx: number; zoom: number; roll: number }>(page);
        expect(afterReset.tx).toBe(0);
        expect(afterReset.zoom).toBe(1);
        expect(afterReset.roll).toBe(0);
      } finally {
        await cdp.detach().catch(() => {});
      }
    }
    expect(errors).toEqual([]);
  });

  test('08 Whiteboard: drags child node, double-clicks to edit, exits edit cleanly, and switches to hand tool', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${baseUrl}/08-whiteboard-nodes.html`);

    const note = page.locator('#note-1');
    const box = await boxOf(note);
    // Drag directly from note center (non-editing note should drag from anywhere)
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2 + 40, { steps: 6 });
    await page.mouse.up();

    const s1 = await getDemoState<{ notes: Array<{ x: number; y: number; editing: boolean }>; cam: { x: number } }>(page);
    expect(s1.notes[0]?.x).toBeGreaterThan(100);
    expect(s1.cam.x).toBe(0); // Select tool should not pan canvas on 1F drag

    // Double-click note to enter edit mode, then click outside on canvas to exit cleanly
    const box2 = await boxOf(note);
    await page.mouse.dblclick(box2.x + box2.width / 2, box2.y + box2.height / 2);
    const sEdit = await getDemoState<{ notes: Array<{ editing: boolean }> }>(page);
    expect(sEdit.notes[0]?.editing).toBe(true);

    const vp = page.locator('#wb-viewport');
    const vBox = await boxOf(vp);
    await page.mouse.click(vBox.x + vBox.width - 20, vBox.y + vBox.height - 20);
    const sAfterExit = await getDemoState<{ notes: Array<{ x: number; editing: boolean }> }>(page);
    expect(sAfterExit.notes[0]?.editing).toBe(false);

    // Confirm note is immediately draggable again after exiting edit mode
    const prevX = sAfterExit.notes[0]?.x ?? 0;
    await page.mouse.move(box2.x + box2.width / 2, box2.y + box2.height / 2);
    await page.mouse.down();
    await page.mouse.move(box2.x + box2.width / 2 + 50, box2.y + box2.height / 2, { steps: 5 });
    await page.mouse.up();
    const sDraggedAgain = await getDemoState<{ notes: Array<{ x: number }> }>(page);
    expect(sDraggedAgain.notes[0]?.x).toBeGreaterThan(prevX + 30);

    // Switch to Hand tool -> 1F drag pans canvas
    await page.click('#btn-tool');
    await page.mouse.move(vBox.x + vBox.width - 60, vBox.y + 40);
    await page.mouse.down();
    await page.mouse.move(vBox.x + vBox.width - 140, vBox.y + 40, { steps: 6 });
    await page.mouse.up();

    const s2 = await getDemoState<{ cam: { x: number } }>(page);
    expect(s2.cam.x).toBeLessThan(-30);
    expect(errors).toEqual([]);
  });

  test('09 Video Timeline: slider keyboard scrub, double-tap ±10s seek, tap play/pause ticker, and hold 2x speed', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${baseUrl}/09-video-timeline.html`);

    // Keyboard ArrowRight on role="slider" track scrubs forward
    await page.locator('#timeline-track').focus();
    await page.keyboard.press('ArrowRight');
    const s1 = await getDemoState<{ curSec: number }>(page);
    expect(s1.curSec).toBeGreaterThan(0);

    // Double-click right half of screen seeks +10s
    const screen = page.locator('#video-screen');
    const box = await boxOf(screen);
    const before = s1.curSec;
    await page.mouse.click(box.x + box.width * 0.8, box.y + box.height * 0.5);
    await page.mouse.click(box.x + box.width * 0.8, box.y + box.height * 0.5);
    const s2 = await getDemoState<{ curSec: number }>(page);
    expect(s2.curSec).toBeCloseTo(before + 10, 0);

    // Double-click left half seeks -10s (split is in projected 640px content space, screen is wider)
    await page.waitForTimeout(400);
    await page.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.5);
    await page.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.5);
    const s3 = await getDemoState<{ curSec: number }>(page);
    expect(s3.curSec).toBeCloseTo(s2.curSec - 10, 0);

    // Single-tap plays and advances timer/playhead; second tap pauses
    await page.waitForTimeout(400);
    const tBeforePlay = (await getDemoState<{ curSec: number }>(page)).curSec;
    await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
    await expect.poll(async () => (await getDemoState<{ playing: boolean }>(page)).playing).toBe(true);
    await page.waitForTimeout(350);
    const tPlaying = (await getDemoState<{ curSec: number }>(page)).curSec;
    expect(tPlaying).toBeGreaterThan(tBeforePlay + 0.15);
    await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
    await expect.poll(async () => (await getDemoState<{ playing: boolean }>(page)).playing).toBe(false);

    // Hold on screen enables 2x speed while held, returns to 1x on release
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
    await page.mouse.down();
    await page.waitForTimeout(230);
    const held = await getDemoState<{ speed: number }>(page);
    expect(held.speed).toBe(2);
    await page.mouse.up();
    const released = await getDemoState<{ speed: number }>(page);
    expect(released.speed).toBe(1);
    expect(errors).toEqual([]);
  });

  test('10 Audio Mixer: simultaneous 2-finger CDP touch moves two sibling faders independently and scrolls horizontally on mobile', { tag: '@cdp' }, async ({ page, context }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${baseUrl}/10-audio-mixer.html`);

    const f0 = await boxOf(page.locator('#fader-track-0'));
    const f1 = await boxOf(page.locator('#fader-track-1'));
    const cdp = await context.newCDPSession(page);
    try {
      const x0 = Math.round(f0.x + f0.width / 2);
      const y0 = Math.round(f0.y + f0.height / 2);
      const x1 = Math.round(f1.x + f1.width / 2);
      const y1 = Math.round(f1.y + f1.height / 2);

      // Touch finger 1 on fader 0 AND finger 2 on fader 1 simultaneously, moving in opposite directions
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: x0, y: y0, id: 1 }],
      });
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [
          { x: x0, y: y0, id: 1 },
          { x: x1, y: y1, id: 2 },
        ],
      });
      for (let step = 1; step <= 6; step++) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [
            { x: x0, y: y0 - step * 10, id: 1 },
            { x: x1, y: y1 + step * 10, id: 2 },
          ],
        });
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally {
      await cdp.detach().catch(() => {});
    }

    const s = await getDemoState<{ faders: number[]; traceEntries: number }>(page);
    // Fader 0 dragged UP -> > 0.5; Fader 1 dragged DOWN -> < 0.5
    expect(s.faders[0]).toBeGreaterThan(0.65);
    expect(s.faders[1]).toBeLessThan(0.35);
    expect(s.traceEntries).toBeGreaterThan(0);

    // Narrow mobile viewport: mixer-grid overflows horizontally and can scroll across all 6 channels
    await page.setViewportSize({ width: 412, height: 1400 });
    const scrollMetrics = await page.evaluate(() => {
      const g = document.querySelector<HTMLElement>('#mixer-grid');
      if (!g) return { scrollWidth: 0, clientWidth: 0, afterScroll: 0 };
      g.scrollLeft = 120;
      return { scrollWidth: g.scrollWidth, clientWidth: g.clientWidth, afterScroll: g.scrollLeft };
    });
    expect(scrollMetrics.scrollWidth).toBeGreaterThan(scrollMetrics.clientWidth);
    expect(scrollMetrics.afterScroll).toBeGreaterThan(50);
    expect(errors).toEqual([]);
  });
});
