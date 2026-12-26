import type { AbortSignalLike } from '@gestures/core';
import { getOwnerWindow } from './sensor-state.js';

interface ReducedMotionHub {
  readonly mq: MediaQueryList;
  readonly listeners: Set<(reduced: boolean) => void>;
  readonly onMediaChange: (ev: MediaQueryListEvent) => void;
}

const REDUCED_MOTION_HUBS = /* @__PURE__ */ new WeakMap<object, ReducedMotionHub>();

/** Observes prefers-reduced-motion: reduce via one shared per-Window MediaQueryList listener. */
export function observeReducedMotion(
  win: Pick<Window, 'matchMedia'> | null | undefined,
  onChange: (reduced: boolean) => void,
): () => void {
  if (!win || typeof win.matchMedia !== 'function') {
    onChange(false);
    return () => {};
  }
  const existingHub = REDUCED_MOTION_HUBS.get(win);
  let mq: MediaQueryList;
  if (existingHub) {
    mq = existingHub.mq;
  } else {
    const query = win.matchMedia('(prefers-reduced-motion: reduce)');
    if (!query) {
      onChange(false);
      return () => {};
    }
    mq = query;
  }
  // Invoke initial callback before registering listeners so a throwing callback cannot leak the hub
  onChange(Boolean(mq.matches));

  let hub = REDUCED_MOTION_HUBS.get(win);
  if (!hub) {
    const listeners = new Set<(reduced: boolean) => void>();
    const onMediaChange = (ev: MediaQueryListEvent) => {
      const reduced = Boolean(ev.matches);
      for (const fn of [...listeners]) {
        if (listeners.has(fn)) fn(reduced);
      }
    };
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onMediaChange);
    }
    REDUCED_MOTION_HUBS.set(win, (hub = { mq, listeners, onMediaChange }));
  }
  hub.listeners.add(onChange);
  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    hub.listeners.delete(onChange);
    if (hub.listeners.size === 0 && REDUCED_MOTION_HUBS.get(win) === hub) {
      if (typeof hub.mq.removeEventListener === 'function') {
        hub.mq.removeEventListener('change', hub.onMediaChange);
      }
      REDUCED_MOTION_HUBS.delete(win);
    }
  };
}

interface DprHub {
  dpr: number;
  readonly listeners: Set<(dpr: number) => void>;
  detach(): void;
}

const DPR_HUBS = /* @__PURE__ */ new WeakMap<object, DprHub>();

const readWindowDpr = (win: { readonly devicePixelRatio?: number }): number =>
  typeof win.devicePixelRatio === 'number' && Number.isFinite(win.devicePixelRatio) && win.devicePixelRatio > 0
    ? win.devicePixelRatio
    : 1;

/**
 * Observes cross-monitor / zoom `devicePixelRatio` transitions via one shared per-Window chained
 * `matchMedia('(resolution: Xdppx)')` listener without polling.
 */
export function observeDevicePixelRatio(
  win: (Pick<Window, 'matchMedia'> & { readonly devicePixelRatio?: number }) | null | undefined,
  onChange: (dpr: number) => void,
  options: { readonly signal?: AbortSignalLike } = {},
): () => void {
  const signal = options.signal;
  if (!win || signal?.aborted) return () => {};

  const existing = DPR_HUBS.get(win);
  onChange(existing ? existing.dpr : readWindowDpr(win));
  if (signal?.aborted) return () => {};

  let hub = DPR_HUBS.get(win);
  if (!hub) {
    const listeners = new Set<(dpr: number) => void>();
    let activeMq: MediaQueryList | null = null;
    let activeListener: (() => void) | null = null;
    let closed = false;

    const detach = () => {
      if (activeMq && activeListener && typeof activeMq.removeEventListener === 'function') {
        activeMq.removeEventListener('change', activeListener);
      }
      activeMq = null;
      activeListener = null;
    };

    const currentHub: DprHub = {
      dpr: readWindowDpr(win),
      listeners,
      detach() {
        closed = true;
        detach();
      },
    };

    const subscribe = (notify: boolean) => {
      if (closed) return;
      detach();
      currentHub.dpr = readWindowDpr(win);
      if (notify) {
        for (const fn of [...listeners]) {
          if (listeners.has(fn)) fn(currentHub.dpr);
        }
      }
      if (closed || typeof win.matchMedia !== 'function') return;
      // Safari 15.0–15.6 lacks standard `(resolution: Xdppx)` and requires `(-webkit-device-pixel-ratio: X)`
      let mq = win.matchMedia(`(resolution: ${currentHub.dpr}dppx)`);
      if (!mq || !mq.matches) {
        const webkitMq = win.matchMedia(`(-webkit-device-pixel-ratio: ${currentHub.dpr})`);
        if (webkitMq?.matches) mq = webkitMq;
      }
      if (!mq || typeof mq.addEventListener !== 'function') return;
      activeMq = mq;
      activeListener = () => subscribe(true);
      mq.addEventListener('change', activeListener, { once: true });
    };

    DPR_HUBS.set(win, (hub = currentHub));
    subscribe(false);
  }

  hub.listeners.add(onChange);

  let disposed = false;
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    signal?.removeEventListener('abort', cleanup);
    hub.listeners.delete(onChange);
    if (hub.listeners.size === 0 && DPR_HUBS.get(win) === hub) {
      hub.detach();
      DPR_HUBS.delete(win);
    }
  };
  signal?.addEventListener('abort', cleanup, { once: true });
  return cleanup;
}

function durationOf(anim: Animation): number {
  const dur = anim.effect?.getTiming().duration;
  return typeof dur === 'number' && Number.isFinite(dur) && dur > 0 ? dur : 0;
}

