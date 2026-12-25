import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { build } from 'esbuild';
import { Window } from 'happy-dom';
import {
  asContactEpoch,
  exclusive,
  GestureSession,
  sequence,
  simultaneous,
} from '../packages/core/dist/index.mjs';
import { MultiTouchGeometry } from '../packages/core/dist/geometry.mjs';
import { createDirectContact } from '../packages/core/dist/testing.mjs';
import { VelocityEngine } from '../packages/core/dist/velocity.mjs';
import {
  hold,
  pan,
  pinch,
  rotate,
  swipe,
  tap,
  transform,
  withPalmGuard,
} from '../packages/recognizers/dist/index.mjs';
import { OneEuroFilter2D, Spring } from '../packages/physics/dist/index.mjs';
import { createMotion, withPhysics } from '../packages/physics/dist/motion.mjs';
import {
  attach,
  attachSurface,
  pointerSensor,
  trackpadSensor,
} from '../packages/dom/dist/index.mjs';
import { elementProjector } from '../packages/dom/dist/projectors.mjs';
import {
  analyzeAnomalies,
  parseDomTrace,
  parseTrace,
  serializeTrace,
} from '../packages/devtools/dist/index.mjs';

// --- CLI flags ---
const args = process.argv.slice(2);
const readArg = (flag, fallback = null) => {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  const prefix = `${flag}=`;
  const hit = args.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
};

const TRIALS = Math.max(1, Number.parseInt(readArg('--trials', '5'), 10) || 5);
const FILTER = readArg('--filter', null);
const SAVE_PATH = readArg('--save', null);
const COMPARE_PATH = readArg('--compare', null);
const SKIP_SIZE = args.includes('--no-size');

const matchesFilter = (name) => !FILTER || name.toLowerCase().includes(FILTER.toLowerCase());

// --- Statistics helpers ---
function quantile(sorted, q) {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const med = quantile(sorted, 0.5);
  const q1 = quantile(sorted, 0.25);
  const q3 = quantile(sorted, 0.75);
  return {
    median: +med.toFixed(3),
    iqr: +(q3 - q1).toFixed(3),
    min: +sorted[0].toFixed(3),
    max: +sorted[sorted.length - 1].toFixed(3),
  };
}

function runGC() {
  if (typeof globalThis.gc === 'function') globalThis.gc();
}

/**
 * Runs a microbenchmark across `TRIALS` independent trials and reports median ± IQR (µs/op),
 * intra-trial p95/p99, ops/sec, and steady-state allocation bytes/op.
 */
function bench(name, fn, { warmup = 1500, iters = 25000 } = {}) {
  if (!matchesFilter(name)) return null;

  for (let i = 0; i < warmup; i++) fn(i);

  const trialMeans = [];
  const trialP95s = [];
  const trialP99s = [];
  const trialAllocs = [];
  const slices = Math.min(100, Math.max(20, Math.floor(iters / 100)));
  const chunk = Math.max(1, Math.floor(iters / slices));

  for (let t = 0; t < TRIALS; t++) {
    runGC();
    const heapBefore = process.memoryUsage().heapUsed;
    const sliceUs = [];
    let ops = 0;
    const t0 = performance.now();
    for (let s = 0; s < slices; s++) {
      const s0 = performance.now();
      for (let j = 0; j < chunk; j++) fn(ops++);
      const s1 = performance.now();
      sliceUs.push(((s1 - s0) * 1000) / chunk);
    }
    const t1 = performance.now();
    const heapAfter = process.memoryUsage().heapUsed;
    sliceUs.sort((a, b) => a - b);
    trialMeans.push(((t1 - t0) * 1000) / ops);
    trialP95s.push(quantile(sliceUs, 0.95));
    trialP99s.push(quantile(sliceUs, 0.99));
    trialAllocs.push(Math.max(0, (heapAfter - heapBefore) / ops));
  }

  const meanStats = summarize(trialMeans);
  const p95Stats = summarize(trialP95s);
  const p99Stats = summarize(trialP99s);
  const allocStats = summarize(trialAllocs);

  return {
    name,
    medianUs: meanStats.median,
    iqrUs: meanStats.iqr,
    p95Us: p95Stats.median,
    p99Us: p99Stats.median,
    opsPerSec: meanStats.median > 0 ? Math.round(1_000_000 / meanStats.median) : 0,
    allocBytes: Math.round(allocStats.median),
  };
}

