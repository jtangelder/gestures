import { expect, test } from '@playwright/test';
import { getGesturesBrowserBundle } from '../harness/cdp-driver.js';

let bundleJs = '';

test.beforeAll(async () => {
  bundleJs = await getGesturesBrowserBundle();
});

test.describe('Cross-Browser Engine Quirk Matrix (Blink, Gecko, WebKit)', () => {
  test('emits CSS touch-action values accepted by Blink, Gecko, and WebKit CSS parsers', async ({ page }) => {
    await page.setContent(`
      <div id="pan-x" style="width:120px;height:60px;"></div>
      <div id="pan-y" style="width:120px;height:60px;"></div>
      <div id="pan-x-wcag" style="width:120px;height:60px;"></div>
      <div id="tap-only" style="width:120px;height:60px;"></div>
      <div id="pinch-all" style="width:120px;height:60px;"></div>
    `);
    await page.addScriptTag({ content: bundleJs });

    const computed = await page.evaluate(() => {
      const { dom, recognizers } = (window as unknown as { __G: { core: Record<string, (...a: unknown[]) => unknown>; dom: Record<string, (...a: unknown[]) => unknown>; recognizers: Record<string, (...a: unknown[]) => unknown> } }).__G;
      const handles = [
        dom['attachSurface']?.(document.getElementById('pan-x') as HTMLElement, { gestures: [recognizers['pan']?.({ axis: 'x' })] }),
        dom['attachSurface']?.(document.getElementById('pan-y') as HTMLElement, { gestures: [recognizers['pan']?.({ axis: 'y' })] }),
        dom['attachSurface']?.(document.getElementById('pan-x-wcag') as HTMLElement, {
          gestures: [recognizers['pan']?.({ axis: 'x', preservePinchZoom: true })],
        }),
        dom['attachSurface']?.(document.getElementById('tap-only') as HTMLElement, { gestures: [recognizers['tap']?.({ taps: 2 })] }),
        dom['attachSurface']?.(document.getElementById('pinch-all') as HTMLElement, { gestures: [recognizers['pinch']?.({})] }),
      ] as Array<{ dispose(): void }>;

      const read = (id: string) => getComputedStyle(document.getElementById(id) as HTMLElement).touchAction;
      const beforeDispose = {
        panX: read('pan-x'),
        panY: read('pan-y'),
        panXWcag: read('pan-x-wcag'),
        tapOnly: read('tap-only'),
        pinchAll: read('pinch-all'),
      };
      for (const h of handles) h?.dispose();
      const afterDispose = {
        panX: read('pan-x'),
        pinchAll: read('pinch-all'),
      };
      return { beforeDispose, afterDispose };
    });

    expect(computed.beforeDispose.panX).toBe('pan-y');
    expect(computed.beforeDispose.panY).toBe('pan-x');
    // Token order in getComputedStyle().touchAction can canonicalize to either "pan-y pinch-zoom" or "pinch-zoom pan-y"
    expect(computed.beforeDispose.panXWcag.split(/\s+/).sort()).toEqual(['pan-y', 'pinch-zoom']);
    expect(computed.beforeDispose.tapOnly).toBe('manipulation');
    expect(computed.beforeDispose.pinchAll).toBe('none');
    expect(computed.afterDispose.panX).toBe('auto');
    expect(computed.afterDispose.pinchAll).toBe('auto');
  });

  test('recognizes trusted pointer gestures across open/closed Shadow DOM (<slot>), SVG, CSS 2D transform, and CSS zoom', async ({ page }) => {
    await page.setViewportSize({ width: 460, height: 640 });
    await page.setContent(`<div id="root"></div>`);
    await page.addScriptTag({ content: bundleJs });

    const variants = ['shadow-open', 'shadow-closed', 'svg', 'transformed', 'zoom'] as const;
    for (const variant of variants) {
      await page.evaluate((v) => {
        const { dom, recognizers } = (window as unknown as { __G: { core: Record<string, (...a: unknown[]) => unknown>; dom: Record<string, (...a: unknown[]) => unknown>; recognizers: Record<string, (...a: unknown[]) => unknown> } }).__G;
        const root = document.getElementById('root') as HTMLElement;
        root.replaceChildren();
        const wrap = document.createElement('div');
        wrap.id = 'target-box';
        wrap.style.cssText =
          v === 'zoom'
            ? 'width:200px;height:140px;margin:20px;background:#fef3c7;zoom:1.5;'
            : v === 'transformed'
              ? 'width:240px;height:160px;margin:32px;background:#fde68a;transform:scale(1.15) rotate(6deg);'
              : 'width:260px;height:140px;margin:20px;background:#e0e7ff;';
        let attachEl: Element = wrap;
        if (v === 'shadow-open') {
          const slotted = document.createElement('div');
          slotted.style.cssText = 'width:100%;height:100%;background:#dbeafe;';
          wrap.appendChild(slotted);
          const sr = wrap.attachShadow({ mode: 'open' });
          const inner = document.createElement('div');
          inner.style.cssText = 'width:100%;height:100%;';
          inner.innerHTML = '<slot></slot>';
          sr.appendChild(inner);
          attachEl = inner;
        } else if (v === 'shadow-closed') {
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
          const rect = document.createElementNS(ns, 'rect');
          rect.setAttribute('width', '260');
          rect.setAttribute('height', '140');
          rect.setAttribute('fill', '#93c5fd');
          g.appendChild(rect);
          svg.appendChild(g);
          wrap.appendChild(svg);
          attachEl = svg;
        }
        root.appendChild(wrap);
        const log: string[] = [];
        (window as unknown as { __xlog: string[] }).__xlog = log;
        dom['attach']?.(attachEl, {
          sensors: [dom['pointerSensor']?.()],
          gestures: [recognizers['pan']?.({ axis: 'x', slopPx: 8 }), recognizers['tap']?.({})],
          onEmit: (ev: { kind: string; state: string; isTrusted: boolean }) => {
            if (ev.isTrusted) log.push(`${ev.kind}:${ev.state}`);
          },
        });
      }, variant);

      const box = await page.locator('#target-box').boundingBox();
      expect(box, `boundingBox for ${variant}`).not.toBeNull();
      const cx = (box?.x ?? 40) + (box?.width ?? 200) * 0.25;
      const cy = (box?.y ?? 40) + (box?.height ?? 140) * 0.5;

      // Trusted click -> tap:ended
      await page.mouse.click(cx, cy);
      // Trusted drag -> pan:began + pan:ended
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      await page.mouse.move(cx + 120, cy, { steps: 6 });
      await page.mouse.up();

      const log = await page.evaluate(() => (window as unknown as { __xlog: string[] }).__xlog);
      expect(log, `variant=${variant}`).toContain('tap:ended');
      expect(log, `variant=${variant}`).toContain('pan:began');
      expect(log, `variant=${variant}`).toContain('pan:ended');
    }
  });

  test('suppresses native dragstart on draggable children and locks/restores user-select across active drags', async ({ page }) => {
    await page.setContent(`
      <div id="surface" style="width:360px;height:140px;margin:20px;padding:16px;background:#f1f5f9;">
        <a id="drag-link" href="#demo" draggable="true" style="display:inline-block;padding:16px 24px;background:#cbd5e1;">Draggable link</a>
      </div>
    `);
    await page.addScriptTag({ content: bundleJs });

    await page.evaluate(() => {
      const { dom, recognizers } = (window as unknown as { __G: { core: Record<string, (...a: unknown[]) => unknown>; dom: Record<string, (...a: unknown[]) => unknown>; recognizers: Record<string, (...a: unknown[]) => unknown> } }).__G;
      const surface = document.getElementById('surface') as HTMLElement;
      const state = {
        panEnded: false,
        panMaxX: 0,
        dragStartPrevented: [] as boolean[],
        lockedDuringDrag: false,
      };
      (window as unknown as { __dragState: typeof state }).__dragState = state;
      dom['attachSurface']?.(surface, {
        gestures: [
          recognizers['pan']?.({
            axis: 'x',
            slopPx: 6,
            onChange: (p: { totalX: number }) => {
              state.panMaxX = Math.max(state.panMaxX, p.totalX);
              const cs = getComputedStyle(surface);
              if (cs.userSelect === 'none' || cs.getPropertyValue('-webkit-user-select') === 'none') {
                state.lockedDuringDrag = true;
              }
            },
            onEnd: () => {
              state.panEnded = true;
            },
          }),
        ],
      });
      // Register after attachSurface so we observe policy's preventDefault()
      surface.addEventListener('dragstart', (ev) => {
        state.dragStartPrevented.push(ev.defaultPrevented);
      });
    });

    const linkBox = await page.locator('#drag-link').boundingBox();
    expect(linkBox).not.toBeNull();
    const sx = (linkBox?.x ?? 36) + 20;
    const sy = (linkBox?.y ?? 36) + 20;
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    await page.mouse.move(sx + 140, sy, { steps: 8 });
    await page.mouse.up();

    const res = await page.evaluate(() => {
      const surface = document.getElementById('surface') as HTMLElement;
      return {
        ...(window as unknown as {
          __dragState: { panEnded: boolean; panMaxX: number; dragStartPrevented: boolean[]; lockedDuringDrag: boolean };
        }).__dragState,
        inlineUserSelectAfter: surface.style.getPropertyValue('user-select'),
        inlineWebkitUserSelectAfter: surface.style.getPropertyValue('-webkit-user-select'),
      };
    });
    expect(res.panEnded).toBe(true);
    expect(res.panMaxX).toBeGreaterThan(80);
    expect(res.lockedDuringDrag).toBe(true);
    expect(res.dragStartPrevented.every(Boolean)).toBe(true);
    expect(res.inlineUserSelectAfter).toBe('');
    expect(res.inlineWebkitUserSelectAfter).toBe('');
  });

  test('routes real engine WheelEvents for pan and Ctrl+Wheel pinch and honors RTL logical vs. physical axes and logical edges', async ({ page }) => {
    await page.setContent(`
      <div id="wheel-stage" style="width:260px;height:140px;margin:16px;background:#e2e8f0;"></div>
      <div id="rtl-stage" dir="rtl" style="width:320px;height:120px;margin:16px;background:#fef3c7;"></div>
      <div id="rtl-edge" dir="rtl" style="width:320px;height:120px;margin:16px;background:#fde68a;"></div>
    `);
    await page.addScriptTag({ content: bundleJs });

    await page.evaluate(() => {
      const { core, dom, recognizers } = (window as unknown as { __G: { core: Record<string, (...a: unknown[]) => unknown>; dom: Record<string, (...a: unknown[]) => unknown>; recognizers: Record<string, (...a: unknown[]) => unknown> } }).__G;
      const wheelStage = document.getElementById('wheel-stage') as HTMLElement;
      const rtlStage = document.getElementById('rtl-stage') as HTMLElement;
      const rtlEdge = document.getElementById('rtl-edge') as HTMLElement;
      const state = {
        wheelPanDeltaY: 0,
        wheelPinchScale: 1,
        rtlLogicalInline: 0,
        rtlPhysicalInline: 0,
        rtlEdgeResolved: '' as string,
      };
      (window as unknown as { __cbState: typeof state }).__cbState = state;

      dom['attachSurface']?.(wheelStage, {
        gestures: [
          recognizers['pan']?.({
            axis: 'both',
            onChange: (p: { modality: string; deltaY: number }) => {
              if (p.modality === 'wheel') state.wheelPanDeltaY += p.deltaY;
            },
          }),
          recognizers['pinch']?.({
            scaleSlop: 0.01,
            onChange: (p: { scale: number }) => {
              state.wheelPinchScale = p.scale;
            },
          }),
        ],
      });

      dom['attachSurface']?.(rtlStage, {
        gestures: [
          core['simultaneous']?.(
            recognizers['pan']?.({
              id: 'rtl-logical',
              axis: 'x',
              slopPx: 6,
              onChange: (p: { logical: { inlineHandle: number } }) => {
                state.rtlLogicalInline += p.logical.inlineHandle;
              },
            }),
            recognizers['pan']?.({
              id: 'rtl-physical',
              axis: 'x',
              physical: true,
              slopPx: 6,
              onChange: (p: { logical: { inlineHandle: number } }) => {
                state.rtlPhysicalInline += p.logical.inlineHandle;
              },
            }),
          ),
        ],
      });

      dom['attachSurface']?.(rtlEdge, {
        gestures: [
          recognizers['edge']?.({
            edge: 'inline-start',
            edgeWidthPx: 28,
            slopPx: 6,
            onStart: (p: { resolvedEdge: string }) => {
              state.rtlEdgeResolved = p.resolvedEdge;
            },
          }),
        ],
      });
    });

    // 1. Real WheelEvent pan + Ctrl+Wheel pinch
    const wBox = await page.locator('#wheel-stage').boundingBox();
    expect(wBox).not.toBeNull();
    await page.mouse.move((wBox?.x ?? 20) + 100, (wBox?.y ?? 20) + 70);
    await page.mouse.wheel(0, 100);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, -120);
    await page.keyboard.up('Control');
    await page.waitForTimeout(40);

    // 2. Real RTL dir="rtl": rightward drag tests logical vs physical axes; inward drag from physical right activates inline-start edge
    const rBox = await page.locator('#rtl-stage').boundingBox();
    expect(rBox).not.toBeNull();
    const rx = (rBox?.x ?? 20) + 80;
    const ry = (rBox?.y ?? 200) + 60;
    await page.mouse.move(rx, ry);
    await page.mouse.down();
    await page.mouse.move(rx + 100, ry, { steps: 6 });
    await page.mouse.up();

    const eBox = await page.locator('#rtl-edge').boundingBox();
    expect(eBox).not.toBeNull();
    const rightEdgeX = (eBox?.x ?? 20) + (eBox?.width ?? 320) - 8;
    const ey = (eBox?.y ?? 340) + 60;
    await page.mouse.move(rightEdgeX, ey);
    await page.mouse.down();
    await page.mouse.move(rightEdgeX - 90, ey, { steps: 6 });
    await page.mouse.up();

    const res = await page.evaluate(() => (window as unknown as {
      __cbState: {
        wheelPanDeltaY: number;
        wheelPinchScale: number;
        rtlLogicalInline: number;
        rtlPhysicalInline: number;
        rtlEdgeResolved: string;
      };
    }).__cbState);

    expect(Math.abs(res.wheelPanDeltaY)).toBeGreaterThan(0);
    expect(res.wheelPinchScale).toBeGreaterThan(1);
    expect(res.rtlLogicalInline).toBeLessThan(0);
    expect(res.rtlPhysicalInline).toBeGreaterThan(0);
    expect(res.rtlEdgeResolved).toBe('right');
  });
});
