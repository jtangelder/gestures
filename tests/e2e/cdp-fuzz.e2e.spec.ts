import { expect, test } from '@playwright/test';
import fc from 'fast-check';
import { fuzzOptions, resolveFuzzRuns } from '../fuzz/config.js';
import {
  arbChaoticTrace,
  arbHoldIntent,
  arbLongMultiTouchSessionIntent,
  arbPanIntent,
  arbPinchIntent,
  arbQuickScaleIntent,
  arbRotateIntent,
  arbSwipeIntent,
  arbTapIntent,
} from '../fuzz/generators.js';
import {
  getGesturesBrowserBundle,
  runCdpTrace,
  waitScrollSettled,
} from '../harness/cdp-driver.js';
import type { TraceAction } from '../harness/trace-ir.js';

interface CapturedBrowserEmit {
  readonly kind: string;
  readonly state: string;
  readonly isTrusted: boolean;
  readonly payload: Record<string, unknown>;
}

interface CollectStageResult {
  readonly events: readonly CapturedBrowserEmit[];
  readonly violations: readonly string[];
  readonly isActive: boolean;
  readonly touchAction: string;
}

const HARNESS_STAGE_SCRIPT = `
(() => {
  const CONTINUOUS = new Set(['pan', 'pinch', 'rotate', 'quick-scale', 'transform', 'hold']);
  let handle = null;
  let events = [];
  let violations = [];
  let activeLifecycles = new Set();

  function checkFinite(label, obj) {
    if (!obj || typeof obj !== 'object') return;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'number' && !Number.isFinite(v)) {
        violations.push(label + ': non-finite ' + k + '=' + String(v));
      } else if (v && typeof v === 'object') {
        checkFinite(label + '.' + k, v);
      }
    }
  }

  function recordEmit(ev) {
    const label = ev.kind + ':' + ev.state;
    if (!ev.isTrusted) {
      violations.push(label + ': expected isTrusted=true');
    }
    checkFinite(label, ev.payload);
    const p = ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
    if (CONTINUOUS.has(ev.kind) && p.modality !== 'semantic') {
      if (ev.state === 'began') {
        if (activeLifecycles.has(ev.recognizerId)) {
          violations.push(label + ': duplicate began');
        }
        activeLifecycles.add(ev.recognizerId);
      } else if (ev.state === 'changed') {
        if (!activeLifecycles.has(ev.recognizerId)) {
          violations.push(label + ': changed without began');
        }
      } else if (ev.state === 'ended' || ev.state === 'cancelled') {
        if (!activeLifecycles.has(ev.recognizerId)) {
          violations.push(label + ': ' + ev.state + ' without began');
        }
        activeLifecycles.delete(ev.recognizerId);
      }
    }
    events.push({
      kind: ev.kind,
      state: ev.state,
      isTrusted: Boolean(ev.isTrusted),
      payload: JSON.parse(JSON.stringify(p)),
    });
  }

  window.__STAGE = {
    mount(cfg) {
      if (handle) { handle.dispose(); handle = null; }
      events = [];
      violations = [];
      activeLifecycles = new Set();

      const el = document.querySelector(cfg.selector || '#box');
      const { core, recognizers, dom } = window.__G;
      let gestures;
      if (cfg.preset === 'full') {
        gestures = core.race(
          core.exclusive(
            recognizers.tap({ id: 'dbl', taps: 2 }),
            recognizers.tap({ id: 'sgl', taps: 1 }),
          ),
          core.simultaneous(
            recognizers.pan({ id: 'pan', axis: 'both', slopPx: 10 }),
            recognizers.pinch({ id: 'pinch', scaleSlop: 0.06 }),
            recognizers.rotate({ id: 'rotate', minAngleDeg: 6 }),
          ),
          recognizers.swipe({ id: 'swipe' }),
          recognizers.hold({ id: 'hold', delayMs: 220 }),
          recognizers.quickScale({ id: 'qs' }),
        );
      } else if (cfg.preset === 'tap') {
        gestures = recognizers.tap(cfg.opts || {});
      } else if (cfg.preset === 'hold') {
        gestures = recognizers.hold(cfg.opts || {});
      } else if (cfg.preset === 'pan') {
        gestures = recognizers.pan(cfg.opts || {});
      } else if (cfg.preset === 'swipe') {
        gestures = recognizers.swipe(cfg.opts || {});
      } else if (cfg.preset === 'pinch') {
        gestures = recognizers.pinch(cfg.opts || {});
      } else if (cfg.preset === 'rotate') {
        gestures = recognizers.rotate(cfg.opts || {});
      } else if (cfg.preset === 'quickScale') {
        gestures = recognizers.quickScale(cfg.opts || {});
      }

      handle = dom.attach(el, {
        sensors: [dom.pointerSensor(), dom.trackpadSensor()],
        gestures,
        onEmit: recordEmit,
      });
      return { touchAction: getComputedStyle(el).touchAction };
    },
    clear() {
      if (handle && handle.session.isActive) handle.session.cancelAll('reconfigured');
      events = [];
      violations = [];
      activeLifecycles = new Set();
    },
    async collect(waitQuiescentMs = 420) {
      const deadline = performance.now() + waitQuiescentMs;
      while (handle && handle.session.isActive && performance.now() < deadline) {
        await new Promise((r) => setTimeout(r, 16));
      }
      if (activeLifecycles.size > 0) {
        violations.push('Unclosed continuous lifecycles at quiescence: ' + [...activeLifecycles].join(','));
      }
      const el = handle ? handle.element : null;
      return {
        events: events.slice(),
        violations: violations.slice(),
        isActive: handle ? handle.session.isActive : false,
        touchAction: el ? getComputedStyle(el).touchAction : '',
      };
    },
    dispose() {
      if (handle) { handle.dispose(); handle = null; }
    },
  };
})();
`;

