import {
  asContactEpoch,
  exclusive,
  GestureSession,
  sequence,
  simultaneous,
  type DirectContact,
  type DirectContactFrame,
  type GestureNode,
  type GestureSnapshot,
  type InputFrame,
} from '@gestures/core';
import { createDirectContact, createManualClock, type ManualClock } from '@gestures/core/testing';
import { parseTrace, replayTrace, serializeTrace } from '@gestures/devtools/trace';
import { hold, pan, pinch, rotate, swipe, tap } from '@gestures/recognizers';

type ScenarioId = 'pinch-rotate' | 'hold-sequence' | 'exclusive-tap' | 'jsonl-replay';

interface HeadlessStep {
  readonly label: string;
  readonly advanceToMs?: number;
  readonly frame?: InputFrame;
}

interface ScenarioDefinition {
  readonly id: ScenarioId;
  readonly title: string;
  readonly summary: string;
  readonly codeLabel: string;
  readonly buildGestures: () => GestureNode;
  readonly buildSteps: () => readonly HeadlessStep[];
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const STAGE_W = 360;
const STAGE_H = 210;

function contact(epoch: number, x: number, y: number, timeStamp: number, isPrimary = epoch === 1): DirectContact {
  return createDirectContact({
    epoch: asContactEpoch(epoch),
    pointerId: epoch,
    isPrimary,
    x,
    y,
    timeStamp,
  });
}

function directFrame(
  phase: DirectContactFrame['phase'],
  timeStamp: number,
  active: readonly DirectContact[],
  changed: readonly DirectContact[] = active,
): DirectContactFrame {
  return {
    kind: 'direct',
    phase,
    timeStamp,
    active,
    changed,
    coalesced: [],
    predicted: [],
    isTrusted: true,
    modifiers: 0,
  };
}

function buildPinchRotateSteps(): readonly HeadlessStep[] {
  const steps: HeadlessStep[] = [];
  const cx0 = 150;
  const cy0 = 105;
  const r0 = 36;

  const p1Start = contact(1, cx0 - r0, cy0, 0, true);
  const p2Start = contact(2, cx0 + r0, cy0, 0, false);
  steps.push({
    label: 'down 2F (114, 105) + (186, 105)',
    frame: directFrame('down', 0, [p1Start, p2Start]),
  });

  const frames = 6;
  for (let i = 1; i <= frames; i++) {
    const u = i / frames;
    const t = i * 16;
    const cx = cx0 + u * 54;
    const cy = cy0 - u * 18;
    const r = r0 * (1 + u * 0.72);
    const angle = u * (Math.PI / 4);
    const dx = Math.cos(angle) * r;
    const dy = Math.sin(angle) * r;
    const c1 = contact(1, cx - dx, cy - dy, t, true);
    const c2 = contact(2, cx + dx, cy + dy, t, false);
    steps.push({
      label: `move 2F t=${t}ms · span=${Math.round(r * 2)}px · ${(angle * (180 / Math.PI)).toFixed(0)}°`,
      frame: directFrame('move', t, [c1, c2]),
    });
  }

  const last = steps.at(-1)?.frame as DirectContactFrame;
  steps.push({
    label: 'up 2F (lift both contacts)',
    frame: directFrame('up', 112, [], last.active),
  });
  return steps;
}

function buildHoldSequenceSteps(): readonly HeadlessStep[] {
  const cDown = contact(1, 92, 108, 0, true);
  const steps: HeadlessStep[] = [
    { label: 'down 1F (92, 108) @ 0 ms', frame: directFrame('down', 0, [cDown]) },
    { label: 'clock.advance(100) → hold highlight', advanceToMs: 100 },
    { label: 'clock.advance(200) → hold began & seeds pan', advanceToMs: 300 },
  ];

  for (let i = 1; i <= 4; i++) {
    const t = 300 + i * 16;
    const c = contact(1, 92 + i * 44, 108 - i * 8, t, true);
    steps.push({
      label: `move 1F (${Math.round(c.x)}, ${Math.round(c.y)}) @ ${t} ms`,
      frame: directFrame('move', t, [c]),
    });
  }
  const last = steps.at(-1)?.frame as DirectContactFrame;
  steps.push({
    label: 'up 1F @ 372 ms (fast release triggers swipe)',
    frame: directFrame('up', 372, [], last.active),
  });
  return steps;
}

function buildExclusiveTapSteps(): readonly HeadlessStep[] {
  const cDown = contact(1, 180, 105, 0, true);
  const cUp = contact(1, 181, 104, 40, true);
  return [
    { label: 'down 1F (180, 105) @ 0 ms', frame: directFrame('down', 0, [cDown]) },
    { label: 'up 1F @ 40 ms → singleTap deferred by exclusive(dbl, sgl)', frame: directFrame('up', 40, [], [cUp]) },
    { label: 'clock.advance(250) → doubleTap still waiting (290 ms)', advanceToMs: 290 },
    { label: 'clock.advance(260) → ITI expires, singleTap flushes!', advanceToMs: 550 },
  ];
}

function buildJsonlReplaySteps(): readonly HeadlessStep[] {
  const pts: ReadonlyArray<readonly [t: number, x: number, y: number]> = [
    [0, 64, 118],
    [14, 96, 114],
    [28, 138, 106],
    [42, 186, 98],
    [56, 240, 92],
    [70, 294, 88],
  ];
  const steps: HeadlessStep[] = [];
  for (let i = 0; i < pts.length; i++) {
    const [t, x, y] = pts[i] as readonly [number, number, number];
    const c = contact(1, x, y, t, true);
    steps.push({
      label: `${i === 0 ? 'down' : 'move'} (${x}, ${y}) @ ${t} ms`,
      frame: directFrame(i === 0 ? 'down' : 'move', t, [c]),
    });
  }
  const [lastT, lastX, lastY] = pts.at(-1) as readonly [number, number, number];
  steps.push({
    label: `up (${lastX}, ${lastY}) @ ${lastT + 8} ms`,
    frame: directFrame('up', lastT + 8, [], [contact(1, lastX, lastY, lastT + 8, true)]),
  });
  return steps;
}

const SCENARIOS: readonly ScenarioDefinition[] = [
  {
    id: 'pinch-rotate',
    title: '2F Pinch + Rotate',
    summary: 'Raw 2-finger coordinates fed straight into GestureSession — ideal for Web Workers, WebGL, or Node tests.',
    codeLabel: 'new GestureSession({ clock, gestures: simultaneous(pan, pinch, rotate) })',
    buildGestures: () =>
      simultaneous(
        pan({ id: 'pan', axis: 'both', slopPx: 4 }),
        pinch({ id: 'pinch', scaleSlop: 0.03 }),
        rotate({ id: 'rotate', minAngleDeg: 4 }),
      ),
    buildSteps: buildPinchRotateSteps,
  },
  {
    id: 'hold-sequence',
    title: 'Hold → Pan (ManualClock)',
    summary: 'Advances a deterministic ManualClock by 300 ms synchronously — zero real-time sleep in headless CI.',
    codeLabel: 'sequence(hold({ delayMs: 300 }), simultaneous(pan(), swipe({ mode: "fling" })))',
    buildGestures: () =>
      sequence(
        hold({ id: 'hold', highlightDelayMs: 90, delayMs: 300 }),
        simultaneous(pan({ id: 'pan', axis: 'both' }), swipe({ id: 'swipe', mode: 'fling' })),
      ),
    buildSteps: buildHoldSequenceSteps,
  },
  {
    id: 'exclusive-tap',
    title: 'Exclusive Tap',
    summary: 'Watch exclusive(doubleTap, singleTap) defer singleTap until ManualClock expires the 500 ms ITI window.',
    codeLabel: 'exclusive(tap({ taps: 2 }), tap({ taps: 1 }))',
    buildGestures: () => exclusive(tap({ id: 'double-tap', taps: 2 }), tap({ id: 'single-tap', taps: 1 })),
    buildSteps: buildExclusiveTapSteps,
  },
  {
    id: 'jsonl-replay',
    title: 'JSONL Trace Replay',
    summary: 'Round-trips InputFrames through @gestures/devtools/trace serializeTrace → parseTrace → replayTrace.',
    codeLabel: 'replayTrace(parseTrace(serializeTrace(frames)), session, clock)',
    buildGestures: () => simultaneous(pan({ id: 'pan', axis: 'both', slopPx: 6 }), swipe({ id: 'swipe', mode: 'fling' })),
    buildSteps: buildJsonlReplaySteps,
  },
];

function summarizeSnapshot(snap: GestureSnapshot): string {
  if (snap.state === 'cancelled') {
    return `${snap.kind}[${snap.recognizerId}] → cancelled (${snap.payload.reason})`;
  }
  const p = snap.payload as Record<string, unknown> | undefined;
  if (!p) return `${snap.kind}[${snap.recognizerId}] → ${snap.state}`;
  if (snap.kind === 'pan') {
    return `pan → ${snap.state} total=(${Math.round(Number(p['totalX'] ?? 0))}, ${Math.round(Number(p['totalY'] ?? 0))}) v=${Math.round(Number(p['speed'] ?? 0))}px/s`;
  }
  if (snap.kind === 'pinch') {
    return `pinch → ${snap.state} scale=${Number(p['scale'] ?? 1).toFixed(2)}×`;
  }
  if (snap.kind === 'rotate') {
    return `rotate → ${snap.state} ${Number(p['rotationDeg'] ?? 0).toFixed(1)}°`;
  }
  if (snap.kind === 'swipe') {
    return `swipe → ended dir=${String(p['direction'] ?? '')} v=${Math.round(Number(p['speed'] ?? 0))}px/s`;
  }
  if (snap.kind === 'tap') {
    return `tap[${snap.recognizerId}] → ended taps=${String(p['taps'] ?? 1)}`;
  }
  if (snap.kind === 'hold') {
    return `hold → ${snap.state} (${Math.round(Number(p['durationMs'] ?? 0))} ms)`;
  }
  return `${snap.kind} → ${snap.state}`;
}

export function mountHeadlessDemo(): () => void {
  const summaryEl = document.getElementById('headlessSummary') as HTMLElement | null;
  const codeLabelEl = document.getElementById('headlessCodeLabel') as HTMLElement | null;
  const clockBadge = document.getElementById('headlessClockBadge') as HTMLElement | null;
  const proofBadge = document.getElementById('headlessProofBadge') as HTMLElement | null;
  const svg = document.getElementById('headlessSvg') as SVGSVGElement | null;
  const logEl = document.getElementById('headlessLog') as HTMLElement | null;
  const viewLogBtn = document.getElementById('headlessViewLogBtn') as HTMLButtonElement | null;
  const viewJsonlBtn = document.getElementById('headlessViewJsonlBtn') as HTMLButtonElement | null;
  const runBtn = document.getElementById('headlessRunBtn') as HTMLButtonElement | null;
  const stepBtn = document.getElementById('headlessStepBtn') as HTMLButtonElement | null;
  const resetBtn = document.getElementById('headlessResetBtn') as HTMLButtonElement | null;

  if (
    !summaryEl ||
    !codeLabelEl ||
    !clockBadge ||
    !proofBadge ||
    !svg ||
    !logEl ||
    !viewLogBtn ||
    !viewJsonlBtn ||
    !runBtn ||
    !stepBtn ||
    !resetBtn
  ) {
    return () => {};
  }

  const scenarioBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-headless-scenario]'));