// --- Shared happy-dom helper ---
function createDomEnv() {
  const win = new Window();
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    Event: globalThis.Event,
    PointerEvent: globalThis.PointerEvent,
    WheelEvent: globalThis.WheelEvent,
    CustomEvent: globalThis.CustomEvent,
    ResizeObserver: globalThis.ResizeObserver,
  };
  globalThis.window = win;
  globalThis.document = win.document;
  globalThis.Element = win.Element;
  globalThis.HTMLElement = win.HTMLElement;
  globalThis.Event = win.Event;
  globalThis.PointerEvent = win.PointerEvent ?? win.MouseEvent;
  globalThis.WheelEvent = win.WheelEvent;
  globalThis.CustomEvent = win.CustomEvent;

  const makePe = (type, x, y, t, pointerId = 1) => {
    const ev = new win.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(ev, {
      pointerId: { value: pointerId },
      pointerType: { value: 'touch' },
      isPrimary: { value: true },
      clientX: { value: x },
      clientY: { value: y },
      button: { value: 0 },
      buttons: { value: type === 'pointerup' ? 0 : 1 },
      pressure: { value: 0.5 },
      width: { value: 10 },
      height: { value: 10 },
      tiltX: { value: 0 },
      tiltY: { value: 0 },
      twist: { value: 0 },
      timeStamp: { value: t },
      isTrusted: { value: true },
    });
    return ev;
  };

  const makeWheel = (dx, dy, t) => {
    const ev = new win.Event('wheel', { bubbles: true, cancelable: true });
    Object.defineProperties(ev, {
      deltaMode: { value: 0 },
      deltaX: { value: dx },
      deltaY: { value: dy },
      clientX: { value: 50 },
      clientY: { value: 50 },
      timeStamp: { value: t },
      isTrusted: { value: true },
    });
    return ev;
  };

  const cleanup = () => {
    win.close();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) Reflect.deleteProperty(globalThis, k);
      else globalThis[k] = v;
    }
  };

  return { win, makePe, makeWheel, cleanup };
}

