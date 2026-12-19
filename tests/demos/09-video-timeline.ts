import { attachSurface, exclusive, simultaneous } from '@gestures/dom';
import { contentRectProjector } from '@gestures/dom/projectors';
import { createMotion, withPhysics } from '@gestures/physics/motion';
import { hold, pan, pinch, tap } from '@gestures/recognizers';
import { autoMount, clamp, el, mountDemoShell, type DemoCleanup } from './shared.js';

export function mount(root: HTMLElement): DemoCleanup {
  const shell = mountDemoShell(
    root,
    '09 · Video Timeline Scrubber & Media Player',
    'inertial timeline pan + pinch time-scale + role=slider a11ySensor + viewport double-tap ±10s seek + hold 2x speed',
  );

  const wrap = el('div', { className: 'video-wrap', id: 'video-wrap' });
  const screen = el('div', { className: 'video-screen', id: 'video-screen', tabindex: 0, 'aria-label': 'Video player' }, '00:00 / 02:00');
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
  shell.stage.append(wrap);

  const DURATION_S = 120;
  let playing = false;
  let speed = 1;
  let pxPerSec = 4;

  const fmt = (sec: number) => {
    const s = Math.max(0, Math.round(sec));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };

  const timelineMotion = createMotion({
    initial: { x: 0 },
    bounds: { x: [0, DURATION_S * pxPerSec] },
    decay: 'fast',
    rubberBand: false,
    onUpdate: (s) => {
      const curSec = clamp(s.x / pxPerSec, 0, DURATION_S);
      const pct = (curSec / DURATION_S) * 100;
      playhead.style.left = `${pct.toFixed(2)}%`;
      track.setAttribute('aria-valuenow', String(Math.round(curSec)));
      screen.textContent = `${playing ? '▶' : '⏸'} ${fmt(curSec)} / ${fmt(DURATION_S)} · ${speed}×`;
      shell.setStatus(`t=${curSec.toFixed(1)}s · ${playing ? 'playing' : 'paused'} · ${speed}× · zoom=${pxPerSec.toFixed(1)}px/s`);
      shell.setState({ curSec, playing, speed, pxPerSec });
    },
  });

  const seekBy = (deltaSec: number) => {
    const curSec = timelineMotion.state.x / pxPerSec;
    const nextSec = clamp(curSec + deltaSec, 0, DURATION_S);
    timelineMotion.jumpTo({ x: nextSec * pxPerSec });
    shell.log(`seek ${deltaSec > 0 ? '+' : ''}${deltaSec}s -> ${nextSec.toFixed(1)}s`);
  };

  // Video screen: double-tap left/right to seek ±10s, single-tap to play/pause, hold for 2x speed
  const screenHandle = attachSurface(screen, {
    projector: contentRectProjector(screen, { fit: 'contain', contentWidth: 640, contentHeight: 360 }),
    gestures: simultaneous(
      exclusive(
        tap({
          taps: 2,
          onRecognize: (p) => {
            const half = (screen.clientWidth || 640) * 0.5;
            seekBy(p.x < half ? -10 : 10);
          },
        }),
        tap({
          taps: 1,
          onRecognize: () => {
            playing = !playing;
            shell.log(playing ? 'play' : 'pause');
            timelineMotion.jumpTo({ x: timelineMotion.state.x });
          },
        }),
      ),
      hold({
        delayMs: 180,
        onStart: () => {
          speed = 2;
          shell.log('hold -> 2x speed');
          timelineMotion.jumpTo({ x: timelineMotion.state.x });
        },
        onEnd: () => {
          speed = 1;
          shell.log('release -> 1x speed');
          timelineMotion.jumpTo({ x: timelineMotion.state.x });
        },
        onCancel: () => {
          speed = 1;
          timelineMotion.jumpTo({ x: timelineMotion.state.x });
        },
      }),
    ),
  });

  // Timeline scrubber: inertial pan + pinch zoom + role="slider" keyboard scrubbing via a11ySensor
  const trackHandle = attachSurface(track, {
    gestures: simultaneous(
      withPhysics(
        pan({
          axis: 'x',
          slopPx: 2,
        }),
        timelineMotion,
      ),
      pinch({
        onChange: (p) => {
          const curSec = timelineMotion.state.x / pxPerSec;
          pxPerSec = clamp(pxPerSec * p.deltaScale, 2, 20);
          timelineMotion.updateOptions({ bounds: { x: [0, DURATION_S * pxPerSec] } });
          timelineMotion.jumpTo({ x: curSec * pxPerSec });
        },
      }),
    ),
  });

  timelineMotion.jumpTo({ x: 0 });

  return () => {
    screenHandle.dispose();
    trackHandle.dispose();
    timelineMotion.dispose();
  };
}

autoMount(mount);