/** Pauses a WAAPI animation and scrubs it to normalized progress in [0, 1]. */
export function scrubAnimation(anim: Animation, progress: number): void {
  anim.pause();
  const dur = durationOf(anim);
  if (dur > 0 && Number.isFinite(progress)) anim.currentTime = Math.min(1, Math.max(0, progress)) * dur;
}

/** Resumes a scrubbed WAAPI animation at the specified playbackRate without triggering WAAPI boundary auto-rewind. */
export function releaseAnimation(anim: Animation, playbackRate = 1): void {
  const rate = Number.isFinite(playbackRate) ? playbackRate : 1;
  anim.playbackRate = rate;
  const dur = durationOf(anim);
  const ct = typeof anim.currentTime === 'number' && Number.isFinite(anim.currentTime) ? anim.currentTime : null;
  // Per WAAPI §4.4.9, calling play() when currentTime >= duration (rate > 0) or currentTime <= 0 (rate < 0)
  // auto-rewinds the animation to the opposite end; keep it settled at the boundary instead.
  if (dur > 0 && ct !== null && ((rate > 0 && ct >= dur) || (rate < 0 && ct <= 0))) {
    anim.pause();
    return;
  }
  anim.play();
}

/** Pauses an in-flight WAAPI animation on pointer re-grab and returns current normalized progress [0, 1]. */
export function regrabAnimation(anim: Animation): number {
  anim.pause();
  const dur = durationOf(anim);
  const ct = typeof anim.currentTime === 'number' && Number.isFinite(anim.currentTime) ? anim.currentTime : 0;
  return dur > 0 ? Math.min(1, Math.max(0, ct / dur)) : 0;
}

/** Progressive `scrollend` listener with per-target `visualViewport` check (some browsers expose `window.onscrollend` without `VisualViewport.prototype.onscrollend`) and debounced fallback. */
export function onScrollEnd(
  target: EventTarget,
  callback: (event?: Event) => void,
  options: { readonly signal?: AbortSignalLike; readonly fallbackMs?: number } = {},
): () => void {
  if (options.signal?.aborted) return () => {};
  const ac = new AbortController();
  const sig = ac.signal;
  // Detect VisualViewport structurally so cross-realm iframe visualViewports are not misclassified as regular elements
  const isVisualViewport =
    target !== null &&
    typeof target === 'object' &&
    'offsetTop' in target &&
    'pageTop' in target &&
    'scale' in target;
  const win = getOwnerWindow(target);
  const hasNative = isVisualViewport
    ? 'onscrollend' in target
    : 'onscrollend' in target || (win !== null && 'onscrollend' in win);
  let timer: ReturnType<typeof setTimeout> | null = null;

  if (hasNative) {
    target.addEventListener('scrollend', callback, { passive: true, signal: sig });
  } else {
    const wait = options.fallbackMs ?? 120;
    target.addEventListener(
      'scroll',
      () => {
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          callback();
        }, wait);
      },
      { passive: true, signal: sig },
    );
  }

  let disposed = false;
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    ac.abort();
    options.signal?.removeEventListener('abort', cleanup);
  };
  options.signal?.addEventListener('abort', cleanup, { once: true });
  return cleanup;
}

const RAD_TO_DEG = 180 / Math.PI;
const finiteOr = (value: number | undefined, fallback: number): number =>
  value !== undefined && Number.isFinite(value) ? value : fallback;

/** Structural pose shape matching `MotionPose`, `TransformState`, and partial deltas without importing `@gestures/physics`. */
export interface CssPoseLike {
  readonly x?: number;
  readonly y?: number;
  readonly scale?: number;
  readonly rotationRad?: number;
}

export interface FormatTransformOptions {
  readonly translatePrecision?: number;
  readonly scalePrecision?: number;
  readonly rotatePrecision?: number;
}

export type TransformTarget = ElementCSSInlineStyle | { readonly current: ElementCSSInlineStyle | null };

/** Formats a pose into a GPU-composited CSS `transform` string, omitting identity `scale` and `rotate` terms. */
export function formatTransform(pose: CssPoseLike, options: FormatTransformOptions = {}): string {
  const x = finiteOr(pose.x, 0);
  const y = finiteOr(pose.y, 0);
  const scale = finiteOr(pose.scale, 1);
  const rotDeg = finiteOr(pose.rotationRad, 0) * RAD_TO_DEG;
  const tp = options.translatePrecision ?? 1;
  const sp = options.scalePrecision ?? 3;
  const rp = options.rotatePrecision ?? 1;
  const scaleEps = 0.5 * 10 ** -sp;
  const rotEps = 0.5 * 10 ** -rp;
  let out = `translate3d(${x.toFixed(tp)}px, ${y.toFixed(tp)}px, 0)`;
  if (Math.abs(scale - 1) >= scaleEps) out += ` scale(${scale.toFixed(sp)})`;
  if (Math.abs(rotDeg) >= rotEps) out += ` rotate(${rotDeg.toFixed(rp)}deg)`;
  return out;
}

/** Applies a formatted GPU-composited CSS `transform` to an HTML or SVG element and returns the transform string. */
export function applyTransform(
  el: ElementCSSInlineStyle,
  pose: CssPoseLike,
  options?: FormatTransformOptions,
): string {
  const value = formatTransform(pose, options);
  el.style.transform = value;
  return value;
}

/** Returns an `onUpdate` callback that writes formatted transforms directly to an element or ref-like object. */
export function bindTransform(
  target: TransformTarget,
  options?: FormatTransformOptions,
): (pose: CssPoseLike) => void {
  return (pose) => {
    const el = 'current' in target ? target.current : target;
    if (el) applyTransform(el, pose, options);
  };
}

