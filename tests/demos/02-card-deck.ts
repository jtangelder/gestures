/**
 * 02 · Swipeable Card Deck
 *
 * Demonstrates a Tinder-style deck where only the top card owns a Surface:
 * - `withPhysics(pan(), motion)` drives a spring-only controller (`decay: false`); `onEnd` retargets
 *   the release with `animateTo()` based on a velocity-projected position.
 * - `swipe({ mode: 'fling' })` runs `simultaneous`ly with pan as a fast-flick commit path.
 * - WAAPI helpers (`scrubAnimation` / `regrabAnimation` / `releaseAnimation`) tie the next card's
 *   reveal animation to drag progress.
 * - Buttons commit the same decisions, giving non-gesture (a11y) parity.
 */
import { attachSurface, simultaneous, type GestureHandle } from '@gestures/dom';
import { createMotion, withPhysics, type MotionController } from '@gestures/physics';
import { pan, swipe, tap } from '@gestures/recognizers';
import { autoMount, clamp, el, log, report, setStatus, type DemoCleanup } from './shared.js';

const animDuration = (anim: Animation): number => {
  const dur = anim.effect?.getTiming().duration;
  return typeof dur === 'number' && Number.isFinite(dur) && dur > 0 ? dur : 0;
};
const scrubAnimation = (anim: Animation, progress: number) => {
  anim.pause();
  const dur = animDuration(anim);
  if (dur > 0) anim.currentTime = clamp(progress, 0, 1) * dur;
};
const releaseAnimation = (anim: Animation, playbackRate = 1) => {
  anim.playbackRate = playbackRate;
  const dur = animDuration(anim);
  const ct = typeof anim.currentTime === 'number' ? anim.currentTime : null;
  if (dur > 0 && ct !== null && ((playbackRate > 0 && ct >= dur) || (playbackRate < 0 && ct <= 0))) {
    anim.pause();
    return;
  }
  anim.play();
};
const regrabAnimation = (anim: Animation) => anim.pause();

const ITEMS = ['Card A · Alpine', 'Card B · Canyon', 'Card C · Fjord', 'Card D · Glacier', 'Card E · Oasis'];

/** Horizontal offset (px) past which a released card commits instead of springing back. */
const COMMIT_DISTANCE_PX = 130;
/** Off-screen x target a committed card flies to. */
const FLY_OUT_X = 360;
/** Seconds of release velocity added to the current position to project where a flick "would land". */
const VELOCITY_PROJECTION_S = 0.12;

