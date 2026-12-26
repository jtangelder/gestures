import { expect, test } from '@playwright/test';
import fc from 'fast-check';
import { fuzzOptions, resolveFuzzRuns } from '../fuzz/config.js';
import {
  arbChaoticTrace,
  arbEdgeIntent,
  arbHoldIntent,
  arbLongMultiTouchSessionIntent,
  arbPanIntent,
  arbPinchIntent,
  arbQuickScaleIntent,
  arbRotateIntent,
  arbSwipeIntent,
  arbTapIntent,
  arbTransformSessionIntent,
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

interface TransformReadResult {
  readonly state: { readonly x: number; readonly y: number; readonly scale: number; readonly rotationRad: number };
  readonly stageRect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
  readonly cardRect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
}

const HARNESS_STAGE_SCRIPT = `
(() => {
  const CONTINUOUS = new Set(['pan', 'edge', 'pinch', 'rotate', 'quick-scale', 'transform', 'hold']);
  let handle = null;
  let xMotion = null;
  let xState = { x: 0, y: 0, scale: 1, rotationRad: 0 };
  let xCard = null;
  let events = [];
  let violations = [];
  let activeLifecycles = new Set();
  let deltaAccum = new Map();

  function renderCard() {
    if (!xCard) return;
    xCard.style.transform =
      'translate3d(' + xState.x + 'px, ' + xState.y + 'px, 0) scale(' + xState.scale + ') rotate(' + xState.rotationRad + 'rad)';
  }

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
    const baseKind = ev.kind.startsWith('physics:') ? ev.kind.slice(8) : ev.kind;
    const label = ev.kind + ':' + ev.state;
    const p = ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
    const isSemanticOneShot = p.modality === 'semantic' && ev.state === 'changed';
    if (!isSemanticOneShot && !ev.isTrusted) {
      violations.push(label + ': expected isTrusted=true');
    }
    checkFinite(label, ev.payload);
    if ((baseKind === 'transform' || baseKind === 'rotate') && (ev.state === 'began' || ev.state === 'changed' || ev.state === 'ended')) {
      const deg = Number(p.rotationDeg);
      const rad = Number(p.rotationRad);
      if (!Number.isFinite(deg) || !(Math.abs(deg - rad * (180 / Math.PI)) <= 1e-3)) {
        violations.push(label + ': rotationDeg mismatch (' + deg + ' vs ' + (rad * 180 / Math.PI) + ')');
      }
    }
    if (CONTINUOUS.has(baseKind) && !isSemanticOneShot) {
      if (ev.state === 'began') {
        if (activeLifecycles.has(ev.recognizerId)) {
          violations.push(label + ': duplicate began');
        }
        activeLifecycles.add(ev.recognizerId);
        const dx = typeof p.deltaX === 'number' ? p.deltaX : 0;
        const dy = typeof p.deltaY === 'number' ? p.deltaY : 0;
        let dScale = 1;
        if (typeof p.deltaScale === 'number') {
          if (p.deltaScale <= 0) violations.push(label + ': non-positive deltaScale ' + p.deltaScale);
          else dScale = p.deltaScale;
        }
        const dRot = typeof p.deltaRotationRad === 'number' ? p.deltaRotationRad : 0;
        const initX = baseKind === 'transform' ? Number(p.x) - dx : 0;
        const initY = baseKind === 'transform' ? Number(p.y) - dy : 0;
        const initScale = baseKind === 'transform' ? (dScale > 0 ? Number(p.scale) / dScale : Number(p.scale)) : 1;
        const initRot = baseKind === 'transform' ? Number(p.rotationRad) - dRot : 0;
        const acc = { dx, dy, scale: dScale, rot: dRot, initX, initY, initScale, initRot };
        deltaAccum.set(ev.recognizerId, acc);
        checkDeltaAccum(baseKind, label, p, acc);
      } else if (ev.state === 'changed') {
        if (!activeLifecycles.has(ev.recognizerId)) {
          violations.push(label + ': changed without began');
        }
        const acc = deltaAccum.get(ev.recognizerId);
        if (acc) {
          if (typeof p.deltaX === 'number') acc.dx += p.deltaX;
          if (typeof p.deltaY === 'number') acc.dy += p.deltaY;
          if (typeof p.deltaScale === 'number') {
            if (p.deltaScale <= 0) violations.push(label + ': non-positive deltaScale ' + p.deltaScale);
            else acc.scale *= p.deltaScale;
          }
          if (typeof p.deltaRotationRad === 'number') acc.rot += p.deltaRotationRad;
          checkDeltaAccum(baseKind, label, p, acc);
        }
      } else if (ev.state === 'ended' || ev.state === 'cancelled') {
        if (!activeLifecycles.has(ev.recognizerId)) {
          violations.push(label + ': ' + ev.state + ' without began');
        }
        if (ev.state === 'ended') {
          const acc = deltaAccum.get(ev.recognizerId);
          if (acc) {
            if (typeof p.deltaX === 'number') acc.dx += p.deltaX;
            if (typeof p.deltaY === 'number') acc.dy += p.deltaY;
            if (typeof p.deltaScale === 'number') {
              if (p.deltaScale <= 0) violations.push(label + ': non-positive deltaScale ' + p.deltaScale);
              else acc.scale *= p.deltaScale;
            }
            if (typeof p.deltaRotationRad === 'number') acc.rot += p.deltaRotationRad;
            checkDeltaAccum(baseKind, label, p, acc);
          }
        }
        activeLifecycles.delete(ev.recognizerId);
        deltaAccum.delete(ev.recognizerId);
      }
    }
    events.push({
      kind: ev.kind,
      state: ev.state,
      isTrusted: Boolean(ev.isTrusted),
      payload: JSON.parse(JSON.stringify(p)),
    });
  }

  function checkDeltaAccum(baseKind, label, p, acc) {
    if (typeof p.scale === 'number' && p.scale <= 0) {
      violations.push(label + ': non-positive scale ' + p.scale);
    }
    if (baseKind === 'pan' || baseKind === 'edge') {
      if (!(Math.abs(acc.dx - Number(p.totalX)) <= 1e-2) || !(Math.abs(acc.dy - Number(p.totalY)) <= 1e-2)) {
        violations.push('delta-continuity (' + label + '): sum(delta)=(' + acc.dx.toFixed(3) + ',' + acc.dy.toFixed(3) + ') != total=(' + p.totalX + ',' + p.totalY + ')');
      }
    } else if (baseKind === 'pinch') {
      const s = Number(p.scale);
      if (!(Math.abs(acc.scale - s) <= 1e-2 * Math.max(1, s))) {
        violations.push('delta-continuity (' + label + '): prod(deltaScale)=' + acc.scale.toFixed(4) + ' != scale=' + s.toFixed(4));
      }
    } else if (baseKind === 'rotate') {
      const r = Number(p.rotationRad);
      if (!(Math.abs(acc.rot - r) <= 1e-2)) {
        violations.push('delta-continuity (' + label + '): sum(deltaRot)=' + acc.rot.toFixed(4) + ' != rot=' + r.toFixed(4));
      }
    } else if (baseKind === 'quick-scale') {
      const s = Number(p.scale);
      if (!(Math.abs(acc.dy - Number(p.totalY)) <= 1e-2) || !(Math.abs(acc.scale - s) <= 1e-2 * Math.max(1, s))) {
        violations.push('delta-continuity (' + label + '): quick-scale mismatch');
      }
    } else if (baseKind === 'transform') {
      const s = Number(p.scale);
      if (
        !(Math.abs(acc.initX + acc.dx - Number(p.x)) <= 1e-2) ||
        !(Math.abs(acc.initY + acc.dy - Number(p.y)) <= 1e-2) ||
        !(Math.abs(acc.initScale * acc.scale - s) <= 1e-2 * Math.max(1, s)) ||
        !(Math.abs(acc.initRot + acc.rot - Number(p.rotationRad)) <= 1e-2)
      ) {
        violations.push('delta-continuity (' + label + '): transform delta mismatch');
      }
    }
  }

  window.__STAGE = {
    mount(cfg) {
      if (handle) { handle.dispose(); handle = null; }
      if (xMotion) { xMotion.dispose(); xMotion = null; }
      xCard = null;
      events = [];
      violations = [];
      activeLifecycles = new Set();
      deltaAccum = new Map();

      const el = document.querySelector(cfg.selector || '#box');
      if (el) el.dir = cfg.dir || 'ltr';
      const { core, recognizers, dom, domProjectors, physicsMotion } = window.__G;

      if (cfg.preset === 'transformCard') {
        xCard = document.querySelector('#card');
        xState = { x: 0, y: 0, scale: 1, rotationRad: 0 };
        renderCard();
        let gestures;
        if (cfg.mode === 'physics') {
          xMotion = physicsMotion.createMotion({
            decay: false,
            onUpdate: (s) => {
              xState = { x: s.x, y: s.y, scale: s.scale, rotationRad: s.rotationRad };
              renderCard();
            },
          });
          gestures = physicsMotion.withPhysics(
            recognizers.transform({
              id: 'xform',
              origin: cfg.origin || 'center',
              minScale: 0.2,
              maxScale: 10,
            }),
            xMotion,
          );
        } else {
          gestures = recognizers.transform({
            id: 'xform',
            origin: cfg.origin || 'center',
            minScale: 0.2,
            maxScale: 10,
            getState: () => xState,
            onChange: (p) => {
              xState = { x: p.x, y: p.y, scale: p.scale, rotationRad: p.rotationRad };
              renderCard();
            },
            onEnd: (p) => {
              xState = { x: p.x, y: p.y, scale: p.scale, rotationRad: p.rotationRad };
              renderCard();
            },
          });
        }
        handle = dom.attachSurface(el, {
          projector: domProjectors.elementProjector(el),
          plugins: [dom.rafSchedulePlugin()],
          gestures,
          onEmit: recordEmit,
        });
        return { touchAction: getComputedStyle(el).touchAction };
      }

      if (cfg.preset === 'edge') {
        handle = dom.attachSurface(el, {
          projector: domProjectors.elementProjector(el),
          gestures: recognizers.edge(cfg.opts || {}),
          onEmit: recordEmit,
        });
        return { touchAction: getComputedStyle(el).touchAction };
      }

      if (cfg.preset === 'composition') {
        xState = { x: 0, y: 0, scale: 1, rotationRad: 0 };
        xMotion = physicsMotion.createMotion({
          decay: false,
          onUpdate: (s) => {
            xState = { x: s.x, y: s.y, scale: s.scale, rotationRad: s.rotationRad };
          },
        });
        let compGestures;
        if (cfg.kind === 'excl_edge_pan') {
          compGestures = core.exclusive(
            recognizers.edge({ id: 'e', edge: 'left', edgeWidthPx: 28, slopPx: 14 }),
            physicsMotion.withPhysics(recognizers.pan({ id: 'p', axis: 'x', slopPx: 6 }), xMotion),
          );
        } else if (cfg.kind === 'excl_hold_pan') {
          compGestures = physicsMotion.withPhysics(
            core.exclusive(
              recognizers.hold({ id: 'h', delayMs: 220, slopPx: 18 }),
              recognizers.pan({ id: 'p', axis: 'x', slopPx: 6 }),
            ),
            xMotion,
          );
        } else if (cfg.kind === 'seq_hold_pan') {
          compGestures = core.sequence(
            recognizers.hold({ id: 'h', delayMs: 140, slopPx: 12 }),
            physicsMotion.withPhysics(recognizers.pan({ id: 'p', axis: 'both', slopPx: 4 }), xMotion),
          );
        } else {
          compGestures = core.exclusive(
            recognizers.tap({ id: 'dbl', taps: 2, maxIntervalMs: 240, slopPx: 10 }),
            recognizers.tap({ id: 'sgl', taps: 1, maxIntervalMs: 240, slopPx: 10 }),
          );
        }
        handle = dom.attachSurface(el, {
          projector: domProjectors.elementProjector(el),
          gestures: compGestures,
          onEmit: recordEmit,
        });
        return { touchAction: getComputedStyle(el).touchAction };
      }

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
    readMotion() {
      return xMotion ? { ...xMotion.state } : { ...xState, phase: 'idle' };
    },
    resetTransform() {
      if (xMotion) {
        xMotion.jumpTo({ x: 0, y: 0, scale: 1, rotationRad: 0 });
      } else {
        xState = { x: 0, y: 0, scale: 1, rotationRad: 0 };
        renderCard();
      }
    },
    triggerZoom(scaleFactor) {
      if (handle) handle.trigger({ action: 'zoom', scaleFactor });
    },
    async readTransform() {
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
      const stageEl = handle ? handle.element : document.querySelector('#stage');
      const sr = stageEl.getBoundingClientRect();
      const cr = xCard ? xCard.getBoundingClientRect() : sr;
      return {
        state: { ...xState },
        stageRect: { left: sr.left, top: sr.top, width: sr.width, height: sr.height },
        cardRect: { left: cr.left, top: cr.top, width: cr.width, height: cr.height },
      };
    },
    clear() {
      if (handle && handle.session.isActive) handle.session.cancelAll('reconfigured');
      events = [];
      violations = [];
      activeLifecycles = new Set();
      deltaAccum = new Map();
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
      if (xMotion) { xMotion.dispose(); xMotion = null; }
      xCard = null;
    },
  };
})();
`;

let bundleJs = '';

test.beforeAll(async () => {
  bundleJs = await getGesturesBrowserBundle();
});

test.describe('Tier-2 Real Chromium CDP Fuzzing (Unified TraceAction IR)', () => {
  test('fuzzes randomized real-browser intents across all 8 recognizers via reused CDPSession', async ({ page }) => {
    const runs = resolveFuzzRuns(16, true);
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
        arbEdgeIntent({ width: 320, height: 320, stepMs: 14 })
          .filter((i) => i.safeInset === 0)
          .map((intent) => ({ kind: 'edge' as const, intent })),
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
          } else if (scenario.kind === 'quickScale') {
            await page.evaluate(
              (opts) => (window as unknown as { __STAGE: { mount(c: unknown): unknown } }).__STAGE.mount({ preset: 'quickScale', opts }),
              { sensitivity: scenario.intent.sensitivity },
            );
          } else {
            await page.evaluate(
              ({ edge, dir }) =>
                (window as unknown as { __STAGE: { mount(c: unknown): unknown } }).__STAGE.mount({
                  preset: 'edge',
                  dir,
                  opts: { edge, edgeWidthPx: 28, slopPx: 8 },
                }),
              { edge: scenario.intent.edge, dir: scenario.intent.direction },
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
            case 'edge':
              if (scenario.intent.positive) {
                expect(ofState('edge', 'began')).toHaveLength(1);
                expect(ofState('edge', 'ended')).toHaveLength(1);
              } else if (scenario.intent.reason === 'two_finger_abort') {
                expect(ofState('edge', 'ended')).toHaveLength(0);
                if (ofState('edge', 'began').length > 0) {
                  expect(ofState('edge', 'cancelled')).toHaveLength(1);
                }
              } else {
                expect(ofState('edge', 'began')).toHaveLength(0);
              }
              break;
          }
        }),
        fuzzOptions(runs, { cdp: true, seedOffset: 101 }),
      );
    } finally {
      await page.evaluate(() => (window as unknown as { __STAGE?: { dispose(): void } }).__STAGE?.dispose()).catch(() => {});
      await cdp.detach().catch(() => {});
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

      // Post-chaos Sentinel Recovery Probe: clean tap + horizontal pan must still work cleanly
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
      await page.evaluate(() => (window as unknown as { __STAGE?: { dispose(): void } }).__STAGE?.dispose()).catch(() => {});
      await cdp.detach().catch(() => {});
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
      await page.evaluate(() => (window as unknown as { __STAGE?: { dispose(): void } }).__STAGE?.dispose()).catch(() => {});
      await cdp.detach().catch(() => {});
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
          // Pinch & Rotate must re-enter on every 2F phase after dropping to 1F pan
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
      await page.evaluate(() => (window as unknown as { __STAGE?: { dispose(): void } }).__STAGE?.dispose()).catch(() => {});
      await cdp.detach().catch(() => {});
    }
  });

  test('fuzzes real-life 2D transform() & withPhysics(transform()) on a CSS-transformed DOM card (Sticky-Finger, centered zero-drift, resets, delta continuity)', async ({
    page,
  }) => {
    const runs = resolveFuzzRuns(8, true);
    test.setTimeout(Math.max(60_000, runs * 4_000));

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.setViewportSize({ width: 820, height: 600 });
    await page.setContent(`
      <div id="stage" style="width:600px;height:400px;margin:24px auto;position:relative;display:flex;align-items:center;justify-content:center;overflow:hidden;background:#f1f5f9;">
        <div id="card" style="width:180px;height:120px;background:#0f172a;color:#fff;display:flex;align-items:center;justify-content:center;will-change:transform;">Card</div>
      </div>
    `);
    await page.addScriptTag({ content: bundleJs });
    await page.addScriptTag({ content: HARNESS_STAGE_SCRIPT });

    const cdp = await page.context().newCDPSession(page);
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom<'direct' | 'physics'>('direct', 'physics'),
          arbTransformSessionIntent({ minStrokes: 2, maxStrokes: 3, stepMs: 14 }).filter(
            (i) => i.originMode === 'center',
          ),
          async (mode, intent) => {
            await page.evaluate(
              ({ w, h, m }) => {
                const st = document.getElementById('stage') as HTMLElement;
                st.style.width = `${w}px`;
                st.style.height = `${h}px`;
                (window as unknown as { __STAGE: { mount(c: unknown): unknown } }).__STAGE.mount({
                  selector: '#stage',
                  preset: 'transformCard',
                  mode: m,
                  origin: 'center',
                });
              },
              { w: intent.width, h: intent.height, m: mode },
            );

            for (const stroke of intent.strokes) {
              await page.evaluate(() => (window as unknown as { __STAGE: { clear(): void } }).__STAGE.clear());
              if (stroke.resetBefore) {
                await page.evaluate(() =>
                  (window as unknown as { __STAGE: { resetTransform(): void } }).__STAGE.resetTransform(),
                );
              }
              const before = await page.evaluate(() =>
                (window as unknown as { __STAGE: { readTransform(): Promise<TransformReadResult> } }).__STAGE.readTransform(),
              );
              const ox = before.stageRect.width * 0.5;
              const oy = before.stageRect.height * 0.5;
              const beforeDomCX = before.cardRect.left + before.cardRect.width * 0.5 - before.stageRect.left;
              const beforeDomCY = before.cardRect.top + before.cardRect.height * 0.5 - before.stageRect.top;

              // Local element point pinned under initial focal coordinates before stroke
              const dx0 = stroke.startFocalX - (ox + before.state.x);
              const dy0 = stroke.startFocalY - (oy + before.state.y);
              const c0 = Math.cos(-before.state.rotationRad);
              const s0 = Math.sin(-before.state.rotationRad);
              const localU = (dx0 * c0 - dy0 * s0) / before.state.scale;
              const localV = (dx0 * s0 + dy0 * c0) / before.state.scale;

              if (stroke.kind === 'semantic_zoom') {
                await page.evaluate(
                  (sf) => (window as unknown as { __STAGE: { triggerZoom(f: number): void } }).__STAGE.triggerZoom(sf),
                  stroke.expectedScaleRatio,
                );
              } else {
                await runCdpTrace(cdp, page, '#stage', stroke.actions, {
                  settleMs: stroke.kind === 'wheel_zoom' ? 180 : 40,
                });
              }

              const res = await page.evaluate(() =>
                (window as unknown as { __STAGE: { collect(m: number): Promise<CollectStageResult> } }).__STAGE.collect(450),
              );
              const after = await page.evaluate(() =>
                (window as unknown as { __STAGE: { readTransform(): Promise<TransformReadResult> } }).__STAGE.readTransform(),
              );

              expect(res.violations).toEqual([]);
              expect(res.isActive).toBe(false);

              const afterDomCX = after.cardRect.left + after.cardRect.width * 0.5 - after.stageRect.left;
              const afterDomCY = after.cardRect.top + after.cardRect.height * 0.5 - after.stageRect.top;

              // 1. Rendered CSS DOM center must match logical transform state
              expect(Math.abs(afterDomCX - (ox + after.state.x))).toBeLessThan(1.5);
              expect(Math.abs(afterDomCY - (oy + after.state.y))).toBeLessThan(1.5);

              // 2. Real-browser Sticky-Finger focal invariant (accounts for integer CDP touch rounding & default 10px touch slop)
              const subSlopPan =
                stroke.kind === 'pan1f' &&
                Math.hypot(stroke.endFocalX - stroke.startFocalX, stroke.endFocalY - stroke.startFocalY) < 10;
              const targetFX = subSlopPan ? stroke.startFocalX : stroke.endFocalX;
              const targetFY = subSlopPan ? stroke.startFocalY : stroke.endFocalY;
              const c1 = Math.cos(after.state.rotationRad);
              const s1 = Math.sin(after.state.rotationRad);
              const pinnedX = ox + after.state.x + (localU * c1 - localV * s1) * after.state.scale;
              const pinnedY = oy + after.state.y + (localU * s1 + localV * c1) * after.state.scale;
              expect(Math.abs(pinnedX - targetFX)).toBeLessThan(4.5);
              expect(Math.abs(pinnedY - targetFY)).toBeLessThan(4.5);

              // 3. Real DOM center pinning invariants per gesture type
              if (stroke.kind === 'centered_pinch_rotate') {
                expect(Math.abs(after.state.x)).toBeLessThan(3.0);
                expect(Math.abs(after.state.y)).toBeLessThan(3.0);
                expect(Math.abs(afterDomCX - ox)).toBeLessThan(3.0);
                expect(Math.abs(afterDomCY - oy)).toBeLessThan(3.0);
                expect(Math.abs(after.state.scale - stroke.expectedScaleRatio)).toBeLessThan(0.15);
              } else if (stroke.kind === 'pan1f') {
                expect(Math.abs((afterDomCX - beforeDomCX) - (targetFX - stroke.startFocalX))).toBeLessThan(3.0);
                expect(Math.abs((afterDomCY - beforeDomCY) - (targetFY - stroke.startFocalY))).toBeLessThan(3.0);
              } else if (stroke.kind === 'wheel_zoom') {
                if (stroke.expectedScaleRatio > 1) {
                  expect(after.state.scale).toBeGreaterThan(before.state.scale);
                } else {
                  expect(after.state.scale).toBeLessThan(before.state.scale);
                }
              }
            }
          },
        ),
        fuzzOptions(runs, { cdp: true, seedOffset: 105 }),
      );
      expect(pageErrors).toEqual([]);
    } finally {
      await page.evaluate(() => (window as unknown as { __STAGE?: { dispose(): void } }).__STAGE?.dispose()).catch(() => {});
      await cdp.detach().catch(() => {});
    }
  });

  test('fuzzes real-browser composition algebra (exclusive, sequence, withPhysics) verifying priority, causality, zero phantom motion, and delta-continuity deferral replay', async ({
    page,
  }) => {
    const runs = resolveFuzzRuns(12, true);
    test.setTimeout(Math.max(60_000, runs * 3_000));

    await page.setViewportSize({ width: 420, height: 520 });
    await page.setContent(`<div id="box" style="width:320px;height:320px;margin:16px;background:#e2e8f0;"></div>`);
    await page.addScriptTag({ content: bundleJs });
    await page.addScriptTag({ content: HARNESS_STAGE_SCRIPT });

    const cdp = await page.context().newCDPSession(page);
    try {
      const arbCompScenario = fc.oneof(
        fc.record({
          kind: fc.constant('excl_edge_pan' as const),
          startAtEdge: fc.boolean(),
          dragPx: fc.integer({ min: 55, max: 110 }),
        }),
        fc.record({
          kind: fc.constant('excl_hold_pan' as const),
          holdOnly: fc.boolean(),
          dragPx: fc.integer({ min: 55, max: 110 }),
        }),
        fc.record({
          kind: fc.constant('seq_hold_pan' as const),
          holdFirst: fc.boolean(),
          dragPx: fc.integer({ min: 50, max: 100 }),
        }),
        fc.record({
          kind: fc.constant('excl_taps' as const),
          doubleTap: fc.boolean(),
        }),
      );

      await fc.assert(
        fc.asyncProperty(arbCompScenario, async (sc) => {
          await page.evaluate(
            (kind) => (window as unknown as { __STAGE: { mount(c: unknown): unknown } }).__STAGE.mount({ preset: 'composition', kind }),
            sc.kind,
          );

          const actions: TraceAction[] = [];
          if (sc.kind === 'excl_edge_pan') {
            const x0 = sc.startAtEdge ? 8 : 110;
            actions.push({ kind: 'down', id: 1, x: x0, y: 160, pointerType: 'touch' });
            for (let i = 1; i <= 6; i++) {
              actions.push({ kind: 'wait', ms: 16 });
              actions.push({ kind: 'move', id: 1, x: Math.round(x0 + (sc.dragPx * i) / 6), y: 160, pointerType: 'touch' });
            }
            actions.push({ kind: 'wait', ms: 16 });
            actions.push({ kind: 'up', id: 1, x: x0 + sc.dragPx, y: 160, pointerType: 'touch' });
          } else if (sc.kind === 'excl_hold_pan') {
            actions.push({ kind: 'down', id: 1, x: 70, y: 160, pointerType: 'touch' });
            if (sc.holdOnly) {
              actions.push({ kind: 'wait', ms: 260 });
              actions.push({ kind: 'up', id: 1, x: 70, y: 160, pointerType: 'touch' });
            } else {
              const steps = 8;
              for (let i = 1; i <= steps; i++) {
                actions.push({ kind: 'wait', ms: 14 });
                actions.push({ kind: 'move', id: 1, x: Math.round(70 + (sc.dragPx * i) / steps), y: 160, pointerType: 'touch' });
              }
              actions.push({ kind: 'wait', ms: 14 });
              actions.push({ kind: 'up', id: 1, x: 70 + sc.dragPx, y: 160, pointerType: 'touch' });
            }
          } else if (sc.kind === 'seq_hold_pan') {
            actions.push({ kind: 'down', id: 1, x: 70, y: 160, pointerType: 'touch' });
            if (sc.holdFirst) actions.push({ kind: 'wait', ms: 180 });
            for (let i = 1; i <= 5; i++) {
              actions.push({ kind: 'wait', ms: 16 });
              actions.push({ kind: 'move', id: 1, x: Math.round(70 + (sc.dragPx * i) / 5), y: 160, pointerType: 'touch' });
            }
            actions.push({ kind: 'wait', ms: 16 });
            actions.push({ kind: 'up', id: 1, x: 70 + sc.dragPx, y: 160, pointerType: 'touch' });
          } else {
            actions.push({ kind: 'down', id: 1, x: 160, y: 160, pointerType: 'touch' });
            actions.push({ kind: 'wait', ms: 25 });
            actions.push({ kind: 'up', id: 1, x: 160, y: 160, pointerType: 'touch' });
            if (sc.doubleTap) {
              actions.push({ kind: 'wait', ms: 70 });
              actions.push({ kind: 'down', id: 2, x: 160, y: 160, pointerType: 'touch' });
              actions.push({ kind: 'wait', ms: 25 });
              actions.push({ kind: 'up', id: 2, x: 160, y: 160, pointerType: 'touch' });
            }
          }

          await runCdpTrace(cdp, page, '#box', actions, { settleMs: sc.kind === 'excl_taps' ? 300 : 40 });
          const res = await page.evaluate(() =>
            (window as unknown as { __STAGE: { collect(m: number): Promise<CollectStageResult> } }).__STAGE.collect(380),
          );
          const motion = await page.evaluate(() =>
            (window as unknown as { __STAGE: { readMotion(): { x: number; y: number; phase: string } } }).__STAGE.readMotion(),
          );

          expect(res.violations).toEqual([]);
          expect(res.isActive).toBe(false);

          const base = (k: string) => (k.startsWith('physics:') ? k.slice(8) : k);
          const ofBase = (k: string, s: string) => res.events.filter((e) => base(e.kind) === k && e.state === s);

          if (sc.kind === 'excl_edge_pan') {
            if (sc.startAtEdge) {
              expect(ofBase('edge', 'ended')).toHaveLength(1);
              expect(ofBase('pan', 'began')).toHaveLength(0);
              // Lost deferred pan must produce zero phantom physics motion
              expect(motion.x).toBe(0);
              expect(motion.phase).toBe('idle');
            } else {
              expect(ofBase('edge', 'began')).toHaveLength(0);
              expect(ofBase('pan', 'ended')).toHaveLength(1);
              const totalX = Number(ofBase('pan', 'ended')[0]?.payload['totalX'] ?? 0);
              expect(Math.abs(motion.x - totalX)).toBeLessThan(1.5);
            }
          } else if (sc.kind === 'excl_hold_pan') {
            if (sc.holdOnly) {
              expect(ofBase('hold', 'ended')).toHaveLength(1);
              expect(ofBase('pan', 'began')).toHaveLength(0);
              expect(motion.x).toBe(0);
            } else {
              expect(ofBase('hold', 'began')).toHaveLength(0);
              expect(ofBase('pan', 'ended')).toHaveLength(1);
              const totalX = Number(ofBase('pan', 'ended')[0]?.payload['totalX'] ?? 0);
              expect(Math.abs(motion.x - totalX)).toBeLessThan(1.5);
            }
          } else if (sc.kind === 'seq_hold_pan') {
            if (sc.holdFirst) {
              expect(ofBase('hold', 'began')).toHaveLength(1);
              expect(ofBase('pan', 'ended')).toHaveLength(1);
              const totalX = Number(ofBase('pan', 'ended')[0]?.payload['totalX'] ?? 0);
              expect(Math.abs(motion.x - totalX)).toBeLessThan(1.5);
            } else {
              expect(ofBase('hold', 'began')).toHaveLength(0);
              expect(ofBase('pan', 'began')).toHaveLength(0);
              expect(motion.x).toBe(0);
            }
          } else {
            const taps = ofBase('tap', 'ended');
            expect(taps).toHaveLength(1);
            expect(taps[0]?.payload['taps']).toBe(sc.doubleTap ? 2 : 1);
          }
        }),
        fuzzOptions(runs, { cdp: true, seedOffset: 106 }),
      );
    } finally {
      await page.evaluate(() => (window as unknown as { __STAGE?: { dispose(): void } }).__STAGE?.dispose()).catch(() => {});
      await cdp.detach().catch(() => {});
    }
  });

  test('fuzzes nested parent + child attachSurface() cross-tree arbitration (1F child pan, orthogonal parent pan, and 1F->2F pinch escalation) in real Chromium', async ({
    page,
  }) => {
    const runs = resolveFuzzRuns(8, true);
    test.setTimeout(Math.max(60_000, runs * 3_500));

    await page.setViewportSize({ width: 420, height: 520 });
    await page.setContent(`
      <div id="parent" style="width:340px;height:340px;margin:16px;background:#e2e8f0;display:flex;align-items:center;justify-content:center;">
        <div id="child" style="width:200px;height:200px;background:#94a3b8;"></div>
      </div>
    `);
    await page.addScriptTag({ content: bundleJs });

    // Mount real nested attachSurface() on both parent (2D pan + pinch) and child (horizontal-only pan)
    await page.evaluate(() => {
      const { core, recognizers, dom } = (window as unknown as {
        __G: {
          core: { simultaneous: (...n: unknown[]) => unknown };
          recognizers: { pan: (o?: Record<string, unknown>) => unknown; pinch: (o?: Record<string, unknown>) => unknown };
          dom: {
            attachSurface: (el: Element, opts: Record<string, unknown>) => { dispose(): void; session: { isActive: boolean; cancelAll(r: string): void } };
          };
        };
      }).__G;
      const parentEl = document.getElementById('parent');
      const childEl = document.getElementById('child');
      if (!parentEl || !childEl) throw new Error('missing nested test elements');
      const log: Array<{ owner: 'parent' | 'child'; kind: string; state: string }> = [];
      const pendingChildDowns = new Set<Event>();

      // Verify zero stopPropagation() on pointerdown traveling from child to parent bubble phase:
      // capture on parent records exact Event instances targeting childEl; bubble on parent clears them.
      parentEl.addEventListener(
        'pointerdown',
        (ev) => {
          if (childEl.contains(ev.target as Node)) pendingChildDowns.add(ev);
        },
        { capture: true },
      );
      parentEl.addEventListener('pointerdown', (ev) => {
        pendingChildDowns.delete(ev);
      });

      const parentHandle = dom.attachSurface(parentEl, {
        gestures: core.simultaneous(recognizers.pan({ id: 'p-pan', axis: 'both', slopPx: 10 }), recognizers.pinch({ id: 'p-pinch', scaleSlop: 0.08, slopPx: 8 })),
        onEmit: (ev: { kind: string; state: string }) => log.push({ owner: 'parent', kind: ev.kind, state: ev.state }),
      });
      const childHandle = dom.attachSurface(childEl, {
        gestures: recognizers.pan({ id: 'c-pan', axis: 'x', slopPx: 8 }),
        onEmit: (ev: { kind: string; state: string }) => log.push({ owner: 'child', kind: ev.kind, state: ev.state }),
      });

      (window as unknown as Record<string, unknown>)['__NESTED'] = {
        clear() {
          if (parentHandle.session.isActive) parentHandle.session.cancelAll('reconfigured');
          if (childHandle.session.isActive) childHandle.session.cancelAll('reconfigured');
          log.length = 0;
          pendingChildDowns.clear();
        },
        async collect() {
          const deadline = performance.now() + 300;
          while ((parentHandle.session.isActive || childHandle.session.isActive) && performance.now() < deadline) {
            await new Promise((r) => setTimeout(r, 16));
          }
          return {
            log: log.slice(),
            parentActive: parentHandle.session.isActive,
            childActive: childHandle.session.isActive,
            stopPropViolations: pendingChildDowns.size,
          };
        },
        dispose() {
          childHandle.dispose();
          parentHandle.dispose();
        },
      };
    });

    const cdp = await page.context().newCDPSession(page);
    try {
      const arbNestedIntent = fc.oneof(
        fc.record({ kind: fc.constant('child_horiz' as const), dist: fc.integer({ min: 50, max: 90 }), sign: fc.constantFrom(-1, 1) }),
        fc.record({ kind: fc.constant('parent_vert' as const), dist: fc.integer({ min: 55, max: 95 }), sign: fc.constantFrom(-1, 1) }),
        fc.record({ kind: fc.constant('escalate_2f' as const), expandPx: fc.integer({ min: 35, max: 65 }) }),
      );

      await fc.assert(
        fc.asyncProperty(arbNestedIntent, async (intent) => {
          await page.evaluate(() => (window as unknown as { __NESTED: { clear(): void } }).__NESTED.clear());

          const actions: TraceAction[] = [];
          if (intent.kind === 'child_horiz') {
            // 1F horizontal drag inside #child -> child claims and parent must not pan
            actions.push({ kind: 'down', id: 1, x: 170, y: 170, pointerType: 'touch' });
            for (let i = 1; i <= 5; i++) {
              actions.push({ kind: 'wait', ms: 16 });
              actions.push({ kind: 'move', id: 1, x: Math.round(170 + (intent.sign * intent.dist * i) / 5), y: 170, pointerType: 'touch' });
            }
            actions.push({ kind: 'wait', ms: 20 });
            actions.push({ kind: 'up', id: 1, x: 170 + intent.sign * intent.dist, y: 170, pointerType: 'touch' });
          } else if (intent.kind === 'parent_vert') {
            // 1F vertical drag inside #child -> child's x-only pan fails, parent's 2D pan claims
            actions.push({ kind: 'down', id: 1, x: 170, y: 170, pointerType: 'touch' });
            for (let i = 1; i <= 5; i++) {
              actions.push({ kind: 'wait', ms: 16 });
              actions.push({ kind: 'move', id: 1, x: 170, y: Math.round(170 + (intent.sign * intent.dist * i) / 5), pointerType: 'touch' });
            }
            actions.push({ kind: 'wait', ms: 20 });
            actions.push({ kind: 'up', id: 1, x: 170, y: 170 + intent.sign * intent.dist, pointerType: 'touch' });
          } else {
            // 1F horizontal pan starts on #child, then 2nd finger joins and pinches -> escalates to parent
            actions.push({ kind: 'down', id: 1, x: 140, y: 170, pointerType: 'touch' });
            actions.push({ kind: 'wait', ms: 16 });
            actions.push({ kind: 'move', id: 1, x: 165, y: 170, pointerType: 'touch' });
            actions.push({ kind: 'wait', ms: 16 });
            actions.push({ kind: 'down', id: 2, x: 205, y: 170, pointerType: 'touch' });
            for (let i = 1; i <= 4; i++) {
              actions.push({ kind: 'wait', ms: 16 });
              const d = Math.round((intent.expandPx * i) / 4);
              actions.push({ kind: 'move', id: 1, x: 165 - d, y: 170, pointerType: 'touch' });
              actions.push({ kind: 'move', id: 2, x: 205 + d, y: 170, pointerType: 'touch' });
            }
            actions.push({ kind: 'wait', ms: 20 });
            actions.push({ kind: 'up', id: 2, pointerType: 'touch' });
            actions.push({ kind: 'up', id: 1, pointerType: 'touch' });
          }

          await runCdpTrace(cdp, page, '#parent', actions, { settleMs: 40 });
          const res = await page.evaluate(() =>
            (window as unknown as {
              __NESTED: {
                collect(): Promise<{
                  log: Array<{ owner: string; kind: string; state: string }>;
                  parentActive: boolean;
                  childActive: boolean;
                  stopPropViolations: number;
                }>;
              };
            }).__NESTED.collect(),
          );

          expect(res.parentActive).toBe(false);
          expect(res.childActive).toBe(false);
          expect(res.stopPropViolations).toBe(0);
          const has = (owner: string, kind: string, state: string) =>
            res.log.some((e) => e.owner === owner && e.kind === kind && e.state === state);

          if (intent.kind === 'child_horiz') {
            expect(has('child', 'pan', 'began')).toBe(true);
            expect(has('child', 'pan', 'ended')).toBe(true);
            expect(has('parent', 'pan', 'began')).toBe(false);
          } else if (intent.kind === 'parent_vert') {
            expect(has('child', 'pan', 'began')).toBe(false);
            expect(has('parent', 'pan', 'began')).toBe(true);
            expect(has('parent', 'pan', 'ended')).toBe(true);
          } else {
            // Escalation: child began on 1F horizontal pan, then parent pinch preempted child cleanly
            expect(has('child', 'pan', 'began')).toBe(true);
            expect(has('child', 'pan', 'cancelled')).toBe(true);
            expect(has('parent', 'pinch', 'began')).toBe(true);
            expect(has('parent', 'pinch', 'ended')).toBe(true);
          }
        }),
        fuzzOptions(runs, { cdp: true, seedOffset: 107 }),
      );
    } finally {
      await page.evaluate(() => (window as unknown as { __NESTED?: { dispose(): void } }).__NESTED?.dispose()).catch(() => {});
      await cdp.detach().catch(() => {});
    }
  });
});
