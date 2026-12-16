import { attachSurface, rafSchedulePlugin, type GestureHandle } from '@gestures/dom';
import { observeReducedMotion } from '@gestures/dom/helpers';
import { elementProjector } from '@gestures/dom/projectors';
import {
  decayHitBoundary,
  IOS_DECEL_FAST,
  IOS_DECEL_NORMAL,
  OneEuroFilter2D,
  projectAndroidSpline,
  projectDecay,
  rubberBand,
  sampleDecay,
  Spring,
  SPRING_BOUNCY,
  SPRING_SMOOTH,
  SPRING_SNAPPY,
} from '@gestures/physics';
import { pan } from '@gestures/recognizers';

type PhysicsMode = 'kinematics' | 'filter';
type SpringPresetKey = 'smooth' | 'snappy' | 'bouncy' | 'overdamped';

const CURVE_W = 420;
const CURVE_H = 128;
const CURVE_MAX_MS = 1100;
const PAD_W = 420;
const PAD_H = 190;
const RUBBER_DIM = 90;

const PRESETS: Record<SpringPresetKey, { readonly durationMs: number; readonly bounce: number }> = {
  smooth: SPRING_SMOOTH,
  snappy: SPRING_SNAPPY,
  bouncy: SPRING_BOUNCY,
  overdamped: { durationMs: 650, bounce: -0.35 },
};

function syncSliderVars(input: HTMLInputElement, valueText: string): void {
  input.style.setProperty('--attr-min', input.min || '0');
  input.style.setProperty('--attr-max', input.max || '100');
  input.style.setProperty('--control-value', input.value);
  input.setAttribute('aria-valuetext', valueText);
}

function buildSpringCurvePath(durationMs: number, bounce: number): string {
  const spring = new Spring({ from: 0, to: 1, durationMs, bounce });
  const padX = 12;
  const plotW = CURVE_W - padX * 2;
  const baseY = CURVE_H - 20;
  const targetY = 34;
  const spanY = baseY - targetY;
  const steps = 96;
  const parts: string[] = [];

  for (let i = 0; i <= steps; i++) {
    const tMs = (i / steps) * CURVE_MAX_MS;
    const s = spring.evaluate(tMs);
    const x = padX + (tMs / CURVE_MAX_MS) * plotW;
    const y = Math.max(6, Math.min(CURVE_H - 6, baseY - s.value * spanY));
    parts.push(`${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`);
  }
  return parts.join(' ');
}

function toPolylinePoints(points: ReadonlyArray<{ readonly x: number; readonly y: number }>): string {
  return points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
}

/** Deterministic pseudo-random jitter so the OneEuroFilter2D simulation is repeatable and clear. */
function jitterAt(index: number, amplitude: number): { readonly dx: number; readonly dy: number } {
  const a = Math.sin(index * 12.9898) * 43758.5453;
  const b = Math.sin((index + 37) * 78.233) * 19341.1234;
  const fx = (a - Math.floor(a)) * 2 - 1;
  const fy = (b - Math.floor(b)) * 2 - 1;
  return { dx: fx * amplitude, dy: fy * amplitude };
}

