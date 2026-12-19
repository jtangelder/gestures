/**
 * 01 · Photo Lightbox & Cropper
 *
 * Demonstrates a full-screen photo viewer built from one gesture tree on one Surface:
 * - `transform()` + `quickScale()` share a single `createMotion()` controller via `withPhysics()`,
 *   so two-finger pinch, one-finger pan and one-handed tap-and-a-half zoom all drive the same pose.
 * - Dynamic motion `bounds` (pan limits grow with zoom) + `rubberBand` + `'ios'` decay on release.
 * - `exclusive(doubleTap, singleTap)` so a double-tap never also fires the single-tap action.
 * - `motion.zoomTo()` for focal double-tap zoom that keeps the tapped point under the finger.
 * - `swipe({ mode: 'fling' })` composed `simultaneous`ly with pan for navigate / dismiss.
 * - A `contentRectProjector` so recognizers receive content-space coordinates.
 */
import { attachSurface, exclusive, simultaneous } from '@gestures/dom';
import { elementProjector } from '@gestures/dom/projectors';
import { createMotion, withPhysics, type MotionState } from '@gestures/physics/motion';
import { quickScale, swipe, tap, transform } from '@gestures/recognizers';
import { autoMount, clamp, el, mountDemoShell, type DemoCleanup } from './shared.js';

const PHOTOS = [
  { title: 'Alpine Lake', bg: 'linear-gradient(135deg,#0ea5e9,#6366f1 55%,#ec4899)' },
  { title: 'Desert Dunes', bg: 'linear-gradient(135deg,#f59e0b,#ef4444 60%,#7c2d12)' },
  { title: 'Pine Forest', bg: 'linear-gradient(135deg,#10b981,#0f766e 60%,#1e3a8a)' },
];

export function mount(root: HTMLElement): DemoCleanup {
  // --- DOM setup ---
  const shell = mountDemoShell(root, '01 · Photo Lightbox & Cropper', 'Zoom, pan and swipe through photos with natural momentum.', {
    about: 'Pinch-to-zoom photo viewer with momentum, rubber-banded edges and a swipe to flip between photos.',
    gestures: [
      { name: 'Pinch or Ctrl/⌘ + scroll', how: 'zoom in and out (two fingers on touch, the wheel or a trackpad pinch on desktop)' },
      { name: 'Drag', how: 'pan around a zoomed-in photo; it glides to a stop and bounces softly at the edges' },
      { name: 'Double-tap', how: 'zoom into the spot you tapped; double-tap again to zoom back out' },
      { name: 'Tap, then drag up or down', how: 'one-finger zoom, like in Maps' },
      { name: 'Single tap', how: 'show or hide the photo caption and controls' },
      { name: 'Quick horizontal swipe', how: 'jump to the next photo (when not zoomed in)' },
    ],
  });

  let photoIdx = 0;
  let chromeVisible = true;
  let dismissed = false;

  const viewport = el('div', { className: 'lightbox-viewport', id: 'lightbox-viewport', tabindex: 0, 'aria-label': 'Photo viewer' });
  const photo = el('div', { className: 'lightbox-photo', id: 'lightbox-photo' }, PHOTOS[0]?.title ?? '');
  viewport.append(photo);
  shell.stage.append(viewport);

  const render = (s: MotionState) => {
    photo.style.transform = `translate3d(${s.x.toFixed(1)}px, ${s.y.toFixed(1)}px, 0) scale(${s.scale.toFixed(3)}) rotate(${((s.rotationRad * 180) / Math.PI).toFixed(1)}deg)`;
    shell.setStatus(`Photo ${photoIdx + 1}/${PHOTOS.length} · ${s.scale.toFixed(2)}× · (${Math.round(s.x)}, ${Math.round(s.y)}) · ${s.phase}`);
    shell.setState({ photoIdx, chromeVisible, dismissed, x: s.x, y: s.y, scale: s.scale, phase: s.phase });
  };

  // --- Motion (physics) ---

  // Pan limits scale with zoom: at 1× the photo can't move; at s× it may travel half the overflow each way,
  // so the photo edge never drags inside the viewport.
  const boundsForScale = (s: number) => {
    const maxX = Math.max(0, (320 * s - 320) * 0.5);
    const maxY = Math.max(0, (220 * s - 220) * 0.5);
    return { x: [-maxX, maxX] as const, y: [-maxY, maxY] as const, scale: [1, 4] as const };
  };

  // One shared controller: gestures feed it via withPhysics(), buttons/taps drive it imperatively (zoomTo/jumpTo).
  const motion = createMotion({
    initial: { x: 0, y: 0, scale: 1, rotationRad: 0 },
    // Resolver form of `bounds` is re-evaluated against the current pose, enabling zoom-dependent limits.
    bounds: (s) => boundsForScale(clamp(s.scale, 1, 4)),
    decay: 'ios', // fling momentum after release
    rubberBand: 70, // damped overscroll (px) past bounds instead of a hard clamp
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

  // --- Gestures ---

  // Projector: maps client coordinates to viewport-local CSS px (rect cached, no hot-path reflow),
  // the same px space the motion pose translates the photo in, so tap `x`/`y` work as zoom focal points.
  const projector = elementProjector(viewport);

  const handle = attachSurface(viewport, {
    projector,
    // Top level is `simultaneous`: zoom/pan, taps and swipe all observe the same contacts;
    // each handler guards its own action (e.g. swipe ignores zoomed photos).
    gestures: simultaneous(
      // withPhysics wraps the whole subtree with one controller, so transform and quickScale write to the same pose.
      withPhysics(
        simultaneous(
          // Wider than the motion's [1, 4] scale bounds so pinches can overshoot and rubber-band back.
          // allowRotate: false — a photo viewer should not tilt.
          transform({ minScale: 0.7, maxScale: 4.5, allowRotate: false }),
          // One-handed zoom: tap, then drag vertically on the second touch.
          quickScale({ onStart: () => shell.log('quickScale:start') }),
        ),
        motion,
      ),
      // `exclusive` gives earlier children priority: the single tap waits until the double tap fails,
      // so a double-tap zooms without also toggling chrome.
      exclusive(
        tap({
          taps: 2,
          onRecognize: (p) => {
            const targetScale = motion.state.scale > 1.3 ? 1 : 2.5;
            // zoomTo(scale, focal, origin): keeps the tapped point (p.x, p.y) stationary while springing to the
            // target scale. `origin` is the photo's transform-origin pivot at rest: the viewport centre, since the
            // photo is centred by grid layout. Reading clientWidth here is fine: a tap is not a hot path.
            const pivot = { x: viewport.clientWidth / 2, y: viewport.clientHeight / 2 };
            motion.zoomTo(targetScale, { x: p.x, y: p.y }, pivot);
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
      // 'fling' mode relaxes swipe's strict duration/cone gates so it can coexist with a concurrent pan.
      swipe({
        mode: 'fling',
        onRecognize: (p) => {
          // When zoomed in, a fast drag means "pan the photo", not "next photo".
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

  // --- Controls ---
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