  let activeScenario: ScenarioDefinition = SCENARIOS[0] as ScenarioDefinition;
  let steps: readonly HeadlessStep[] = [];
  let cursor = 0;
  let clock: ManualClock = createManualClock(0);
  let session: GestureSession | null = null;
  let logLines: Array<{ readonly kind: 'frame' | 'clock' | 'emit' | 'meta'; readonly text: string }> = [];
  let tracedFrames: InputFrame[] = [];
  let trails = new Map<number, Array<{ readonly x: number; readonly y: number }>>();
  let activeContacts: readonly DirectContact[] = [];
  let showJsonl = false;
  let lastWallMs = 0;

  const renderSvg = () => {
    svg.replaceChildren();

    // Subtle coordinate grid (pure SVG, zero DOM gesture listeners attached!)
    const gridGroup = document.createElementNS(SVG_NS, 'g');
    gridGroup.setAttribute('stroke', 'var(--grid)');
    gridGroup.setAttribute('stroke-width', '1');
    for (let x = 30; x < STAGE_W; x += 30) {
      const line = document.createElementNS(SVG_NS, 'line');
      line.setAttribute('x1', String(x));
      line.setAttribute('y1', '0');
      line.setAttribute('x2', String(x));
      line.setAttribute('y2', String(STAGE_H));
      gridGroup.append(line);
    }
    for (let y = 30; y < STAGE_H; y += 30) {
      const line = document.createElementNS(SVG_NS, 'line');
      line.setAttribute('x1', '0');
      line.setAttribute('y1', String(y));
      line.setAttribute('x2', String(STAGE_W));
      line.setAttribute('y2', String(y));
      gridGroup.append(line);
    }
    svg.append(gridGroup);

    // Draw contact paths
    for (const [epoch, pts] of trails) {
      if (pts.length > 1) {
        const poly = document.createElementNS(SVG_NS, 'polyline');
        poly.setAttribute('fill', 'none');
        poly.setAttribute('stroke', epoch === 1 ? 'var(--accent)' : 'var(--ok)');
        poly.setAttribute('stroke-width', '2.25');
        poly.setAttribute('stroke-linecap', 'round');
        poly.setAttribute('stroke-linejoin', 'round');
        poly.setAttribute('points', pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' '));
        svg.append(poly);
      }
      const first = pts[0];
      if (first) {
        const startDot = document.createElementNS(SVG_NS, 'circle');
        startDot.setAttribute('cx', first.x.toFixed(1));
        startDot.setAttribute('cy', first.y.toFixed(1));
        startDot.setAttribute('r', '4');
        startDot.setAttribute('fill', 'none');
        startDot.setAttribute('stroke', epoch === 1 ? 'var(--accent)' : 'var(--ok)');
        startDot.setAttribute('stroke-width', '1.5');
        svg.append(startDot);
      }
    }

