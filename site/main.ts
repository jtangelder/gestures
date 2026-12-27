import type { DirectContact, GestureNode } from '@gestures/core';
import {
  attachSurface,
  elementProjector,
  exclusive,
  race,
  sequence,
  simultaneous,
  type GestureHandle,
  type SemanticActionInput,
} from '@gestures/dom';
import {
  createMotion,
  IOS_DECEL_NORMAL,
  projectDecay,
  Spring,
  withPhysics,
  type MotionController,
  type MotionState,
} from '@gestures/physics';
import { hold, pan, pinch, quickScale, rotate, swipe, tap } from '@gestures/recognizers';
import { createPoliteAnnouncer, renderPointerOverlay } from '../playground/overlay.js';
import { mountCodeTabs } from './examples.js';

type DemoMode = 'canvas' | 'sequence' | 'fling';
type HudState = 'idle' | 'active' | 'recognized' | 'pressing';

interface CardPose {
  x: number;
  y: number;
  scale: number;
  rotDeg: number;
}

interface ModeCopy {
  readonly title: string;
  readonly hint: string;
  readonly idleHud: string;
  readonly stageLabel: string;
  readonly desc: readonly (string | readonly ['code', string])[];
}

const RAD_TO_DEG = 180 / Math.PI;
const ZERO_POSE: CardPose = { x: 0, y: 0, scale: 1, rotDeg: 0 };
const RUBBER_DIM = 84;
const MIN_SCALE = 0.4;
const MAX_SCALE = 3;
const MAX_SPRING_VEL = 900;

const MODE_COPY: Record<DemoMode, ModeCopy> = {
  canvas: {
    title: 'Try a gesture',
    hint: 'Touch, trackpad, mouse, or pen',
    idleHud: 'Drag, flick, pinch, rotate, double-tap, or scroll',
    stageLabel:
      'Interactive gesture canvas. Drag, swipe, pinch, rotate, hold, double-tap, scroll on a trackpad, or use arrow, plus, minus, and bracket keys.',
    desc: [
      ['code', 'simultaneous(pan, swipe, pinch, rotate)'],
      ' + ',
      ['code', 'exclusive(dblTap, tap)'],
      ' + ',
      ['code', 'quickScale'],
      ' + ',
      ['code', 'hold'],
    ],
  },
  sequence: {
    title: 'Hold 300ms → Drag',
    hint: 'Press & hold 300ms to lift, then drag or flick',
    idleHud: 'Hold 300ms to lift card, then drag or flick',
    stageLabel:
      'Hold-to-drag sequence stage. Press and hold 300ms to lift, then drag or flick, or use the single-pointer controls below.',
    desc: [['code', 'sequence(hold({ delayMs: 300 }), simultaneous(pan, swipe))']],
  },
  fling: {
    title: '',
    hint: '',
    idleHud: 'Drag past a wall or flick the puck',
    stageLabel:
      'Interactive horizontal spring track. Drag or flick the puck past the soft walls, use arrow keys, or use the fling buttons below.',
    desc: [['code', "withPhysics(pan({ axis: 'x' }), createMotion({ bounds }))"]],
  },
};

const HERO_ACTIONS: Record<string, SemanticActionInput> = {
  'pan-left': { action: 'nudge', deltaX: -24 },
  'pan-right': { action: 'nudge', deltaX: 24 },
  'pan-up': { action: 'nudge', deltaY: -24 },
  'pan-down': { action: 'nudge', deltaY: 24 },
  'zoom-in': { action: 'zoom', scaleFactor: 1.2 },
  'zoom-out': { action: 'zoom', scaleFactor: 1 / 1.2 },
  'rot-cw': { action: 'rotate', deltaRotationRad: Math.PI / 12 },
  'rot-ccw': { action: 'rotate', deltaRotationRad: -Math.PI / 12 },
};

// --- Small DOM & math utilities ---

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

const byId = <T extends Element = HTMLElement>(id: string): T | null => document.getElementById(id) as T | null;

