import { exclusive, race, simultaneous, type GestureNode, type GestureSnapshot } from '@gestures/core';
import { attach, pointerSensor, standardPlugins, trackpadSensor, webkitGestureSensor, type GestureHandle } from '@gestures/dom';
import { hold, pan, pinch, quickScale, rotate, swipe, tap } from '@gestures/recognizers';
import { sleep } from '../harness/sleep.js';
import type {
  IosCalibrationHit,
  IosCapturedEvent,
  IosCollectResult,
  IosEnvInfo,
  IosStageConfig,
  IosStageSetupResult,
  RpcEnvelope,
  RpcOp,
  RpcRequestMap,
  RpcResponseMap,
} from './harness-protocol.js';

const CONTINUOUS_KINDS = new Set(['pan', 'pinch', 'rotate', 'quick-scale', 'transform', 'hold']);
const DEFAULT_VIEWPORT_META = 'width=device-width, initial-scale=1, maximum-scale=1';

let shellEl: HTMLDivElement;
let rootEl: HTMLDivElement;
let statusEl: HTMLDivElement;
let activeTarget: Element | null = null;
let activeScroller: HTMLDivElement | null = null;
let activeIsPageScroll = false;
let activeHandle: GestureHandle | null = null;
let activeChildHandle: GestureHandle | null = null;
let capturedEvents: IosCapturedEvent[] = [];
let capturedChildEvents: string[] = [];
let violations: string[] = [];
let activeLifecycles = new Set<string>();

let calibrationOverlay: HTMLDivElement | null = null;
let pendingCalibrationHit: IosCalibrationHit | null = null;
let calibrationResolve: ((hit: IosCalibrationHit) => void) | null = null;
let reloading = false;

function setViewportMeta(allowPinchZoom: boolean): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (!meta) return;
  const desired = allowPinchZoom ? 'width=device-width, initial-scale=1' : DEFAULT_VIEWPORT_META;
  if (meta.content !== desired) meta.content = desired;
}

function applyPageScrollMode(enabled: boolean): void {
  if (enabled) {
    document.documentElement.style.cssText = 'margin:0;padding:0;overflow-y:auto;overflow-x:hidden;min-height:100%;';
    document.body.style.cssText = 'margin:0;padding:0;overflow-y:auto;overflow-x:hidden;min-height:100%;font-family:-apple-system,sans-serif;background:#fff;';
    shellEl.style.cssText = 'position:static;min-height:100%;overflow:visible;display:block;';
    rootEl.style.cssText = 'position:relative;overflow:visible;';
    statusEl.style.display = 'none';
  } else {
    window.scrollTo(0, 0);
    document.documentElement.style.cssText = 'margin:0;padding:0;overflow:hidden;height:100%;';
    document.body.style.cssText = 'margin:0;padding:0;overflow:hidden;height:100%;font-family:-apple-system,sans-serif;background:#fff;';
    shellEl.style.cssText = 'position:fixed;inset:0;overflow:hidden;display:flex;flex-direction:column;';
    rootEl.style.cssText = 'flex:1;position:relative;overflow:hidden;';
    statusEl.style.display = '';
  }
}

function readScrollPosition(): { scrollTop: number; scrollLeft: number } {
  if (activeIsPageScroll) return { scrollTop: window.scrollY, scrollLeft: window.scrollX };
  return { scrollTop: activeScroller?.scrollTop ?? 0, scrollLeft: activeScroller?.scrollLeft ?? 0 };
}

function measureStageRect(): { left: number; top: number; width: number; height: number } {
  if (!activeScroller) throw new Error('measureStageRect called without an active stage');
  const r = activeScroller.getBoundingClientRect();
  // Project layout-viewport getBoundingClientRect() through visualViewport so calibrated screen coords stay exact
  // even if Mobile Safari shifts visualViewport offsetLeft/offsetTop or zoom scale.
  const vv = window.visualViewport;
  const scale = vv && vv.scale > 0 ? vv.scale : 1;
  const offsetX = vv?.offsetLeft ?? 0;
  const offsetY = vv?.offsetTop ?? 0;
  if (activeIsPageScroll) {
    return {
      left: (r.left - offsetX) * scale,
      top: Math.max(16, (r.top - offsetY) * scale),
      width: r.width * scale,
      height: Math.min(280, Math.max(200, (vv?.height ?? window.innerHeight) * scale - 100)),
    };
  }
  return {
    left: (r.left - offsetX) * scale,
    top: (r.top - offsetY) * scale,
    width: r.width * scale,
    height: r.height * scale,
  };
}

