import { expect, test } from '@playwright/test';
import {
  enableCdpTouch,
  executeCdpSteps,
  getGesturesBrowserBundle,
  runCdpTrace,
  waitScrollSettled,
} from '../harness/cdp-driver.js';
import type { TraceAction } from '../harness/trace-ir.js';

let bundleJs = '';

test.beforeAll(async () => {
  bundleJs = await getGesturesBrowserBundle();
});

const dragActions = (
  from: readonly [number, number],
  to: readonly [number, number],
  pointerType: 'touch' | 'mouse' = 'touch',
  holdBeforeUpMs = 60,
): TraceAction[] => {
  const steps = 6;
  const out: TraceAction[] = [{ kind: 'down', id: 1, x: from[0], y: from[1], pointerType }];
  for (let i = 1; i <= steps; i++) {
    out.push({ kind: 'wait', ms: 16 });
    out.push({
      kind: 'move',
      id: 1,
      x: Math.round(from[0] + ((to[0] - from[0]) * i) / steps),
      y: Math.round(from[1] + ((to[1] - from[1]) * i) / steps),
      pointerType,
    });
  }
  if (holdBeforeUpMs > 0) out.push({ kind: 'wait', ms: holdBeforeUpMs });
  out.push({ kind: 'up', id: 1, x: to[0], y: to[1], pointerType });
  return out;
};

