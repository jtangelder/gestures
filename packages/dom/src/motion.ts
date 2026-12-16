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
 * Progressive View Transitions guard: returns false when the UA already ran a swipe-back visual
 * transition (`hasUAVisualTransition === true`) or when `document.startViewTransition` is unavailable.
 */
export function shouldRunViewTransition(
  event?: { readonly hasUAVisualTransition?: boolean } | null,
  doc: Document | null | undefined = typeof document !== 'undefined' ? document : null,
): boolean {
  if (event?.hasUAVisualTransition) return false;
  return Boolean(doc && typeof (doc as Document & { startViewTransition?: unknown }).startViewTransition === 'function');
}

/** Progressive `scrollend` listener with a debounced `scroll` fallback for Safari < 26.2. */
export function onScrollEnd(
  target: EventTarget,
  callback: () => void,
  options: { readonly signal?: AbortSignal; readonly fallbackMs?: number } = {},
): () => void {
  if (options.signal?.aborted) return () => {};
  const ac = new AbortController();
  const sig = ac.signal;
  const win = typeof window !== 'undefined' ? window : null;
  const hasNative = win !== null && 'onscrollend' in win;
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

/** Best-effort progressive tactile feedback via Navigator.vibrate() when available. */
export function triggerHaptic(pattern: number | readonly number[] = 10): boolean {
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  if (!nav || typeof nav.vibrate !== 'function') return false;
  try {
    return nav.vibrate(Array.isArray(pattern) ? [...pattern] : (pattern as number));
  } catch {
    return false;
  }
}