    // Span vector when 2 virtual contacts are active
    if (activeContacts.length >= 2) {
      const a = activeContacts[0] as DirectContact;
      const b = activeContacts[1] as DirectContact;
      const span = document.createElementNS(SVG_NS, 'line');
      span.setAttribute('x1', a.x.toFixed(1));
      span.setAttribute('y1', a.y.toFixed(1));
      span.setAttribute('x2', b.x.toFixed(1));
      span.setAttribute('y2', b.y.toFixed(1));
      span.setAttribute('stroke', 'var(--warn)');
      span.setAttribute('stroke-width', '1.75');
      span.setAttribute('stroke-dasharray', '4 3');
      svg.append(span);
    }

    // Current virtual contacts
    for (const c of activeContacts) {
      const ring = document.createElementNS(SVG_NS, 'circle');
      ring.setAttribute('cx', c.x.toFixed(1));
      ring.setAttribute('cy', c.y.toFixed(1));
      ring.setAttribute('r', '9');
      ring.setAttribute('fill', c.pointerId === 1 ? 'var(--accent-soft)' : 'rgba(16, 185, 129, 0.16)');
      ring.setAttribute('stroke', c.pointerId === 1 ? 'var(--accent)' : 'var(--ok)');
      ring.setAttribute('stroke-width', '2');
      svg.append(ring);

      const label = document.createElementNS(SVG_NS, 'text');
      label.setAttribute('x', c.x.toFixed(1));
      label.setAttribute('y', (c.y + 3.5).toFixed(1));
      label.setAttribute('text-anchor', 'middle');
      label.setAttribute('font-size', '9');
      label.setAttribute('font-family', 'var(--font-mono)');
      label.setAttribute('fill', 'var(--text)');
      label.textContent = String(c.pointerId);
      svg.append(label);
    }

