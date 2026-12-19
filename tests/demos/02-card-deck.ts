import { attachSurface, rafSchedulePlugin, simultaneous, standardPlugins, type GestureHandle } from '@gestures/dom';
import { regrabAnimation, releaseAnimation, scrubAnimation } from '@gestures/dom/helpers';
import { createMotion, withPhysics, type MotionController } from '@gestures/physics/motion';
import { pan, swipe, tap } from '@gestures/recognizers';
import { autoMount, clamp, el, mountDemoShell, type DemoCleanup } from './shared.js';

const ITEMS = ['Card A · Alpine', 'Card B · Canyon', 'Card C · Fjord', 'Card D · Glacier', 'Card E · Oasis'];

export function mount(root: HTMLElement): DemoCleanup {
  const shell = mountDemoShell(
    root,
    '02 · Swipeable Card Deck',
    'pan + swipe(fling) + withPhysics + WAAPI scrubAnimation + undo + a11y trigger',
  );

  const stage = el('div', { className: 'deck-stage', id: 'deck-stage' });
  shell.stage.append(stage);

  let topIdx = 0;
  const decisions: Array<{ card: string; choice: 'like' | 'nope' }> = [];
  let activeHandle: GestureHandle | null = null;
  let activeMotion: MotionController | null = null;
  let bgAnim: Animation | null = null;

  const syncState = () => {
    shell.setStatus(`Card ${Math.min(topIdx + 1, ITEMS.length)}/${ITEMS.length} · decisions=${decisions.length}`);
    shell.setState({ topIdx, decisions: [...decisions] });
  };

  const commitDecision = (choice: 'like' | 'nope') => {
    const label = ITEMS[topIdx];
    if (!label) return;
    decisions.push({ card: label, choice });
    shell.log(`${choice.toUpperCase()} -> ${label}`);
    topIdx++;
    mountTopCard();
  };

  const mountTopCard = () => {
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
      stage.append(el('div', { id: 'deck-empty' }, 'All cards reviewed!'));
      syncState();
      return;
    }

    if (nextLabel) {
      const bgCard = el('div', { className: 'deck-card', id: 'deck-bg-card' }, el('strong', {}, nextLabel));
      stage.append(bgCard);
      if (typeof bgCard.animate === 'function') {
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

    const stamp = el('div', { className: 'deck-stamp' }, 'LIKE');
    const card = el(
      'div',
      { className: 'deck-card', id: 'deck-top-card', tabindex: 0, 'aria-label': currentLabel },
      stamp,
      el('strong', {}, currentLabel),
    );
    stage.append(card);

    let committed = false;
    const motion = createMotion({
      decay: false,
      spring: 'snappy',
      onUpdate: (s) => {
        const rot = clamp(s.x * 0.06, -18, 18);
        card.style.transform = `translate3d(${s.x.toFixed(1)}px, ${s.y.toFixed(1)}px, 0) rotate(${rot.toFixed(1)}deg)`;
        const progress = clamp(Math.abs(s.x) / 140, 0, 1);
        stamp.style.opacity = String(progress);
        stamp.textContent = s.x >= 0 ? 'LIKE' : 'NOPE';
        stamp.style.color = s.x >= 0 ? '#16a34a' : '#dc2626';
        if (bgAnim) scrubAnimation(bgAnim, progress);
      },
      onSettle: (s) => {
        if (committed) return;
        if (Math.abs(s.x) >= 130) {
          committed = true;
          if (bgAnim) releaseAnimation(bgAnim, 1);
          commitDecision(s.x > 0 ? 'like' : 'nope');
        }
      },
    });
    activeMotion = motion;

    activeHandle = attachSurface(card, {
      plugins: [...standardPlugins(), rafSchedulePlugin()],
      gestures: simultaneous(
        withPhysics(
          pan({
            axis: 'both',
            onStart: () => {
              if (bgAnim) regrabAnimation(bgAnim);
            },
            onEnd: (p) => {
              if (committed) return;
              const projected = motion.state.x + p.vx * 0.12;
              if (Math.abs(projected) >= 130) {
                motion.animateTo({ x: projected > 0 ? 360 : -360, y: motion.state.y });
              } else {
                motion.animateTo({ x: 0, y: 0 });
              }
            },
          }),
          motion,
        ),
        swipe({
          mode: 'fling',
          onRecognize: (p) => {
            if (committed) return;
            if (p.direction === 'right' || p.direction === 'left') {
              motion.animateTo({ x: p.direction === 'right' ? 360 : -360, y: 0 });
            }
          },
        }),
        tap({ onRecognize: () => shell.log(`inspect ${currentLabel}`) }),
      ),
    });

    syncState();
  };

  const nopeBtn = el('button', { id: 'btn-nope' }, 'Nope');
  const likeBtn = el('button', { id: 'btn-like' }, 'Like');
  const undoBtn = el('button', { id: 'btn-undo' }, 'Undo');
  nopeBtn.addEventListener('click', () => commitDecision('nope'));
  likeBtn.addEventListener('click', () => commitDecision('like'));
  undoBtn.addEventListener('click', () => {
    if (topIdx > 0) {
      topIdx--;
      decisions.pop();
      shell.log('undo');
      mountTopCard();
    }
  });
  shell.controls.append(nopeBtn, likeBtn, undoBtn);

  mountTopCard();

  return () => {
    activeHandle?.dispose();
    activeMotion?.dispose();
    bgAnim?.cancel();
  };
}

autoMount(mount);
