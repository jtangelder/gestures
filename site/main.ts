import type { DirectContact, GestureNode } from '@gestures/core';
import {
  attachSurface,
  exclusive,
  race,
  rafSchedulePlugin,
  sequence,
  simultaneous,
  type GestureHandle,
} from '@gestures/dom';
import { observeReducedMotion } from '@gestures/dom/helpers';
import { elementProjector } from '@gestures/dom/projectors';
import {
  decayHitBoundary,
  IOS_DECEL_NORMAL,
  projectDecay,
  rubberBand,
  sampleDecay,
  Spring,
  SPRING_SNAPPY,
} from '@gestures/physics';
import { hold, pan, pinch, quickScale, rotate, swipe, tap } from '@gestures/recognizers';
import { renderPointerOverlay } from '../playground/overlay.js';
import { mountCodeTabs } from './examples.js';

type DemoMode = 'canvas' | 'sequence' | 'fling';

interface CardPose {
  x: number;
  y: number;
  scale: number;
  rotDeg: number;
}

const RAD_TO_DEG = 180 / Math.PI;
const ZERO_POSE: CardPose = { x: 0, y: 0, scale: 1, rotDeg: 0 };
const RUBBER_DIM = 84;

function mountShowcase(): () => void {
  const stage = document.getElementById('heroStage') as HTMLDivElement | null;
  const overlay = document.getElementById('heroOverlay') as SVGSVGElement | null;
  const card = document.getElementById('heroCard') as HTMLDivElement | null;
  const cardTitle = document.getElementById('heroCardTitle') as HTMLElement | null;
  const cardMeta = document.getElementById('heroCardMeta') as HTMLElement | null;
  const cardHint = document.getElementById('heroCardHint') as HTMLElement | null;
  const hud = document.getElementById('heroHud') as HTMLDivElement | null;
  const hudLabel = document.getElementById('heroGestureLabel') as HTMLElement | null;
  const hudBadge = document.getElementById('heroStateBadge') as HTMLElement | null;
  const announcer = document.getElementById('heroAnnouncer') as HTMLElement | null;
  const announcerB = document.getElementById('heroAnnouncerB') as HTMLElement | null;
  const modeDesc = document.getElementById('heroModeDesc') as HTMLElement | null;
  const modeCanvasBtn = document.getElementById('modeCanvasBtn') as HTMLButtonElement | null;
  const modeSequenceBtn = document.getElementById('modeSequenceBtn') as HTMLButtonElement | null;
  const modeFlingBtn = document.getElementById('modeFlingBtn') as HTMLButtonElement | null;
  const resetBtn = document.getElementById('heroResetBtn') as HTMLButtonElement | null;
  const controlsDisclosure = document.getElementById('stageControlsDisclosure') as HTMLDetailsElement | null;

  // Fling mode elements
  const flingPane = document.getElementById('flingPane') as HTMLDivElement | null;
  const flingTrack = document.getElementById('flingTrack') as HTMLDivElement | null;
  const flingPuck = document.getElementById('flingPuck') as HTMLDivElement | null;
  const flingMarker = document.getElementById('flingMarker') as HTMLDivElement | null;
  const flingReadout = document.getElementById('flingReadout') as HTMLElement | null;

  if (
    !stage ||
    !overlay ||
    !card ||
    !cardTitle ||
    !cardMeta ||
    !cardHint ||
    !hud ||
    !hudLabel ||
    !hudBadge ||
    !modeDesc ||
    !modeCanvasBtn ||
    !modeSequenceBtn ||
    !modeFlingBtn ||
    !resetBtn ||
    !flingPane ||
    !flingTrack ||
    !flingPuck ||
    !flingMarker ||
    !flingReadout
  ) {
    return () => {};
  }

  let mode: DemoMode = 'canvas';
  let pose: CardPose = { ...ZERO_POSE };
  let activeContacts: readonly DirectContact[] = [];
  let reducedMotion = false;
  let springRaf: number | null = null;
  let idleResetTimer: ReturnType<typeof setTimeout> | null = null;
  let stageHandle: GestureHandle | null = null;
  let flingHandle: GestureHandle | null = null;
  let announcerSlot = 0;

  // Cached stage & track dimensions refreshed only on cold mount/resize (zero hot-path layout reads)
  let stageWidth = stage.clientWidth;
  let stageHeight = stage.clientHeight;
  let trackLimit = 110;
  let rawPuckPos = 0;
  let displayPuckPos = 0;
  let isDraggingPuck = false;
  let flingRaf: number | null = null;

  const stageProjector = elementProjector(stage);
  const trackProjector = elementProjector(flingTrack);

  const measureTrack = () => {
    const w = flingTrack.clientWidth;
    if (w > 0) trackLimit = Math.max(72, Math.round(w * 0.34));
  };

  const onResize = () => {
    if (activeContacts.length === 0) {
      stageWidth = stage.clientWidth;
      stageHeight = stage.clientHeight;
    }
    if (!isDraggingPuck) measureTrack();
  };
  window.addEventListener('resize', onResize, { passive: true });

  const unsubMotion = observeReducedMotion(window, (rm) => {
    reducedMotion = rm;
  });

  const announcePolite = (message: string) => {
    const docNotify = document as Document & { ariaNotify?: (msg: string, opts?: { priority?: string }) => void };
    if (typeof docNotify.ariaNotify === 'function') {
      try {
        docNotify.ariaNotify(message, { priority: 'normal' });
        return;
      } catch {
        // Fall through to dual-slot live region
      }
    }
    const slots = [announcer, announcerB].filter((el): el is HTMLElement => el !== null);
    if (slots.length === 0) return;
    const slot = slots[announcerSlot % slots.length] as HTMLElement;
    const other = slots[(announcerSlot + 1) % slots.length];
    announcerSlot++;
    if (other && other !== slot) other.textContent = '';
    slot.textContent = message;
  };

  const setHud = (label: string, badge: string, state: 'idle' | 'active' | 'recognized' | 'pressing') => {
    hud.dataset['state'] = state;
    hudLabel.textContent = label;
    hudBadge.textContent = badge;
    if (state === 'recognized') announcePolite(label);
  };

  const cancelSpring = () => {
    if (springRaf !== null) {
      cancelAnimationFrame(springRaf);
      springRaf = null;
    }
  };

  const stopFlingAnim = () => {
    if (flingRaf !== null) {
      cancelAnimationFrame(flingRaf);
      flingRaf = null;
    }
  };

  const renderPose = () => {
    card.style.transform = `translate3d(${pose.x.toFixed(1)}px, ${pose.y.toFixed(1)}px, 0) scale(${pose.scale.toFixed(3)}) rotate(${pose.rotDeg.toFixed(1)}deg)`;
    cardMeta.textContent = `(${Math.round(pose.x)}, ${Math.round(pose.y)}) · ${pose.scale.toFixed(2)}× · ${Math.round(pose.rotDeg)}°`;
  };

  const clampSpringVel = (v: number) => Math.max(-900, Math.min(900, v));

  const springToRest = (vx = 0, vy = 0) => {
    cancelSpring();
    if (reducedMotion) {
      pose = { ...ZERO_POSE };
      renderPose();
      return;
    }
    const sx = new Spring({ from: pose.x, to: 0, velocity: vx, durationMs: 360, bounce: 0.14 });
    const sy = new Spring({ from: pose.y, to: 0, velocity: vy, durationMs: 360, bounce: 0.14 });
    const ss = new Spring({ from: pose.scale, to: 1, durationMs: 360, bounce: 0.12 });
    const sr = new Spring({ from: pose.rotDeg, to: 0, durationMs: 360, bounce: 0.12 });
    const t0 = performance.now();

    const step = (now: number) => {
      const elapsedMs = Math.max(0, now - t0);
      const ex = sx.evaluate(elapsedMs);
      const ey = sy.evaluate(elapsedMs);
      const es = ss.evaluate(elapsedMs);
      const er = sr.evaluate(elapsedMs);
      pose = { x: ex.value, y: ey.value, scale: es.value, rotDeg: er.value };
      renderPose();
      if (ex.done && ey.done && es.done && er.done) {
        pose = { ...ZERO_POSE };
        renderPose();
        springRaf = null;
        return;
      }
      springRaf = requestAnimationFrame(step);
    };
    springRaf = requestAnimationFrame(step);
  };

  const scheduleIdleHud = () => {
    if (idleResetTimer) clearTimeout(idleResetTimer);
    idleResetTimer = setTimeout(() => {
      if (activeContacts.length === 0 && mode !== 'fling') {
        setHud(
          mode === 'canvas'
            ? 'Drag, flick, pinch, rotate, double-tap, or scroll'
            : 'Hold 300ms to lift card, then drag or flick',
          'idle',
          'idle',
        );
      }
    }, 1600);
  };

  const clearHoldStyles = () => {
    delete card.dataset['hold'];
  };

  // --- Spring fling helpers ---
  const applyRubberBand = (pos: number): number => {
    if (pos > trackLimit) return trackLimit + rubberBand(pos - trackLimit, RUBBER_DIM);
    if (pos < -trackLimit) return -trackLimit + rubberBand(pos + trackLimit, RUBBER_DIM);
    return pos;
  };

  const renderPuck = (pos: number, vel = 0, target?: number) => {
    displayPuckPos = pos;
    const clamped = Math.max(-trackLimit - RUBBER_DIM, Math.min(trackLimit + RUBBER_DIM, pos));
    flingPuck.style.transform = `translate3d(${clamped.toFixed(1)}px, 0, 0)`;
    const overscroll = pos > trackLimit ? pos - trackLimit : pos < -trackLimit ? pos + trackLimit : 0;
    flingPuck.dataset['overscroll'] = Math.abs(overscroll) > 1 ? 'true' : 'false';
    flingReadout.textContent =
      Math.abs(overscroll) > 1
        ? `${Math.round(pos)} px · rubber ${overscroll > 0 ? '+' : ''}${Math.round(overscroll)} px`
        : `${Math.round(pos)} px · ${Math.round(vel)} px/s`;

    if (target !== undefined) {
      const markerX = Math.max(-trackLimit, Math.min(trackLimit, target));
      flingMarker.style.transform = `translate3d(${markerX.toFixed(1)}px, 0, 0)`;
      flingMarker.style.opacity = '1';
    } else {
      flingMarker.style.opacity = '0';
    }
  };

  const runPuckSpring = (to: number, initialVelocity: number, label: string) => {
    stopFlingAnim();
    const clampedTo = Math.max(-trackLimit, Math.min(trackLimit, to));
    if (reducedMotion) {
      rawPuckPos = clampedTo;
      renderPuck(clampedTo, 0, clampedTo);
      setHud(`${label} → ${Math.round(clampedTo)} px`, 'ended', 'recognized');
      return;
    }
    const spring = new Spring({
      ...SPRING_SNAPPY,
      from: displayPuckPos,
      to: clampedTo,
      velocity: initialVelocity,
    });
    const t0 = performance.now();
    setHud(label, 'spring', 'active');

    const tick = (now: number) => {
      const elapsedMs = Math.max(0, now - t0);
      const s = spring.evaluate(elapsedMs);
      rawPuckPos = s.value;
      renderPuck(s.value, s.velocity, clampedTo);
      if (s.done) {
        rawPuckPos = clampedTo;
        renderPuck(clampedTo, 0, clampedTo);
        flingRaf = null;
        setHud(`Settled at ${Math.round(clampedTo)} px`, 'idle', 'recognized');
        return;
      }
      flingRaf = requestAnimationFrame(tick);
    };
    flingRaf = requestAnimationFrame(tick);
  };

  const launchFling = (velocity: number) => {
    stopFlingAnim();
    if (displayPuckPos > trackLimit || displayPuckPos < -trackLimit) {
      const wall = displayPuckPos > trackLimit ? trackLimit : -trackLimit;
      runPuckSpring(wall, velocity * 0.35, 'Rubber rebound');
      return;
    }

    const v = Math.max(-3600, Math.min(3600, velocity));
    if (Math.abs(v) < 60) {
      runPuckSpring(displayPuckPos, 0, 'Settled');
      return;
    }

    const projected = projectDecay(displayPuckPos, v, IOS_DECEL_NORMAL);
    const boundary = v >= 0 ? trackLimit : -trackLimit;
    const hit = decayHitBoundary(displayPuckPos, v, boundary, IOS_DECEL_NORMAL);

    if (reducedMotion) {
      const finalPos = Math.max(-trackLimit, Math.min(trackLimit, projected));
      rawPuckPos = finalPos;
      renderPuck(finalPos, 0, finalPos);
      setHud(`Landed at ${Math.round(finalPos)} px`, 'ended', 'recognized');
      return;
    }

    const startPos = displayPuckPos;
    const startMs = performance.now();
    const targetVisual = Math.max(-trackLimit, Math.min(trackLimit, projected));
    setHud(
      hit.hit ? `Fling → wall in ${Math.round(hit.timeMs)} ms` : `Decay → ${Math.round(projected)} px`,
      'decay',
      'active',
    );

    const tickDecay = (now: number) => {
      const elapsedMs = Math.max(0, now - startMs);
      if (hit.hit && elapsedMs >= hit.timeMs) {
        rawPuckPos = boundary;
        renderPuck(boundary, hit.velocity, boundary);
        runPuckSpring(boundary, hit.velocity * 0.45, 'Wall bounce');
        return;
      }
      const sample = sampleDecay(startPos, v, elapsedMs, IOS_DECEL_NORMAL);
      rawPuckPos = sample.value;
      renderPuck(sample.value, sample.velocity, targetVisual);
      if (Math.abs(sample.velocity) < 12) {
        rawPuckPos = sample.value;
        renderPuck(rawPuckPos, 0, rawPuckPos);
        flingRaf = null;
        setHud(`Stopped at ${Math.round(rawPuckPos)} px`, 'idle', 'recognized');
        return;
      }
      flingRaf = requestAnimationFrame(tickDecay);
    };
    flingRaf = requestAnimationFrame(tickDecay);
  };

  // --- Stage gestures (Canvas & Hold -> Drag) ---
  const buildStageGestures = (targetMode: 'canvas' | 'sequence'): GestureNode[] => {
    if (targetMode === 'sequence') {
      return [
        sequence(
          hold({
            delayMs: 300,
            highlightDelayMs: 90,
            onHighlight: () => {
              card.dataset['hold'] = 'pressing';
              cardTitle.textContent = 'Keep holding…';
              setHud('Hold highlighting…', 'pressing', 'pressing');
            },
            onStart: () => {
              cancelSpring();
              card.dataset['hold'] = 'lifted';
              pose = { ...pose, scale: 1.06 };
              renderPose();
              cardTitle.textContent = 'Lifted — drag now';
              setHud('Hold → Pan unlocked', 'began', 'recognized');
            },
            onEnd: () => {
              clearHoldStyles();
              cardTitle.textContent = 'Hold 300ms → Drag';
              setHud('Sequence ended', 'ended', 'recognized');
              springToRest();
              scheduleIdleHud();
            },
            onCancel: () => {
              clearHoldStyles();
              cardTitle.textContent = 'Hold 300ms → Drag';
              setHud('Hold cancelled', 'cancelled', 'idle');
              springToRest();
              scheduleIdleHud();
            },
          }),
          simultaneous(
            pan({
              axis: 'both',
              onStart: cancelSpring,
              onChange: (e) => {
                pose = { ...pose, x: pose.x + e.deltaX, y: pose.y + e.deltaY };
                renderPose();
                setHud(`Sequence Pan (${Math.round(e.totalX)}, ${Math.round(e.totalY)})`, 'changed', 'active');
              },
              onEnd: (e) => {
                clearHoldStyles();
                cardTitle.textContent = 'Hold 300ms → Drag';
                setHud(`Hold → Pan (${Math.round(e.speed)} px/s)`, 'ended', 'recognized');
                springToRest(clampSpringVel(e.vx * 0.15), clampSpringVel(e.vy * 0.15));
                scheduleIdleHud();
              },
              onCancel: () => {
                clearHoldStyles();
                cardTitle.textContent = 'Hold 300ms → Drag';
                springToRest();
              },
            }),
            swipe({
              mode: 'fling',
              onRecognize: (e) => {
                clearHoldStyles();
                cardTitle.textContent = `Swipe ${e.direction}`;
                setHud(`Hold → Swipe ${e.direction} (${Math.round(e.speed)} px/s)`, 'ended', 'recognized');
                springToRest(clampSpringVel(e.vx * 0.3), clampSpringVel(e.vy * 0.3));
                scheduleIdleHud();
              },
            }),
          ),
        ),
      ];
    }

    return [
      race(
        exclusive(
          tap({
            id: 'hero-dbltap',
            taps: 2,
            onRecognize: () => {
              cardTitle.textContent = 'Double Tap — Reset';
              setHud('Double Tap recognized', 'ended', 'recognized');
              springToRest();
              scheduleIdleHud();
            },
          }),
          tap({
            id: 'hero-tap',
            taps: 1,
            onRecognize: (e) => {
              cardTitle.textContent = `Tap (${e.deviceKind})`;
              setHud(`Tap (${e.deviceKind})`, 'ended', 'recognized');
              scheduleIdleHud();
            },
          }),
        ),
        quickScale({
          onStart: cancelSpring,
          onChange: (e) => {
            pose = { ...pose, scale: Math.max(0.4, Math.min(3, pose.scale * e.deltaScale)) };
            renderPose();
            cardTitle.textContent = `Quick Scale ${pose.scale.toFixed(2)}×`;
            setHud(`Quick Scale ${pose.scale.toFixed(2)}×`, 'changed', 'active');
          },
          onEnd: () => {
            setHud('Quick Scale ended', 'ended', 'recognized');
            springToRest();
            scheduleIdleHud();
          },
        }),
        simultaneous(
          pan({
            axis: 'both',
            slopPx: 8,
            onStart: cancelSpring,
            onChange: (e) => {
              pose = { ...pose, x: pose.x + e.deltaX, y: pose.y + e.deltaY };
              renderPose();
              cardTitle.textContent = `Pan (${e.modality})`;
              setHud(
                `Pan Δ(${Math.round(e.totalX)}, ${Math.round(e.totalY)}) · ${Math.round(e.speed)} px/s`,
                'changed',
                'active',
              );
            },
            onEnd: (e) => {
              setHud(`Pan ended (${Math.round(e.speed)} px/s)`, 'ended', 'recognized');
              if (activeContacts.length === 0) {
                springToRest(clampSpringVel(e.vx * 0.15), clampSpringVel(e.vy * 0.15));
              }
              scheduleIdleHud();
            },
            onCancel: () => {
              if (activeContacts.length === 0) springToRest();
            },
          }),
          swipe({
            mode: 'fling',
            onRecognize: (e) => {
              cardTitle.textContent = `Swipe ${e.direction}`;
              setHud(`Swipe ${e.direction} (${Math.round(e.speed)} px/s)`, 'ended', 'recognized');
              if (activeContacts.length === 0) {
                springToRest(clampSpringVel(e.vx * 0.3), clampSpringVel(e.vy * 0.3));
              }
              scheduleIdleHud();
            },
          }),
          pinch({
            scaleSlop: 0.04,
            onStart: cancelSpring,
            onChange: (e) => {
              pose = { ...pose, scale: Math.max(0.4, Math.min(3, pose.scale * e.deltaScale)) };
              renderPose();
              cardTitle.textContent = `Pinch ${pose.scale.toFixed(2)}×`;
              setHud(`Pinch (${e.modality}) ${pose.scale.toFixed(2)}×`, 'changed', 'active');
            },
            onEnd: () => {
              setHud(`Pinch ended (${pose.scale.toFixed(2)}×)`, 'ended', 'recognized');
              if (activeContacts.length === 0) springToRest();
              scheduleIdleHud();
            },
          }),
          rotate({
            minAngleDeg: 5,
            onStart: cancelSpring,
            onChange: (e) => {
              pose = { ...pose, rotDeg: pose.rotDeg + e.deltaRotationRad * RAD_TO_DEG };
              renderPose();
              cardTitle.textContent = `Rotate ${Math.round(pose.rotDeg)}°`;
              setHud(`Rotate ${pose.rotDeg.toFixed(1)}°`, 'changed', 'active');
            },
            onEnd: () => {
              setHud(`Rotate ended (${pose.rotDeg.toFixed(1)}°)`, 'ended', 'recognized');
              if (activeContacts.length === 0) springToRest();
              scheduleIdleHud();
            },
          }),
        ),
        hold({
          delayMs: 420,
          onHighlight: () => {
            card.dataset['hold'] = 'pressing';
          },
          onStart: () => {
            card.dataset['hold'] = 'lifted';
            cardTitle.textContent = 'Hold active';
            setHud('Hold recognized', 'began', 'recognized');
          },
          onEnd: () => {
            clearHoldStyles();
            cardTitle.textContent = 'Try a gesture';
            setHud('Hold ended', 'ended', 'recognized');
            scheduleIdleHud();
          },
          onCancel: ({ reason }) => {
            const wasLifted = card.dataset['hold'] === 'lifted';
            clearHoldStyles();
            if (wasLifted && reason !== 'arbitration-denied' && reason !== 'escalated') {
              cardTitle.textContent = 'Try a gesture';
              setHud('Hold cancelled', 'cancelled', 'idle');
              scheduleIdleHud();
            }
          },
        }),
      ),
    ];
  };

  const mountMode = (nextMode: DemoMode) => {
    mode = nextMode;
    cancelSpring();
    stopFlingAnim();
    clearHoldStyles();
    if (idleResetTimer) clearTimeout(idleResetTimer);
    stageHandle?.dispose();
    stageHandle = null;
    flingHandle?.dispose();
    flingHandle = null;

    modeCanvasBtn.setAttribute('aria-pressed', String(mode === 'canvas'));
    modeSequenceBtn.setAttribute('aria-pressed', String(mode === 'sequence'));
    modeFlingBtn.setAttribute('aria-pressed', String(mode === 'fling'));

    const isFling = mode === 'fling';
    stage.hidden = isFling;
    flingPane.hidden = !isFling;
    if (controlsDisclosure) {
      controlsDisclosure.open = false;
      controlsDisclosure.dataset['inactive'] = String(isFling);
    }

    modeDesc.replaceChildren();
    if (mode === 'canvas') {
      const c1 = document.createElement('code');
      c1.textContent = 'simultaneous(pan, swipe, pinch, rotate)';
      const c2 = document.createElement('code');
      c2.textContent = 'exclusive(dblTap, tap)';
      const c3 = document.createElement('code');
      c3.textContent = 'quickScale';
      modeDesc.append(c1, ' + ', c2, ' + ', c3);
    } else if (mode === 'sequence') {
      const c1 = document.createElement('code');
      c1.textContent = 'sequence(hold({ delayMs: 300 }), simultaneous(pan, swipe))';
      modeDesc.append(c1);
    } else {
      const c1 = document.createElement('code');
      c1.textContent = "pan({ axis: 'x' })";
      const c2 = document.createElement('code');
      c2.textContent = 'rubberBand()';
      const c3 = document.createElement('code');
      c3.textContent = 'decayHitBoundary()';
      const c4 = document.createElement('code');
      c4.textContent = 'Spring';
      modeDesc.append(c1, ' + ', c2, ' + ', c3, ' + ', c4);
    }

    if (isFling) {
      measureTrack();
      rawPuckPos = 0;
      renderPuck(0, 0);
      setHud('Drag past a wall or flick the puck', 'idle', 'idle');

      flingHandle = attachSurface(flingTrack, {
        plugins: [rafSchedulePlugin()],
        projector: trackProjector,
        gestures: [
          pan({
            axis: 'x',
            slopPx: 3,
            onStart: () => {
              isDraggingPuck = true;
              stopFlingAnim();
              rawPuckPos = displayPuckPos;
            },
            onChange: (e) => {
              rawPuckPos += e.deltaX;
              const next = applyRubberBand(rawPuckPos);
              renderPuck(next, e.vx);
              const over = next > trackLimit || next < -trackLimit;
              setHud(over ? 'Overscroll rubber-banding' : 'Dragging puck', 'changed', 'active');
            },
            onEnd: (e) => {
              isDraggingPuck = false;
              launchFling(e.vx);
            },
            onCancel: () => {
              isDraggingPuck = false;
              runPuckSpring(Math.max(-trackLimit, Math.min(trackLimit, displayPuckPos)), 0, 'Cancelled');
            },
          }),
        ],
      });
      return;
    }

    pose = { ...ZERO_POSE };
    renderPose();
    cardTitle.textContent = mode === 'canvas' ? 'Try a gesture' : 'Hold 300ms → Drag';
    cardHint.textContent =
      mode === 'canvas'
        ? 'Touch, trackpad, mouse, or pen'
        : 'Press & hold 300ms to lift, then drag or flick';
    setHud(
      mode === 'canvas'
        ? 'Drag, flick, pinch, rotate, double-tap, or scroll'
        : 'Hold 300ms to lift card, then drag or flick',
      'idle',
      'idle',
    );

    stageWidth = stage.clientWidth;
    stageHeight = stage.clientHeight;
    stageHandle = attachSurface(stage, {
      plugins: [rafSchedulePlugin()],
      projector: stageProjector,
      gestures: buildStageGestures(mode),
      onFrame: (frame) => {
        if (frame.kind === 'direct') {
          activeContacts = frame.active;
          renderPointerOverlay(overlay, stageWidth, stageHeight, activeContacts);
        }
      },
    });
  };

  modeCanvasBtn.addEventListener('click', () => mountMode('canvas'));
  modeSequenceBtn.addEventListener('click', () => mountMode('sequence'));
  modeFlingBtn.addEventListener('click', () => mountMode('fling'));

  resetBtn.addEventListener('click', () => {
    if (mode === 'fling') {
      runPuckSpring(0, 0, 'Reset to center');
      return;
    }
    clearHoldStyles();
    cardTitle.textContent = mode === 'canvas' ? 'Try a gesture' : 'Hold 300ms → Drag';
    setHud('Reset to origin', 'idle', 'idle');
    announcePolite('Reset to origin');
    springToRest();
  });

  // Fling impulse buttons
  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-fling-action]')) {
    btn.addEventListener('click', () => {
      if (mode !== 'fling') return;
      const dir = btn.dataset['flingAction'] === 'left' ? -1 : 1;
      launchFling(dir * 2200);
    });
  }

  // Single-pointer transform buttons inside the Controls disclosure (WCAG 2.2 SC 2.5.1 & 2.5.7)
  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-hero-action]')) {
    btn.addEventListener('click', (ev) => {
      if (!stageHandle) return;
      const action = btn.dataset['heroAction'];
      let handled = false;
      if (action === 'pan-left') handled = stageHandle.trigger({ action: 'nudge', deltaX: -24 }, ev);
      else if (action === 'pan-right') handled = stageHandle.trigger({ action: 'nudge', deltaX: 24 }, ev);
      else if (action === 'pan-up') handled = stageHandle.trigger({ action: 'nudge', deltaY: -24 }, ev);
      else if (action === 'pan-down') handled = stageHandle.trigger({ action: 'nudge', deltaY: 24 }, ev);
      else if (action === 'zoom-in') handled = stageHandle.trigger({ action: 'zoom', scaleFactor: 1.2 }, ev);
      else if (action === 'zoom-out') handled = stageHandle.trigger({ action: 'zoom', scaleFactor: 1 / 1.2 }, ev);
      else if (action === 'rot-cw') handled = stageHandle.trigger({ action: 'rotate', deltaRotationRad: Math.PI / 12 }, ev);
      else if (action === 'rot-ccw') handled = stageHandle.trigger({ action: 'rotate', deltaRotationRad: -Math.PI / 12 }, ev);

      if (!handled) {
        cancelSpring();
        if (action === 'zoom-in') pose = { ...pose, scale: Math.min(3, pose.scale * 1.2) };
        else if (action === 'zoom-out') pose = { ...pose, scale: Math.max(0.4, pose.scale / 1.2) };
        else if (action === 'rot-cw') pose = { ...pose, rotDeg: pose.rotDeg + 15 };
        else if (action === 'rot-ccw') pose = { ...pose, rotDeg: pose.rotDeg - 15 };
        renderPose();
      }
      const label = btn.getAttribute('aria-label') ?? action ?? 'Transform';
      if (!handled) {
        cardTitle.textContent = label;
        setHud(`${label} (${Math.round(pose.x)}, ${Math.round(pose.y)})`, 'changed', 'recognized');
      } else {
        announcePolite(`${label}: (${Math.round(pose.x)}, ${Math.round(pose.y)}), ${pose.scale.toFixed(2)}x, ${Math.round(pose.rotDeg)} degrees`);
      }
    });
  }

  mountMode('canvas');

  return () => {
    window.removeEventListener('resize', onResize);
    cancelSpring();
    stopFlingAnim();
    if (idleResetTimer) clearTimeout(idleResetTimer);
    stageHandle?.dispose();
    flingHandle?.dispose();
    unsubMotion();
  };
}

function mountHeroInstallCopy(): void {
  const btn = document.getElementById('heroCopyInstallBtn') as HTMLButtonElement | null;
  const tag = document.getElementById('heroCopyInstallTag');
  if (!btn || !tag) return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  btn.addEventListener('click', () => {
    const cmd = btn.dataset['copy'] ?? 'pnpm add @gestures/dom @gestures/recognizers';
    const done = () => {
      tag.textContent = 'Copied';
      btn.dataset['copied'] = 'true';
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        tag.textContent = 'Copy';
        delete btn.dataset['copied'];
      }, 1600);
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(cmd).then(done, done);
    } else {
      done();
    }
  });
}

function boot(): void {
  mountHeroInstallCopy();
  mountShowcase();
  const codeTabsRoot = document.getElementById('codeTabsRoot');
  if (codeTabsRoot) mountCodeTabs(codeTabsRoot);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
