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
 * listeners without polling (W119 / TCR04).
 */
export function observeDevicePixelRatio(
  win: (Pick<Window, 'matchMedia'> & { readonly devicePixelRatio?: number }) | null | undefined,
  onChange: (dpr: number) => void,
  signal?: AbortSignalLike,
): () => void {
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
    if (disposed) return;
    detach();
    const dpr = typeof win.devicePixelRatio === 'number' && win.devicePixelRatio > 0 ? win.devicePixelRatio : 1;
    onChange(dpr);
    if (typeof win.matchMedia !== 'function') return;
    const mq = win.matchMedia(`(resolution: ${dpr}dppx)`);
    if (!mq || typeof mq.addEventListener !== 'function') return;
    activeMq = mq;
    activeListener = () => subscribe();
    mq.addEventListener('change', activeListener, { once: true });
  };

  subscribe();

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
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

/** Resumes a scrubbed WAAPI animation at the specified playbackRate. */
export function releaseAnimation(anim: Animation, playbackRate = 1): void {
  anim.playbackRate = Number.isFinite(playbackRate) ? playbackRate : 1;
  anim.play();
}

/** Pauses an in-flight WAAPI animation on pointer re-grab and returns current normalized progress [0, 1]. */
export function regrabAnimation(anim: Animation): number {
  anim.pause();
  const dur = durationOf(anim);
  const ct = typeof anim.currentTime === 'number' && Number.isFinite(anim.currentTime) ? anim.currentTime : 0;
  return dur > 0 ? Math.min(1, Math.max(0, ct / dur)) : 0;
}

/**
 * Progressive View Transitions guard: returns false in SSR/Node 22 (W120), when the UA already ran a
 * swipe-back visual transition (`hasUAVisualTransition === true`), or when `startViewTransition` is unavailable.
 */
export function shouldRunViewTransition(
  event?: { readonly hasUAVisualTransition?: boolean } | null,
  doc: Document | null | undefined = typeof window !== 'undefined' && typeof document !== 'undefined' ? document : null,
): boolean {
  if (event?.hasUAVisualTransition) return false;
  return Boolean(doc && typeof (doc as Document & { startViewTransition?: unknown }).startViewTransition === 'function');
}

/** Progressive `scrollend` listener with per-target `visualViewport` check (webkit.org/b/300493) and debounced fallback. */
export function onScrollEnd(
  target: EventTarget,
  callback: () => void,
  options: { readonly signal?: AbortSignal; readonly fallbackMs?: number } = {},
): () => void {
  if (options.signal?.aborted) return () => {};
  const ac = new AbortController();
  const sig = ac.signal;
  const win = getOwnerWindow(target) ?? (typeof window !== 'undefined' ? window : null);
  const isVisualViewport = win !== null && target === win.visualViewport;
  const hasNative = win !== null && (isVisualViewport ? 'onscrollend' in target : 'onscrollend' in win);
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

  const cleanup = () => {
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

/** Best-effort progressive tactile feedback via Navigator.vibrate() when available in a browser environment (W120). */
export function triggerHaptic(pattern: number | readonly number[] = 10): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  if (!nav || typeof nav.vibrate !== 'function') return false;
  try {
    return nav.vibrate(Array.isArray(pattern) ? [...pattern] : (pattern as number));
  } catch {
    return false;
  }
}