function nextFrames(count = 2): Promise<void> {
  return new Promise((resolve) => {
    const step = (rem: number) => {
      if (rem <= 0) resolve();
      else requestAnimationFrame(() => step(rem - 1));
    };
    step(count);
  });
}

function checkFiniteNumbers(label: string, obj: unknown): void {
  if (!obj || typeof obj !== 'object') return;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof v === 'number' && !Number.isFinite(v)) {
      violations.push(`${label}: non-finite ${k}=${String(v)}`);
    } else if (v && typeof v === 'object') {
      checkFiniteNumbers(`${label}.${k}`, v);
    }
  }
}

function recordEmit(ev: GestureSnapshot): void {
  const label = `${ev.kind}:${ev.state}`;
  if (!ev.isTrusted) violations.push(`${label}: expected isTrusted=true`);
  checkFiniteNumbers(label, ev.payload);
  const p = ev.payload && typeof ev.payload === 'object' ? (ev.payload as Record<string, unknown>) : {};
  if (CONTINUOUS_KINDS.has(ev.kind) && p['modality'] !== 'semantic') {
    if (ev.state === 'began') {
      if (activeLifecycles.has(ev.recognizerId)) violations.push(`${label}: duplicate began`);
      activeLifecycles.add(ev.recognizerId);
    } else if (ev.state === 'changed') {
      if (!activeLifecycles.has(ev.recognizerId)) violations.push(`${label}: changed without began`);
    } else if (ev.state === 'ended' || ev.state === 'cancelled') {
      if (!activeLifecycles.has(ev.recognizerId)) violations.push(`${label}: ${ev.state} without began`);
      activeLifecycles.delete(ev.recognizerId);
    }
  }
  capturedEvents.push({
    kind: ev.kind,
    state: ev.state,
    isTrusted: ev.isTrusted,
    payload: JSON.parse(JSON.stringify(p)) as Record<string, unknown>,
  });
  statusEl.textContent = `${ev.kind}:${ev.state} (#${capturedEvents.length})`;
}

function buildGestures(cfg: IosStageConfig): GestureNode {
  const o = cfg.opts ?? {};
  switch (cfg.preset) {
    case 'full':
      return race(
        exclusive(tap({ id: 'dbl', taps: 2, ...(o as Record<string, never>) }), tap({ id: 'sgl', taps: 1 })),
        simultaneous(
          pan({ id: 'pan', axis: 'both', slopPx: 10 }),
          pinch({ id: 'pinch', scaleSlop: 0.08 }),
          rotate({ id: 'rotate', minAngleDeg: 6 }),
        ),
        swipe({ id: 'swipe' }),
        hold({ id: 'hold', delayMs: 220 }),
        quickScale({ id: 'qs' }),
      );
    case 'tap':
      return tap(o);
    case 'hold':
      return hold(o);
    case 'pan':
      return pan(o);
    case 'swipe':
      return swipe(o);
    case 'pinch':
      return pinch(o);
    case 'rotate':
      return rotate(o);
    case 'quickScale':
      return quickScale(o);
  }
}

function tearDownStage(): void {
  activeChildHandle?.dispose();
  activeChildHandle = null;
  activeHandle?.dispose();
  activeHandle = null;
  calibrationOverlay?.remove();
  calibrationOverlay = null;
  activeTarget = null;
  activeScroller = null;
  if (activeIsPageScroll) {
    activeIsPageScroll = false;
    applyPageScrollMode(false);
  }
  setViewportMeta(false);
  rootEl.replaceChildren();
  capturedEvents = [];
  capturedChildEvents = [];
  violations = [];
  activeLifecycles = new Set();
}