    if (trails.size === 0) {
      const empty = document.createElementNS(SVG_NS, 'text');
      empty.setAttribute('x', String(STAGE_W / 2));
      empty.setAttribute('y', String(STAGE_H / 2));
      empty.setAttribute('text-anchor', 'middle');
      empty.setAttribute('font-size', '12');
      empty.setAttribute('font-family', 'var(--font-mono)');
      empty.setAttribute('fill', 'var(--muted)');
      empty.textContent = 'Press "Run All" or "Step +1" to inject virtual frames';
      svg.append(empty);
    }
  };

  const renderLog = () => {
    logEl.replaceChildren();
    if (showJsonl) {
      const jsonl =
        tracedFrames.length > 0
          ? serializeTrace(tracedFrames)
          : '// No InputFrames dispatched yet — press "Run All" or "Step +1"';
      const pre = document.createElement('div');
      pre.className = 'headless-jsonl';
      pre.textContent = jsonl;
      logEl.append(pre);
    } else if (logLines.length === 0) {
      const line = document.createElement('div');
      line.className = 'log-line log-meta';
      line.textContent = '// Ready: GestureSession initialized with createManualClock(0) and 0 DOM listeners';
      logEl.append(line);
    } else {
      for (const entry of logLines) {
        const div = document.createElement('div');
        div.className = `log-line log-${entry.kind}`;
        div.textContent = entry.text;
        logEl.append(div);
      }
      logEl.scrollTop = logEl.scrollHeight;
    }

    clockBadge.textContent = `Step ${cursor}/${steps.length} · ManualClock: ${Math.round(clock.now())} ms`;
    proofBadge.textContent =
      cursor > 0
        ? `0 DOM listeners · simulated ${Math.round(clock.now())} ms in ${lastWallMs.toFixed(2)} ms`
        : '0 @gestures/dom imports · pure ES2022 GestureSession';
    stepBtn.disabled = cursor >= steps.length;
  };

  const recordVisualFrame = (frame: InputFrame) => {
    if (frame.kind !== 'direct') return;
    activeContacts = frame.active;
    const pts = frame.active.length > 0 ? frame.active : frame.changed;
    for (const c of pts) {
      let arr = trails.get(c.pointerId);
      if (!arr) {
        arr = [];
        trails.set(c.pointerId, arr);
      }
      arr.push({ x: c.x, y: c.y });
    }
  };

  const resetScenario = (scenario: ScenarioDefinition) => {
    session?.dispose();
    activeScenario = scenario;
    steps = scenario.buildSteps();
    cursor = 0;
    clock = createManualClock(0);
    logLines = [];
    tracedFrames = [];
    trails = new Map();
    activeContacts = [];
    lastWallMs = 0;

    session = new GestureSession({
      clock,
      metrics: { width: STAGE_W, height: STAGE_H },
      gestures: scenario.buildGestures(),
      onEmit: (snap) => {
        logLines.push({
          kind: 'emit',
          text: `← [${String(Math.round(snap.timeStamp)).padStart(3, ' ')} ms] ${summarizeSnapshot(snap)}`,
        });
      },
    });

    for (const btn of scenarioBtns) {
      btn.setAttribute('aria-pressed', String(btn.dataset['headlessScenario'] === scenario.id));
    }
    summaryEl.textContent = scenario.summary;
    codeLabelEl.textContent = scenario.codeLabel;
    renderSvg();
    renderLog();
  };

  const executeOneStep = () => {
    if (!session || cursor >= steps.length) return;
    const step = steps[cursor] as HeadlessStep;
    cursor++;
    const t0 = performance.now();

    if (step.advanceToMs !== undefined) {
      const delta = Math.max(0, step.advanceToMs - clock.now());
      logLines.push({ kind: 'clock', text: `⏱ clock.advance(${delta} ms) → ${step.advanceToMs} ms` });
      clock.advance(delta);
    } else if (step.frame) {
      const delta = Math.max(0, step.frame.timeStamp - clock.now());
      if (delta > 0) clock.advance(delta);
      tracedFrames.push(step.frame);
      recordVisualFrame(step.frame);
      logLines.push({ kind: 'frame', text: `→ ${step.label}` });
      session.dispatch(step.frame);
    }

    lastWallMs += performance.now() - t0;
  };

  const runAll = () => {
    resetScenario(activeScenario);
    const t0 = performance.now();

    if (activeScenario.id === 'jsonl-replay' && session) {
      // Prove real round-trip through @gestures/devtools/trace: serializeTrace -> parseTrace -> replayTrace
      const frames = steps.map((s) => s.frame).filter((f): f is InputFrame => f !== undefined);
      const jsonl = serializeTrace(frames);
      const parsed: readonly InputFrame[] = parseTrace(jsonl, { mode: 'strict' });
      logLines.push({ kind: 'meta', text: `// serializeTrace(${frames.length} frames) → ${jsonl.length} bytes JSONL` });
      logLines.push({ kind: 'meta', text: `// parseTrace(jsonl, { mode: 'strict' }) → ${parsed.length} validated frames` });
      for (const f of parsed) {
        tracedFrames.push(f);
        recordVisualFrame(f);
      }
      replayTrace(parsed, session, clock, { flushMs: 50 });
      cursor = steps.length;
    } else {
      while (cursor < steps.length) executeOneStep();
    }

    lastWallMs = performance.now() - t0;
    renderSvg();
    renderLog();
  };

  for (const btn of scenarioBtns) {
    btn.addEventListener('click', () => {
      const id = btn.dataset['headlessScenario'] as ScenarioId | undefined;
      const found = SCENARIOS.find((s) => s.id === id);
      if (found) {
        resetScenario(found);
        runAll();
      }
    });
  }

  runBtn.addEventListener('click', runAll);
  stepBtn.addEventListener('click', () => {
    executeOneStep();
    renderSvg();
    renderLog();
  });
  resetBtn.addEventListener('click', () => resetScenario(activeScenario));

  const setView = (jsonl: boolean) => {
    showJsonl = jsonl;
    viewLogBtn.setAttribute('aria-pressed', String(!jsonl));
    viewJsonlBtn.setAttribute('aria-pressed', String(jsonl));
    renderLog();
  };
  viewLogBtn.addEventListener('click', () => setView(false));
  viewJsonlBtn.addEventListener('click', () => setView(true));

  // Pre-run Scenario 1 on load so visitors immediately see live headless output!
  resetScenario(SCENARIOS[0] as ScenarioDefinition);
  runAll();

  return () => {
    session?.dispose();
  };
}