export function mountPhysicsDemo(): () => void {
  const modeKinBtn = document.getElementById('physModeKinBtn') as HTMLButtonElement | null;
  const modeFilterBtn = document.getElementById('physModeFilterBtn') as HTMLButtonElement | null;
  const kinPane = document.getElementById('physKinPane') as HTMLElement | null;
  const filterPane = document.getElementById('physFilterPane') as HTMLElement | null;

  // Kinematics elements
  const track = document.getElementById('physTrack') as HTMLDivElement | null;
  const puck = document.getElementById('physPuck') as HTMLDivElement | null;
  const targetMarker = document.getElementById('physTargetMarker') as HTMLDivElement | null;
  const statusEl = document.getElementById('physStatus') as HTMLElement | null;
  const curvePath = document.getElementById('physCurvePath') as SVGPathElement | null;
  const curveDot = document.getElementById('physCurveDot') as SVGCircleElement | null;
  const durInput = document.getElementById('physDuration') as HTMLInputElement | null;
  const durOut = document.getElementById('physDurationVal') as HTMLElement | null;
  const bounceInput = document.getElementById('physBounce') as HTMLInputElement | null;
  const bounceOut = document.getElementById('physBounceVal') as HTMLElement | null;
  const decelBtn = document.getElementById('physDecelBtn') as HTMLButtonElement | null;
  const metPos = document.getElementById('physMetPos') as HTMLElement | null;
  const metDecay = document.getElementById('physMetDecay') as HTMLElement | null;
  const metSpline = document.getElementById('physMetSpline') as HTMLElement | null;
  const metWall = document.getElementById('physMetWall') as HTMLElement | null;

  // OneEuroFilter2D elements
  const filterPad = document.getElementById('physFilterPad') as HTMLDivElement | null;
  const rawLine = document.getElementById('physRawLine') as SVGPolylineElement | null;
  const filtLine = document.getElementById('physFiltLine') as SVGPolylineElement | null;
  const rawDot = document.getElementById('physRawDot') as SVGCircleElement | null;
  const filtDot = document.getElementById('physFiltDot') as SVGCircleElement | null;
  const filterStatus = document.getElementById('physFilterStatus') as HTMLElement | null;
  const cutoffInput = document.getElementById('physMinCutoff') as HTMLInputElement | null;
  const cutoffOut = document.getElementById('physMinCutoffVal') as HTMLElement | null;
  const betaInput = document.getElementById('physBeta') as HTMLInputElement | null;
  const betaOut = document.getElementById('physBetaVal') as HTMLElement | null;
  const jitterInput = document.getElementById('physJitter') as HTMLInputElement | null;
  const jitterOut = document.getElementById('physJitterVal') as HTMLElement | null;
  const simStrokeBtn = document.getElementById('physSimStrokeBtn') as HTMLButtonElement | null;
  const clearFilterBtn = document.getElementById('physClearFilterBtn') as HTMLButtonElement | null;

  if (
    !modeKinBtn ||
    !modeFilterBtn ||
    !kinPane ||
    !filterPane ||
    !track ||
    !puck ||
    !targetMarker ||
    !statusEl ||
    !curvePath ||
    !curveDot ||
    !durInput ||
    !durOut ||
    !bounceInput ||
    !bounceOut ||
    !decelBtn ||
    !metPos ||
    !metDecay ||
    !metSpline ||
    !metWall ||
    !filterPad ||
    !rawLine ||
    !filtLine ||
    !rawDot ||
    !filtDot ||
    !filterStatus ||
    !cutoffInput ||
    !cutoffOut ||
    !betaInput ||
    !betaOut ||
    !jitterInput ||
    !jitterOut ||
    !simStrokeBtn ||
    !clearFilterBtn
  ) {
    return () => {};
  }

  let mode: PhysicsMode = 'kinematics';
  let durationMs = SPRING_SNAPPY.durationMs;
  let bounce = SPRING_SNAPPY.bounce;
  let decelRate = IOS_DECEL_NORMAL;
  let reducedMotion = false;

  // Cached track geometry (never read inside pointermove / rAF)
  let trackLimit = Math.max(80, Math.round(track.clientWidth * 0.34));
  let isDraggingTrack = false;
  let rawPos = 0;
  let displayPos = 0;
  let animRaf: number | null = null;
  let activeSpring: { spring: Spring; startMs: number } | null = null;
  let activePreset: SpringPresetKey | null = 'snappy';

  const presetBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-spring-preset]'));

  const syncPresetButtons = () => {
    for (const btn of presetBtns) {
      btn.setAttribute('aria-pressed', String(btn.dataset['springPreset'] === activePreset));
    }
  };

  const renderCurve = (highlightMs?: number) => {
    curvePath.setAttribute('d', buildSpringCurvePath(durationMs, bounce));
    if (highlightMs !== undefined && highlightMs >= 0 && highlightMs <= CURVE_MAX_MS) {
      const spring = new Spring({ from: 0, to: 1, durationMs, bounce });
      const s = spring.evaluate(highlightMs);
      const padX = 12;
      const plotW = CURVE_W - padX * 2;
      const baseY = CURVE_H - 20;
      const spanY = baseY - 34;
      const cx = padX + (highlightMs / CURVE_MAX_MS) * plotW;
      const cy = Math.max(6, Math.min(CURVE_H - 6, baseY - s.value * spanY));
      curveDot.setAttribute('cx', cx.toFixed(1));
      curveDot.setAttribute('cy', cy.toFixed(1));
      curveDot.style.opacity = '1';
    } else {
      curveDot.style.opacity = '0';
    }
  };

  const applyRubberBand = (pos: number): number => {
    if (pos > trackLimit) return trackLimit + rubberBand(pos - trackLimit, RUBBER_DIM);
    if (pos < -trackLimit) return -trackLimit + rubberBand(pos + trackLimit, RUBBER_DIM);
    return pos;
  };

  const renderPuck = (pos: number, vel = 0, target?: number) => {
    displayPos = pos;
    const clampedVisual = Math.max(-trackLimit - RUBBER_DIM, Math.min(trackLimit + RUBBER_DIM, pos));
    puck.style.transform = `translate3d(${clampedVisual.toFixed(1)}px, 0, 0)`;
    const overscroll = pos > trackLimit ? pos - trackLimit : pos < -trackLimit ? pos + trackLimit : 0;
    puck.dataset['overscroll'] = Math.abs(overscroll) > 1 ? 'true' : 'false';
    metPos.textContent =
      Math.abs(overscroll) > 1
        ? `${Math.round(pos)} px (rubber ${overscroll > 0 ? '+' : ''}${Math.round(overscroll)} px)`
        : `${Math.round(pos)} px · ${Math.round(vel)} px/s`;

    if (target !== undefined) {
      const markerX = Math.max(-trackLimit, Math.min(trackLimit, target));
      targetMarker.style.transform = `translate3d(${markerX.toFixed(1)}px, 0, 0)`;
      targetMarker.style.opacity = '1';
    } else {
      targetMarker.style.opacity = '0';
    }
  };

  const stopAnim = () => {
    if (animRaf !== null) {
      cancelAnimationFrame(animRaf);
      animRaf = null;
    }
    activeSpring = null;
    renderCurve();
  };

  const runSpringTo = (to: number, initialVelocity: number, label: string) => {
    stopAnim();
    const clampedTo = Math.max(-trackLimit, Math.min(trackLimit, to));
    if (reducedMotion) {
      rawPos = clampedTo;
      renderPuck(clampedTo, 0, clampedTo);
      statusEl.textContent = `${label} — snapped immediately (reduced motion)`;
      return;
    }
    const spring = new Spring({
      from: displayPos,
      to: clampedTo,
      velocity: initialVelocity,
      durationMs,
      bounce,
    });
    const startMs = performance.now();
    activeSpring = { spring, startMs };
    statusEl.textContent = `${label} · Spring(${durationMs} ms, bounce ${bounce.toFixed(2)})`;

    const tick = (now: number) => {
      if (!activeSpring) return;
      const elapsedMs = Math.max(0, now - activeSpring.startMs);
      const s = activeSpring.spring.evaluate(elapsedMs);
      rawPos = s.value;
      renderPuck(s.value, s.velocity, activeSpring.spring.to);
      renderCurve(elapsedMs);
      if (s.done) {
        rawPos = activeSpring.spring.to;
        renderPuck(rawPos, 0, rawPos);
        activeSpring = null;
        animRaf = null;
        renderCurve();
        statusEl.textContent = `Settled at ${Math.round(rawPos)} px`;
        return;
      }
      animRaf = requestAnimationFrame(tick);
    };
    animRaf = requestAnimationFrame(tick);
  };

  const launchFling = (velocity: number) => {
    stopAnim();
    // If already stretched past a wall, snap back directly via Spring
    if (displayPos > trackLimit || displayPos < -trackLimit) {
      const wall = displayPos > trackLimit ? trackLimit : -trackLimit;
      metDecay.textContent = `${Math.round(wall)} px (boundary)`;
      metSpline.textContent = '0 px (rebound)';
      metWall.textContent = 'Overscroll rebound';
      runSpringTo(wall, velocity * 0.35, 'Rubber-band rebound');
      return;
    }

    const v = Math.max(-3600, Math.min(3600, velocity));
    const projected = projectDecay(displayPos, v, decelRate);
    const spline = projectAndroidSpline(v);
    metDecay.textContent = `${Math.round(projected)} px`;
    metSpline.textContent = `${spline.distance >= 0 ? '+' : ''}${Math.round(spline.distance)} px (${Math.round(spline.durationMs)} ms)`;

    const boundary = v >= 0 ? trackLimit : -trackLimit;
    const hit = decayHitBoundary(displayPos, v, boundary, decelRate);
    metWall.textContent = hit.hit
      ? `Wall in ${Math.round(hit.timeMs)} ms @ ${Math.round(hit.velocity)} px/s`
      : 'Stops inside bounds';

    if (Math.abs(v) < 60) {
      runSpringTo(displayPos, 0, 'Rest settle');
      return;
    }

    if (reducedMotion) {
      const finalPos = Math.max(-trackLimit, Math.min(trackLimit, projected));
      rawPos = finalPos;
      renderPuck(finalPos, 0, finalPos);
      statusEl.textContent = `Fling landed at ${Math.round(finalPos)} px (reduced motion)`;
      return;
    }

    const startPos = displayPos;
    const startMs = performance.now();
    const targetVisual = Math.max(-trackLimit, Math.min(trackLimit, projected));
    statusEl.textContent = hit.hit
      ? `Decay flight → wall impact in ${Math.round(hit.timeMs)} ms`
      : `iOS exponential decay (${decelRate})`;

    const tickDecay = (now: number) => {
      const elapsedMs = Math.max(0, now - startMs);
      if (hit.hit && elapsedMs >= hit.timeMs) {
        // Analytical impact handoff into Spring with exact impact velocity!
        rawPos = boundary;
        renderPuck(boundary, hit.velocity, boundary);
        runSpringTo(boundary, hit.velocity * 0.45, 'Wall bounce handoff');
        return;
      }
      const sample = sampleDecay(startPos, v, elapsedMs, decelRate);
      rawPos = sample.value;
      renderPuck(sample.value, sample.velocity, targetVisual);
      if (Math.abs(sample.velocity) < 12) {
        rawPos = sample.value;
        renderPuck(rawPos, 0, rawPos);
        animRaf = null;
        statusEl.textContent = `Decayed to rest at ${Math.round(rawPos)} px`;
        return;
      }
      animRaf = requestAnimationFrame(tickDecay);
    };
    animRaf = requestAnimationFrame(tickDecay);
  };

  // Kinematics track gesture (horizontal pan preserves native vertical page scroll via touch-action: pan-y)
  const trackHandle: GestureHandle = attachSurface(track, {
    plugins: [rafSchedulePlugin()],
    gestures: [
      pan({
        axis: 'x',
        slopPx: 3,
        onStart: () => {
          stopAnim();
          isDraggingTrack = true;
          rawPos = displayPos;
          statusEl.textContent = 'Dragging puck — pull past walls for rubberBand()';
        },
        onChange: (e) => {
          rawPos += e.deltaX;
          const banded = applyRubberBand(rawPos);
          renderPuck(banded, e.vx);
          if (Math.abs(rawPos) > trackLimit) {
            metWall.textContent = `rubberBand(${Math.round(rawPos - Math.sign(rawPos) * trackLimit)})`;
          }
        },
        onEnd: (e) => {
          isDraggingTrack = false;
          launchFling(e.vx);
        },
        onCancel: () => {
          isDraggingTrack = false;
          runSpringTo(Math.max(-trackLimit, Math.min(trackLimit, displayPos)), 0, 'Cancelled');
        },
      }),
    ],
  });

  // Slider bindings with accessible aria-valuetext + CSS fallback vars
  const syncDuration = () => {
    durationMs = Number(durInput.value);
    durOut.textContent = `${durationMs} ms`;
    syncSliderVars(durInput, `${durationMs} milliseconds`);
    renderCurve();
  };
  const syncBounce = () => {
    bounce = Number(bounceInput.value);
    bounceOut.textContent = bounce.toFixed(2);
    syncSliderVars(bounceInput, `bounce ${bounce.toFixed(2)}`);
    renderCurve();
  };

  durInput.addEventListener('input', () => {
    activePreset = null;
    syncPresetButtons();
    syncDuration();
  });
  bounceInput.addEventListener('input', () => {
    activePreset = null;
    syncPresetButtons();
    syncBounce();
  });

  for (const btn of presetBtns) {
    btn.addEventListener('click', () => {
      const key = btn.dataset['springPreset'] as SpringPresetKey | undefined;
      if (!key) return;
      const preset = PRESETS[key];
      activePreset = key;
      durInput.value = String(preset.durationMs);
      bounceInput.value = String(preset.bounce);
      syncPresetButtons();
      syncDuration();
      syncBounce();
      const target = displayPos >= 0 ? -trackLimit * 0.65 : trackLimit * 0.65;
      runSpringTo(target, 0, `Preset: ${key}`);
    });
  }

  decelBtn.addEventListener('click', () => {
    const isNormal = decelRate === IOS_DECEL_NORMAL;
    decelRate = isNormal ? IOS_DECEL_FAST : IOS_DECEL_NORMAL;
    decelBtn.setAttribute('aria-pressed', String(!isNormal));
    decelBtn.textContent = isNormal ? 'Decel: iOS Fast (0.99)' : 'Decel: iOS Normal (0.998)';
  });

  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-phys-action]')) {
    btn.addEventListener('click', () => {
      const act = btn.dataset['physAction'];
      if (act === 'fling-left') launchFling(-1900);
      else if (act === 'fling-right') launchFling(1900);
      else if (act === 'snap-center') runSpringTo(0, 0, 'Snap center');
      else if (act === 'retarget') {
        const nextTo = displayPos >= 0 ? -trackLimit * 0.8 : trackLimit * 0.8;
        if (activeSpring) {
          const elapsedMs = Math.max(0, performance.now() - activeSpring.startMs);
          activeSpring.spring.retarget(nextTo, elapsedMs);
          activeSpring.startMs = performance.now();
          statusEl.textContent = `C1-continuous retarget() mid-flight → ${Math.round(nextTo)} px`;
        } else {
          runSpringTo(nextTo, 900, 'Impulse spring');
        }
      }
    });
  }

  // --- Mode 2: OneEuroFilter2D Jitter Lab ---
  let minCutoff = Number(cutoffInput.value);
  let beta = Number(betaInput.value);
  let jitterPx = Number(jitterInput.value);
  let filter = new OneEuroFilter2D({ minCutoff, beta });
  let rawTrail: Array<{ readonly x: number; readonly y: number }> = [];
  let filtTrail: Array<{ readonly x: number; readonly y: number }> = [];
  let sampleIdx = 0;

  // Cache filter pad size (zero getBoundingClientRect inside pointermove)
  let padW = Math.max(1, filterPad.clientWidth);
  let padH = Math.max(1, filterPad.clientHeight);
  const padProjector = elementProjector(filterPad);

  const rebuildFilter = () => {
    filter = new OneEuroFilter2D({ minCutoff, beta });
  };

  const renderTrails = () => {
    rawLine.setAttribute('points', toPolylinePoints(rawTrail));
    filtLine.setAttribute('points', toPolylinePoints(filtTrail));
    const lastRaw = rawTrail.at(-1);
    const lastFilt = filtTrail.at(-1);
    if (lastRaw && lastFilt) {
      rawDot.setAttribute('cx', lastRaw.x.toFixed(1));
      rawDot.setAttribute('cy', lastRaw.y.toFixed(1));
      filtDot.setAttribute('cx', lastFilt.x.toFixed(1));
      filtDot.setAttribute('cy', lastFilt.y.toFixed(1));
      rawDot.style.opacity = '1';
      filtDot.style.opacity = '1';
    } else {
      rawDot.style.opacity = '0';
      filtDot.style.opacity = '0';
    }
  };

  const pushFilterSample = (xSvg: number, ySvg: number, timeStamp: number) => {
    const j = jitterAt(sampleIdx++, jitterPx);
    const rx = Math.max(6, Math.min(PAD_W - 6, xSvg + j.dx));
    const ry = Math.max(6, Math.min(PAD_H - 6, ySvg + j.dy));
    const out = filter.filter({ x: rx, y: ry, timeStamp });
    rawTrail.push({ x: rx, y: ry });
    filtTrail.push(out);
    if (rawTrail.length > 140) {
      rawTrail.shift();
      filtTrail.shift();
    }
    renderTrails();
    const err = Math.hypot(rx - out.x, ry - out.y);
    filterStatus.textContent = `${rawTrail.length} samples · jitter suppressed Δ=${err.toFixed(1)} px (minCutoff=${minCutoff.toFixed(1)} Hz, beta=${beta.toFixed(3)})`;
  };

  const runSimulatedStroke = () => {
    rawTrail = [];
    filtTrail = [];
    sampleIdx = 0;
    rebuildFilter();
    const count = 90;
    let t = 0;
    for (let i = 0; i < count; i++) {
      // First half: slow S-curve (high jitter suppression); second half: fast sweep (low lag)
      const u = i / (count - 1);
      const x = 24 + u * (PAD_W - 48);
      const y = PAD_H * 0.5 + Math.sin(u * Math.PI * 2.5) * (PAD_H * 0.32);
      t += i < 45 ? 16 : 8;
      pushFilterSample(x, y, t);
    }
    filterStatus.textContent = `Simulated 90-point stroke (±${jitterPx} px jitter) · slow smoothness + fast responsiveness`;
  };

  const filterHandle: GestureHandle = attachSurface(filterPad, {
    projector: padProjector,
    gestures: [
      pan({
        axis: 'both',
        slopPx: 0,
        onStart: (e) => {
          rawTrail = [];
          filtTrail = [];
          rebuildFilter();
          pushFilterSample((e.x / padW) * PAD_W, (e.y / padH) * PAD_H, e.timeStamp);
        },
        onChange: (e) => {
          pushFilterSample((e.x / padW) * PAD_W, (e.y / padH) * PAD_H, e.timeStamp);
        },
      }),
    ],
  });

  const syncCutoff = () => {
    minCutoff = Number(cutoffInput.value);
    cutoffOut.textContent = `${minCutoff.toFixed(1)} Hz`;
    syncSliderVars(cutoffInput, `${minCutoff.toFixed(1)} hertz`);
    rebuildFilter();
  };
  const syncBeta = () => {
    beta = Number(betaInput.value);
    betaOut.textContent = beta.toFixed(3);
    syncSliderVars(betaInput, `beta ${beta.toFixed(3)}`);
    rebuildFilter();
  };
  const syncJitter = () => {
    jitterPx = Number(jitterInput.value);
    jitterOut.textContent = `±${jitterPx} px`;
    syncSliderVars(jitterInput, `plus or minus ${jitterPx} pixels`);
  };

  cutoffInput.addEventListener('input', () => {
    syncCutoff();
    if (rawTrail.length > 0) runSimulatedStroke();
  });
  betaInput.addEventListener('input', () => {
    syncBeta();
    if (rawTrail.length > 0) runSimulatedStroke();
  });
  jitterInput.addEventListener('input', () => {
    syncJitter();
    if (rawTrail.length > 0) runSimulatedStroke();
  });
  simStrokeBtn.addEventListener('click', runSimulatedStroke);
  clearFilterBtn.addEventListener('click', () => {
    rawTrail = [];
    filtTrail = [];
    rebuildFilter();
    renderTrails();
    filterStatus.textContent = 'Drag inside the pad or press "Simulate Jittery Stroke"';
  });

  const setMode = (next: PhysicsMode) => {
    mode = next;
    modeKinBtn.setAttribute('aria-pressed', String(mode === 'kinematics'));
    modeFilterBtn.setAttribute('aria-pressed', String(mode === 'filter'));
    kinPane.hidden = mode !== 'kinematics';
    filterPane.hidden = mode !== 'filter';
    decelBtn.hidden = mode !== 'kinematics';
    if (mode === 'filter') {
      padW = Math.max(1, filterPad.clientWidth);
      padH = Math.max(1, filterPad.clientHeight);
      padProjector.sync?.();
      if (rawTrail.length === 0) runSimulatedStroke();
    } else {
      trackLimit = Math.max(80, Math.round(track.clientWidth * 0.34));
      rawPos = Math.max(-trackLimit, Math.min(trackLimit, rawPos));
      renderPuck(Math.max(-trackLimit, Math.min(trackLimit, displayPos)), 0);
    }
  };

  modeKinBtn.addEventListener('click', () => setMode('kinematics'));
  modeFilterBtn.addEventListener('click', () => setMode('filter'));

  const onResize = () => {
    if (!isDraggingTrack) {
      if (track.clientWidth > 0) {
        trackLimit = Math.max(80, Math.round(track.clientWidth * 0.34));
        if (activeSpring) {
          const clampedTo = Math.max(-trackLimit, Math.min(trackLimit, activeSpring.spring.to));
          if (clampedTo !== activeSpring.spring.to) {
            const elapsedMs = Math.max(0, performance.now() - activeSpring.startMs);
            activeSpring.spring.retarget(clampedTo, elapsedMs);
            activeSpring.startMs = performance.now();
          }
        } else {
          rawPos = Math.max(-trackLimit, Math.min(trackLimit, rawPos));
          renderPuck(Math.max(-trackLimit, Math.min(trackLimit, displayPos)), 0);
        }
      }
      if (filterPad.clientWidth > 0) {
        padW = filterPad.clientWidth;
        padH = filterPad.clientHeight;
      }
    }
  };
  window.addEventListener('resize', onResize, { passive: true });
  const unsubMotion = observeReducedMotion(window, (rm) => {
    reducedMotion = rm;
  });

  // Initial state
  syncPresetButtons();
  syncDuration();
  syncBounce();
  syncCutoff();
  syncBeta();
  syncJitter();
  renderPuck(0, 0);

  return () => {
    stopAnim();
    window.removeEventListener('resize', onResize);
    trackHandle.dispose();
    filterHandle.dispose();
    unsubMotion();
  };
}