// =========================================================================
// SECTION A: Deterministic Instrumentation Counters (0% noise)
// =========================================================================
function collectCounters() {
  const counters = {};

  // A1. Dynamic bounds() calls per MotionController.move()
  {
    let calls = 0;
    const motion = createMotion({
      bounds: (s) => {
        calls++;
        return { x: [-200 * s.scale, 200 * s.scale], y: [-200 * s.scale, 200 * s.scale], scale: [1, 4] };
      },
    });
    motion.grab();
    calls = 0;
    motion.move({ deltaX: 5, deltaY: -3 });
    counters['physics.boundsCallsPerPanMove'] = calls;
    calls = 0;
    motion.move({ deltaScale: 1.05, deltaX: 2, deltaY: 2 });
    counters['physics.boundsCallsPerZoomMove'] = calls;
    motion.dispose();
  }

  // A2. DOM hot-path reflow counters + 100-surface global listener/observer fan-out
  {
    const env = createDomEnv();
    const { win, makePe, makeWheel } = env;

    // Instrument global addEventListener, matchMedia, getComputedStyle, ResizeObserver, getBoundingClientRect
    let globalAddListeners = 0;
    let matchMediaCalls = 0;
    let resizeObserverInstances = 0;
    let computedStyleCalls = 0;
    let rectCalls = 0;

    const origWinAdd = win.addEventListener.bind(win);
    win.addEventListener = (...a) => {
      globalAddListeners++;
      return origWinAdd(...a);
    };
    const origDocAdd = win.document.addEventListener.bind(win.document);
    win.document.addEventListener = (...a) => {
      globalAddListeners++;
      return origDocAdd(...a);
    };
    if (win.visualViewport && typeof win.visualViewport.addEventListener === 'function') {
      const origVvAdd = win.visualViewport.addEventListener.bind(win.visualViewport);
      win.visualViewport.addEventListener = (...a) => {
        globalAddListeners++;
        return origVvAdd(...a);
      };
    }
    const origMatchMedia = win.matchMedia.bind(win);
    win.matchMedia = (...a) => {
      matchMediaCalls++;
      return origMatchMedia(...a);
    };
    const origGetComputedStyle = win.getComputedStyle.bind(win);
    win.getComputedStyle = (...a) => {
      computedStyleCalls++;
      return origGetComputedStyle(...a);
    };
    const OrigRO = win.ResizeObserver;
    class CountingResizeObserver {
      constructor(cb) {
        resizeObserverInstances++;
        this._inner = typeof OrigRO === 'function' ? new OrigRO(cb) : null;
      }
      observe(el) {
        this._inner?.observe(el);
      }
      unobserve(el) {
        this._inner?.unobserve(el);
      }
      disconnect() {
        this._inner?.disconnect();
      }
    }
    win.ResizeObserver = CountingResizeObserver;
    globalThis.ResizeObserver = CountingResizeObserver;

    const origRect = win.Element.prototype.getBoundingClientRect;
    win.Element.prototype.getBoundingClientRect = function (...a) {
      rectCalls++;
      return origRect.apply(this, a);
    };

    // Hot-path reflow check: 100 pointermoves + 100 wheel events on attachSurface + elementProjector
    const singleEl = win.document.createElement('div');
    win.document.body.appendChild(singleEl);
    const hSingle = attachSurface(singleEl, {
      gestures: [pan({ slopPx: 5, acceptWheel: true }), tap()],
      projector: elementProjector(singleEl),
    });

    singleEl.dispatchEvent(makePe('pointerdown', 0, 0, 0));
    win.document.dispatchEvent(makePe('pointermove', 20, 0, 8));
    computedStyleCalls = 0;
    rectCalls = 0;
    for (let i = 0; i < 100; i++) {
      win.document.dispatchEvent(makePe('pointermove', 20 + i, i & 7, 16 + i * 8));
    }
    counters['dom.pointermove100.layoutStyleReads'] = computedStyleCalls + rectCalls;
    win.document.dispatchEvent(makePe('pointerup', 120, 0, 900));

    computedStyleCalls = 0;
    rectCalls = 0;
    for (let i = 0; i < 100; i++) {
      singleEl.dispatchEvent(makeWheel(2, 8, 2000 + i * 8));
    }
    counters['dom.wheel100.layoutStyleReads'] = computedStyleCalls + rectCalls;
    hSingle.dispose();
    singleEl.remove();

    // 100-surface mount fan-out & scrollend layout storm check
    globalAddListeners = 0;
    matchMediaCalls = 0;
    resizeObserverInstances = 0;
    computedStyleCalls = 0;
    rectCalls = 0;

    const items = [];
    const handles = [];
    for (let i = 0; i < 100; i++) {
      const el = win.document.createElement('div');
      win.document.body.appendChild(el);
      items.push(el);
      handles.push(attachSurface(el, { gestures: [pan({ slopPx: 5 }), tap()] }));
    }
    counters['dom.surfaces100.globalListeners'] = globalAddListeners;
    counters['dom.surfaces100.matchMediaCalls'] = matchMediaCalls;
    counters['dom.surfaces100.resizeObservers'] = resizeObserverInstances;
    counters['dom.surfaces100.mountLayoutStyleReads'] = computedStyleCalls + rectCalls;

    // Trigger page scroll + scrollend across 100 surfaces
    computedStyleCalls = 0;
    rectCalls = 0;
    for (let i = 0; i < 10; i++) {
      win.document.dispatchEvent(new win.Event('scroll', { bubbles: false }));
    }
    counters['dom.surfaces100.scroll10TicksLayoutReads'] = computedStyleCalls + rectCalls;

    computedStyleCalls = 0;
    rectCalls = 0;
    win.document.dispatchEvent(new win.Event('scrollend', { bubbles: false }));
    counters['dom.surfaces100.scrollEndLayoutStyleReads'] = computedStyleCalls + rectCalls;

    for (const h of handles) h.dispose();
    for (const el of items) el.remove();
    env.cleanup();
  }

  return counters;
}

