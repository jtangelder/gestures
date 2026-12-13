import { expect, test } from '@playwright/test';
import {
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
  test('recognizes real trusted gestures across open/closed Shadow DOM (<slot>), SVG, CSS transform, and CSS zoom', async ({ page }) => {
    await page.setViewportSize({ width: 420, height: 680 });
    await page.setContent(`<div id="root"></div>`);
    await page.addScriptTag({ content: bundleJs });

    const cdp = await page.context().newCDPSession(page);
    try {
      // 1. Open Shadow DOM + <slot> light-DOM child
      await page.evaluate(() => {
        const { dom, recognizers } = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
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
          const { dom, recognizers } = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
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
      await cdp.detach();
    }
  });

  test('isolates RTL horizontal scroll and root-document window.scrollY alongside orthogonal Pan', async ({ page }) => {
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
        const { dom, recognizers } = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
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
      const log = await page.evaluate(() => (window as unknown as { __log: string[] }).__log);
      expect(log).toContain('pan:began');
      expect(log).toContain('pan:ended');

      // Root-document page scroll with horizontal Pan
      await page.setContent(`
        <div id="page-target" style="width:320px;height:2000px;margin:0 auto;background:#f8fafc;"></div>
      `);
      await page.addScriptTag({ content: bundleJs });
      await page.evaluate(() => {
        const { dom, recognizers } = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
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
      await cdp.detach();
    }
  });

  test('handles stylus/pen barrel chords, touchCancel mid-gesture, detached targets, hidden visibilitychange, iframe crossing, native dragstart, and trackpad wheel/pinch', async ({ page }) => {
    await page.setViewportSize({ width: 460, height: 600 });
    await page.setContent(`<div id="root"></div>`);
    await page.addScriptTag({ content: bundleJs });

    const cdp = await page.context().newCDPSession(page);
    try {
      // 1. Stylus/pen drag with chorded barrel button (buttons: 1 -> 3 -> 2 -> 0)
      await page.evaluate(() => {
        const { dom, recognizers } = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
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
        const { core, dom, recognizers } = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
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
            recognizers['pinch']?.({ scaleThreshold: 0.06 }),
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
      await page.evaluate(() => {
        const w = window as unknown as { __log: string[]; __visRestored?: () => void };
        w.__log.length = 0;
        const origDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
        let hidden = false;
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => (hidden ? 'hidden' : 'visible'),
        });
        w.__visRestored = () => {
          if (origDesc) Object.defineProperty(document, 'visibilityState', origDesc);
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
      const visLog = await page.evaluate(() => {
        const w = window as unknown as { __log: string[]; __visRestored?: () => void };
        w.__visRestored?.();
        return w.__log.slice();
      });
      expect(visLog).toContain('pan:began');
      expect(visLog).toContain('pan:cancelled');
      expect(visLog).not.toContain('pan:ended');

      // 3. Mid-drag element detachment (W5) + re-attach recovery + hidden visibilitychange
      await page.evaluate(() => {
        const { dom, recognizers } = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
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
        const { dom, recognizers } = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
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
        const { core, dom, recognizers } = (window as unknown as { __G: Record<string, Record<string, (...a: unknown[]) => unknown>> }).__G;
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
            log.push({ kind: ev.kind, state: ev.state, isTrusted: ev.isTrusted, scale: ev.payload?.scale });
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
      await cdp.detach();
    }
  });
});