function requireElements<T extends Record<string, string>>(ids: T): { [K in keyof T]: HTMLElement } | null {
  const out = {} as { [K in keyof T]: HTMLElement };
  for (const key of Object.keys(ids) as (keyof T)[]) {
    const el = document.getElementById(ids[key] as string);
    if (!el) return null;
    out[key] = el;
  }
  return out;
}

function renderRichText(target: HTMLElement, parts: ModeCopy['desc']): void {
  target.replaceChildren(
    ...parts.map((part) => {
      if (typeof part === 'string') return part;
      const node = document.createElement(part[0]);
      node.textContent = part[1];
      return node;
    }),
  );
}

const setTransformX = (el: HTMLElement, x: number): void => {
  el.style.transform = `translate3d(${x.toFixed(1)}px, 0, 0)`;
};

// --- Showcase mount ---

function mountShowcase(announcePolite: (msg: string) => void): () => void {
  const els = requireElements({
    stage: 'heroStage',
    overlay: 'heroOverlay',
    card: 'heroCard',
    cardTitle: 'heroCardTitle',
    cardMeta: 'heroCardMeta',
    cardHint: 'heroCardHint',
    hud: 'heroHud',
    hudLabel: 'heroGestureLabel',
    hudBadge: 'heroStateBadge',
    modeDesc: 'heroModeDesc',
    modeCanvasBtn: 'modeCanvasBtn',
    modeSequenceBtn: 'modeSequenceBtn',
    modeFlingBtn: 'modeFlingBtn',
    resetBtn: 'heroResetBtn',
    flingPane: 'flingPane',
    flingTrack: 'flingTrack',
    flingPuck: 'flingPuck',
    flingMarker: 'flingMarker',
    flingReadout: 'flingReadout',
  });
  if (!els) return () => {};

  const overlaySvg = els.overlay as unknown as SVGSVGElement;
  const controlsDisclosure = byId<HTMLDetailsElement>('stageControlsDisclosure');
  const showcaseAc = new AbortController();
  const modeButtons: Record<DemoMode, HTMLElement> = {
    canvas: els.modeCanvasBtn,
    sequence: els.modeSequenceBtn,
    fling: els.modeFlingBtn,
  };

  let mode: DemoMode = 'canvas';
  let pose: CardPose = { ...ZERO_POSE };
  let activeContacts: readonly DirectContact[] = [];
  let reducedMotion = false;
  let springRaf: number | null = null;
  let idleResetTimer: ReturnType<typeof setTimeout> | null = null;
  let stageHandle: GestureHandle | null = null;
  let flingHandle: GestureHandle | null = null;

  // Cached stage & track dimensions refreshed only on cold mount/resize (zero hot-path layout reads)
  let stageWidth = els.stage.clientWidth;
  let stageHeight = els.stage.clientHeight;
  let trackLimit = 110;
  let flingMotion: MotionController | null = null;
  let flingMarkerTarget: number | undefined;
  let flingSpringLabel = 'Spring rebound';

  const stageProjector = elementProjector(els.stage);
  const trackProjector = elementProjector(els.flingTrack);

  const measureTrack = () => {
    const w = els.flingTrack.clientWidth;
    if (w <= 0) return;
    trackLimit = Math.max(72, Math.round(w * 0.34));
    flingMotion?.updateOptions({ bounds: { x: [-trackLimit, trackLimit] } });
  };

  const onResize = () => {
    if (activeContacts.length === 0) {
      stageWidth = els.stage.clientWidth;
      stageHeight = els.stage.clientHeight;
    }
    if (flingMotion?.state.phase !== 'dragging') measureTrack();
  };
  window.addEventListener('resize', onResize, { passive: true, signal: showcaseAc.signal });

  const motionMq = window.matchMedia('(prefers-reduced-motion: reduce)');
  reducedMotion = motionMq.matches;
  const onMotionChange = (ev: MediaQueryListEvent) => {
    reducedMotion = ev.matches;
    flingMotion?.updateOptions({ reducedMotion: ev.matches });
  };
  motionMq.addEventListener('change', onMotionChange);
  const unsubMotion = () => motionMq.removeEventListener('change', onMotionChange);

  const setHud = (label: string, badge: string, state: HudState, announce = state === 'recognized') => {
    els.hud.dataset['state'] = state;
    els.hudLabel.textContent = label;
    els.hudBadge.textContent = badge;
    if (announce) announcePolite(label);
  };

  const cancelSpring = () => {
    if (springRaf !== null) {
      cancelAnimationFrame(springRaf);
      springRaf = null;
    }
  };

  const clearHoldStyles = () => {
    delete els.card.dataset['hold'];
  };

  const renderPose = () => {
    els.card.style.transform = `translate3d(${pose.x.toFixed(1)}px, ${pose.y.toFixed(1)}px, 0) scale(${pose.scale.toFixed(3)}) rotate(${pose.rotDeg.toFixed(1)}deg)`;
    els.cardMeta.textContent = `(${Math.round(pose.x)}, ${Math.round(pose.y)}) · ${pose.scale.toFixed(2)}× · ${Math.round(pose.rotDeg)}°`;
  };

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
        setHud(MODE_COPY[mode].idleHud, 'idle', 'idle');
      }
    }, 1600);
  };

  const resetCardTitle = (targetMode: DemoMode = mode) => {
    els.cardTitle.textContent = MODE_COPY[targetMode].title;
  };

  const settleIfIdle = (vx = 0, vy = 0, force = false) => {
    if (force || activeContacts.length === 0) {
      springToRest(clamp(vx, -MAX_SPRING_VEL, MAX_SPRING_VEL), clamp(vy, -MAX_SPRING_VEL, MAX_SPRING_VEL));
    }
    scheduleIdleHud();
  };

  const applyPoseDelta = (patch: Partial<CardPose>) => {
    cancelSpring();
    pose = {
      x: pose.x + (patch.x ?? 0),
      y: pose.y + (patch.y ?? 0),
      scale: patch.scale === undefined ? pose.scale : clamp(patch.scale, MIN_SCALE, MAX_SCALE),
      rotDeg: pose.rotDeg + (patch.rotDeg ?? 0),
    };
    renderPose();
  };

  // --- Spring fling rendering helpers (driven by @gestures/physics) ---

  const renderPuck = (s: MotionState, syncHud = true) => {
    setTransformX(els.flingPuck, clamp(s.x, -trackLimit - RUBBER_DIM, trackLimit + RUBBER_DIM));
    const isOverscroll = Math.abs(s.overscrollX) > 1;
    els.flingPuck.dataset['overscroll'] = String(isOverscroll);
    els.flingReadout.textContent = isOverscroll
      ? `${Math.round(s.x)} px · rubber ${s.overscrollX > 0 ? '+' : ''}${Math.round(s.overscrollX)} px`
      : `${Math.round(s.x)} px · ${Math.round(s.vx)} px/s`;

    const showMarker = flingMarkerTarget !== undefined && s.phase !== 'dragging';
    if (showMarker) setTransformX(els.flingMarker, clamp(flingMarkerTarget as number, -trackLimit, trackLimit));
    els.flingMarker.style.opacity = showMarker ? '1' : '0';

    if (!syncHud) return;
    if (s.phase === 'dragging') {
      setHud(isOverscroll ? 'Overscroll rubber-banding' : 'Dragging puck', 'changed', 'active');
    } else if (s.phase === 'decaying') {
      setHud(`Fling · ${Math.round(s.vx)} px/s`, 'decay', 'active');
    } else if (s.phase === 'settling') {
      setHud(flingSpringLabel, 'spring', 'active');
    }
  };

  const prepareFlingMarker = (x: number, vx: number) => {
    if (x > trackLimit || x < -trackLimit) {
      flingMarkerTarget = x > trackLimit ? trackLimit : -trackLimit;
      flingSpringLabel = 'Rubber rebound';
      return;
    }
    const clampedVx = clamp(vx, -3600, 3600);
    const projected = projectDecay(x, clampedVx, IOS_DECEL_NORMAL);
    flingMarkerTarget = clamp(projected, -trackLimit, trackLimit);
    flingSpringLabel = Math.abs(projected) >= trackLimit ? 'Wall bounce' : 'Spring rebound';
  };

  // --- Stage gestures (Canvas & Hold -> Drag) ---

  const buildStageGestures = (targetMode: 'canvas' | 'sequence'): GestureNode[] => {
    if (targetMode === 'sequence') {
      const endSequence = (label: string, badge: string, state: HudState, vx = 0, vy = 0) => {
        clearHoldStyles();
        resetCardTitle('sequence');
        setHud(label, badge, state);
        settleIfIdle(vx, vy, true);
      };

      return [
        sequence(
          hold({
            delayMs: 300,
            highlightDelayMs: 90,
            onHighlight: () => {
              els.card.dataset['hold'] = 'pressing';
              els.cardTitle.textContent = 'Keep holding…';
              setHud('Hold highlighting…', 'pressing', 'pressing');
            },
            onStart: () => {
              cancelSpring();
              els.card.dataset['hold'] = 'lifted';
              applyPoseDelta({ scale: 1.06 });
              els.cardTitle.textContent = 'Lifted — drag now';
              setHud('Hold → Pan unlocked', 'began', 'recognized');
            },
            onEnd: () => endSequence('Sequence ended', 'ended', 'recognized'),
            onCancel: ({ reason }) => {
              if (reason !== 'disposed') endSequence('Hold cancelled', 'cancelled', 'idle');
            },
          }),
          simultaneous(
            pan({
              axis: 'both',
              onStart: cancelSpring,
              onChange: (e) => {
                applyPoseDelta({ x: e.deltaX, y: e.deltaY });
                setHud(`Sequence Pan (${Math.round(e.totalX)}, ${Math.round(e.totalY)})`, 'changed', 'active');
              },
              onEnd: (e) => endSequence(`Hold → Pan (${Math.round(e.speed)} px/s)`, 'ended', 'recognized', e.vx * 0.15, e.vy * 0.15),
              onCancel: ({ reason }) => {
                if (reason !== 'disposed') endSequence('Pan cancelled', 'cancelled', 'idle');
              },
            }),
            swipe({
              mode: 'fling',
              onRecognize: (e) => {
                clearHoldStyles();
                els.cardTitle.textContent = `Swipe ${e.direction}`;
                setHud(`Hold → Swipe ${e.direction} (${Math.round(e.speed)} px/s)`, 'ended', 'recognized');
                settleIfIdle(e.vx * 0.3, e.vy * 0.3, true);
              },
            }),
          ),
        ),
      ];
    }

    return [
      race(
        exclusive(
          quickScale({
            onStart: cancelSpring,
            onChange: (e) => {
              applyPoseDelta({ scale: pose.scale * e.deltaScale });
              els.cardTitle.textContent = `Quick Scale ${pose.scale.toFixed(2)}×`;
              setHud(`Quick Scale ${pose.scale.toFixed(2)}×`, 'changed', 'active');
            },
            onEnd: () => {
              setHud('Quick Scale ended', 'ended', 'recognized');
              settleIfIdle(0, 0, true);
            },
            onCancel: ({ reason }) => {
              if (reason === 'disposed') return;
              if (activeContacts.length === 0) {
                springToRest();
                if (reason !== 'arbitration-denied' && reason !== 'escalated') {
                  setHud('Quick Scale cancelled', 'cancelled', 'idle');
                  scheduleIdleHud();
                }
              }
            },
          }),
          tap({
            id: 'hero-dbltap',
            taps: 2,
            onRecognize: () => {
              els.cardTitle.textContent = 'Double Tap — Reset';
              setHud('Double Tap recognized', 'ended', 'recognized');
              settleIfIdle(0, 0, true);
            },
          }),
          tap({
            id: 'hero-tap',
            taps: 1,
            onRecognize: (e) => {
              els.cardTitle.textContent = `Tap (${e.deviceKind})`;
              setHud(`Tap (${e.deviceKind})`, 'ended', 'recognized');
              scheduleIdleHud();
            },
          }),
        ),
        simultaneous(
          pan({
            axis: 'both',
            slopPx: 8,
            onStart: cancelSpring,
            onChange: (e) => {
              applyPoseDelta({ x: e.deltaX, y: e.deltaY });
              els.cardTitle.textContent = `Pan (${e.modality})`;
              setHud(
                `Pan Δ(${Math.round(e.totalX)}, ${Math.round(e.totalY)}) · ${Math.round(e.speed)} px/s`,
                'changed',
                'active',
              );
            },
            onEnd: (e) => {
              setHud(`Pan ended (${Math.round(e.speed)} px/s)`, 'ended', 'recognized');
              settleIfIdle(e.vx * 0.15, e.vy * 0.15);
            },
            onCancel: ({ reason }) => {
              if (reason === 'disposed') return;
              if (activeContacts.length === 0) {
                springToRest();
                if (reason !== 'arbitration-denied' && reason !== 'escalated') {
                  setHud('Pan cancelled', 'cancelled', 'idle');
                  scheduleIdleHud();
                }
              }
            },
          }),
          swipe({
            mode: 'fling',
            onRecognize: (e) => {
              els.cardTitle.textContent = `Swipe ${e.direction}`;
              setHud(`Swipe ${e.direction} (${Math.round(e.speed)} px/s)`, 'ended', 'recognized');
              settleIfIdle(e.vx * 0.3, e.vy * 0.3);
            },
          }),
          pinch({
            scaleSlop: 0.04,
            onStart: cancelSpring,
            onChange: (e) => {
              applyPoseDelta({ scale: pose.scale * e.deltaScale });
              els.cardTitle.textContent = `Pinch ${pose.scale.toFixed(2)}×`;
              setHud(`Pinch (${e.modality}) ${pose.scale.toFixed(2)}×`, 'changed', 'active');
            },
            onEnd: () => {
              setHud(`Pinch ended (${pose.scale.toFixed(2)}×)`, 'ended', 'recognized');
              settleIfIdle();
            },
            onCancel: ({ reason }) => {
              if (reason === 'disposed') return;
              if (activeContacts.length === 0) {
                springToRest();
                if (reason !== 'arbitration-denied' && reason !== 'escalated') {
                  setHud('Pinch cancelled', 'cancelled', 'idle');
                  scheduleIdleHud();
                }
              }
            },
          }),
          rotate({
            minAngleDeg: 5,
            onStart: cancelSpring,
            onChange: (e) => {
              applyPoseDelta({ rotDeg: e.deltaRotationRad * RAD_TO_DEG });
              els.cardTitle.textContent = `Rotate ${Math.round(pose.rotDeg)}°`;
              setHud(`Rotate ${pose.rotDeg.toFixed(1)}°`, 'changed', 'active');
            },
            onEnd: () => {
              setHud(`Rotate ended (${pose.rotDeg.toFixed(1)}°)`, 'ended', 'recognized');
              settleIfIdle();
            },
            onCancel: ({ reason }) => {
              if (reason === 'disposed') return;
              if (activeContacts.length === 0) {
                springToRest();
                if (reason !== 'arbitration-denied' && reason !== 'escalated') {
                  setHud('Rotate cancelled', 'cancelled', 'idle');
                  scheduleIdleHud();
                }
              }
            },
          }),
        ),
        hold({
          delayMs: 420,
          onHighlight: () => {
            els.card.dataset['hold'] = 'pressing';
          },
          onStart: () => {
            els.card.dataset['hold'] = 'lifted';
            els.cardTitle.textContent = 'Hold active';
            setHud('Hold recognized', 'began', 'recognized');
          },
          onEnd: () => {
            clearHoldStyles();
            resetCardTitle('canvas');
            setHud('Hold ended', 'ended', 'recognized');
            scheduleIdleHud();
          },
          onCancel: ({ reason }) => {
            if (reason === 'disposed') return;
            const wasLifted = els.card.dataset['hold'] === 'lifted';
            clearHoldStyles();
            if (wasLifted) {
              resetCardTitle('canvas');
              if (reason !== 'arbitration-denied' && reason !== 'escalated') {
                setHud('Hold cancelled', 'cancelled', 'idle');
                scheduleIdleHud();
              }
            }
          },
        }),
      ),
    ];
  };

  // --- Mode switching ---

  const disposeActive = () => {
    cancelSpring();
    clearHoldStyles();
    if (idleResetTimer) clearTimeout(idleResetTimer);
    activeContacts = [];
    renderPointerOverlay(overlaySvg, stageWidth, stageHeight, []);
    stageHandle?.dispose();
    stageHandle = null;
    flingHandle?.dispose();
    flingHandle = null;
    flingMotion?.dispose();
    flingMotion = null;
  };

  const mountMode = (nextMode: DemoMode) => {
    mode = nextMode;
    disposeActive();

    for (const [m, btn] of Object.entries(modeButtons) as [DemoMode, HTMLElement][]) {
      btn.setAttribute('aria-pressed', String(m === mode));
    }

    const isFling = mode === 'fling';
    els.stage.hidden = isFling;
    els.flingPane.hidden = !isFling;
    if (controlsDisclosure) {
      controlsDisclosure.open = false;
      controlsDisclosure.dataset['inactive'] = String(isFling);
    }

    const copy = MODE_COPY[mode];
    renderRichText(els.modeDesc, copy.desc);

    if (nextMode === 'fling') {
      measureTrack();
      flingMarkerTarget = undefined;
      flingMotion = createMotion({
        bounds: { x: [-trackLimit, trackLimit] },
        rubberBand: RUBBER_DIM,
        decay: 'ios',
        spring: 'snappy',
        reducedMotion,
        onUpdate: (s) => renderPuck(s),
        onSettle: (s) => {
          flingMarkerTarget = s.x;
          renderPuck(s, false);
          setHud(`Settled at ${Math.round(s.x)} px`, 'idle', 'recognized');
        },
      });
      renderPuck(flingMotion.state, false);
      setHud(copy.idleHud, 'idle', 'idle');

      flingHandle = attachSurface(els.flingTrack, {
        projector: trackProjector,
        gestures: [
          withPhysics(
            pan({
              axis: 'x',
              slopPx: 3,
              onStart: () => {
                flingMarkerTarget = undefined;
              },
              onEnd: (e) => {
                if (flingMotion && flingMotion.state.phase !== 'idle') {
                  prepareFlingMarker(flingMotion.state.x, e.vx);
                }
              },
              onCancel: ({ reason }) => {
                if (reason === 'disposed' || reason === 'arbitration-denied' || reason === 'escalated') return;
                setHud('Drag cancelled', 'cancelled', 'idle');
              },
            }),
            flingMotion,
          ),
        ],
      });
      return;
    }

    pose = { ...ZERO_POSE };
    renderPose();
    els.stage.setAttribute('aria-label', copy.stageLabel);
    els.cardTitle.textContent = copy.title;
    els.cardHint.textContent = copy.hint;
    setHud(copy.idleHud, 'idle', 'idle');

    stageWidth = els.stage.clientWidth;
    stageHeight = els.stage.clientHeight;
    stageHandle = attachSurface(els.stage, {
      projector: stageProjector,
      gestures: buildStageGestures(nextMode),
      onFrame: (frame) => {
        if (frame.kind === 'direct' && frame.phase !== 'hover') {
          activeContacts = frame.active;
          renderPointerOverlay(overlaySvg, stageWidth, stageHeight, activeContacts);
        }
      },
    });
  };

  const btnOpts = { signal: showcaseAc.signal };
  for (const [m, btn] of Object.entries(modeButtons) as [DemoMode, HTMLElement][]) {
    btn.addEventListener('click', () => mountMode(m), btnOpts);
  }

  els.resetBtn.addEventListener(
    'click',
    () => {
      if (mode === 'fling') {
        flingMarkerTarget = 0;
        flingSpringLabel = 'Reset to center';
        flingMotion?.animateTo({ x: 0 });
        return;
      }
      clearHoldStyles();
      resetCardTitle();
      setHud('Reset to origin', 'idle', 'idle');
      announcePolite('Reset to origin');
      springToRest();
    },
    btnOpts,
  );

  // Fling impulse buttons
  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-fling-action]')) {
    btn.addEventListener(
      'click',
      () => {
        if (mode !== 'fling' || !flingMotion) return;
        const vx = (btn.dataset['flingAction'] === 'left' ? -1 : 1) * 2200;
        prepareFlingMarker(flingMotion.state.x, vx);
        flingMotion.fling({ vx });
      },
      btnOpts,
    );
  }

  // Single-pointer transform buttons inside the Controls disclosure (WCAG 2.2 SC 2.5.1 & 2.5.7)
  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-hero-action]')) {
    btn.addEventListener(
      'click',
      (ev) => {
        if (!stageHandle) return;
        const key = btn.dataset['heroAction'] ?? '';
        const semantic = HERO_ACTIONS[key];
        const handled = semantic ? stageHandle.trigger(semantic, ev) : false;

        if (!handled && semantic) {
          cancelSpring();
          if (semantic.action === 'nudge') applyPoseDelta({ x: semantic.deltaX ?? 0, y: semantic.deltaY ?? 0 });
          else if (semantic.action === 'zoom') applyPoseDelta({ scale: pose.scale * semantic.scaleFactor });
          else if (semantic.action === 'rotate') applyPoseDelta({ rotDeg: semantic.deltaRotationRad * RAD_TO_DEG });
        }
        const label = btn.getAttribute('aria-label') ?? (key || 'Transform');
        if (!handled) {
          els.cardTitle.textContent = label;
          const summary =
            semantic?.action === 'zoom'
              ? `${pose.scale.toFixed(2)}×`
              : semantic?.action === 'rotate'
                ? `${Math.round(pose.rotDeg)}°`
                : `(${Math.round(pose.x)}, ${Math.round(pose.y)})`;
          setHud(`${label} ${summary}`, 'changed', 'recognized', false);
          announcePolite(
            `${label}: (${Math.round(pose.x)}, ${Math.round(pose.y)}), ${pose.scale.toFixed(2)}x, ${Math.round(pose.rotDeg)} degrees`,
          );
        }
      },
      btnOpts,
    );
  }

  mountMode('canvas');

  return () => {
    showcaseAc.abort();
    disposeActive();
    unsubMotion();
  };
}