// =========================================================================
// SECTION B: Multi-Trial Microbenchmarks
// =========================================================================
function collectBenchmarks() {
  const rows = [];
  const add = (r) => {
    if (r) rows.push(r);
  };

  // --- Core ---
  {
    const ve = new VelocityEngine('lsq2Restricted');
    add(
      bench('core: VelocityEngine (lsq2Restricted)', (i) => {
        const t = i * 4;
        ve.addSample(t, i * 1.5, i * 0.7);
        ve.compute(t);
      }, { iters: 40000 }),
    );
    const veW = new VelocityEngine('wlsq2Central');
    add(
      bench('core: VelocityEngine (wlsq2Central)', (i) => {
        const t = i * 4;
        veW.addSample(t, i * 1.5, i * 0.7);
        veW.compute(t);
      }, { iters: 40000 }),
    );
  }

  {
    const geom2 = new MultiTouchGeometry();
    const c1 = createDirectContact({ epoch: asContactEpoch(1), pointerId: 1, x: 100, y: 100, timeStamp: 0 });
    const c2 = createDirectContact({ epoch: asContactEpoch(2), pointerId: 2, x: 200, y: 100, timeStamp: 0 });
    const contacts2 = [c1, c2];
    geom2.update(contacts2);
    add(
      bench('core: MultiTouchGeometry.update (2F)', (i) => {
        contacts2[0] = { ...c1, x: 100 + (i & 63), y: 100 };
        contacts2[1] = { ...c2, x: 200 + (i & 63) * 1.1, y: 100 + (i & 31) };
        geom2.update(contacts2);
      }, { iters: 40000 }),
    );

    const geom5 = new MultiTouchGeometry();
    const base5 = Array.from({ length: 5 }, (_, k) =>
      createDirectContact({
        epoch: asContactEpoch(k + 1),
        pointerId: k + 1,
        x: 100 + k * 40,
        y: 100 + (k % 2) * 60,
        timeStamp: 0,
      }),
    );
    const contacts5 = [...base5];
    geom5.update(contacts5);
    add(
      bench('core: MultiTouchGeometry.update (5F)', (i) => {
        for (let k = 0; k < 5; k++) contacts5[k] = { ...base5[k], x: base5[k].x + (i & 31) };
        geom5.update(contacts5);
      }, { iters: 25000 }),
    );
  }

  {
    let sink = 0;
    const s1 = new GestureSession({ gestures: pan({ slopPx: 5, onChange: (p) => (sink = p.x) }) });
    const c0 = createDirectContact({ epoch: asContactEpoch(1), pointerId: 1, x: 0, y: 0, timeStamp: 0 });
    s1.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, active: [c0], changed: [c0], coalesced: [c0], predicted: [], isTrusted: true, modifiers: 0 });
    const c1 = { ...c0, x: 20, timeStamp: 8 };
    s1.dispatch({ kind: 'direct', phase: 'move', timeStamp: 8, active: [c1], changed: [c1], coalesced: [c1], predicted: [], isTrusted: true, modifiers: 0 });
    add(
      bench('core: GestureSession 1F pan move', (i) => {
        const t = 16 + i * 4;
        const c = { ...c1, x: 20 + (i & 511), y: i & 63, timeStamp: t };
        s1.dispatch({ kind: 'direct', phase: 'move', timeStamp: t, active: [c], changed: [c], coalesced: [c], predicted: [], isTrusted: true, modifiers: 0 });
      }, { iters: 25000 }),
    );
    s1.dispose();

    const sDag = new GestureSession({
      gestures: simultaneous(
        pan({ onChange: () => sink++ }),
        pinch({ onChange: () => sink++ }),
        rotate({ onChange: () => sink++ }),
        exclusive(tap({ taps: 2 }), tap(), hold()),
        swipe(),
      ),
    });
    const a0 = createDirectContact({ epoch: asContactEpoch(1), pointerId: 1, x: 100, y: 100, timeStamp: 0 });
    const b0 = createDirectContact({ epoch: asContactEpoch(2), pointerId: 2, x: 220, y: 100, timeStamp: 0 });
    sDag.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, active: [a0, b0], changed: [a0, b0], coalesced: [a0, b0], predicted: [], isTrusted: true, modifiers: 0 });
    const a1 = { ...a0, x: 115, y: 105, timeStamp: 8 };
    const b1 = { ...b0, x: 250, y: 130, timeStamp: 8 };
    sDag.dispatch({ kind: 'direct', phase: 'move', timeStamp: 8, active: [a1, b1], changed: [a1, b1], coalesced: [a1, b1], predicted: [], isTrusted: true, modifiers: 0 });
    add(
      bench('core: GestureSession 2F 7-rec DAG', (i) => {
        const t = 16 + i * 4;
        const dx = i & 63;
        const a = { ...a1, x: 115 + dx, y: 105 + (i & 15), timeStamp: t };
        const b = { ...b1, x: 250 + dx * 1.2, y: 130 + (i & 31), timeStamp: t };
        sDag.dispatch({ kind: 'direct', phase: 'move', timeStamp: t, active: [a, b], changed: [a, b], coalesced: [a, b], predicted: [], isTrusted: true, modifiers: 0 });
      }, { iters: 15000 }),
    );
    sDag.dispose();

    const sPalm = new GestureSession({ gestures: withPalmGuard(transform({ onChange: () => sink++ })) });
    sPalm.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, active: [a0, b0], changed: [a0, b0], coalesced: [a0, b0], predicted: [], isTrusted: true, modifiers: 0 });
    add(
      bench('recognizers: 2F withPalmGuard(transform)', (i) => {
        const t = 16 + i * 4;
        const a = { ...a0, x: 100 + (i & 63), y: 100, timeStamp: t };
        const b = { ...b0, x: 220 + (i & 63), y: 120 + (i & 15), timeStamp: t };
        sPalm.dispatch({ kind: 'direct', phase: 'move', timeStamp: t, active: [a, b], changed: [a, b], coalesced: [a, b], predicted: [], isTrusted: true, modifiers: 0 });
      }, { iters: 15000 }),
    );
    sPalm.dispose();

    let deepNode = pan({ id: 'p0' });
    for (let k = 1; k <= 20; k++) {
      deepNode = sequence(simultaneous(tap({ id: `t${k}` }), hold({ id: `h${k}` })), deepNode);
    }
    const sDeep = new GestureSession({ gestures: deepNode });
    add(
      bench('core: GestureSession 20-layer seq(sim)', (i) => {
        const t = i * 4;
        const c = { ...c0, x: i & 15, timeStamp: t };
        sDeep.dispatch({ kind: 'direct', phase: 'move', timeStamp: t, active: [c], changed: [c], coalesced: [c], predicted: [], isTrusted: true, modifiers: 0 });
      }, { warmup: 500, iters: 6000 }),
    );
    sDeep.dispose();
    void sink;
  }

  // --- Physics ---
  {
    const sp = new Spring({ durationMs: 400, bounce: 0.2, from: 0, to: 300, velocity: 800 });
    add(bench('physics: Spring.evaluate', (i) => sp.evaluate((i & 511) * 1.5), { iters: 50000 }));

    const euro = new OneEuroFilter2D();
    add(
      bench('physics: OneEuroFilter2D.filter', (i) => euro.filter({ x: i * 0.5, y: i * 0.25, timeStamp: i * 4 }), {
        iters: 50000,
      }),
    );

    const mStatic = createMotion({ bounds: { x: [0, 500], y: [0, 500], scale: [1, 4] } });
    mStatic.grab();
    add(
      bench('physics: MotionController.move (static bounds)', (i) => mStatic.move({ deltaX: i & 1 ? 2 : -2, deltaY: 1 }), {
        iters: 30000,
      }),
    );
    mStatic.dispose();

    const mDyn = createMotion({
      bounds: (s) => ({ x: [-200 * s.scale, 200 * s.scale], y: [-200 * s.scale, 200 * s.scale], scale: [1, 4] }),
    });
    mDyn.grab();
    add(
      bench('physics: MotionController.move (dynamic bounds)', (i) => mDyn.move({ deltaX: i & 1 ? 2 : -2, deltaY: 1 }), {
        iters: 30000,
      }),
    );
    mDyn.dispose();

    let tickCb = null;
    let nowMs = 0;
    const ticker = {
      now: () => nowMs,
      requestFrame: (cb) => ((tickCb = cb), 1),
      cancelFrame: () => {
        tickCb = null;
      },
    };
    const mDecay = createMotion({ decay: 'ios', bounds: { x: [-1e9, 1e9], y: [-1e9, 1e9] }, ticker });
    mDecay.fling({ vx: 3000, vy: 2000 });
    add(
      bench('physics: MotionController decay tick (2 axes)', () => {
        if (!tickCb) mDecay.fling({ vx: 3000, vy: 2000 });
        nowMs += 4;
        const cb = tickCb;
        tickCb = null;
        if (cb) cb(nowMs);
      }, { iters: 30000 }),
    );
    mDecay.dispose();

    const mExt = createMotion({ bounds: { x: [0, 1000], y: [0, 1000] } });
    const sPhys = new GestureSession({ gestures: withPhysics(pan({ slopPx: 5 }), mExt) });
    const pc0 = createDirectContact({ epoch: asContactEpoch(1), pointerId: 1, x: 0, y: 0, timeStamp: 0 });
    sPhys.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, active: [pc0], changed: [pc0], coalesced: [pc0], predicted: [], isTrusted: true, modifiers: 0 });
    const pc1 = { ...pc0, x: 20, timeStamp: 8 };
    sPhys.dispatch({ kind: 'direct', phase: 'move', timeStamp: 8, active: [pc1], changed: [pc1], coalesced: [pc1], predicted: [], isTrusted: true, modifiers: 0 });
    add(
      bench('physics: withPhysics(pan) dispatch + move', (i) => {
        const t = 16 + i * 4;
        const c = { ...pc1, x: 20 + (i & 255), y: i & 63, timeStamp: t };
        sPhys.dispatch({ kind: 'direct', phase: 'move', timeStamp: t, active: [c], changed: [c], coalesced: [c], predicted: [], isTrusted: true, modifiers: 0 });
      }, { iters: 25000 }),
    );
    sPhys.dispose();
    mExt.dispose();
  }

  // --- DOM (happy-dom) ---
  {
    const env = createDomEnv();
    const { win, makePe, makeWheel } = env;
    const el = win.document.createElement('div');
    win.document.body.appendChild(el);
    let domX = 0;

    const hLean = attach(el, {
      sensors: [pointerSensor()],
      gestures: pan({ slopPx: 5, onChange: (p) => (domX = p.x) }),
    });
    el.dispatchEvent(makePe('pointerdown', 0, 0, 0));
    win.document.dispatchEvent(makePe('pointermove', 20, 0, 8));
    add(
      bench('dom: attach() lean pointermove', (i) => {
        win.document.dispatchEvent(makePe('pointermove', 20 + (i & 255), i & 63, 16 + i * 4));
      }, { warmup: 300, iters: 4000 }),
    );
    win.document.dispatchEvent(makePe('pointerup', 20, 0, 100000));
    hLean.dispose();

    const hFull = attachSurface(el, {
      gestures: pan({ slopPx: 5, onChange: (p) => (domX = p.x) }),
    });
    el.dispatchEvent(makePe('pointerdown', 0, 0, 200000));
    win.document.dispatchEvent(makePe('pointermove', 20, 0, 200008));
    add(
      bench('dom: attachSurface() full pointermove', (i) => {
        win.document.dispatchEvent(makePe('pointermove', 20 + (i & 255), i & 63, 200016 + i * 4));
      }, { warmup: 300, iters: 4000 }),
    );
    win.document.dispatchEvent(makePe('pointerup', 20, 0, 400000));
    hFull.dispose();

    const hWheel = attach(el, {
      sensors: [trackpadSensor({ idleTimeoutMs: 5000 })],
      gestures: pan({ acceptWheel: true, onChange: (p) => (domX = p.x) }),
    });
    add(
      bench('dom: trackpadSensor wheel', (i) => {
        el.dispatchEvent(makeWheel(2, 8, 500000 + i * 8));
      }, { warmup: 300, iters: 4000 }),
    );
    hWheel.dispose();

    add(
      bench('dom: attachSurface() mount + dispose (1x)', () => {
        const h = attachSurface(el, { gestures: [pan(), tap()] });
        h.dispose();
      }, { warmup: 30, iters: 200 }),
    );

    // 100-surface mount + scrollend + dispose cycle
    const listEls = Array.from({ length: 100 }, () => {
      const node = win.document.createElement('div');
      win.document.body.appendChild(node);
      return node;
    });
    add(
      bench('dom: attachSurface() 100-item mount+scrollend+dispose', () => {
        const hs = listEls.map((node) => attachSurface(node, { gestures: [pan({ slopPx: 5 }), tap()] }));
        win.document.dispatchEvent(new win.Event('scroll', { bubbles: false }));
        win.document.dispatchEvent(new win.Event('scrollend', { bubbles: false }));
        for (const h of hs) h.dispose();
      }, { warmup: 1, iters: 5 }),
    );
    for (const node of listEls) node.remove();
    void domX;
    env.cleanup();
  }

  // --- DevTools ---
  {
    const frames = Array.from({ length: 1000 }, (_, i) => ({
      kind: 'direct',
      phase: 'move',
      timeStamp: i * 8,
      active: [createDirectContact({ epoch: asContactEpoch(1), pointerId: 1, x: i, y: i * 0.5, timeStamp: i * 8 })],
      changed: [createDirectContact({ epoch: asContactEpoch(1), pointerId: 1, x: i, y: i * 0.5, timeStamp: i * 8 })],
      coalesced: [],
      predicted: [],
      isTrusted: true,
      modifiers: 0,
    }));
    const jsonl = serializeTrace(frames);
    add(
      bench('devtools: parseTrace (1000 frames strict)', () => {
        parseTrace(jsonl, { mode: 'strict' });
      }, { warmup: 3, iters: 20 }),
    );

    const domEntries = Array.from({ length: 2000 }, (_, i) => ({
      type: i === 0 ? 'pointerdown' : i === 1999 ? 'pointerup' : 'pointermove',
      timeStamp: i * 4,
      pointerId: 1,
      pointerType: 'touch',
      clientX: i * 0.5,
      clientY: 100,
      pressure: 0.5,
      isTrusted: true,
      defaultPrevented: false,
    }));
    const domJsonl = [JSON.stringify({ v: 1 }), ...domEntries.map((e) => JSON.stringify(e))].join('\n');
    add(
      bench('devtools: parseDomTrace (2000 entries strict)', () => {
        parseDomTrace(domJsonl, { mode: 'strict' });
      }, { warmup: 3, iters: 20 }),
    );

    const bigDomEntries = Array.from({ length: 5000 }, (_, i) => ({
      type: i === 0 ? 'pointerdown' : i === 4999 ? 'pointerup' : 'pointermove',
      timeStamp: i * 4,
      pointerId: 1,
      pointerType: 'touch',
      clientX: i * 0.5,
      clientY: 100,
      pressure: 0.5,
      isTrusted: true,
      defaultPrevented: false,
    }));
    add(
      bench('devtools: analyzeAnomalies (5000 entries)', () => {
        analyzeAnomalies(bigDomEntries);
      }, { warmup: 5, iters: 30 }),
    );
  }

  return rows;
}

