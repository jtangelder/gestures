import {
  exclusive,
  race,
  sequence,
  simultaneous,
  type CoordinateProjector,
  type DirectContact,
  type GestureNode,
} from '@gestures/core';
import {
  attach,
  observeReducedMotion,
  rafSchedulePlugin,
  standardPlugins,
  standardSensors,
  type GestureHandle,
} from '@gestures/dom';
import { Spring } from '@gestures/physics';
import { hold, pan, pinch, quickScale, rotate, swipe, tap } from '@gestures/recognizers';
import { renderPointerOverlay } from '../playground/overlay.js';
import { mountCodeTabs } from './examples.js';

type DemoMode = 'canvas' | 'sequence';

interface CardPose {
  x: number;
  y: number;
  scale: number;
  rotDeg: number;
}

const RAD_TO_DEG = 180 / Math.PI;
const ZERO_POSE: CardPose = { x: 0, y: 0, scale: 1, rotDeg: 0 };

function mountHeroDemo(): () => void {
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
  const resetBtn = document.getElementById('heroResetBtn') as HTMLButtonElement | null;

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
    !resetBtn
  ) {
    return () => {};
  }

  let mode: DemoMode = 'canvas';
  let pose: CardPose = { ...ZERO_POSE };
  let activeContacts: readonly DirectContact[] = [];
  let reducedMotion = false;
  let springRaf: number | null = null;
  let idleResetTimer: ReturnType<typeof setTimeout> | null = null;
  let handle: GestureHandle | null = null;
  let announcerSlot = 0;

  const unsubMotion = observeReducedMotion(window, (rm) => {
    reducedMotion = rm;
  });

  // TAT08: Progressive ariaNotify with dual-slot polite live regions so identical actions always re-announce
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

  const cancelSpring = () => {
    if (springRaf !== null) {
      cancelAnimationFrame(springRaf);
      springRaf = null;
    }
  };

  const renderPose = () => {
    card.style.transform = `translate3d(${pose.x.toFixed(1)}px, ${pose.y.toFixed(1)}px, 0) scale(${pose.scale.toFixed(3)}) rotate(${pose.rotDeg.toFixed(1)}deg)`;
    cardMeta.textContent = `(${Math.round(pose.x)}, ${Math.round(pose.y)}) px · ${pose.scale.toFixed(2)}× · ${pose.rotDeg.toFixed(1)}°`;
  };

  const setHud = (label: string, badge: string, state: 'idle' | 'active' | 'recognized' | 'pressing') => {
    hud.dataset['state'] = state;
    hudLabel.textContent = label;
    hudBadge.textContent = badge;
    // Announce discrete milestones via dual-slot polite announcer (never spam 60 Hz active moves)
    if (state === 'recognized') announcePolite(label);
  };

  const clampSpringVel = (v: number) => Math.max(-900, Math.min(900, v));

  const springToRest = (vx = 0, vy = 0) => {
    cancelSpring();
    if (reducedMotion) {
      pose = { ...ZERO_POSE };
      renderPose();
      return;
    }
    const sx = new Spring({ from: pose.x, to: 0, velocity: vx, duration: 0.36, bounce: 0.14 });
    const sy = new Spring({ from: pose.y, to: 0, velocity: vy, duration: 0.36, bounce: 0.14 });
    const ss = new Spring({ from: pose.scale, to: 1, duration: 0.36, bounce: 0.12 });
    const sr = new Spring({ from: pose.rotDeg, to: 0, duration: 0.36, bounce: 0.12 });
    const t0 = performance.now();

    const step = (now: number) => {
      const dtSec = (now - t0) * 0.001;
      const ex = sx.evaluate(dtSec);
      const ey = sy.evaluate(dtSec);
      const es = ss.evaluate(dtSec);
      const er = sr.evaluate(dtSec);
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
      if (activeContacts.length === 0) {
        setHud(
          mode === 'canvas'
            ? 'Ready — drag, swipe, pinch, tap, or scroll'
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

  const buildGestures = (): GestureNode[] => {
    if (mode === 'sequence') {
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
              cardTitle.textContent = 'Lifted — drag now!';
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
              springToRest();
            },
          }),
          simultaneous(
            pan({
              axis: 'both',
              onStart: (e) => {
                cancelSpring();
                pose = { ...pose, x: pose.x + e.deltaX, y: pose.y + e.deltaY };
                renderPose();
                setHud(`Sequence Pan (${Math.round(e.totalX)}, ${Math.round(e.totalY)})`, 'changed', 'active');
              },
              onMove: (e) => {
                pose = { ...pose, x: pose.x + e.deltaX, y: pose.y + e.deltaY };
                renderPose();
                setHud(`Sequence Pan (${Math.round(e.totalX)}, ${Math.round(e.totalY)})`, 'changed', 'active');
              },
              onEnd: (e) => {
                clearHoldStyles();
                cardTitle.textContent = 'Hold 300ms → Drag';
                setHud(`Hold → Pan completed (${Math.round(e.speed)} px/s)`, 'ended', 'recognized');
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
              maxDurationMs: Infinity,
              maxAngleDeg: 45,
              requireDisplacementAlignment: false,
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
              cardTitle.textContent = 'Double Tap — Reset!';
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
        simultaneous(
          pan({
            axis: 'both',
            slopPx: 8,
            onStart: (e) => {
              cancelSpring();
              pose = { ...pose, x: pose.x + e.deltaX, y: pose.y + e.deltaY };
              renderPose();
              cardTitle.textContent = `Pan (${e.modality})`;
              setHud(`Pan (${e.modality})`, 'began', 'active');
            },
            onMove: (e) => {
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
            maxDurationMs: Infinity,
            maxAngleDeg: 45,
            requireDisplacementAlignment: false,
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
            scaleThreshold: 0.04,
            onStart: (e) => {
              cancelSpring();
              pose = { ...pose, scale: Math.max(0.4, Math.min(3, pose.scale * e.deltaScale)) };
              renderPose();
              cardTitle.textContent = `Pinch ${pose.scale.toFixed(2)}×`;
              setHud(`Pinch (${e.modality}) ${pose.scale.toFixed(2)}×`, 'began', 'active');
            },
            onMove: (e) => {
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
            onStart: (e) => {
              cancelSpring();
              pose = { ...pose, rotDeg: pose.rotDeg + e.deltaRotationRad * RAD_TO_DEG };
              renderPose();
              cardTitle.textContent = `Rotate ${pose.rotDeg.toFixed(1)}°`;
              setHud(`Rotate ${pose.rotDeg.toFixed(1)}°`, 'began', 'active');
            },
            onMove: (e) => {
              pose = { ...pose, rotDeg: pose.rotDeg + e.deltaRotationRad * RAD_TO_DEG };
              renderPose();
              cardTitle.textContent = `Rotate ${pose.rotDeg.toFixed(1)}°`;
              setHud(`Rotate ${pose.rotDeg.toFixed(1)}°`, 'changed', 'active');
            },
            onEnd: () => {
              setHud(`Rotate ended (${pose.rotDeg.toFixed(1)}°)`, 'ended', 'recognized');
              if (activeContacts.length === 0) springToRest();
              scheduleIdleHud();
            },
          }),
        ),
        quickScale({
          onStart: (e) => {
            cancelSpring();
            pose = { ...pose, scale: Math.max(0.4, Math.min(3, pose.scale * e.deltaScale)) };
            renderPose();
            cardTitle.textContent = `Quick Scale ${pose.scale.toFixed(2)}×`;
            setHud(`Quick Scale ${pose.scale.toFixed(2)}×`, 'began', 'active');
          },
          onMove: (e) => {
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
        hold({
          delayMs: 420,
          onHighlight: () => {
            card.dataset['hold'] = 'pressing';
          },
          onStart: () => {
            card.dataset['hold'] = 'lifted';
            cardTitle.textContent = 'Hold Active';
            setHud('Hold recognized', 'began', 'recognized');
          },
          onEnd: () => {
            clearHoldStyles();
            scheduleIdleHud();
          },
          onCancel: clearHoldStyles,
        }),
      ),
    ];
  };

  // Cached stage-local projector (viewportMetricsPlugin triggers invalidate() on scroll/resize/DPR; never reflow mid-drag)
  let stageRect = stage.getBoundingClientRect();
  const refreshRect = () => {
    if (activeContacts.length > 0) return;
    stageRect = stage.getBoundingClientRect();
  };

  const stageProjector: CoordinateProjector = {
    id: 'hero-stage-local',
    invalidate: refreshRect,
    projectPoint: (clientX, clientY) => ({ x: clientX - stageRect.left, y: clientY - stageRect.top }),
    projectDelta: (px, py, cx, cy) => ({ dx: cx - px, dy: cy - py }),
  };

  const mountMode = (nextMode: DemoMode) => {
    mode = nextMode;
    cancelSpring();
    clearHoldStyles();
    pose = { ...ZERO_POSE };
    renderPose();

    modeCanvasBtn.setAttribute('aria-pressed', String(mode === 'canvas'));
    modeSequenceBtn.setAttribute('aria-pressed', String(mode === 'sequence'));
    cardTitle.textContent = mode === 'canvas' ? 'Try a gesture' : 'Hold 300ms → Drag';
    cardHint.textContent =
      mode === 'canvas'
        ? 'Touch, trackpad pinch/scroll, pen, mouse, or keyboard'
        : 'Press & hold 300ms to lift, then drag or flick without lifting';
    modeDesc.replaceChildren();
    if (mode === 'canvas') {
      const c1 = document.createElement('code');
      c1.textContent = 'simultaneous(pan, swipe, pinch, rotate)';
      const c2 = document.createElement('code');
      c2.textContent = 'exclusive(dblTap, tap)';
      const c3 = document.createElement('code');
      c3.textContent = 'quickScale';
      modeDesc.append(c1, ' + ', c2, ' + ', c3);
    } else {
      const c1 = document.createElement('code');
      c1.textContent = 'sequence(hold({ delayMs: 300 }), simultaneous(pan, swipe))';
      modeDesc.append(c1);
    }
    setHud(
      mode === 'canvas'
        ? 'Ready — drag, swipe, pinch, tap, or scroll'
        : 'Hold 300ms to lift card, then drag or flick',
      'idle',
      'idle',
    );

    handle?.dispose();
    stageRect = stage.getBoundingClientRect();
    handle = attach(stage, {
      sensors: standardSensors(),
      plugins: [...standardPlugins(), rafSchedulePlugin()],
      projector: stageProjector,
      gestures: buildGestures(),
      onFrame: (frame) => {
        if (frame.kind === 'direct') {
          activeContacts = frame.active;
          renderPointerOverlay(overlay, stageRect.width, stageRect.height, activeContacts);
        }
      },
    });
  };

  modeCanvasBtn.addEventListener('click', () => mountMode('canvas'));
  modeSequenceBtn.addEventListener('click', () => mountMode('sequence'));
  resetBtn.addEventListener('click', () => {
    clearHoldStyles();
    cardTitle.textContent = mode === 'canvas' ? 'Try a gesture' : 'Hold 300ms → Drag';
    setHud('Reset to origin', 'idle', 'idle');
    announcePolite('Reset to origin');
    springToRest();
  });

  // WCAG 2.2 SC 2.5.1 & 2.5.7: Single-pointer button equivalents work in BOTH canvas and sequence modes (WAT01 / TAT08)
  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-hero-action]')) {
    btn.addEventListener('click', () => {
      if (!handle) return;
      const action = btn.dataset['heroAction'];
      const t = performance.now();
      if (mode === 'sequence') {
        cancelSpring();
        if (action === 'pan-left') pose = { ...pose, x: pose.x - 24 };
        else if (action === 'pan-right') pose = { ...pose, x: pose.x + 24 };
        else if (action === 'pan-up') pose = { ...pose, y: pose.y - 24 };
        else if (action === 'pan-down') pose = { ...pose, y: pose.y + 24 };
        else if (action === 'zoom-in') pose = { ...pose, scale: Math.min(3, pose.scale * 1.2) };
        else if (action === 'zoom-out') pose = { ...pose, scale: Math.max(0.4, pose.scale / 1.2) };
        else if (action === 'rot-cw') pose = { ...pose, rotDeg: pose.rotDeg + 15 };
        else if (action === 'rot-ccw') pose = { ...pose, rotDeg: pose.rotDeg - 15 };
        renderPose();
        const label = btn.getAttribute('aria-label') ?? action ?? 'Transform';
        cardTitle.textContent = label;
        setHud(`${label} (${Math.round(pose.x)}, ${Math.round(pose.y)}) px`, 'changed', 'recognized');
        return;
      }
      if (action === 'pan-left') handle.trigger({ kind: 'semantic', action: 'nudge', deltaX: -24, deltaY: 0, timeStamp: t, isTrusted: true });
      else if (action === 'pan-right') handle.trigger({ kind: 'semantic', action: 'nudge', deltaX: 24, deltaY: 0, timeStamp: t, isTrusted: true });
      else if (action === 'pan-up') handle.trigger({ kind: 'semantic', action: 'nudge', deltaX: 0, deltaY: -24, timeStamp: t, isTrusted: true });
      else if (action === 'pan-down') handle.trigger({ kind: 'semantic', action: 'nudge', deltaX: 0, deltaY: 24, timeStamp: t, isTrusted: true });
      else if (action === 'zoom-in') handle.trigger({ kind: 'semantic', action: 'zoom', scaleFactor: 1.2, timeStamp: t, isTrusted: true });
      else if (action === 'zoom-out') handle.trigger({ kind: 'semantic', action: 'zoom', scaleFactor: 1 / 1.2, timeStamp: t, isTrusted: true });
      else if (action === 'rot-cw') handle.trigger({ kind: 'semantic', action: 'rotate', deltaRotationRad: Math.PI / 12, timeStamp: t, isTrusted: true });
      else if (action === 'rot-ccw') handle.trigger({ kind: 'semantic', action: 'rotate', deltaRotationRad: -Math.PI / 12, timeStamp: t, isTrusted: true });
      const label = btn.getAttribute('aria-label') ?? action ?? 'Transform';
      announcePolite(`${label}: (${Math.round(pose.x)}, ${Math.round(pose.y)}) px, ${pose.scale.toFixed(2)}x, ${Math.round(pose.rotDeg)} degrees`);
    });
  }

  mountMode('canvas');

  return () => {
    cancelSpring();
    if (idleResetTimer) clearTimeout(idleResetTimer);
    handle?.dispose();
    unsubMotion();
  };
}

function boot(): void {
  mountHeroDemo();
  const codeTabsRoot = document.getElementById('codeTabsRoot');
  if (codeTabsRoot) mountCodeTabs(codeTabsRoot);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