function mountHeroInstallCopy(announcePolite: (msg: string) => void): () => void {
  const btn = byId<HTMLButtonElement>('heroCopyInstallBtn');
  const tag = byId('heroCopyInstallTag');
  if (!btn || !tag) return () => {};
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  btn.addEventListener(
    'click',
    () => {
      const cmd = btn.dataset['copy'] ?? 'pnpm add @gestures/dom @gestures/recognizers';
      const setStatusLabel = (label: string, copied: boolean, announcement: string) => {
        tag.textContent = label;
        if (copied) btn.dataset['copied'] = 'true';
        else delete btn.dataset['copied'];
        announcePolite(announcement);
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          tag.textContent = 'Copy';
          delete btn.dataset['copied'];
        }, 1600);
      };
      if (navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(cmd).then(
          () => {
            if (!disposed) setStatusLabel('Copied', true, 'Copied install command');
          },
          () => {
            if (!disposed) setStatusLabel('Copy failed', false, 'Failed to copy install command');
          },
        );
      } else {
        setStatusLabel('Unavailable', false, 'Clipboard unavailable');
      }
    },
    { signal: ac.signal },
  );
  return () => {
    disposed = true;
    ac.abort();
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

function boot(): void {
  const announcePolite = createPoliteAnnouncer([byId('heroAnnouncer'), byId('heroAnnouncerB')]);
  const cleanups: Array<() => void> = [];
  cleanups.push(mountHeroInstallCopy(announcePolite));
  const showcaseCleanup = mountShowcase(announcePolite);
  if (showcaseCleanup) cleanups.push(showcaseCleanup);
  const codeTabsRoot = byId('codeTabsRoot');
  if (codeTabsRoot) cleanups.push(mountCodeTabs(codeTabsRoot));
  window.addEventListener('pagehide', (ev) => {
    if (ev.persisted) return;
    for (const fn of cleanups) fn();
    cleanups.length = 0;
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