// =========================================================================
// SECTION C: Brotli Bundle Sizes
// =========================================================================
async function collectBundleSizes() {
  if (SKIP_SIZE) return [];
  const root = process.cwd();
  const alias = {
    '@gestures/core/algebra': resolve(root, 'packages/core/dist/algebra.mjs'),
    '@gestures/core/testing': resolve(root, 'packages/core/dist/testing.mjs'),
    '@gestures/core/geometry': resolve(root, 'packages/core/dist/geometry.mjs'),
    '@gestures/core/velocity': resolve(root, 'packages/core/dist/velocity.mjs'),
    '@gestures/core': resolve(root, 'packages/core/dist/index.mjs'),
    '@gestures/physics/motion': resolve(root, 'packages/physics/dist/motion.mjs'),
    '@gestures/physics': resolve(root, 'packages/physics/dist/index.mjs'),
    '@gestures/recognizers': resolve(root, 'packages/recognizers/dist/index.mjs'),
    '@gestures/dom/projectors': resolve(root, 'packages/dom/dist/projectors.mjs'),
    '@gestures/dom/helpers': resolve(root, 'packages/dom/dist/helpers.mjs'),
    '@gestures/dom': resolve(root, 'packages/dom/dist/index.mjs'),
    '@gestures/devtools/trace': resolve(root, 'packages/devtools/dist/trace.mjs'),
    '@gestures/devtools': resolve(root, 'packages/devtools/dist/index.mjs'),
  };
  const specs = [
    { name: '@gestures/core (full)', stdin: `export * from '@gestures/core';`, limitBytes: 4301 },
    { name: '@gestures/physics (full)', stdin: `export * from '@gestures/physics';`, limitBytes: 1638 },
    { name: '@gestures/physics/motion', stdin: `export * from '@gestures/physics/motion';`, limitBytes: 4864 },
    {
      name: '@gestures/dom (base + pointerSensor)',
      stdin: `export { attach, pointerSensor } from '@gestures/dom';`,
      limitBytes: 4250,
      external: ['@gestures/core'],
    },
    {
      name: '@gestures/dom (base + pointer + trackpad + webkit)',
      stdin: `export { attach, pointerSensor, trackpadSensor, webkitGestureSensor } from '@gestures/dom';`,
      limitBytes: 6298,
      external: ['@gestures/core'],
    },
    {
      name: 'Minimal app (core + pointer + pan + tap)',
      stdin: `
        import { attach } from '@gestures/dom';
        import { pan, tap } from '@gestures/recognizers';
        export const boot = (el) => attach(el, {
          gestures: [pan({ axis: 'x', onChange: () => {} }), tap({ onRecognize: () => {} })],
        });
      `,
      limitBytes: 12544,
    },
  ];
  const out = [];
  for (const s of specs) {
    const ext = s.external ?? [];
    const filteredAlias = Object.fromEntries(Object.entries(alias).filter(([k]) => !ext.includes(k)));
    const res = await build({
      stdin: { contents: s.stdin, resolveDir: root, loader: 'ts' },
      bundle: true,
      minify: true,
      format: 'esm',
      target: 'es2022',
      write: false,
      treeShaking: true,
      alias: filteredAlias,
      external: ext,
    });
    const brotliBytes = brotliCompressSync(res.outputFiles[0].contents, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 },
    }).byteLength;
    out.push({
      name: s.name,
      brotliBytes,
      limitBytes: s.limitBytes,
      headroomBytes: s.limitBytes - brotliBytes,
    });
  }
  return out;
}