const handlers: { [K in RpcOp]: (params: RpcRequestMap[K]) => Promise<RpcResponseMap[K]> | RpcResponseMap[K] } = {
  ping(): IosEnvInfo {
    return {
      userAgent: navigator.userAgent,
      maxTouchPoints: navigator.maxTouchPoints ?? 0,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio,
      supportsPanYPinchZoom: CSS.supports('touch-action', 'pan-y pinch-zoom'),
    };
  },

  async startCalibration(params) {
    tearDownStage();
    pendingCalibrationHit = null;
    calibrationResolve = null;
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;background:#f0f9ff;touch-action:none;';
    overlay.addEventListener('pointerdown', (ev) => {
      const hit: IosCalibrationHit = {
        clientX: ev.clientX,
        clientY: ev.clientY,
        pointerType: ev.pointerType,
        isTrusted: ev.isTrusted,
      };
      if (calibrationResolve) {
        const fn = calibrationResolve;
        calibrationResolve = null;
        fn(hit);
      } else {
        pendingCalibrationHit = hit;
      }
    });
    document.body.appendChild(overlay);
    calibrationOverlay = overlay;
    statusEl.textContent = `Calibrating: ${params.label ?? 'tap'}`;
    await nextFrames(2);
    return { ok: true };
  },

  async readCalibration(params) {
    if (pendingCalibrationHit) {
      const hit = pendingCalibrationHit;
      pendingCalibrationHit = null;
      return hit;
    }
    const timeoutMs = params.timeoutMs ?? 10_000;
    return new Promise<IosCalibrationHit>((resolve, reject) => {
      const timer = setTimeout(() => {
        calibrationResolve = null;
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for calibration pointerdown`));
      }, timeoutMs);
      calibrationResolve = (hit) => {
        clearTimeout(timer);
        resolve(hit);
      };
    });
  },

  async setupStage(cfg): Promise<IosStageSetupResult> {
    tearDownStage();
    setViewportMeta(Boolean(cfg.allowPinchZoom));
    statusEl.textContent = `Stage: ${cfg.label}`;

    const container = document.createElement('div');
    const stageW = Math.min(320, Math.max(260, window.innerWidth - 64));
    const stageH = Math.min(320, Math.max(260, window.innerHeight - 120));
    let target: Element = container;
    let nestedChild: HTMLDivElement | null = null;

    if (cfg.stageKind === 'page-scroll') {
      activeIsPageScroll = true;
      applyPageScrollMode(true);
      container.style.cssText = `width:${stageW}px;height:2200px;margin:0 auto;border:2px solid #475569;background:#f8fafc;`;
    } else if (cfg.stageKind === 'box') {
      container.style.cssText = `width:${stageW}px;height:${stageH}px;background:#e2e8f0;border:2px solid #64748b;margin:16px auto 0;position:relative;`;
      const variant = cfg.domVariant ?? 'default';
      if (variant === 'shadow-open' || variant === 'shadow-closed') {
        const sr = container.attachShadow({ mode: variant === 'shadow-open' ? 'open' : 'closed' });
        const inner = document.createElement('div');
        inner.style.cssText = 'width:100%;height:100%;background:#dbeafe;';
        sr.appendChild(inner);
        target = inner;
      } else if (variant === 'svg') {
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('width', '100%');
        svg.setAttribute('height', '100%');
        const rect = document.createElementNS(ns, 'rect');
        rect.setAttribute('width', '100%');
        rect.setAttribute('height', '100%');
        rect.setAttribute('fill', '#e0e7ff');
        svg.appendChild(rect);
        container.appendChild(svg);
        target = svg;
      } else if (variant === 'transformed') {
        const inner = document.createElement('div');
        inner.style.cssText = 'width:220px;height:180px;margin:40px auto 0;background:#fde68a;transform:scale(0.95) rotate(8deg);';
        container.appendChild(inner);
        target = inner;
      } else if (variant === 'nested') {
        container.style.display = 'flex';
        container.style.alignItems = 'center';
        container.style.justifyContent = 'center';
        nestedChild = document.createElement('div');
        nestedChild.style.cssText = 'width:180px;height:140px;background:#cbd5e1;border:2px solid #475569;';
        container.appendChild(nestedChild);
      }
    } else {
      const overflowCss =
        cfg.stageKind === 'scroll-y' ? 'overflow-y:auto;overflow-x:hidden;' : 'overflow-x:auto;overflow-y:hidden;';
      container.style.cssText = `width:${stageW}px;height:${Math.min(280, stageH)}px;${overflowCss}border:2px solid #475569;margin:16px auto 0;`;
      const inner = document.createElement('div');
      inner.style.cssText =
        cfg.stageKind === 'scroll-y'
          ? `width:${stageW}px;height:1800px;background:#f8fafc;`
          : `width:1800px;height:${Math.min(280, stageH)}px;background:#f8fafc;`;
      container.appendChild(inner);
      target = inner;
    }

    rootEl.appendChild(container);
    activeScroller = container;
    activeTarget = target;

    activeHandle = attach(target, {
      sensors: [pointerSensor(), trackpadSensor(), webkitGestureSensor()],
      plugins: standardPlugins(),
      gestures: buildGestures(cfg),
      onEmit: recordEmit,
    });

    if (nestedChild) {
      activeChildHandle = attach(nestedChild, {
        sensors: [pointerSensor()],
        plugins: standardPlugins(),
        gestures: tap({}),
        onEmit: (ev) => capturedChildEvents.push(`${ev.kind}:${ev.state}`),
      });
    }

    await nextFrames(3);
    const scroll = readScrollPosition();
    return {
      rect: measureStageRect(),
      touchAction: getComputedStyle(target).touchAction,
      scrollTop: scroll.scrollTop,
      scrollLeft: scroll.scrollLeft,
    };
  },

  clearEvents() {
    capturedEvents = [];
    capturedChildEvents = [];
    violations = [];
    activeLifecycles = new Set();
    return { ok: true };
  },

  async resetScroll(params) {
    if (!activeScroller) throw new Error('resetScroll called without an active stage');
    if (activeIsPageScroll) {
      window.scrollTo(params.scrollLeft ?? window.scrollX, params.scrollTop ?? window.scrollY);
    } else {
      if (params.scrollTop !== undefined) activeScroller.scrollTop = params.scrollTop;
      if (params.scrollLeft !== undefined) activeScroller.scrollLeft = params.scrollLeft;
    }
    await nextFrames(3);
    const scroll = readScrollPosition();
    return { ...scroll, rect: measureStageRect() };
  },

  async waitScrollIdle(params) {
    if (!activeScroller) throw new Error('waitScrollIdle called without an active stage');
    const deadline = performance.now() + (params.timeoutMs ?? 3000);
    let stable = 0;
    let last = readScrollPosition();
    while (stable < 18 && performance.now() < deadline) {
      await nextFrames(1);
      const cur = readScrollPosition();
      if (cur.scrollTop === last.scrollTop && cur.scrollLeft === last.scrollLeft) stable++;
      else {
        stable = 0;
        last = cur;
      }
    }
    return readScrollPosition();
  },

  async collect(params): Promise<IosCollectResult> {
    if (!activeHandle || !activeTarget) throw new Error('collect called without an active stage');
    const deadline = performance.now() + (params.waitQuiescentMs ?? 450);
    while (activeHandle.session.isActive && performance.now() < deadline) {
      await sleep(20);
    }
    if (activeLifecycles.size > 0) {
      violations.push(`Unclosed continuous lifecycles at quiescence: ${[...activeLifecycles].join(', ')}`);
    }
    const scroll = readScrollPosition();
    return {
      events: capturedEvents.slice(),
      ...(activeChildHandle ? { childEvents: capturedChildEvents.slice() } : {}),
      violations: violations.slice(),
      isActive: activeHandle.session.isActive,
      touchAction: getComputedStyle(activeTarget).touchAction,
      scrollTop: scroll.scrollTop,
      scrollLeft: scroll.scrollLeft,
      viewportScale: Math.round((window.visualViewport?.scale ?? 1) * 1000) / 1000,
    };
  },

  disposeStage() {
    const target = activeTarget;
    activeHandle?.dispose();
    activeHandle = null;
    const touchAction = target ? getComputedStyle(target).touchAction : '';
    tearDownStage();
    return { touchAction };
  },

  reloadPage() {
    tearDownStage();
    // Defer actual navigation until `pollLoop()` finishes POSTing `/reply`, then halt polling on the old page so it
    // cannot send a stale `/next` request before Mobile Safari resets `UIScrollView.zoomScale` to `1.0`.
    reloading = true;
    return { ok: true };
  },
};

function reportError(message: string): void {
  void fetch('/error', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message }),
  }).catch(() => {
    // Ignore transport failure during page unload
  });
}