let bundleJs = '';

test.beforeAll(async () => {
  bundleJs = await getGesturesBrowserBundle();
});

test.describe('Tier-2 Real Chromium CDP Fuzzing (Unified TraceAction IR)', () => {
  test('fuzzes randomized real-browser intents across all 7 recognizers via reused CDPSession', async ({ page }) => {
    const runs = resolveFuzzRuns(14, true);
    test.setTimeout(Math.max(60_000, runs * 2_500));

    await page.setViewportSize({ width: 420, height: 520 });
    await page.setContent(`<div id="box" style="width:320px;height:320px;margin:16px;background:#e2e8f0;"></div>`);
    await page.addScriptTag({ content: bundleJs });
    await page.addScriptTag({ content: HARNESS_STAGE_SCRIPT });

    const cdp = await page.context().newCDPSession(page);
    try {
      const arbScenario = fc.oneof(
        arbTapIntent({ pointerTypes: ['touch', 'mouse'], maxPointers: 2, maxTaps: 2, maxDurationMs: 280, maxIntervalMs: 300 })
          .map((intent) => ({ kind: 'tap' as const, intent })),
        arbHoldIntent({ pointerTypes: ['touch', 'mouse'], delayMs: 160, allowBlur: false })
          // Chromium CDP supports touchCancel but has no mouseCancel primitive (mouse cancel compiles to mouseUp)
          .filter((i) => !i.actions.some((a) => a.kind === 'blur' || (a.kind === 'cancel' && i.pointerType !== 'touch')))
          .map((intent) => ({ kind: 'hold' as const, intent })),
        arbPanIntent({ pointerTypes: ['touch', 'mouse'], slopPx: 10, stepMsRange: [12, 18], pauseBeforeUpMs: 40 })
          .map((intent) => ({ kind: 'pan' as const, intent })),
        arbSwipeIntent({ pointerTypes: ['touch', 'mouse'], stepMsRange: [10, 14] })
          .map((intent) => ({ kind: 'swipe' as const, intent })),
        arbPinchIntent({ stepMs: 14 }).map((intent) => ({ kind: 'pinch' as const, intent })),
        arbRotateIntent({ stepMs: 14, maxSweep: 160 }).map((intent) => ({ kind: 'rotate' as const, intent })),
        arbQuickScaleIntent({ pointerTypes: ['touch', 'mouse'], stepMs: 14 })
          .map((intent) => ({ kind: 'quickScale' as const, intent })),
      );

      await fc.assert(
        fc.asyncProperty(arbScenario, async (scenario) => {
          if (scenario.kind === 'tap') {
            await page.evaluate(
              (opts) => (window as unknown as { __STAGE: { mount(c: unknown): unknown } }).__STAGE.mount({ preset: 'tap', opts }),
              { taps: scenario.intent.taps, pointers: scenario.intent.pointers, slopPx: 10, maxDurationMs: 280, maxIntervalMs: 300 },
            );
          } else if (scenario.kind === 'hold') {
            await page.evaluate(
              (opts) => (window as unknown as { __STAGE: { mount(c: unknown): unknown } }).__STAGE.mount({ preset: 'hold', opts }),
              { delayMs: scenario.intent.delayMs, allowableMovementPx: scenario.intent.allowableMovementPx, slopPx: 10 },
            );
          } else if (scenario.kind === 'pan') {
            await page.evaluate(
              (opts) => (window as unknown as { __STAGE: { mount(c: unknown): unknown } }).__STAGE.mount({ preset: 'pan', opts }),
              { axis: scenario.intent.axis, slopPx: 10, catchUpDistancePx: 20 },
            );
          } else if (scenario.kind === 'swipe') {
            await page.evaluate(
              (opts) => (window as unknown as { __STAGE: { mount(c: unknown): unknown } }).__STAGE.mount({ preset: 'swipe', opts }),
              { directions: scenario.intent.allowedDirections },
            );
          } else if (scenario.kind === 'pinch') {
            await page.evaluate(() =>
              (window as unknown as { __STAGE: { mount(c: unknown): unknown } }).__STAGE.mount({
                preset: 'pinch',
                opts: { scaleSlop: 0.08, slopPx: 8 },
              }),
            );
          } else if (scenario.kind === 'rotate') {
            await page.evaluate(() =>
              (window as unknown as { __STAGE: { mount(c: unknown): unknown } }).__STAGE.mount({
                preset: 'rotate',
                opts: { minAngleDeg: 6, arcSlopPx: 10 },
              }),
            );
          } else {
            await page.evaluate(
              (opts) => (window as unknown as { __STAGE: { mount(c: unknown): unknown } }).__STAGE.mount({ preset: 'quickScale', opts }),
              { sensitivity: scenario.intent.sensitivity },
            );
          }

          await runCdpTrace(cdp, page, '#box', scenario.intent.actions, { settleMs: 35 });
          const res = await page.evaluate(
            (ms) => (window as unknown as { __STAGE: { collect(m: number): Promise<CollectStageResult> } }).__STAGE.collect(ms),
            360,
          );

          expect(res.violations).toEqual([]);
          expect(res.isActive).toBe(false);
          const ofState = (k: string, s: string) => res.events.filter((e) => e.kind === k && e.state === s);

          switch (scenario.kind) {
            case 'tap':
              if (scenario.intent.positive) {
                expect(ofState('tap', 'ended')).toHaveLength(1);
                expect(ofState('tap', 'ended')[0]?.payload['taps']).toBe(scenario.intent.taps);
              } else {
                expect(ofState('tap', 'ended')).toHaveLength(0);
              }
              break;
            case 'hold':
              if (scenario.intent.outcome === 'ended') {
                expect(ofState('hold', 'began')).toHaveLength(1);
                expect(ofState('hold', 'ended')).toHaveLength(1);
              } else if (scenario.intent.outcome === 'cancelled') {
                expect(ofState('hold', 'began')).toHaveLength(1);
                expect(ofState('hold', 'cancelled')).toHaveLength(1);
              } else {
                expect(ofState('hold', 'began')).toHaveLength(0);
              }
              break;
            case 'pan':
              if (scenario.intent.positive) {
                expect(ofState('pan', 'began')).toHaveLength(1);
                expect(ofState('pan', 'ended')).toHaveLength(1);
              } else {
                expect(ofState('pan', 'began')).toHaveLength(0);
              }
              break;
            case 'swipe':
              if (scenario.intent.positive) {
                expect(ofState('swipe', 'ended')).toHaveLength(1);
                expect(ofState('swipe', 'ended')[0]?.payload['direction']).toBe(scenario.intent.direction);
              } else {
                expect(ofState('swipe', 'ended')).toHaveLength(0);
              }
              break;
            case 'pinch':
              if (scenario.intent.positive) {
                expect(ofState('pinch', 'began')).toHaveLength(1);
                expect(ofState('pinch', 'ended')).toHaveLength(1);
                const actualScale = Number(ofState('pinch', 'ended')[0]?.payload['scale'] ?? 0);
                expect(Math.abs(actualScale - scenario.intent.expectedScale)).toBeLessThan(0.35);
              } else {
                expect(ofState('pinch', 'began')).toHaveLength(0);
              }
              break;
            case 'rotate':
              if (scenario.intent.positive) {
                expect(ofState('rotate', 'began')).toHaveLength(1);
                expect(ofState('rotate', 'ended')).toHaveLength(1);
                const actualDeg = Number(ofState('rotate', 'ended')[0]?.payload['rotationDeg'] ?? 0);
                expect(Math.abs(actualDeg - scenario.intent.expectedDegrees)).toBeLessThan(18);
              } else {
                expect(ofState('rotate', 'began')).toHaveLength(0);
              }
              break;
            case 'quickScale':
              if (scenario.intent.positive) {
                expect(ofState('quick-scale', 'began')).toHaveLength(1);
                expect(ofState('quick-scale', 'ended')).toHaveLength(1);
              } else if (scenario.intent.reason === 'second_finger_cancel') {
                if (ofState('quick-scale', 'began').length > 0) {
                  expect(ofState('quick-scale', 'cancelled')).toHaveLength(1);
                }
              } else {
                expect(ofState('quick-scale', 'began')).toHaveLength(0);
              }
              break;
          }
        }),
        fuzzOptions(runs, { cdp: true, seedOffset: 101 }),
      );
    } finally {
      await page.evaluate(() => (window as unknown as { __STAGE: { dispose(): void } }).__STAGE.dispose());
      await cdp.detach();
    }
  });

  test('chaotic 1–4 finger mixed touch/pen/mouse/wheel CDP fuzzing preserves invariants and passes sentinel recovery', async ({ page }) => {
    const runs = resolveFuzzRuns(10, true);
    test.setTimeout(Math.max(60_000, runs * 2_500));

    await page.setViewportSize({ width: 420, height: 520 });
    await page.setContent(`<div id="box" style="width:320px;height:320px;margin:16px;background:#e2e8f0;"></div>`);
    await page.addScriptTag({ content: bundleJs });
    await page.addScriptTag({ content: HARNESS_STAGE_SCRIPT });

    await page.evaluate(() =>
      (window as unknown as { __STAGE: { mount(c: unknown): unknown } }).__STAGE.mount({ preset: 'full' }),
    );

    const cdp = await page.context().newCDPSession(page);
    try {
      await fc.assert(
        fc.asyncProperty(
          arbChaoticTrace({
            maxPointers: 4,
            minSteps: 5,
            maxSteps: 14,
            pointerTypes: ['touch', 'pen', 'mouse'],
            allowMalformed: false,
            includeWheel: true,
            maxWaitMs: 20,
            width: 300,
            height: 300,
          }),
          async (actions) => {
            await page.evaluate(() => (window as unknown as { __STAGE: { clear(): void } }).__STAGE.clear());
            await runCdpTrace(cdp, page, '#box', actions, { autoRelease: true, settleMs: 180 });
            const res = await page.evaluate(() =>
              (window as unknown as { __STAGE: { collect(m: number): Promise<CollectStageResult> } }).__STAGE.collect(400),
            );
            expect(res.violations).toEqual([]);
            expect(res.isActive).toBe(false);
          },
        ),
        fuzzOptions(runs, { cdp: true, seedOffset: 102 }),
      );

      // Post-chaos Sentinel Recovery Probe: clean tap + horizontal pan MUST still work cleanly!
      await page.evaluate(() => (window as unknown as { __STAGE: { clear(): void } }).__STAGE.clear());
      const sentinelTap: TraceAction[] = [
        { kind: 'down', id: 1, x: 140, y: 140, pointerType: 'touch' },
        { kind: 'wait', ms: 25 },
        { kind: 'up', id: 1, x: 140, y: 140, pointerType: 'touch' },
      ];
      await runCdpTrace(cdp, page, '#box', sentinelTap, { settleMs: 360 });

      const sentinelPan: TraceAction[] = [
        { kind: 'down', id: 2, x: 60, y: 160, pointerType: 'touch' },
        { kind: 'wait', ms: 16 },
        { kind: 'move', id: 2, x: 120, y: 160, pointerType: 'touch' },
        { kind: 'wait', ms: 16 },
        { kind: 'move', id: 2, x: 200, y: 160, pointerType: 'touch' },
        { kind: 'wait', ms: 40 },
        { kind: 'up', id: 2, x: 200, y: 160, pointerType: 'touch' },
      ];
      await runCdpTrace(cdp, page, '#box', sentinelPan, { settleMs: 80 });

      const sentinel = await page.evaluate(() =>
        (window as unknown as { __STAGE: { collect(m: number): Promise<CollectStageResult> } }).__STAGE.collect(400),
      );
      expect(sentinel.violations).toEqual([]);
      expect(sentinel.events.some((e) => e.kind === 'tap' && e.state === 'ended')).toBe(true);
      expect(sentinel.events.some((e) => e.kind === 'pan' && e.state === 'began')).toBe(true);
      expect(sentinel.events.some((e) => e.kind === 'pan' && e.state === 'ended')).toBe(true);
    } finally {
      await page.evaluate(() => (window as unknown as { __STAGE: { dispose(): void } }).__STAGE.dispose());
      await cdp.detach();
    }
  });

  test('fuzzes real scrollable containers (overflow-y / overflow-x) preserving native scroll alongside orthogonal Pan', async ({ page }) => {
    const runs = resolveFuzzRuns(8, true);
    test.setTimeout(Math.max(60_000, runs * 2_500));

    await page.setViewportSize({ width: 420, height: 520 });
    await page.setContent(`
      <div id="scroller" style="width:320px;height:240px;overflow:auto;margin:16px;border:1px solid #64748b;">
        <div id="inner" style="width:1400px;height:1400px;background:repeating-linear-gradient(135deg,#f8fafc 0 24px,#e2e8f0 24px 48px);"></div>
      </div>
    `);
    await page.addScriptTag({ content: bundleJs });
    await page.addScriptTag({ content: HARNESS_STAGE_SCRIPT });

    const cdp = await page.context().newCDPSession(page);
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom<'x' | 'y'>('x', 'y'),
          fc.constantFrom<'native_scroll' | 'gesture_pan'>('native_scroll', 'gesture_pan'),
          fc.integer({ min: 80, max: 140 }),
          async (panAxis, intent, dist) => {
            const mountRes = await page.evaluate(
              (axis) => {
                const sc = document.getElementById('scroller') as HTMLElement;
                sc.scrollTop = 300;
                sc.scrollLeft = 300;
                return (window as unknown as { __STAGE: { mount(c: unknown): { touchAction: string } } }).__STAGE.mount({
                  selector: '#inner',
                  preset: 'pan',
                  opts: { axis, slopPx: 8 },
                });
              },
              panAxis,
            );
            expect(mountRes.touchAction).toContain(panAxis === 'x' ? 'pan-y' : 'pan-x');
            await waitScrollSettled(page, '#scroller');

            // Vertical drag when (panAxis==='x' && native_scroll) or (panAxis==='y' && gesture_pan)
            const verticalDrag = (panAxis === 'x') === (intent === 'native_scroll');
            const x0 = 160;
            const y0 = verticalDrag ? 200 : 120;
            const dx = verticalDrag ? 0 : (panAxis === 'y' ? -dist : dist);
            const dy = verticalDrag ? -dist : 0;

            const actions: TraceAction[] = [{ kind: 'down', id: 1, x: x0, y: y0, pointerType: 'touch' }];
            for (let i = 1; i <= 6; i++) {
              actions.push({ kind: 'wait', ms: 18 });
              actions.push({
                kind: 'move',
                id: 1,
                x: Math.round(x0 + (dx * i) / 6),
                y: Math.round(y0 + (dy * i) / 6),
                pointerType: 'touch',
              });
            }
            // Hold 120ms before liftoff to suppress Blink momentum fling between fuzz runs
            actions.push({ kind: 'wait', ms: 120 });
            actions.push({ kind: 'up', id: 1, x: x0 + dx, y: y0 + dy, pointerType: 'touch' });

            await runCdpTrace(cdp, page, '#scroller', actions, { settleMs: 60 });
            const pos = await waitScrollSettled(page, '#scroller');
            const res = await page.evaluate(() =>
              (window as unknown as { __STAGE: { collect(m: number): Promise<CollectStageResult> } }).__STAGE.collect(300),
            );
            expect(res.violations).toEqual([]);

            if (intent === 'native_scroll') {
              const moved = panAxis === 'x' ? Math.abs(pos.scrollTop - 300) : Math.abs(pos.scrollLeft - 300);
              expect(moved).toBeGreaterThan(15);
              expect(res.events.filter((e) => e.kind === 'pan' && e.state === 'began')).toHaveLength(0);
            } else {
              expect(res.events.filter((e) => e.kind === 'pan' && e.state === 'began')).toHaveLength(1);
              expect(res.events.filter((e) => e.kind === 'pan' && e.state === 'ended')).toHaveLength(1);
            }
          },
        ),
        fuzzOptions(runs, { cdp: true, seedOffset: 103 }),
      );
    } finally {
      await page.evaluate(() => (window as unknown as { __STAGE: { dispose(): void } }).__STAGE.dispose());
      await cdp.detach();
    }
  });

  test('fuzzes long uninterrupted 2F->1F->2F multi-phase sessions (pinch, rotate, 1F pan, finger-walking) in real Chromium', async ({
    page,
  }) => {
    const runs = resolveFuzzRuns(8, true);
    test.setTimeout(Math.max(60_000, runs * 3_500));

    await page.setViewportSize({ width: 420, height: 520 });
    await page.setContent(`<div id="box" style="width:320px;height:320px;margin:16px;background:#e2e8f0;"></div>`);
    await page.addScriptTag({ content: bundleJs });
    await page.addScriptTag({ content: HARNESS_STAGE_SCRIPT });
    await page.evaluate(() =>
      (window as unknown as { __STAGE: { mount(c: unknown): unknown } }).__STAGE.mount({ preset: 'full' }),
    );

    const cdp = await page.context().newCDPSession(page);
    try {
      await fc.assert(
        fc.asyncProperty(arbLongMultiTouchSessionIntent({ minPhases: 2, maxPhases: 3, stepMs: 14 }), async (intent) => {
          await page.evaluate(() => (window as unknown as { __STAGE: { clear(): void } }).__STAGE.clear());
          await runCdpTrace(cdp, page, '#box', intent.actions, { settleMs: 40 });
          const res = await page.evaluate(() =>
            (window as unknown as { __STAGE: { collect(m: number): Promise<CollectStageResult> } }).__STAGE.collect(360),
          );

          expect(res.violations).toEqual([]);
          expect(res.isActive).toBe(false);

          const ofState = (k: string, s: string) => res.events.filter((e) => e.kind === k && e.state === s);
          // Pan stays live continuously across all 2F <-> 1F transitions (1 began, 1 ended)
          expect(ofState('pan', 'began')).toHaveLength(1);
          expect(ofState('pan', 'ended')).toHaveLength(1);
          // Pinch & Rotate MUST re-enter on EVERY 2F phase after dropping to 1F pan!
          expect(ofState('pinch', 'began')).toHaveLength(intent.expectedPinches);
          expect(ofState('pinch', 'ended')).toHaveLength(intent.expectedPinches);
          expect(ofState('rotate', 'began')).toHaveLength(intent.expectedRotates);
          expect(ofState('rotate', 'ended')).toHaveLength(intent.expectedRotates);
          // Competing 1F gestures (tap, hold, quick-scale) must stay suppressed throughout the continuous session
          expect(ofState('tap', 'ended')).toHaveLength(0);
          expect(ofState('hold', 'began')).toHaveLength(0);
          expect(ofState('quick-scale', 'began')).toHaveLength(0);
        }),
        fuzzOptions(runs, { cdp: true, seedOffset: 104 }),
      );
    } finally {
      await page.evaluate(() => (window as unknown as { __STAGE: { dispose(): void } }).__STAGE.dispose());
      await cdp.detach();
    }
  });
});