// =========================================================================
// Run & Report
// =========================================================================
let gitSha = 'unknown';
try {
  gitSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
} catch {
  // Ignore when invoked outside a git repository
}

const report = {
  meta: {
    timestamp: new Date().toISOString(),
    gitSha,
    node: process.version,
    cpu: cpus()[0]?.model ?? 'unknown',
    trials: TRIALS,
    gcExposed: typeof globalThis.gc === 'function',
  },
  counters: collectCounters(),
  benchmarks: collectBenchmarks(),
  bundles: await collectBundleSizes(),
};

console.log(`\n@gestures benchmark suite | commit ${report.meta.gitSha} | Node ${report.meta.node} | trials=${TRIALS} | gc=${report.meta.gcExposed}`);

console.log('\n=== DETERMINISTIC COUNTERS (0% noise) ===');
console.table(
  Object.entries(report.counters).map(([metric, value]) => ({ metric, value })),
);

if (report.benchmarks.length > 0) {
  console.log('\n=== MICROBENCHMARKS (median ± IQR across trials) ===');
  console.table(
    report.benchmarks.map((b) => ({
      benchmark: b.name,
      'median (µs)': b.medianUs,
      '±IQR (µs)': b.iqrUs,
      'p95 (µs)': b.p95Us,
      'ops/sec': b.opsPerSec,
      'alloc (B/op)': b.allocBytes,
    })),
  );
}