async function pollLoop(): Promise<void> {
  while (true) {
    try {
      const res = await fetch('/next', { cache: 'no-store' });
      if (res.status === 204) continue;
      if (!res.ok) {
        await sleep(100);
        continue;
      }
      const env = (await res.json()) as RpcEnvelope;
      try {
        const handler = handlers[env.op] as (p: unknown) => Promise<unknown> | unknown;
        const value = await handler(env.params);
        await fetch('/reply', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: env.id, ok: true, value }),
        });
        if (reloading) {
          window.location.replace(`/?reload=${Date.now()}`);
          return;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.stack || err.message : String(err);
        await fetch('/reply', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: env.id, ok: false, error: msg }),
        });
      }
    } catch {
      await sleep(100);
    }
  }
}

function boot(): void {
  shellEl = document.createElement('div');
  rootEl = document.createElement('div');
  statusEl = document.createElement('div');
  statusEl.style.cssText = 'padding:6px 10px;font-size:12px;background:#0f172a;color:#e2e8f0;white-space:nowrap;overflow:hidden;';
  statusEl.textContent = '@gestures iOS Safari Harness Ready';
  applyPageScrollMode(false);
  shellEl.append(rootEl, statusEl);
  document.body.appendChild(shellEl);
  window.addEventListener('error', (ev) => reportError(`window.error: ${ev.message}`));
  window.addEventListener('unhandledrejection', (ev) => reportError(`unhandledrejection: ${String(ev.reason)}`));
  void pollLoop();
}

boot();