test.describe('Real Chromium Browser-Quirk E2E Matrix', () => {
  test('recognizes real trusted gestures across open/closed Shadow DOM (<slot>), SVG, CSS transform, and CSS zoom', { tag: '@cdp' }, async ({ page }) => {
    await page.setViewportSize({ width: 420, height: 680 });
    await page.setContent(`<div id="root"></div>`);
    await page.addScriptTag({ content: bundleJs });

    const cdp = await page.context().newCDPSession(page);
    try {
      // 1. Open Shadow DOM + <slot> light-DOM child
      await page.evaluate(() => {
        const { dom, recognizers } = (window as unknown as { __G: { core: Record<string, (...a: unknown[]) => unknown>; dom: Record<string, (...a: unknown[]) => unknown>; recognizers: Record<string, (...a: unknown[]) => unknown> } }).__G;
        const root = document.getElementById('root') as HTMLElement;
        const host = document.createElement('div');
        host.id = 'shadow-open';
        host.style.cssText = 'width:260px;height:140px;margin:16px;';
        const slotted = document.createElement('div');
        slotted.style.cssText = 'width:100%;height:100%;background:#dbeafe;';
        host.appendChild(slotted);
        const sr = host.attachShadow({ mode: 'open' });
        const inner = document.createElement('div');
        inner.style.cssText = 'width:100%;height:100%;';
        inner.innerHTML = '<slot></slot>';
        sr.appendChild(inner);
        root.appendChild(host);

        const log: string[] = [];
        (window as unknown as { __log: string[] }).__log = log;
        dom['attach']?.(inner, {
          sensors: [dom['pointerSensor']?.()],
          gestures: [
            recognizers['pan']?.({ axis: 'x', slopPx: 8 }),
            recognizers['tap']?.({}),
          ],
          onEmit: (ev: { kind: string; state: string; isTrusted: boolean }) => {
            if (ev.isTrusted) log.push(`${ev.kind}:${ev.state}`);
          },
        });
      });

      await runCdpTrace(cdp, page, '#shadow-open', [
        { kind: 'down', id: 1, x: 80, y: 70, pointerType: 'touch' },
        { kind: 'wait', ms: 25 },
        { kind: 'up', id: 1, x: 80, y: 70, pointerType: 'touch' },
      ], { settleMs: 40 });
      await runCdpTrace(cdp, page, '#shadow-open', dragActions([40, 70], [200, 70]), { settleMs: 40 });
      const openLog = await page.evaluate(() => (window as unknown as { __log: string[] }).__log);
      expect(openLog).toContain('tap:ended');
      expect(openLog).toContain('pan:began');
      expect(openLog).toContain('pan:ended');

      // 2. Closed Shadow DOM + SVG target + CSS zoom: 1.5
      for (const variant of ['shadow-closed', 'svg', 'transformed', 'zoom'] as const) {
        await page.evaluate((v) => {
          const { dom, recognizers } = (window as unknown as { __G: { core: Record<string, (...a: unknown[]) => unknown>; dom: Record<string, (...a: unknown[]) => unknown>; recognizers: Record<string, (...a: unknown[]) => unknown> } }).__G;
          const root = document.getElementById('root') as HTMLElement;
          root.replaceChildren();
          const wrap = document.createElement('div');
          wrap.id = 'target-box';
          wrap.style.cssText =
            v === 'zoom'
              ? 'width:200px;height:140px;margin:16px;background:#fef3c7;zoom:1.5;'
              : v === 'transformed'
                ? 'width:240px;height:160px;margin:28px;background:#fde68a;transform:scale(1.15) rotate(6deg);'
                : 'width:260px;height:140px;margin:16px;background:#e0e7ff;';
          let attachEl: Element = wrap;
          if (v === 'shadow-closed') {
            const sr = wrap.attachShadow({ mode: 'closed' });
            const inner = document.createElement('div');
            inner.style.cssText = 'width:100%;height:100%;background:#c7d2fe;';
            sr.appendChild(inner);
            attachEl = inner;
          } else if (v === 'svg') {
            const ns = 'http://www.w3.org/2000/svg';
            const svg = document.createElementNS(ns, 'svg');
            svg.setAttribute('width', '260');
            svg.setAttribute('height', '140');
            const g = document.createElementNS(ns, 'g');
            const r = document.createElementNS(ns, 'rect');
            r.setAttribute('width', '260');
            r.setAttribute('height', '140');
            r.setAttribute('fill', '#93c5fd');
            g.appendChild(r);
            svg.appendChild(g);
            wrap.appendChild(svg);
            attachEl = svg;
          }
          root.appendChild(wrap);
          const log: string[] = [];
          (window as unknown as { __log: string[] }).__log = log;
          dom['attach']?.(attachEl, {
            sensors: [dom['pointerSensor']?.()],
            gestures: [recognizers['pan']?.({ axis: 'x', slopPx: 8 }), recognizers['tap']?.({})],
            onEmit: (ev: { kind: string; state: string; isTrusted: boolean }) => {
              if (ev.isTrusted) log.push(`${ev.kind}:${ev.state}`);
            },
          });
        }, variant);

        await runCdpTrace(cdp, page, '#target-box', [
          { kind: 'down', id: 1, x: 90, y: 70, pointerType: 'touch' },
          { kind: 'wait', ms: 25 },
          { kind: 'up', id: 1, x: 90, y: 70, pointerType: 'touch' },
        ], { settleMs: 40 });
        await runCdpTrace(cdp, page, '#target-box', dragActions([35, 70], [180, 70]), { settleMs: 40 });
        const log = await page.evaluate(() => (window as unknown as { __log: string[] }).__log);
        expect(log, `variant=${variant}`).toContain('tap:ended');
        expect(log, `variant=${variant}`).toContain('pan:began');
        expect(log, `variant=${variant}`).toContain('pan:ended');
      }
    } finally {
      await cdp.detach().catch(() => {});
    }
  });

  test('isolates RTL horizontal scroll and root-document window.scrollY alongside orthogonal Pan', { tag: '@cdp' }, async ({ page }) => {
    await page.setViewportSize({ width: 420, height: 500 });
    await page.setContent(`
      <div id="rtl" dir="rtl" style="width:320px;height:180px;overflow-x:auto;overflow-y:hidden;margin:16px;border:1px solid #64748b;">
        <div id="rtl-inner" style="width:1400px;height:180px;background:#f1f5f9;"></div>
      </div>
    `);
    await page.addScriptTag({ content: bundleJs });

    const cdp = await page.context().newCDPSession(page);
    try {
      await page.evaluate(() => {
        const { dom, recognizers } = (window as unknown as { __G: { core: Record<string, (...a: unknown[]) => unknown>; dom: Record<string, (...a: unknown[]) => unknown>; recognizers: Record<string, (...a: unknown[]) => unknown> } }).__G;
        const sc = document.getElementById('rtl') as HTMLElement;
        sc.scrollLeft = -300;
        const log: string[] = [];
        (window as unknown as { __log: string[] }).__log = log;
        dom['attach']?.(document.getElementById('rtl-inner') as HTMLElement, {
          sensors: [dom['pointerSensor']?.()],
          gestures: [recognizers['pan']?.({ axis: 'y', slopPx: 8 })],
          onEmit: (ev: { kind: string; state: string }) => log.push(`${ev.kind}:${ev.state}`),
        });
      });

      const before = await waitScrollSettled(page, '#rtl');
      // Horizontal drag scrolls RTL container natively without triggering vertical pan
      await runCdpTrace(cdp, page, '#rtl', dragActions([80, 90], [240, 90], 'touch', 140), { settleMs: 60 });
      const after = await waitScrollSettled(page, '#rtl');
      expect(Math.abs(after.scrollLeft - before.scrollLeft)).toBeGreaterThan(15);
      expect(await page.evaluate(() => (window as unknown as { __log: string[] }).__log)).toEqual([]);

      // Vertical drag triggers vertical pan without shifting RTL scrollLeft
      await runCdpTrace(cdp, page, '#rtl', dragActions([160, 35], [160, 150], 'touch', 40), { settleMs: 40 });
      const afterVert = await waitScrollSettled(page, '#rtl');
      expect(Math.abs(afterVert.scrollLeft - after.scrollLeft)).toBeLessThanOrEqual(1);
      const log = await page.evaluate(() => (window as unknown as { __log: string[] }).__log);
      expect(log).toContain('pan:began');
      expect(log).toContain('pan:ended');

      // Root-document page scroll with horizontal Pan
      await page.setContent(`
        <div id="page-target" style="width:320px;height:2000px;margin:0 auto;background:#f8fafc;"></div>
      `);
      await page.addScriptTag({ content: bundleJs });
      await page.evaluate(() => {
        const { dom, recognizers } = (window as unknown as { __G: { core: Record<string, (...a: unknown[]) => unknown>; dom: Record<string, (...a: unknown[]) => unknown>; recognizers: Record<string, (...a: unknown[]) => unknown> } }).__G;
        window.scrollTo(0, 350);
        const log: string[] = [];
        (window as unknown as { __log: string[] }).__log = log;
        dom['attach']?.(document.getElementById('page-target') as HTMLElement, {
          sensors: [dom['pointerSensor']?.()],
          gestures: [recognizers['pan']?.({ axis: 'x', slopPx: 8 })],
          onEmit: (ev: { kind: string; state: string }) => log.push(`${ev.kind}:${ev.state}`),
        });
      });
      const y0 = (await waitScrollSettled(page)).scrollTop;
      await executeCdpSteps(cdp, [
        { type: 'touchStart', points: [{ id: 0, x: 200, y: 260 }] },
        { type: 'wait', ms: 16 },
        { type: 'touchMove', points: [{ id: 0, x: 200, y: 180 }] },
        { type: 'wait', ms: 16 },
        { type: 'touchMove', points: [{ id: 0, x: 200, y: 100 }] },
        { type: 'wait', ms: 140 },
        { type: 'touchEnd', points: [] },
        { type: 'wait', ms: 60 },
      ]);
      const y1 = (await waitScrollSettled(page)).scrollTop;
      expect(y1).toBeGreaterThan(y0 + 15);
      expect(await page.evaluate(() => (window as unknown as { __log: string[] }).__log)).toEqual([]);
    } finally {
      await cdp.detach().catch(() => {});
    }
  });

  test('handles stylus/pen barrel chords, touchCancel mid-gesture, detached targets, hidden visibilitychange, iframe crossing, native dragstart, and trackpad wheel/pinch', { tag: '@cdp' }, async ({ page }) => {
    await page.setViewportSize({ width: 460, height: 600 });
    await page.setContent(`<div id="root"></div>`);
    await page.addScriptTag({ content: bundleJs });

    const cdp = await page.context().newCDPSession(page);
    try {
      // 1. Stylus/pen drag with chorded barrel button (buttons: 1 -> 3 -> 2 -> 0)
      await page.evaluate(() => {
        const { dom, recognizers } = (window as unknown as { __G: { core: Record<string, (...a: unknown[]) => unknown>; dom: Record<string, (...a: unknown[]) => unknown>; recognizers: Record<string, (...a: unknown[]) => unknown> } }).__G;
        const root = document.getElementById('root') as HTMLElement;
        const box = document.createElement('div');
        box.id = 'pen-box';
        box.style.cssText = 'width:320px;height:180px;margin:16px;background:#e0f2fe;';
        root.replaceChildren(box);
        const log: string[] = [];
        (window as unknown as { __log: string[] }).__log = log;
        dom['attach']?.(box, {
          sensors: [dom['pointerSensor']?.({ allowedDeviceKinds: ['pen'] })],
          gestures: [recognizers['pan']?.({ axis: 'both', slopPx: 5 })],
          onEmit: (ev: { kind: string; state: string; isTrusted: boolean }) => {
            if (ev.isTrusted) log.push(`${ev.kind}:${ev.state}`);
          },
        });
      });

      const penBox = await page.locator('#pen-box').boundingBox();
      expect(penBox).not.toBeNull();
      const bx = penBox?.x ?? 16;
      const by = penBox?.y ?? 16;
      await executeCdpSteps(cdp, [
        { type: 'penMove', x: bx + 40, y: by + 90, button: 'none', buttons: 0, force: 0 },
        { type: 'penDown', x: bx + 40, y: by + 90, button: 'left', buttons: 1, force: 0.6 },
        { type: 'wait', ms: 16 },
        { type: 'penMove', x: bx + 110, y: by + 90, button: 'none', buttons: 3, force: 0.6 },
        { type: 'wait', ms: 16 },
        { type: 'penMove', x: bx + 160, y: by + 90, button: 'none', buttons: 2, force: 0.2 },
        { type: 'wait', ms: 16 },
        { type: 'penUp', x: bx + 160, y: by + 90, button: 'right', buttons: 0, force: 0 },
        { type: 'wait', ms: 30 },
      ]);
      const penLog = await page.evaluate(() => (window as unknown as { __log: string[] }).__log);
      expect(penLog).toContain('pan:began');
      expect(penLog).toContain('pan:ended');

      // 2. Real browser touchCancel mid-gesture across Pan, Hold, Pinch + recovery tap
      await page.evaluate(() => {
        const { core, dom, recognizers } = (window as unknown as { __G: { core: Record<string, (...a: unknown[]) => unknown>; dom: Record<string, (...a: unknown[]) => unknown>; recognizers: Record<string, (...a: unknown[]) => unknown> } }).__G;
        const root = document.getElementById('root') as HTMLElement;
        const box = document.createElement('div');
        box.id = 'cancel-box';
        box.style.cssText = 'width:320px;height:240px;margin:16px;background:#f1f5f9;';
        root.replaceChildren(box);
        const log: string[] = [];
        (window as unknown as { __log: string[] }).__log = log;
        dom['attach']?.(box, {
          sensors: [dom['pointerSensor']?.()],
          gestures: core['race']?.(
            recognizers['pan']?.({ axis: 'both', slopPx: 6, maxPointers: 1 }),
            recognizers['hold']?.({ delayMs: 90 }),
            recognizers['pinch']?.({ scaleSlop: 0.06 }),
            recognizers['tap']?.({}),
          ),
          onEmit: (ev: { kind: string; state: string }) => log.push(`${ev.kind}:${ev.state}`),
        });
      });

      await runCdpTrace(cdp, page, '#cancel-box', [
        { kind: 'down', id: 1, x: 60, y: 120, pointerType: 'touch' },
        { kind: 'wait', ms: 16 },
        { kind: 'move', id: 1, x: 150, y: 120, pointerType: 'touch' },
        { kind: 'wait', ms: 16 },
        { kind: 'cancel' },
      ], { autoRelease: false, settleMs: 30 });
      await runCdpTrace(cdp, page, '#cancel-box', [
        { kind: 'down', id: 2, x: 140, y: 120, pointerType: 'touch' },
        { kind: 'wait', ms: 130 },
        { kind: 'cancel' },
      ], { autoRelease: false, settleMs: 30 });
      await runCdpTrace(cdp, page, '#cancel-box', [
        { kind: 'down', id: 3, x: 120, y: 120, pointerType: 'touch' },
        { kind: 'down', id: 4, x: 180, y: 120, pointerType: 'touch' },
        { kind: 'wait', ms: 16 },
        { kind: 'move', id: 3, x: 80, y: 120, pointerType: 'touch' },
        { kind: 'move', id: 4, x: 220, y: 120, pointerType: 'touch' },
        { kind: 'wait', ms: 16 },
        { kind: 'cancel' },
      ], { autoRelease: false, settleMs: 30 });
      // Recovery tap after 3 cancels
      await runCdpTrace(cdp, page, '#cancel-box', [
        { kind: 'down', id: 5, x: 150, y: 120, pointerType: 'touch' },
        { kind: 'wait', ms: 25 },
        { kind: 'up', id: 5, x: 150, y: 120, pointerType: 'touch' },
      ], { settleMs: 40 });
      const cancelLog = await page.evaluate(() => (window as unknown as { __log: string[] }).__log);
      expect(cancelLog).toContain('pan:cancelled');
      expect(cancelLog).toContain('hold:cancelled');
      expect(cancelLog).toContain('pinch:cancelled');
      expect(cancelLog[cancelLog.length - 1]).toBe('tap:ended');

      // 2b. Hidden visibilitychange cancels an active touch drag without trailing move/end
      let visLog: string[] = [];
      try {
        await page.evaluate(() => {
          const w = window as unknown as { __log: string[]; __visRestored?: () => void };
          w.__log.length = 0;
          let hidden = false;
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            get: () => (hidden ? 'hidden' : 'visible'),
          });
          w.__visRestored = () => {
            delete (document as unknown as { visibilityState?: string }).visibilityState;
          };
          const box = document.getElementById('cancel-box') as HTMLElement;
          box.addEventListener('pointermove', () => {
            if (!hidden && w.__log.includes('pan:began')) {
              hidden = true;
              document.dispatchEvent(new Event('visibilitychange'));
            }
          });
        });
        await runCdpTrace(cdp, page, '#cancel-box', dragActions([40, 120], [200, 120], 'touch', 20), { settleMs: 30 });
        visLog = await page.evaluate(() => (window as unknown as { __log: string[] }).__log.slice());
      } finally {
        await page
          .evaluate(() => {
            (window as unknown as { __visRestored?: () => void }).__visRestored?.();
          })
          .catch(() => {});
      }
      expect(visLog).toContain('pan:began');
      expect(visLog).toContain('pan:cancelled');
      expect(visLog).not.toContain('pan:ended');

      // 3. Mid-drag element detachment + re-attach recovery
      await page.evaluate(() => {
        const { dom, recognizers } = (window as unknown as { __G: { core: Record<string, (...a: unknown[]) => unknown>; dom: Record<string, (...a: unknown[]) => unknown>; recognizers: Record<string, (...a: unknown[]) => unknown> } }).__G;
        const root = document.getElementById('root') as HTMLElement;
        const box = document.createElement('div');
        box.id = 'detach-box';
        box.style.cssText = 'width:320px;height:160px;margin:16px;background:#dcfce7;';
        root.replaceChildren(box);
        const log: string[] = [];
        (window as unknown as { __log: string[] }).__log = log;
        (window as unknown as { __box: HTMLElement }).__box = box;
        let detachOnStart = true;
        dom['attach']?.(box, {
          sensors: [dom['pointerSensor']?.()],
          gestures: [
            recognizers['pan']?.({
              axis: 'x',
              slopPx: 8,
              onStart: () => {
                if (detachOnStart) {
                  detachOnStart = false;
                  box.remove();
                }
              },
            }),
            recognizers['tap']?.({}),
          ],
          onEmit: (ev: { kind: string; state: string }) => log.push(`${ev.kind}:${ev.state}`),
        });
      });

      await runCdpTrace(cdp, page, '#detach-box', dragActions([40, 80], [200, 80], 'touch', 20), { settleMs: 40 });
      const detachLog = await page.evaluate(() => {
        const w = window as unknown as { __log: string[]; __box: HTMLElement };
        document.getElementById('root')?.appendChild(w.__box);
        return w.__log.slice();
      });
      expect(detachLog[0]).toBe('pan:began');
      expect(detachLog.some((e) => e === 'pan:cancelled' || e === 'pan:ended')).toBe(true);
      await runCdpTrace(cdp, page, '#detach-box', [
        { kind: 'down', id: 1, x: 100, y: 80, pointerType: 'touch' },
        { kind: 'wait', ms: 25 },
        { kind: 'up', id: 1, x: 100, y: 80, pointerType: 'touch' },
      ], { settleMs: 40 });
      const afterReattach = await page.evaluate(() => (window as unknown as { __log: string[] }).__log);
      expect(afterReattach[afterReattach.length - 1]).toBe('tap:ended');

      // 4. Native draggable / <a> / <img> dragstart suppression with Pan + same-origin iframe crossing
      await page.evaluate(() => {
        const { dom, recognizers } = (window as unknown as { __G: { core: Record<string, (...a: unknown[]) => unknown>; dom: Record<string, (...a: unknown[]) => unknown>; recognizers: Record<string, (...a: unknown[]) => unknown> } }).__G;
        const root = document.getElementById('root') as HTMLElement;
        const wrap = document.createElement('div');
        wrap.style.cssText = 'display:flex;gap:8px;margin:16px;';
        const surface = document.createElement('div');
        surface.id = 'drag-surface';
        surface.style.cssText = 'width:180px;height:120px;background:#fee2e2;padding:12px;';
        const draggable = document.createElement('div');
        draggable.draggable = true;
        draggable.style.cssText = 'width:140px;height:80px;background:#fca5a5;';
        surface.appendChild(draggable);
        const iframe = document.createElement('iframe');
        iframe.id = 'adj-frame';
        iframe.style.cssText = 'width:180px;height:120px;border:1px solid #64748b;';
        wrap.append(surface, iframe);
        root.replaceChildren(wrap);
        const log: string[] = [];
        (window as unknown as { __log: string[] }).__log = log;
        dom['attach']?.(surface, {
          sensors: [dom['pointerSensor']?.()],
          plugins: dom['standardPlugins']?.(),
          gestures: [recognizers['pan']?.({ axis: 'x', slopPx: 8 })],
          onEmit: (ev: { kind: string; state: string }) => log.push(`${ev.kind}:${ev.state}`),
        });
      });

      const sBox = await page.locator('#drag-surface').boundingBox();
      const fBox = await page.locator('#adj-frame').boundingBox();
      const sx = sBox?.x ?? 16;
      const sy = sBox?.y ?? 16;
      const fx = fBox?.x ?? 220;
      // Mouse drag starting on draggable child, committing deferred capture inside surface, then crossing into adjacent iframe
      await executeCdpSteps(cdp, [
        { type: 'mouseMove', x: sx + 30, y: sy + 50, button: 'none', buttons: 0 },
        { type: 'mouseDown', x: sx + 30, y: sy + 50, button: 'left', buttons: 1 },
        { type: 'wait', ms: 16 },
        { type: 'mouseMove', x: sx + 75, y: sy + 50, button: 'none', buttons: 1 },
        { type: 'wait', ms: 16 },
        { type: 'mouseMove', x: sx + 125, y: sy + 50, button: 'none', buttons: 1 },
        { type: 'wait', ms: 16 },
        { type: 'mouseMove', x: sx + 165, y: sy + 50, button: 'none', buttons: 1 },
        { type: 'wait', ms: 16 },
        { type: 'mouseMove', x: fx + 90, y: sy + 50, button: 'none', buttons: 1 },
        { type: 'wait', ms: 16 },
        { type: 'mouseUp', x: fx + 90, y: sy + 50, button: 'left', buttons: 0 },
        { type: 'wait', ms: 30 },
      ]);
      const dragLog = await page.evaluate(() => (window as unknown as { __log: string[] }).__log);
      expect(dragLog[0]).toBe('pan:began');
      expect(dragLog[dragLog.length - 1]).toBe('pan:ended');
      expect(dragLog).not.toContain('pan:cancelled');

      // 5. Real Chromium CDP trackpad mouseWheel pan + ctrlKey pinch
      await page.evaluate(() => {
        const { core, dom, recognizers } = (window as unknown as { __G: { core: Record<string, (...a: unknown[]) => unknown>; dom: Record<string, (...a: unknown[]) => unknown>; recognizers: Record<string, (...a: unknown[]) => unknown> } }).__G;
        const root = document.getElementById('root') as HTMLElement;
        const wheelBox = document.createElement('div');
        wheelBox.id = 'wheel-box';
        wheelBox.style.cssText = 'width:320px;height:200px;margin:16px;background:#ede9fe;';
        root.replaceChildren(wheelBox);
        const log: Array<{ kind: string; state: string; isTrusted: boolean; scale?: number }> = [];
        (window as unknown as { __wlog: typeof log }).__wlog = log;
        dom['attach']?.(wheelBox, {
          sensors: [dom['trackpadSensor']?.({ idleTimeoutMs: 100 })],
          gestures: core['simultaneous']?.(
            recognizers['pan']?.({ axis: 'both' }),
            recognizers['pinch']?.({}),
          ),
          onEmit: (ev: { kind: string; state: string; isTrusted: boolean; payload?: { scale?: number } }) => {
            log.push({
              kind: ev.kind,
              state: ev.state,
              isTrusted: ev.isTrusted,
              ...(ev.payload?.scale !== undefined ? { scale: ev.payload.scale } : {}),
            });
          },
        });
      });

      await runCdpTrace(cdp, page, '#wheel-box', [
        { kind: 'wheel', x: 160, y: 100, deltaX: 25, deltaY: -15, ctrlKey: false },
        { kind: 'wait', ms: 20 },
        { kind: 'wheel', x: 160, y: 100, deltaX: 30, deltaY: -20, ctrlKey: false },
        { kind: 'wait', ms: 160 },
        { kind: 'wheel', x: 160, y: 100, deltaX: 0, deltaY: -35, ctrlKey: true },
        { kind: 'wait', ms: 20 },
        { kind: 'wheel', x: 160, y: 100, deltaX: 0, deltaY: -35, ctrlKey: true },
        { kind: 'wait', ms: 160 },
      ], { autoRelease: false });

      const wlog = await page.evaluate(
        () => (window as unknown as { __wlog: Array<{ kind: string; state: string; isTrusted: boolean; scale?: number }> }).__wlog,
      );
      expect(wlog.some((e) => e.kind === 'pan' && e.state === 'began' && e.isTrusted)).toBe(true);
      expect(wlog.some((e) => e.kind === 'pan' && e.state === 'ended')).toBe(true);
      const pinchEnd = wlog.find((e) => e.kind === 'pinch' && e.state === 'ended');
      expect(pinchEnd?.scale).toBeGreaterThan(1.4);
    } finally {
      await cdp.detach().catch(() => {});
    }
  });

  test('hybrid touch -> immediate mouse interleaving never triggers stuck touch mute and supports CDP touch emulation', { tag: '@cdp' }, async ({ page }) => {
    await page.setViewportSize({ width: 460, height: 420 });
    await page.setContent(`<div id="hybrid" style="width:360px;height:220px;margin:20px;background:#f1f5f9;"></div>`);
    await page.addScriptTag({ content: bundleJs });

    await page.evaluate(() => {
      const { dom, recognizers } = (window as unknown as { __G: { core: Record<string, (...a: unknown[]) => unknown>; dom: Record<string, (...a: unknown[]) => unknown>; recognizers: Record<string, (...a: unknown[]) => unknown> } }).__G;
      const el = document.getElementById('hybrid') as HTMLElement;
      const log: Array<{ kind: string; state: string; deviceKind?: string }> = [];
      (window as unknown as { __hlog: typeof log }).__hlog = log;
      dom['attach']?.(el, {
        sensors: [dom['pointerSensor']?.()],
        gestures: [
          recognizers['pan']?.({ axis: 'both', slopPx: 6 }),
          recognizers['tap']?.({}),
        ],
        onEmit: (ev: { kind: string; state: string; payload?: { deviceKind?: string } }) => {
          log.push({
            kind: ev.kind,
            state: ev.state,
            ...(ev.payload?.deviceKind !== undefined ? { deviceKind: ev.payload.deviceKind } : {}),
          });
        },
      });
    });

    const cdp = await page.context().newCDPSession(page);
    try {
      await enableCdpTouch(cdp, 5);
      // 1. Touch tap
      await runCdpTrace(cdp, page, '#hybrid', [
        { kind: 'down', id: 1, x: 90, y: 110, pointerType: 'touch' },
        { kind: 'wait', ms: 20 },
        { kind: 'up', id: 1, x: 90, y: 110, pointerType: 'touch' },
      ], { settleMs: 20 });

      // 2. Immediately follow with real mouse tap & mouse pan (0ms cooldown!) — must not be muted
      await runCdpTrace(cdp, page, '#hybrid', [
        { kind: 'down', id: 2, x: 140, y: 110, pointerType: 'mouse' },
        { kind: 'wait', ms: 16 },
        { kind: 'up', id: 2, x: 140, y: 110, pointerType: 'mouse' },
      ], { settleMs: 10 });
      await runCdpTrace(cdp, page, '#hybrid', dragActions([60, 120], [220, 120], 'mouse', 20), { settleMs: 20 });

      const log = await page.evaluate(
        () => (window as unknown as { __hlog: Array<{ kind: string; state: string; deviceKind?: string }> }).__hlog,
      );
      expect(log.some((e) => e.kind === 'tap' && e.state === 'ended' && e.deviceKind === 'touch')).toBe(true);
      expect(log.some((e) => e.kind === 'tap' && e.state === 'ended' && e.deviceKind === 'mouse')).toBe(true);
      expect(log.some((e) => e.kind === 'pan' && e.state === 'ended' && e.deviceKind === 'mouse')).toBe(true);
    } finally {
      await cdp.detach().catch(() => {});
    }
  });

  test('post-drag click suppression suppresses stray child <button> click, disarms after off-target up, and preserves keyboard Enter', async ({ page }) => {
    await page.setViewportSize({ width: 500, height: 400 });
    await page.setContent(`
      <div id="surface" style="width:360px;height:180px;margin:20px;background:#e2e8f0;padding:16px;">
        <button id="child-btn" type="button" style="width:260px;height:60px;">Action</button>
      </div>
      <div id="outside" style="width:360px;height:80px;margin:20px;background:#f8fafc;">Outside</div>
    `);
    await page.addScriptTag({ content: bundleJs });

    await page.evaluate(() => {
      const { dom, recognizers } = (window as unknown as { __G: { core: Record<string, (...a: unknown[]) => unknown>; dom: Record<string, (...a: unknown[]) => unknown>; recognizers: Record<string, (...a: unknown[]) => unknown> } }).__G;
      const surface = document.getElementById('surface') as HTMLElement;
      const btn = document.getElementById('child-btn') as HTMLButtonElement;
      const w = window as unknown as { __clicks: number; __pans: number };
      w.__clicks = 0;
      w.__pans = 0;
      btn.addEventListener('click', () => { w.__clicks++; });
      dom['attach']?.(surface, {
        sensors: [dom['pointerSensor']?.()],
        plugins: dom['standardPlugins']?.(),
        gestures: [
          recognizers['pan']?.({ axis: 'x', slopPx: 8, onEnd: () => { w.__pans++; } }),
          recognizers['tap']?.({}),
        ],
      });
    });

    const btnBox = await page.locator('#child-btn').boundingBox();
    const outBox = await page.locator('#outside').boundingBox();
    expect(btnBox).not.toBeNull();
    expect(outBox).not.toBeNull();
    const bx = (btnBox?.x ?? 36) + 30;
    const by = (btnBox?.y ?? 36) + 30;

    // 1. Clean click on child button fires click normally
    await page.mouse.click(bx, by);
    expect(await page.evaluate(() => (window as unknown as { __clicks: number }).__clicks)).toBe(1);

    // 2. Drag > slop starting AND ending on child button -> pan completes, stray post-drag click is suppressed
    await page.mouse.move(bx, by);
    await page.mouse.down();
    await page.mouse.move(bx + 120, by, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(30);
    const afterDrag = await page.evaluate(() => ({
      clicks: (window as unknown as { __clicks: number }).__clicks,
      pans: (window as unknown as { __pans: number }).__pans,
    }));
    expect(afterDrag.pans).toBe(1);
    expect(afterDrag.clicks).toBe(1);

    // 3. Drag > slop and release OUTSIDE surface (no click synthesized on surface) -> setTimeout(0) disarms cleanly, next clean click works
    await page.mouse.move(bx, by);
    await page.mouse.down();
    await page.mouse.move(bx + 80, by, { steps: 6 });
    await page.mouse.move((outBox?.x ?? 40) + 100, (outBox?.y ?? 250) + 30, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(30);
    await page.mouse.click(bx, by);
    expect(await page.evaluate(() => (window as unknown as { __clicks: number }).__clicks)).toBe(2);

    // 4. Keyboard Enter activation on focused child button still fires click
    await page.locator('#child-btn').focus();
    await page.keyboard.press('Enter');
    expect(await page.evaluate(() => (window as unknown as { __clicks: number }).__clicks)).toBe(3);
  });

  test('RootSelectionLock blocks sibling text selection during drag and selectionArbiterPlugin yields on active selection', async ({ page, browserName }) => {
    await page.setViewportSize({ width: 500, height: 420 });
    await page.setContent(`
      <p id="sibling-text" style="margin:16px;font-size:16px;">Sibling selectable paragraph outside drag surface.</p>
      <div id="sel-surface" style="width:360px;height:140px;margin:16px;padding:16px;background:#e0f2fe;">
        <span id="inner-text">Selectable phrase inside surface</span>
      </div>
    `);
    await page.addScriptTag({ content: bundleJs });

    await page.evaluate(() => {
      const { dom, recognizers } = (window as unknown as { __G: { core: Record<string, (...a: unknown[]) => unknown>; dom: Record<string, (...a: unknown[]) => unknown>; recognizers: Record<string, (...a: unknown[]) => unknown> } }).__G;
      const surface = document.getElementById('sel-surface') as HTMLElement;
      const w = window as unknown as { __panStarts: number; __rootLockedDuringMove: boolean };
      w.__panStarts = 0;
      w.__rootLockedDuringMove = false;
      dom['attach']?.(surface, {
        sensors: [dom['pointerSensor']?.()],
        plugins: [...(dom['standardPlugins']?.() as unknown[]), dom['selectionArbiterPlugin']?.()],
        gestures: [
          recognizers['pan']?.({
            axis: 'x',
            slopPx: 8,
            onStart: () => { w.__panStarts++; },
            onChange: () => {
              const s = document.documentElement.style;
              if (s.getPropertyValue('user-select') === 'none' || s.getPropertyValue('-webkit-user-select') === 'none') {
                w.__rootLockedDuringMove = true;
              }
            },
          }),
        ],
      });
    });

    const sBox = await page.locator('#sel-surface').boundingBox();
    const pBox = await page.locator('#sibling-text').boundingBox();
    const tBox = await page.locator('#inner-text').boundingBox();
    expect(sBox).not.toBeNull();
    expect(pBox).not.toBeNull();
    expect(tBox).not.toBeNull();

    // 1. Drag from empty surface whitespace sweeping across sibling text -> RootSelectionLock engages & prevents sibling text highlight, then restores
    await page.mouse.move((sBox?.x ?? 20) + 40, (sBox?.y ?? 80) + 110);
    await page.mouse.down();
    await page.mouse.move((sBox?.x ?? 20) + 140, (sBox?.y ?? 80) + 110, { steps: 6 });
    await page.mouse.move((pBox?.x ?? 20) + 200, (pBox?.y ?? 20) + 10, { steps: 6 });
    await page.mouse.up();

    const lockRes = await page.evaluate(() => ({
      panStarts: (window as unknown as { __panStarts: number }).__panStarts,
      rootLockedDuringMove: (window as unknown as { __rootLockedDuringMove: boolean }).__rootLockedDuringMove,
      rootUserSelectAfter: document.documentElement.style.getPropertyValue('user-select'),
      selectedText: window.getSelection()?.toString() ?? '',
    }));
    expect(lockRes.panStarts).toBe(1);
    expect(lockRes.rootLockedDuringMove).toBe(true);
    expect(lockRes.rootUserSelectAfter).toBe('');
    expect(lockRes.selectedText).toBe('');

    // 2. Dragging directly on rendered text glyphs yields to native text selection (real caretPositionFromPoint / caretRangeFromPoint)
    const tx = (tBox?.x ?? 32) + 8;
    const ty = (tBox?.y ?? 96) + (tBox?.height ?? 16) / 2;
    await page.mouse.move(tx, ty);
    await page.mouse.down();
    await page.mouse.move(tx + 120, ty, { steps: 6 });
    await page.mouse.up();
    const afterGlyphDrag = await page.evaluate(() => ({
      panStarts: (window as unknown as { __panStarts: number }).__panStarts,
      selectedText: window.getSelection()?.toString() ?? '',
    }));
    expect(afterGlyphDrag.panStarts).toBe(1);
    expect(afterGlyphDrag.selectedText.length).toBeGreaterThan(2);

    // 3. Touch within the 44px selection-handle zone around an active selection yields (Chromium CDP), and mouse inside the selected rect yields
    if (browserName === 'chromium') {
      const cdp = await page.context().newCDPSession(page);
      try {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [{ x: Math.round(tx + 20), y: Math.round(ty + 20), id: 1 }],
        });
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: Math.round(tx + 140), y: Math.round(ty + 20), id: 1 }],
        });
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchEnd',
          touchPoints: [],
        });
      } finally {
        await cdp.detach().catch(() => {});
      }
    }
    await page.mouse.move(tx + 20, ty);
    await page.mouse.down();
    await page.mouse.move(tx + 140, ty, { steps: 6 });
    await page.mouse.up();
    expect(await page.evaluate(() => (window as unknown as { __panStarts: number }).__panStarts)).toBe(1);

    // 4. Collapsing selection and dragging empty surface whitespace resumes normal panning
    await page.evaluate(() => {
      window.getSelection()?.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
    });
    if (browserName === 'webkit') {
      // WebKit's native text-drag swallows the preceding mouseup; send a no-op release on whitespace to resync button state
      await page.mouse.move((sBox?.x ?? 20) + 40, (sBox?.y ?? 80) + 110);
      await page.mouse.down();
      await page.mouse.up();
    }
    await page.mouse.move((sBox?.x ?? 20) + 40, (sBox?.y ?? 80) + 110);
    await page.mouse.down();
    await page.mouse.move((sBox?.x ?? 20) + 180, (sBox?.y ?? 80) + 110, { steps: 6 });
    await page.mouse.up();
    expect(await page.evaluate(() => (window as unknown as { __panStarts: number }).__panStarts)).toBe(2);
  });

  test('same-origin <iframe> adoptNode() + handle.adopt() cancels active drag and resumes recognition inside iframe', async ({ page, browserName }) => {
    await page.setViewportSize({ width: 560, height: 420 });
    await page.setContent(`
      <div id="host" style="width:220px;height:140px;margin:16px;">
        <div id="adopt-el" style="width:180px;height:100px;background:#bfdbfe;">Adopt me</div>
      </div>
      <iframe id="dest-frame" srcdoc="<body style='margin:0;padding:12px;background:#fef9c3;height:100%;'></body>" style="width:320px;height:180px;margin:16px;border:1px solid #94a3b8;"></iframe>
    `);
    await page.addScriptTag({ content: bundleJs });

    await page.evaluate(() => {
      const { dom, recognizers } = (window as unknown as { __G: { core: Record<string, (...a: unknown[]) => unknown>; dom: Record<string, (...a: unknown[]) => unknown>; recognizers: Record<string, (...a: unknown[]) => unknown> } }).__G;
      const el = document.getElementById('adopt-el') as HTMLElement;
      const log: string[] = [];
      const w = window as unknown as { __alog: string[]; __adoptHandle: { adopt(): void; dispose(): void } };
      w.__alog = log;
      w.__adoptHandle = dom['attach']?.(el, {
        sensors: [dom['pointerSensor']?.()],
        plugins: dom['standardPlugins']?.(),
        gestures: [recognizers['pan']?.({ axis: 'both', slopPx: 6 })],
        onEmit: (ev: { kind: string; state: string }) => log.push(`${ev.kind}:${ev.state}`),
      }) as { adopt(): void; dispose(): void };
    });

    const elBox = await page.locator('#adopt-el').boundingBox();
    expect(elBox).not.toBeNull();
    const ex = (elBox?.x ?? 20) + 30;
    const ey = (elBox?.y ?? 20) + 50;

    // 1. Start drag in parent document
    await page.mouse.move(ex, ey);
    await page.mouse.down();
    await page.mouse.move(ex + 60, ey, { steps: 5 });

    // 2. Adopt node into same-origin iframe mid-drag and call handle.adopt()
    const adoptCheck = await page.evaluate(() => {
      const w = window as unknown as { __alog: string[]; __adoptHandle: { adopt(): void } };
      const el = document.getElementById('adopt-el') as HTMLElement;
      const frame = document.getElementById('dest-frame') as HTMLIFrameElement;
      const fdoc = frame.contentDocument as Document;
      const adopted = fdoc.adoptNode(el);
      fdoc.body.appendChild(adopted);
      w.__adoptHandle.adopt();
      return {
        log: w.__alog.slice(),
        parentUserSelect: document.documentElement.style.getPropertyValue('user-select'),
      };
    });
    await page.mouse.up();
    expect(adoptCheck.log).toContain('pan:began');
    expect(adoptCheck.log).toContain('pan:cancelled');
    expect(adoptCheck.parentUserSelect).toBe('');

    // 3. Drag the adopted element inside the iframe using real mouse events -> pan completes cleanly
    const frameBox = await page.locator('#dest-frame').boundingBox();
    expect(frameBox).not.toBeNull();
    const fx = (frameBox?.x ?? 20) + 40;
    const fy = (frameBox?.y ?? 180) + 50;
    if (browserName === 'webkit') {
      // WebKit drops the mouseup after adoptNode() detaches a captured target; resync button state before dragging in iframe
      await page.mouse.move(fx, fy);
      await page.mouse.down();
      await page.mouse.up();
    }
    await page.evaluate(() => { (window as unknown as { __alog: string[] }).__alog.length = 0; });
    await page.mouse.move(fx, fy);
    await page.mouse.down();
    await page.mouse.move(fx + 100, fy, { steps: 6 });
    await page.mouse.up();

    const postAdoptLog = await page.evaluate(() => (window as unknown as { __alog: string[] }).__alog);
    expect(postAdoptLog).toContain('pan:began');
    expect(postAdoptLog).toContain('pan:ended');
  });

  test('Element.moveBefore() preserves active drag + capture via connectedMoveCallback, and inside-popover drag-out keeps popover open', async ({ page }) => {
    await page.setViewportSize({ width: 540, height: 480 });
    await page.setContent(`
      <div id="slot-a" style="width:240px;height:120px;margin:12px;border:1px dashed #94a3b8;"></div>
      <div id="slot-b" style="width:240px;height:120px;margin:12px;border:1px dashed #94a3b8;"></div>
      <div id="inner-pop" popover="auto" style="width:180px;height:100px;padding:12px;margin:180px auto 0;">
        <div id="pop-drag" style="width:150px;height:70px;background:#fed7aa;">Drag out</div>
      </div>
    `);
    await page.addScriptTag({ content: bundleJs });

    const supportsMoveBefore = await page.evaluate(
      () => typeof (Element.prototype as Element & { moveBefore?: unknown }).moveBefore === 'function',
    );

    await page.evaluate(() => {
      const { dom, recognizers } = (window as unknown as { __G: { core: Record<string, (...a: unknown[]) => unknown>; dom: Record<string, (...a: unknown[]) => unknown>; recognizers: Record<string, (...a: unknown[]) => unknown> } }).__G;
      const w = window as unknown as {
        __moveCallbacks: number;
        __disconnectCallbacks: number;
        __movedLog: string[];
        __capturedAfterMove: boolean;
        __popLog: string[];
      };
      w.__moveCallbacks = 0;
      w.__disconnectCallbacks = 0;
      w.__movedLog = [];
      w.__capturedAfterMove = false;
      w.__popLog = [];

      class MoveableSurface extends HTMLElement {
        connectedMoveCallback() { w.__moveCallbacks++; }
        disconnectedCallback() { w.__disconnectCallbacks++; }
      }
      customElements.define('x-moveable-surface', MoveableSurface);

      const card = document.createElement('x-moveable-surface');
      card.id = 'move-card';
      card.style.cssText = 'display:block;width:200px;height:90px;background:#bbf7d0;';
      document.getElementById('slot-a')?.appendChild(card);

      let moved = false;
      let activePointerId = 1;
      card.addEventListener('pointerdown', (ev) => {
        activePointerId = ev.pointerId;
      });
      dom['attach']?.(card, {
        sensors: [dom['pointerSensor']?.()],
        gestures: [
          recognizers['pan']?.({
            axis: 'both',
            slopPx: 6,
            onStart: () => {
              if (!moved && typeof (Element.prototype as Element & { moveBefore?: unknown }).moveBefore === 'function') {
                moved = true;
                (document.getElementById('slot-b') as HTMLElement & { moveBefore(n: Node, ref: Node | null): void }).moveBefore(card, null);
                w.__capturedAfterMove = card.hasPointerCapture(activePointerId);
              }
            },
          }),
        ],
        onEmit: (ev: { kind: string; state: string }) => w.__movedLog.push(`${ev.kind}:${ev.state}`),
      });

      const popDrag = document.getElementById('pop-drag') as HTMLElement;
      dom['attach']?.(popDrag, {
        sensors: [dom['pointerSensor']?.()],
        plugins: dom['standardPlugins']?.(),
        gestures: [recognizers['pan']?.({ axis: 'x', slopPx: 6 })],
        onEmit: (ev: { kind: string; state: string }) => w.__popLog.push(`${ev.kind}:${ev.state}`),
      });
    });

    // 1. Active drag across Element.moveBefore()
    const cardBox = await page.locator('#move-card').boundingBox();
    expect(cardBox).not.toBeNull();
    const cx = (cardBox?.x ?? 20) + 30;
    const cy = (cardBox?.y ?? 20) + 45;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + 60, cy, { steps: 5 });
    await page.mouse.move(cx + 120, cy, { steps: 5 });
    await page.mouse.up();

    const moveRes = await page.evaluate(() => {
      const w = window as unknown as {
        __moveCallbacks: number;
        __disconnectCallbacks: number;
        __movedLog: string[];
        __capturedAfterMove: boolean;
      };
      return {
        moveCallbacks: w.__moveCallbacks,
        disconnectCallbacks: w.__disconnectCallbacks,
        log: w.__movedLog,
        capturedAfterMove: w.__capturedAfterMove,
        parentId: document.getElementById('move-card')?.parentElement?.id,
      };
    });
    expect(moveRes.log).toContain('pan:began');
    expect(moveRes.log).toContain('pan:ended');
    expect(moveRes.log).not.toContain('pan:cancelled');
    if (supportsMoveBefore) {
      expect(moveRes.parentId).toBe('slot-b');
      expect(moveRes.moveCallbacks).toBe(1);
      expect(moveRes.disconnectCallbacks).toBe(0);
      expect(moveRes.capturedAfterMove).toBe(true);
    }

    // 2. Inside-popover drag crossing outside popover bounds completes drag without closing popover
    await page.evaluate(() => {
      (document.getElementById('inner-pop') as HTMLElement & { showPopover(): void }).showPopover();
    });
    await expect(page.locator('#inner-pop')).toBeVisible();
    const pBox = await page.locator('#pop-drag').boundingBox();
    expect(pBox).not.toBeNull();
    const px = (pBox?.x ?? 180) + 40;
    const py = (pBox?.y ?? 200) + 35;
    await page.mouse.move(px, py);
    await page.mouse.down();
    await page.mouse.move(px + 220, py, { steps: 10 });
    await page.mouse.up();

    const popRes = await page.evaluate(() => ({
      log: (window as unknown as { __popLog: string[] }).__popLog,
      popOpen: document.getElementById('inner-pop')?.matches(':popover-open') ?? false,
    }));
    expect(popRes.log).toContain('pan:began');
    expect(popRes.log).toContain('pan:ended');
    expect(popRes.popOpen).toBe(true);
  });
});
