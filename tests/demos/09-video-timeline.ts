/**
 * 09 · Video Timeline Scrubber & Media Player — two sibling Surfaces sharing one MotionController.
 *
 * Key API concepts:
 * - `withPhysics(pan, timelineMotion)`: inertial scrubbing with `decay` and hard `bounds`.
 * - `pinch` adjusting the motion's `bounds` live via `updateOptions()` (timeline zoom).
 * - `role="slider"` + the a11y **Sensor** (in `standardSensors()`): arrow keys become
 *   **Semantic Action** nudges that the same `pan` consumes.
 * - **Algebra**: `race(exclusive(doubleTap, singleTap), hold)` on the video screen.
 * - `contentRectProjector` for a letterboxed 16:9 video surface.
 */
import { attachSurface, exclusive, race, simultaneous } from '@gestures/dom';
import { contentRectProjector } from '@gestures/dom/projectors';
import { createMotion, withPhysics } from '@gestures/physics/motion';
import { hold, pan, pinch, tap } from '@gestures/recognizers';
import { autoMount, clamp, el, log, report, setStatus, type DemoCleanup } from './shared.js';

/** Intrinsic video width (content px) the screen projector maps pointer coordinates into. */
const VIDEO_W = 640;

export function mount(root: HTMLElement): DemoCleanup {
  // --- DOM setup & demo state ---

  const wrap = el('div', { className: 'video-wrap', id: 'video-wrap' });
  const screen = el('div', { className: 'video-screen', id: 'video-screen', role: 'region', tabindex: 0, 'aria-label': 'Video player' }, '00:00 / 02:00');
  const bar = el('div', { className: 'timeline-bar', id: 'timeline-bar' });
  const track = el('div', {
    className: 'timeline-track',
    id: 'timeline-track',
    role: 'slider',
    tabindex: 0,
    'aria-label': 'Video timeline',
    'aria-valuemin': '0',
    'aria-valuemax': '120',
    'aria-valuenow': '0',
  });
  const playhead = el('div', { className: 'timeline-playhead', id: 'timeline-playhead' });
  track.append(playhead);
  bar.append(track);
  wrap.append(screen, bar);
  root.append(wrap);

  const DURATION_S = 120;
  let playing = false;
  let speed = 1;
  let pxPerSec = 4;
  let rafId = 0;
  let lastTick = 0;

  const fmt = (sec: number) => {
    const s = Math.max(0, Math.round(sec));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };

  // --- Gestures: shared timeline motion ---
  // Motion `x` is the playhead in timeline px (seconds × pxPerSec). `decay: 'fast'` gives a short
  // fling glide; `rubberBand: false` hard-clamps at 0 and the end (no overscroll past the video).
  const timelineMotion = createMotion({
    initial: { x: 0 },
    bounds: { x: [0, DURATION_S * pxPerSec] },
    decay: 'fast',
    rubberBand: false,
    // Single render path: every pan, fling, seek, playback tick, and keyboard nudge ends up here.
    onUpdate: (s) => {
      const curSec = clamp(s.x / pxPerSec, 0, DURATION_S);
      const pct = (curSec / DURATION_S) * 100;
      playhead.style.left = `${pct.toFixed(2)}%`;
      track.setAttribute('aria-valuenow', String(Math.round(curSec)));
      screen.textContent = `${playing ? '▶' : '⏸'} ${fmt(curSec)} / ${fmt(DURATION_S)} · ${speed}×`;
      setStatus(`t=${curSec.toFixed(1)}s · ${playing ? 'playing' : 'paused'} · ${speed}× · zoom=${pxPerSec.toFixed(1)}px/s`);
      report({ curSec, playing, speed, pxPerSec });
    },
  });

  const stopPlayback = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };

  let activePan = false;
  let activePinch = false;

  const tickPlayback = (now: number) => {
    rafId = 0;
    if (!playing) return;
    const dt = lastTick ? Math.min(0.1, Math.max(0, (now - lastTick) / 1000)) : 0;
    lastTick = now;
    // Pause clock advancement while the user is actively scrubbing, pinching, or flinging the timeline.
    if (!activePan && !activePinch && timelineMotion.state.phase === 'idle' && dt > 0) {
      const nextSec = timelineMotion.state.x / pxPerSec + dt * speed;
      if (nextSec >= DURATION_S) {
        playing = false;
        timelineMotion.jumpTo({ x: DURATION_S * pxPerSec });
        return;
      }
      timelineMotion.jumpTo({ x: nextSec * pxPerSec });
    }
    rafId = requestAnimationFrame(tickPlayback);
  };

  const startPlayback = () => {
    if (timelineMotion.state.x / pxPerSec >= DURATION_S - 0.05) {
      timelineMotion.jumpTo({ x: 0 });
    }
    lastTick = performance.now();
    if (!rafId) rafId = requestAnimationFrame(tickPlayback);
  };

  // Imperative seek: `jumpTo` sets the pose instantly (no spring) and fires `onUpdate`.
  const seekBy = (deltaSec: number) => {
    const curSec = timelineMotion.state.x / pxPerSec;
    const nextSec = clamp(curSec + deltaSec, 0, DURATION_S);
    timelineMotion.jumpTo({ x: nextSec * pxPerSec });
    log(`seek ${deltaSec > 0 ? '+' : ''}${deltaSec}s -> ${nextSec.toFixed(1)}s`);
  };

  // --- Gestures: video screen ---
  // Video screen: double-tap left/right to seek ±10s, single-tap to play/pause, hold for 2x speed
  // Below, `jumpTo({ x: state.x })` re-emits the unchanged pose to repaint after play/speed changes.
  const screenHandle = attachSurface(screen, {
    // Maps pointer coordinates into 640×360 video space. `fill` because this mock screen stretches the "video"
    // over the whole element; with a real letterboxed <video>, `contain` would map the visible frame and
    // reject taps in the black gutters (projectPoint returns null there).
    projector: contentRectProjector(screen, { fit: 'fill', intrinsicWidth: VIDEO_W, intrinsicHeight: 360 }),
    // `race`: once hold activates for 2× speed, tap/double-tap are cancelled so release never toggles play/pause.
    gestures: race(
      // Priority order: the single tap waits for the double-tap to fail, so seeking never toggles play.
      exclusive(
        tap({
          taps: 2,
          // Seek direction from which half of the screen was double-tapped.
          onRecognize: (p) => {
            // `p.x` is in projected 640-wide content space, so split at the content centre (not the element's width).
            const half = VIDEO_W / 2;
            seekBy(p.x < half ? -10 : 10);
          },
        }),
        tap({
          taps: 1,
          onRecognize: () => {
            playing = !playing;
            log(playing ? 'play' : 'pause');
            if (playing) startPlayback();
            else stopPlayback();
            timelineMotion.jumpTo({ x: timelineMotion.state.x });
          },
        }),
      ),
      // Press-and-hold = temporary 2× speed; restore on both release (`onEnd`) and `onCancel`.
      hold({
        delayMs: 180,
        onStart: () => {
          speed = 2;
          log('hold -> 2x speed');
          timelineMotion.jumpTo({ x: timelineMotion.state.x });
        },
        onEnd: () => {
          speed = 1;
          log('release -> 1x speed');
          timelineMotion.jumpTo({ x: timelineMotion.state.x });
        },
        onCancel: ({ reason }) => {
          if (reason === 'disposed') return;
          speed = 1;
          timelineMotion.jumpTo({ x: timelineMotion.state.x });
        },
      }),
    ),
  });

  // --- Gestures: timeline track ---
  // Timeline scrubber: inertial pan + pinch zoom + role="slider" keyboard scrubbing via a11ySensor
  const trackHandle = attachSurface(track, {
    // `simultaneous` so a two-finger pinch can zoom while the scrub pan stays live.
    gestures: simultaneous(
      withPhysics(
        pan({
          axis: 'x',
          // Small Slop so scrubbing responds almost immediately on a thin track.
          slopPx: 2,
          onStart: () => {
            activePan = true;
          },
          onEnd: () => {
            activePan = false;
          },
          onCancel: () => {
            activePan = false;
          },
        }),
        timelineMotion,
      ),
      // Zoom the time scale around the current time: rescale bounds, then re-place the playhead
      // so the same second stays under it.
      pinch({
        onStart: () => {
          activePinch = true;
        },
        onChange: (p) => {
          const curSec = timelineMotion.state.x / pxPerSec;
          pxPerSec = clamp(pxPerSec * p.deltaScale, 2, 20);
          timelineMotion.updateOptions({ bounds: { x: [0, DURATION_S * pxPerSec] } });
          timelineMotion.jumpTo({ x: curSec * pxPerSec });
        },
        onEnd: () => {
          activePinch = false;
        },
        onCancel: () => {
          activePinch = false;
        },
      }),
    ),
  });

  timelineMotion.jumpTo({ x: 0 });

  return () => {
    stopPlayback();
    screenHandle.dispose();
    trackHandle.dispose();
    timelineMotion.dispose();
  };
}

autoMount(mount);