if (report.bundles.length > 0) {
  console.log('\n=== BROTLI BUNDLE SIZES ===');
  console.table(report.bundles);
}

if (SAVE_PATH) {
  writeFileSync(SAVE_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(`\nSaved baseline snapshot to ${SAVE_PATH}`);
}

if (COMPARE_PATH) {
  const base = JSON.parse(readFileSync(COMPARE_PATH, 'utf8'));
  console.log(`\n=== COMPARISON vs ${COMPARE_PATH} (${base.meta?.gitSha ?? 'unknown'}) ===`);

  const counterDiffs = [];
  for (const [metric, cur] of Object.entries(report.counters)) {
    const prev = base.counters?.[metric];
    if (prev !== undefined && cur !== prev) {
      counterDiffs.push({
        metric,
        baseline: prev,
        current: cur,
        delta: cur - prev,
        verdict: cur < prev ? 'IMPROVED' : 'REGRESSED',
      });
    }
  }
  if (counterDiffs.length > 0) {
    console.log('\n-- Counter Deltas --');
    console.table(counterDiffs);
  } else {
    console.log('\n-- Counter Deltas: none --');
  }

  const baseBenchMap = new Map((base.benchmarks ?? []).map((b) => [b.name, b]));
  const benchDiffs = [];
  for (const cur of report.benchmarks) {
    const prev = baseBenchMap.get(cur.name);
    if (!prev) continue;
    const deltaUs = +(cur.medianUs - prev.medianUs).toFixed(3);
    const pct = prev.medianUs > 0 ? +(((cur.medianUs - prev.medianUs) / prev.medianUs) * 100).toFixed(1) : 0;
    // Require delta to exceed combined IQR (with a 5% noise floor) before calling IMPROVED/REGRESSED
    const noiseFloor = Math.max(prev.iqrUs + cur.iqrUs, prev.medianUs * 0.05);
    const verdict = Math.abs(deltaUs) <= noiseFloor ? 'NEUTRAL (noise)' : deltaUs < 0 ? 'IMPROVED' : 'REGRESSED';
    benchDiffs.push({
      benchmark: cur.name,
      'base (µs)': prev.medianUs,
      'cur (µs)': cur.medianUs,
      'delta (%)': `${pct > 0 ? '+' : ''}${pct}%`,
      'alloc Δ (B)': cur.allocBytes - prev.allocBytes,
      verdict,
    });
  }
  if (benchDiffs.length > 0) {
    console.log('\n-- Timing & Allocation Deltas --');
    console.table(benchDiffs);
  }

  const baseBundleMap = new Map((base.bundles ?? []).map((b) => [b.name, b]));
  const bundleDiffs = [];
  for (const cur of report.bundles) {
    const prev = baseBundleMap.get(cur.name);
    if (!prev) continue;
    const delta = cur.brotliBytes - prev.brotliBytes;
    if (delta !== 0) {
      bundleDiffs.push({
        bundle: cur.name,
        'base (B)': prev.brotliBytes,
        'cur (B)': cur.brotliBytes,
        'delta (B)': `${delta > 0 ? '+' : ''}${delta}`,
        'headroom (B)': cur.headroomBytes,
      });
    }
  }
  if (bundleDiffs.length > 0) {
    console.log('\n-- Bundle Size Deltas --');
    console.table(bundleDiffs);
  }
}
