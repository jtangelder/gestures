import { attachSurface, exclusive, simultaneous } from '@gestures/dom';
import { contentRectProjector } from '@gestures/dom/projectors';
import { createMotion, withPhysics, type MotionState } from '@gestures/physics/motion';
import { quickScale, swipe, tap, transform } from '@gestures/recognizers';
import { autoMount, clamp, el, mountDemoShell, type DemoCleanup } from './shared.js';

const PHOTOS = [
  { title: 'Alpine Lake', bg: 'linear-gradient(135deg,#0ea5e9,#6366f1 55%,#ec4899)' },
  { title: 'Desert Dunes', bg: 'linear-gradient(135deg,#f59e0b,#ef4444 60%,#7c2d12)' },
  { title: 'Pine Forest', bg: 'linear-gradient(135deg,#10b981,#0f766e 60%,#1e3a8a)' },
];

export function mount(root: HTMLElement): DemoCleanup {
  const shell = mountDemoShell(
    root,
    '01 · Photo Lightbox & Cropper',
    'transform + withPhysics (dynamic scale bounds) + quickScale + double-tap focal zoom + swipe navigate',
  );

  let photoIdx = 0;
  let chromeVisible = true;
  let dismissed = false;

  const viewport = el('div', { className: 'lightbox-viewport', id: 'lightbox-viewport', tabindex: 0, 'aria-label': 'Photo viewer' });
  const photo = el('div', { className: 'lightbox-photo', id: 'lightbox-photo' }, PHOTOS[0]?.title ?? '');
  viewport.append(photo);
  shell.stage.append(viewport);

  const boundsForScale = (s: number) => {
    const maxX = Math.max(0, (320 * s - 320) * 0.5);
    const maxY = Math.max(0, (220 * s - 220) * 0.5);
    return { x: [-maxX, maxX] as const, y: [-maxY, maxY] as const, scale: [1, 4] as const };
  };

  const render = (s: MotionState) => {
    photo.style.transform = `translate3d(${s.x.toFixed(1)}px, ${s.y.toFixed(1)}px, 0) scale(${s.scale.toFixed(3)}) rotate(${(s.rotationRad * 180 / Math.PI).toFixed(1)}deg)`;
    shell.setStatus(`Photo ${photoIdx + 1}/${PHOTOS.length} · ${s.scale.toFixed(2)}× · (${Math.round(s.x)}, ${Math.round(s.y)}) · ${s.phase}`);
    shell.setState({ photoIdx, chromeVisible, dismissed, x: s.x, y: s.y, scale: s.scale, phase: s.phase });
  };

  const motion = createMotion({
    initial: { x: 0, y: 0, scale: 1, rotationRad: 0 },
    bounds: (s) => boundsForScale(clamp(s.scale, 1, 4)),
    decay: 'ios',
    rubberBand: 70,
    onUpdate: render,
    onSettle: render,
  });

  const setPhoto = (next: number) => {
    photoIdx = (next + PHOTOS.length) % PHOTOS.length;
    const item = PHOTOS[photoIdx];
    if (!item) return;
    photo.textContent = item.title;
    photo.style.background = item.bg;
    dismissed = false;
    motion.jumpTo({ x: 0, y: 0, scale: 1, rotationRad: 0 });
    shell.log(`photo -> ${item.title}`);
  };

  const projector = contentRectProjector(viewport, { fit: 'contain', contentWidth: 640, contentHeight: 380 });

  const handle = attachSurface(viewport, {
    projector,
    gestures: simultaneous(
      withPhysics(
        simultaneous(
          transform({ minScale: 0.7, maxScale: 4.5, allowRotate: false }),
          quickScale({ onStart: () => shell.log('quickScale:start') }),
        ),
        motion,
      ),
      exclusive(
        tap({
          taps: 2,
          onRecognize: (p) => {
            const targetScale = motion.state.scale > 1.3 ? 1 : 2.5;
            motion.zoomTo(targetScale, { x: p.x, y: p.y }, { x: 320, y: 190 });
            shell.log(`double-tap -> ${targetScale}x`);
          },
        }),
        tap({
          taps: 1,
          onRecognize: () => {
            chromeVisible = !chromeVisible;
            shell.log(`single-tap -> chrome=${chromeVisible}`);
            render(motion.state);
          },
        }),
      ),
      swipe({
        mode: 'fling',
        onRecognize: (p) => {
          if (motion.state.scale > 1.05) return;
          if (p.direction === 'left') setPhoto(photoIdx + 1);
          else if (p.direction === 'right') setPhoto(photoIdx - 1);
          else if (p.direction === 'down') {
            dismissed = true;
            shell.log('swipe-down -> dismiss');
            render(motion.state);
          }
        },
      }),
    ),
  });

  const resetBtn = el('button', { id: 'btn-reset' }, 'Reset');
  const nextBtn = el('button', { id: 'btn-next' }, 'Next photo');
  resetBtn.addEventListener('click', () => setPhoto(0));
  nextBtn.addEventListener('click', () => setPhoto(photoIdx + 1));
  shell.controls.append(resetBtn, nextBtn);

  render(motion.state);

  return () => {
    handle.dispose();
    motion.dispose();
  };
}

autoMount(mount);