export function mount(root: HTMLElement, controls: HTMLElement): DemoCleanup {
  // --- DOM setup ---

  const stage = el('div', { className: 'deck-stage', id: 'deck-stage' });
  root.append(stage);

  let topIdx = 0;
  const decisions: Array<{ card: string; choice: 'like' | 'nope' }> = [];
  let activeHandle: GestureHandle | null = null;
  let activeMotion: MotionController | null = null;
  let bgAnim: Animation | null = null;

  const prefersReducedMotion = () =>
    typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

  const nopeBtn = el('button', { id: 'btn-nope' }, 'Nope');
  const likeBtn = el('button', { id: 'btn-like' }, 'Like');
  const undoBtn = el('button', { id: 'btn-undo' }, 'Undo');

  const syncState = () => {
    const empty = topIdx >= ITEMS.length;
    nopeBtn.disabled = empty;
    likeBtn.disabled = empty;
    undoBtn.disabled = topIdx <= 0;
    setStatus(`Card ${Math.min(topIdx + 1, ITEMS.length)}/${ITEMS.length} · decisions=${decisions.length}`);
    report({ topIdx, decisions: [...decisions] });
  };

  const commitDecision = (choice: 'like' | 'nope') => {
    const label = ITEMS[topIdx];
    if (!label) return;
    decisions.push({ card: label, choice });
    log(`${choice.toUpperCase()} -> ${label}`);
    topIdx++;
    mountTopCard();
  };

  // Each new top card gets a fresh Surface + motion; the previous ones are disposed so no stale
  // recognizer or spring keeps running on a removed element.
  const mountTopCard = () => {
    const hadStageFocus = stage.contains(document.activeElement);
    const hadActionFocus = document.activeElement === likeBtn || document.activeElement === nopeBtn;
    const hadUndoFocus = document.activeElement === undoBtn;
    activeHandle?.dispose();
    activeMotion?.dispose();
    bgAnim?.cancel();
    activeHandle = null;
    activeMotion = null;
    bgAnim = null;
    stage.replaceChildren();

    const currentLabel = ITEMS[topIdx];
    const nextLabel = ITEMS[topIdx + 1];
    if (!currentLabel) {
      const emptyEl = el('div', { id: 'deck-empty', tabindex: -1 }, 'All cards reviewed!');
      stage.append(emptyEl);
      if (hadStageFocus || hadActionFocus) emptyEl.focus();
      syncState();
      return;
    }

    if (nextLabel) {
      // Match topCard's flex children (stamp placeholder + title) so the title doesn't jump when promoted.
      const bgStamp = el('div', { className: 'deck-stamp', 'aria-hidden': 'true' }, 'LIKE');
      const bgCard = el('div', { className: 'deck-card', id: 'deck-bg-card', 'aria-hidden': 'true' }, bgStamp, el('strong', {}, nextLabel));
      stage.append(bgCard);
      if (!prefersReducedMotion() && typeof bgCard.animate === 'function') {
        // Paused reveal animation that is scrubbed by drag progress instead of played on a timer.
        bgAnim = bgCard.animate(
          [
            { transform: 'scale(0.92) translateY(14px)', opacity: '0.75' },
            { transform: 'scale(1) translateY(0px)', opacity: '1' },
          ],
          { duration: 300, fill: 'both' },
        );
        scrubAnimation(bgAnim, 0);
      }
    }

    const stamp = el('div', { className: 'deck-stamp', 'aria-hidden': 'true' }, 'LIKE');
    const card = el('div', { className: 'deck-card', id: 'deck-top-card', role: 'group', tabindex: 0, 'aria-label': currentLabel }, stamp, el('strong', {}, currentLabel));
    stage.append(card);
    if (hadStageFocus || (hadUndoFocus && topIdx === 0)) card.focus();

    // --- Motion (physics) ---
    let committed = false;
    let pendingChoice: 'like' | 'nope' | null = null;
    const motion = createMotion({
      // No inertial glide and no bounds: the card either springs home or flies out via animateTo().
      decay: false,
      spring: 'snappy',
      onUpdate: (s) => {
        const rot = clamp(s.x * 0.06, -18, 18);
        card.style.transform = `translate3d(${s.x.toFixed(1)}px, ${s.y.toFixed(1)}px, 0) rotate(${rot.toFixed(1)}deg)`;
        const progress = clamp(Math.abs(s.x) / 140, 0, 1);
        stamp.style.opacity = String(progress);
        stamp.textContent = s.x >= 0 ? 'LIKE' : 'NOPE';
        stamp.style.color = s.x >= 0 ? 'var(--ok)' : 'var(--accent)';
        if (bgAnim) scrubAnimation(bgAnim, progress);
      },
      // Commit only once the fly-out spring has settled off-screen, so the exit animation finishes first.
      onSettle: (s) => {
        if (committed) return;
        const choice = pendingChoice ?? (Math.abs(s.x) >= COMMIT_DISTANCE_PX ? (s.x > 0 ? 'like' : 'nope') : null);
        if (choice) {
          committed = true;
          pendingChoice = null;
          if (bgAnim) releaseAnimation(bgAnim, 1);
          commitDecision(choice);
        } else if (bgAnim) {
          releaseAnimation(bgAnim, -1);
        }
      },
    });
    activeMotion = motion;

    // --- Gestures ---
    activeHandle = attachSurface(card, {
      gestures: simultaneous(
        // withPhysics feeds pan deltas into the motion (grab → move → release); pan itself needs no onChange.
        withPhysics(
          pan({
            axis: 'both', // free 2D drag; the card tilts with x
            onStart: () => {
              pendingChoice = null;
              // Pause the reveal if it was mid-playback so the drag takes over from its current frame.
              if (bgAnim) regrabAnimation(bgAnim);
            },
            // Runs after withPhysics has released the motion, so animateTo() here overrides the default settle.
            onEnd: (p) => {
              if (committed) return;
              // Project the landing point from release velocity (p.vx, px/s) so a short fast throw still commits.
              const projected = motion.state.x + p.vx * VELOCITY_PROJECTION_S;
              if (Math.abs(projected) >= COMMIT_DISTANCE_PX) {
                pendingChoice = projected > 0 ? 'like' : 'nope';
                if (bgAnim) releaseAnimation(bgAnim, 1);
                motion.animateTo({ x: projected > 0 ? FLY_OUT_X : -FLY_OUT_X, y: motion.state.y });
              } else {
                pendingChoice = null;
                if (bgAnim) releaseAnimation(bgAnim, -1);
                motion.animateTo({ x: 0, y: 0 });
              }
            },
            onCancel: ({ reason }) => {
              if (committed || reason === 'disposed') return;
              pendingChoice = null;
              if (bgAnim) releaseAnimation(bgAnim, -1);
              motion.animateTo({ x: 0, y: 0 });
            },
          }),
          motion,
        ),
        // Second commit path for quick horizontal flicks; 'fling' mode uses pan-friendly gates so it
        // recognizes alongside the concurrent pan instead of competing with it.
        swipe({
          mode: 'fling',
          onRecognize: (p) => {
            if (committed) return;
            if (p.direction === 'right' || p.direction === 'left') {
              pendingChoice = p.direction === 'right' ? 'like' : 'nope';
              if (bgAnim) releaseAnimation(bgAnim, 1);
              motion.animateTo({ x: p.direction === 'right' ? FLY_OUT_X : -FLY_OUT_X, y: 0 });
            }
          },
        }),
        // A tap (no movement past slop) inspects the card without disturbing the drag recognizers.
        tap({ onRecognize: () => log(`inspect ${currentLabel}`) }),
      ),
    });

    syncState();
  };

  // --- Controls (non-gesture parity) ---
  nopeBtn.addEventListener('click', () => commitDecision('nope'));
  likeBtn.addEventListener('click', () => commitDecision('like'));
  undoBtn.addEventListener('click', () => {
    if (topIdx > 0) {
      topIdx--;
      decisions.pop();
      log('undo');
      mountTopCard();
    }
  });
  controls.append(nopeBtn, likeBtn, undoBtn);

  mountTopCard();

  return () => {
    activeHandle?.dispose();
    activeMotion?.dispose();
    bgAnim?.cancel();
  };
}

autoMount(mount);
