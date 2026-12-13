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
  if (dur > 0) anim.currentTime = Math.min(1, Math.max(0, progress)) * dur;
}

/** Resumes a scrubbed WAAPI animation at the specified playbackRate. */
export function releaseAnimation(anim: Animation, playbackRate = 1): void {
  anim.playbackRate = playbackRate;
  anim.play();
}

/** Pauses an in-flight WAAPI animation on pointer re-grab and returns current normalized progress [0, 1]. */
export function regrabAnimation(anim: Animation): number {
  anim.pause();
  const dur = durationOf(anim);
  const ct = typeof anim.currentTime === 'number' ? anim.currentTime : 0;
  return dur > 0 ? Math.min(1, Math.max(0, ct / dur)) : 0;
}
