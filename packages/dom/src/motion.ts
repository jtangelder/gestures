import type { AbortSignalLike } from '@gestures/core';
import { getOwnerWindow } from './sensor-state.js';

/** Observes prefers-reduced-motion: reduce and invokes onChange immediately + on OS toggle. */
export function observeReducedMotion(
  win: Pick<Window, 'matchMedia'> | null | undefined,
  onChange: (reduced: boolean) => void,
): () => void {
  if (!win || typeof win.matchMedia !== 'function') {
    onChange(false);
    return () => {};
  }
  const mq = win.matchMedia('(prefers-reduced-motion: reduce)');
  if (!mq) {
    onChange(false);
    return () => {};
  }
  onChange(Boolean(mq.matches));
  const listener = (ev: MediaQueryListEvent) => onChange(Boolean(ev.matches));
  if (typeof mq.addEventListener === 'function') {
    mq.addEventListener('change', listener);
    return () => mq.removeEventListener('change', listener);
  }
  return () => {};
}

/**
 * Observes cross-monitor / zoom `devicePixelRatio` transitions via chained `matchMedia('(resolution: Xdppx)')`
 * listeners without polling.
 */
export function observeDevicePixelRatio(
  win: (Pick<Window, 'matchMedia'> & { readonly devicePixelRatio?: number }) | null | undefined,
  onChange: (dpr: number) => void,
  options: { readonly signal?: AbortSignalLike } = {},
): () => void {
  const signal = options.signal;
  if (!win || signal?.aborted) return () => {};
  let disposed = false;
  let activeMq: MediaQueryList | null = null;
  let activeListener: (() => void) | null = null;

  const detach = () => {
    if (activeMq && activeListener && typeof activeMq.removeEventListener === 'function') {
      activeMq.removeEventListener('change', activeListener);
    }
    activeMq = null;
    activeListener = null;
  };

  const subscribe = () => {
    if (disposed || signal?.aborted) return;
    detach();
    const dpr =
      typeof win.devicePixelRatio === 'number' && Number.isFinite(win.devicePixelRatio) && win.devicePixelRatio > 0
        ? win.devicePixelRatio
        : 1;
    onChange(dpr);
    if (disposed || signal?.aborted || typeof win.matchMedia !== 'function') return;
    // Safari 15.0–15.6 lacks standard `(resolution: Xdppx)` and requires `(-webkit-device-pixel-ratio: X)`
    let mq = win.matchMedia(`(resolution: ${dpr}dppx)`);
    if (!mq || !mq.matches) {
      const webkitMq = win.matchMedia(`(-webkit-device-pixel-ratio: ${dpr})`);
      if (webkitMq?.matches) mq = webkitMq;
    }
    if (!mq || typeof mq.addEventListener !== 'function') return;
    activeMq = mq;
    activeListener = () => subscribe();
    mq.addEventListener('change', activeListener, { once: true });
  };

  subscribe();

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    signal?.removeEventListener('abort', cleanup);
    detach();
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

/** Progressive `scrollend` listener with per-target `visualViewport` check (webkit.org/b/300493) and debounced fallback. */
export function onScrollEnd(
  target: EventTarget,
  callback: () => void,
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
