import {
  asContactEpoch,
  type DirectContact,
  type DirectContactFrame,
  type GestureNode,
  type GestureSnapshot,
} from '@gestures/core';
import { createDirectContact } from '@gestures/core/testing';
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
import { Spring } from '@gestures/physics';
import { hold, pan, pinch, rotate, swipe, tap } from '@gestures/recognizers';
import { renderHighlightedCode } from './examples.js';

type CombinatorKey = 'simultaneous' | 'exclusive' | 'sequence' | 'race';
type NodeVisualState = 'idle' | 'waiting' | 'locked' | 'active' | 'recognized' | 'cancelled';

interface NodeMeta {
  readonly id: string;
  readonly label: string;
  readonly initial: NodeVisualState;
}

interface SimButtonSpec {
  readonly id: string;
  readonly label: string;
}

interface CombinatorSpec {
  readonly key: CombinatorKey;
  readonly title: string;
  readonly operator: string;
  readonly summary: string;
  readonly hint: string;
  readonly code: string;
  readonly nodes: readonly NodeMeta[];
  readonly actions: readonly SimButtonSpec[];
}

const RAD_TO_DEG = 180 / Math.PI;

const SPECS: Record<CombinatorKey, CombinatorSpec> = {
  simultaneous: {
    key: 'simultaneous',
    title: 'simultaneous(a, b, …)',
    operator: '+',
    summary: 'All children run concurrently on the same contacts without cancelling one another.',
    hint: 'Drag + flick, pinch/rotate, or use the buttons below',
    code: `attachSurface(el, {
  gestures: simultaneous(
    pan({ onChange: (e) => move(e.deltaX, e.deltaY) }),
    swipe({ mode: 'fling', onRecognize: (e) => flick(e) }),
    pinch({ onChange: (e) => zoom(e.deltaScale) }),
    rotate({ onChange: (e) => turn(e.deltaRotationRad) }),
  ),
});`,
    nodes: [
      { id: 'comp-pan', label: 'pan()', initial: 'idle' },
      { id: 'comp-swipe', label: "swipe({ mode: 'fling' })", initial: 'idle' },
      { id: 'comp-pinch', label: 'pinch()', initial: 'idle' },
      { id: 'comp-rotate', label: 'rotate()', initial: 'idle' },
    ],
    actions: [
      { id: 'sim-pan-flick', label: 'Simulate Pan + Fling' },
      { id: 'sim-pinch-rot', label: 'Simulate 2F Pinch + Rotate' },
    ],
  },
  exclusive: {
    key: 'exclusive',
    title: 'exclusive(first, second)',
    operator: '▸',
    summary: 'Lower-priority siblings wait until higher-priority siblings fail, and cancel if a higher-priority sibling wins.',
    hint: 'Click/tap once (deferred) or double-tap (cancels single)',
    code: `attachSurface(el, {
  gestures: exclusive(
    tap({ taps: 2, onRecognize: () => resetZoom() }),
    tap({ taps: 1, onRecognize: (e) => selectAt(e.x, e.y) }),
  ),
});`,
    nodes: [
      { id: 'comp-dbl', label: 'tap({ taps: 2 }) [priority 1]', initial: 'idle' },
      { id: 'comp-sgl', label: 'tap({ taps: 1 }) [deferred]', initial: 'idle' },
    ],
    actions: [
      { id: 'sim-single-tap', label: 'Simulate Single Tap' },
      { id: 'sim-double-tap', label: 'Simulate Double Tap' },
    ],
  },
  sequence: {
    key: 'sequence',
    title: 'sequence(first, second)',
    operator: '→',
    summary: 'Step 2 stays locked until Step 1 activates, then receives the live contact seed (bypassing slop) with zero lift.',
    hint: 'Quick drag is blocked; hold 280 ms to lift, then drag',
    code: `attachSurface(el, {
  gestures: sequence(
    hold({ delayMs: 280, onStart: () => liftCard() }),
    pan({ onChange: (e) => move(e.totalX, e.totalY) }),
  ),
});`,
    nodes: [
      { id: 'comp-hold', label: 'hold({ delayMs: 280 })', initial: 'idle' },
      { id: 'comp-seq-pan', label: 'pan() [seeded]', initial: 'locked' },
    ],
    actions: [
      { id: 'sim-early-drag', label: 'Simulate Early Drag (Blocked)' },
      { id: 'sim-hold-drag', label: 'Simulate Hold → Drag' },
    ],
  },
  race: {
    key: 'race',
    title: 'race(a, b)',
    operator: '⚡',
    summary: 'Siblings compete in parallel; the first recognizer to commit immediately cancels all competing peers.',
    hint: 'Drag horizontally or vertically — first axis locks & wins',
    code: `attachSurface(el, {
  gestures: race(
    pan({ axis: 'x', onChange: (e) => slideX(e.totalX) }),
    pan({ axis: 'y', onChange: (e) => slideY(e.totalY) }),
  ),
});`,
    nodes: [
      { id: 'comp-pan-x', label: "pan({ axis: 'x' })", initial: 'idle' },
      { id: 'comp-pan-y', label: "pan({ axis: 'y' })", initial: 'idle' },
    ],
    actions: [
      { id: 'sim-race-x', label: 'Simulate Horizontal Drag' },
      { id: 'sim-race-y', label: 'Simulate Vertical Drag' },
    ],
  },
};

function makeDirectFrame(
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

export function mountCompositionDemo(): () => void {
  const summaryEl = document.getElementById('compSummary') as HTMLElement | null;
  const statusEl = document.getElementById('compStatus') as HTMLElement | null;
  const nodesHost = document.getElementById('compNodes') as HTMLElement | null;
  const stage = document.getElementById('compStage') as HTMLDivElement | null;
  const card = document.getElementById('compCard') as HTMLDivElement | null;
  const cardTitle = document.getElementById('compCardTitle') as HTMLElement | null;
  const cardHint = document.getElementById('compCardHint') as HTMLElement | null;
  const actionsHost = document.getElementById('compActions') as HTMLElement | null;
  const codeEl = document.getElementById('compCode') as HTMLElement | null;

  if (!summaryEl || !statusEl || !nodesHost || !stage || !card || !cardTitle || !cardHint || !actionsHost || !codeEl) {
    return () => {};
  }

  const modeBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-comp-mode]'));
  const pillById = new Map<string, { readonly wrap: HTMLElement; readonly stateEl: HTMLElement }>();

  let activeKey: CombinatorKey = 'simultaneous';
  let handle: GestureHandle | null = null;
  let reducedMotion = false;
  let springRaf: number | null = null;
  let simTimers: Array<ReturnType<typeof setTimeout>> = [];
  let epochSeq = 100;
  let pose = { x: 0, y: 0, scale: 1, rotDeg: 0 };

  const clearSimTimers = () => {
    for (const tid of simTimers) clearTimeout(tid);
    simTimers = [];
  };

  const scheduleSim = (delayMs: number, fn: () => void) => {
    simTimers.push(setTimeout(fn, delayMs));
  };

  const cancelSpring = () => {
    if (springRaf !== null) {
      cancelAnimationFrame(springRaf);
      springRaf = null;
    }
  };

  const renderPose = () => {
    card.style.transform = `translate3d(${pose.x.toFixed(1)}px, ${pose.y.toFixed(1)}px, 0) scale(${pose.scale.toFixed(3)}) rotate(${pose.rotDeg.toFixed(1)}deg)`;
  };

  const springToOrigin = () => {
    cancelSpring();
    if (reducedMotion) {
      pose = { x: 0, y: 0, scale: 1, rotDeg: 0 };
      renderPose();
      return;
    }
    const sx = new Spring({ from: pose.x, to: 0, durationMs: 360, bounce: 0.14 });
    const sy = new Spring({ from: pose.y, to: 0, durationMs: 360, bounce: 0.14 });
    const ss = new Spring({ from: pose.scale, to: 1, durationMs: 360, bounce: 0.12 });
    const sr = new Spring({ from: pose.rotDeg, to: 0, durationMs: 360, bounce: 0.12 });
    const t0 = performance.now();
    const tick = (now: number) => {
      const dt = Math.max(0, now - t0);
      const ex = sx.evaluate(dt);
      const ey = sy.evaluate(dt);
      const es = ss.evaluate(dt);
      const er = sr.evaluate(dt);
      pose = { x: ex.value, y: ey.value, scale: es.value, rotDeg: er.value };
      renderPose();
      if (ex.done && ey.done && es.done && er.done) {
        pose = { x: 0, y: 0, scale: 1, rotDeg: 0 };
        renderPose();
        springRaf = null;
        return;
      }
      springRaf = requestAnimationFrame(tick);
    };
    springRaf = requestAnimationFrame(tick);
  };

  const setNodeState = (id: string, state: NodeVisualState, badgeText?: string) => {
    const entry = pillById.get(id);
    if (!entry) return;
    entry.wrap.dataset['state'] = state;
    entry.stateEl.textContent = badgeText ?? state;
  };

  const resetNodes = () => {
    const spec = SPECS[activeKey];
    for (const node of spec.nodes) {
      setNodeState(node.id, node.initial);
    }
  };

  const buildGestures = (key: CombinatorKey): GestureNode => {
    if (key === 'simultaneous') {
      return simultaneous(
        pan({
          id: 'comp-pan',
          axis: 'both',
          slopPx: 6,
          onStart: () => {
            cancelSpring();
            setNodeState('comp-pan', 'active');
          },
          onChange: (e) => {
            pose = { ...pose, x: Math.max(-90, Math.min(90, pose.x + e.deltaX)), y: Math.max(-55, Math.min(55, pose.y + e.deltaY)) };
            renderPose();
            cardTitle.textContent = `Pan (${Math.round(pose.x)}, ${Math.round(pose.y)})`;
            statusEl.textContent = `pan active · Δ(${Math.round(e.totalX)}, ${Math.round(e.totalY)})`;
          },
          onEnd: () => {
            setNodeState('comp-pan', 'recognized', 'ended');
            springToOrigin();
          },
          onCancel: () => {
            setNodeState('comp-pan', 'cancelled');
            springToOrigin();
          },
        }),
        swipe({
          id: 'comp-swipe',
          mode: 'fling',
          onRecognize: (e) => {
            setNodeState('comp-swipe', 'recognized', `swipe ${e.direction}`);
            cardTitle.textContent = `Pan + Swipe ${e.direction}`;
            statusEl.textContent = `pan + swipe(${e.direction}) both succeeded`;
          },
        }),
        pinch({
          id: 'comp-pinch',
          scaleSlop: 0.04,
          onStart: () => {
            cancelSpring();
            setNodeState('comp-pinch', 'active');
          },
          onChange: (e) => {
            pose = { ...pose, scale: Math.max(0.55, Math.min(1.85, pose.scale * e.deltaScale)) };
            renderPose();
            cardTitle.textContent = `Pinch ${pose.scale.toFixed(2)}× · ${pose.rotDeg.toFixed(0)}°`;
            statusEl.textContent = `pinch ${pose.scale.toFixed(2)}× + rotate ${pose.rotDeg.toFixed(0)}°`;
          },
          onEnd: () => {
            setNodeState('comp-pinch', 'recognized', 'ended');
            springToOrigin();
          },
        }),
        rotate({
          id: 'comp-rotate',
          minAngleDeg: 4,
          onStart: () => {
            cancelSpring();
            setNodeState('comp-rotate', 'active');
          },
          onChange: (e) => {
            pose = { ...pose, rotDeg: pose.rotDeg + e.deltaRotationRad * RAD_TO_DEG };
            renderPose();
            cardTitle.textContent = `Pinch ${pose.scale.toFixed(2)}× · ${pose.rotDeg.toFixed(0)}°`;
            statusEl.textContent = `pinch ${pose.scale.toFixed(2)}× + rotate ${pose.rotDeg.toFixed(0)}°`;
          },
          onEnd: () => {
            setNodeState('comp-rotate', 'recognized', 'ended');
            springToOrigin();
          },
        }),
      );
    }

    if (key === 'exclusive') {
      return exclusive(
        tap({
          id: 'comp-dbl',
          taps: 2,
          onRecognize: () => {
            setNodeState('comp-dbl', 'recognized', 'won');
            setNodeState('comp-sgl', 'cancelled', 'cancelled');
            cardTitle.textContent = 'Double Tap won!';
            statusEl.textContent = 'Double Tap won — Single Tap cancelled';
          },
        }),
        tap({
          id: 'comp-sgl',
          taps: 1,
          onRecognize: () => {
            setNodeState('comp-dbl', 'idle', 'failed');
            setNodeState('comp-sgl', 'recognized', 'confirmed');
            cardTitle.textContent = 'Single Tap confirmed';
            statusEl.textContent = 'Double Tap timed out → Single Tap fired';
          },
        }),
      );
    }

    if (key === 'sequence') {
      return sequence(
        hold({
          id: 'comp-hold',
          highlightDelayMs: 80,
          delayMs: 280,
          onHighlight: () => {
            card.dataset['hold'] = 'pressing';
            setNodeState('comp-hold', 'waiting', 'holding…');
            statusEl.textContent = 'Holding… pan stays locked until 280 ms';
          },
          onStart: () => {
            cancelSpring();
            card.dataset['hold'] = 'lifted';
            pose = { ...pose, scale: 1.07 };
            renderPose();
            setNodeState('comp-hold', 'active', 'held');
            setNodeState('comp-seq-pan', 'waiting', 'unlocked!');
            cardTitle.textContent = 'Lifted — drag now!';
            statusEl.textContent = 'Hold began → pan unlocked & seeded';
          },
          onEnd: () => {
            delete card.dataset['hold'];
            setNodeState('comp-hold', 'recognized', 'ended');
            setNodeState('comp-seq-pan', 'locked', 'locked');
            cardTitle.textContent = 'Hold 280ms → Drag';
            springToOrigin();
          },
          onCancel: () => {
            delete card.dataset['hold'];
            setNodeState('comp-hold', 'cancelled', 'failed');
            setNodeState('comp-seq-pan', 'locked', 'locked');
            cardTitle.textContent = 'Blocked (hold first)';
            statusEl.textContent = 'Moved before 280 ms — pan stayed locked';
            springToOrigin();
          },
        }),
        pan({
          id: 'comp-seq-pan',
          axis: 'both',
          onStart: () => {
            setNodeState('comp-seq-pan', 'active', 'dragging');
          },
          onChange: (e) => {
            pose = { ...pose, x: Math.max(-90, Math.min(90, e.totalX)), y: Math.max(-55, Math.min(55, e.totalY)) };
            renderPose();
            cardTitle.textContent = `Seeded Pan (${Math.round(pose.x)}, ${Math.round(pose.y)})`;
            statusEl.textContent = `Hold → Pan streaming (${Math.round(e.totalX)}, ${Math.round(e.totalY)})`;
          },
          onEnd: () => {
            delete card.dataset['hold'];
            setNodeState('comp-seq-pan', 'recognized', 'ended');
            cardTitle.textContent = 'Hold → Pan completed';
            statusEl.textContent = 'Sequence completed cleanly';
            springToOrigin();
          },
          onCancel: () => {
            delete card.dataset['hold'];
            setNodeState('comp-seq-pan', 'cancelled');
            springToOrigin();
          },
        }),
      );
    }

    return race(
      pan({
        id: 'comp-pan-x',
        axis: 'x',
        slopPx: 8,
        onStart: () => {
          cancelSpring();
          setNodeState('comp-pan-x', 'active', 'won (X)');
          setNodeState('comp-pan-y', 'cancelled', 'cancelled');
        },
        onChange: (e) => {
          pose = { ...pose, x: Math.max(-95, Math.min(95, e.totalX)), y: 0 };
          renderPose();
          cardTitle.textContent = `X-Axis won (${Math.round(pose.x)} px)`;
          statusEl.textContent = 'pan(x) committed first → pan(y) cancelled';
        },
        onEnd: () => {
          setNodeState('comp-pan-x', 'recognized', 'won (X)');
          springToOrigin();
        },
      }),
      pan({
        id: 'comp-pan-y',
        axis: 'y',
        slopPx: 8,
        onStart: () => {
          cancelSpring();
          setNodeState('comp-pan-y', 'active', 'won (Y)');
          setNodeState('comp-pan-x', 'cancelled', 'cancelled');
        },
        onChange: (e) => {
          pose = { ...pose, x: 0, y: Math.max(-55, Math.min(55, e.totalY)) };
          renderPose();
          cardTitle.textContent = `Y-Axis won (${Math.round(pose.y)} px)`;
          statusEl.textContent = 'pan(y) committed first → pan(x) cancelled';
        },
        onEnd: () => {
          setNodeState('comp-pan-y', 'recognized', 'won (Y)');
          springToOrigin();
        },
      }),
    );
  };

  const runSimulation = (actionId: string) => {
    if (!handle) return;
    clearSimTimers();
    resetNodes();
    delete card.dataset['hold'];
    const session = handle.session;
    const ep1 = asContactEpoch(++epochSeq);
    const ep2 = asContactEpoch(++epochSeq);
    const base = performance.now();

    const makeC = (ep: ReturnType<typeof asContactEpoch>, pid: number, x: number, y: number, t: number) =>
      createDirectContact({ epoch: ep, pointerId: pid, isPrimary: pid === 1, x, y, timeStamp: t });

    if (actionId === 'sim-pan-flick') {
      const steps = [0, 14, 28, 42, 56, 70];
      steps.forEach((dt, idx) => {
        scheduleSim(dt, () => {
          const c = makeC(ep1, 1, 80 + idx * 28, 100, base + dt);
          session.dispatch(makeDirectFrame(idx === 0 ? 'down' : 'move', base + dt, [c]));
        });
      });
      scheduleSim(78, () => {
        const c = makeC(ep1, 1, 220, 100, base + 78);
        session.dispatch(makeDirectFrame('up', base + 78, [], [c]));
      });
    } else if (actionId === 'sim-pinch-rot') {
      const steps = [0, 24, 48, 72, 96, 120];
      steps.forEach((dt, idx) => {
        scheduleSim(dt, () => {
          const u = idx / (steps.length - 1);
          const r = 34 * (1 + u * 0.6);
          const ang = u * 0.55;
          const cx = 140 + u * 30;
          const cy = 100;
          const dx = Math.cos(ang) * r;
          const dy = Math.sin(ang) * r;
          const c1 = makeC(ep1, 1, cx - dx, cy - dy, base + dt);
          const c2 = makeC(ep2, 2, cx + dx, cy + dy, base + dt);
          session.dispatch(makeDirectFrame(idx === 0 ? 'down' : 'move', base + dt, [c1, c2]));
        });
      });
      scheduleSim(160, () => {
        const c1 = makeC(ep1, 1, 120, 75, base + 160);
        const c2 = makeC(ep2, 2, 220, 125, base + 160);
        session.dispatch(makeDirectFrame('up', base + 160, [], [c1, c2]));
      });
    } else if (actionId === 'sim-single-tap') {
      const c1 = makeC(ep1, 1, 140, 100, base);
      session.dispatch(makeDirectFrame('down', base, [c1]));
      scheduleSim(35, () => {
        const cUp = makeC(ep1, 1, 140, 100, base + 35);
        session.dispatch(makeDirectFrame('up', base + 35, [], [cUp]));
        setNodeState('comp-dbl', 'waiting', 'waiting ITI');
        setNodeState('comp-sgl', 'waiting', 'deferred');
        statusEl.textContent = 'Single Tap deferred while Double Tap waits…';
      });
    } else if (actionId === 'sim-double-tap') {
      const t1 = base;
      session.dispatch(makeDirectFrame('down', t1, [makeC(ep1, 1, 140, 100, t1)]));
      scheduleSim(30, () => {
        session.dispatch(makeDirectFrame('up', base + 30, [], [makeC(ep1, 1, 140, 100, base + 30)]));
        setNodeState('comp-dbl', 'waiting', 'tap 1/2');
        setNodeState('comp-sgl', 'waiting', 'deferred');
      });
      scheduleSim(130, () => {
        session.dispatch(makeDirectFrame('down', base + 130, [makeC(ep2, 1, 141, 100, base + 130)]));
      });
      scheduleSim(165, () => {
        session.dispatch(makeDirectFrame('up', base + 165, [], [makeC(ep2, 1, 141, 100, base + 165)]));
      });
    } else if (actionId === 'sim-early-drag') {
      session.dispatch(makeDirectFrame('down', base, [makeC(ep1, 1, 100, 100, base)]));
      scheduleSim(30, () => {
        session.dispatch(makeDirectFrame('move', base + 30, [makeC(ep1, 1, 165, 100, base + 30)]));
      });
      scheduleSim(65, () => {
        session.dispatch(makeDirectFrame('up', base + 65, [], [makeC(ep1, 1, 180, 100, base + 65)]));
        setNodeState('comp-hold', 'cancelled', 'failed');
        setNodeState('comp-seq-pan', 'locked', 'locked');
        cardTitle.textContent = 'Blocked (hold first)';
        statusEl.textContent = 'Dragged before 280 ms — pan stayed locked';
      });
    } else if (actionId === 'sim-hold-drag') {
      session.dispatch(makeDirectFrame('down', base, [makeC(ep1, 1, 90, 100, base)]));
      const dragOffsets = [320, 345, 370, 395, 420];
      dragOffsets.forEach((dt, idx) => {
        scheduleSim(dt, () => {
          const c = makeC(ep1, 1, 90 + (idx + 1) * 18, 100 - (idx + 1) * 5, base + dt);
          session.dispatch(makeDirectFrame('move', base + dt, [c]));
        });
      });
      scheduleSim(470, () => {
        const c = makeC(ep1, 1, 180, 75, base + 470);
        session.dispatch(makeDirectFrame('up', base + 470, [], [c]));
      });
    } else if (actionId === 'sim-race-x' || actionId === 'sim-race-y') {
      const horiz = actionId === 'sim-race-x';
      const steps = [0, 20, 40, 60, 80, 100];
      steps.forEach((dt, idx) => {
        scheduleSim(dt, () => {
          const x = horiz ? 100 + idx * 18 : 140;
          const y = horiz ? 100 : 75 + idx * 12;
          const c = makeC(ep1, 1, x, y, base + dt);
          session.dispatch(makeDirectFrame(idx === 0 ? 'down' : 'move', base + dt, [c]));
        });
      });
      scheduleSim(140, () => {
        const x = horiz ? 190 : 140;
        const y = horiz ? 100 : 135;
        session.dispatch(makeDirectFrame('up', base + 140, [], [makeC(ep1, 1, x, y, base + 140)]));
      });
    }
  };

  const mountCombinator = (key: CombinatorKey) => {
    clearSimTimers();
    cancelSpring();
    delete card.dataset['hold'];
    activeKey = key;
    pose = { x: 0, y: 0, scale: 1, rotDeg: 0 };
    renderPose();

    const spec = SPECS[key];
    for (const btn of modeBtns) {
      btn.setAttribute('aria-pressed', String(btn.dataset['compMode'] === key));
    }

    summaryEl.textContent = spec.summary;
    statusEl.textContent = spec.hint;
    cardTitle.textContent = spec.title;
    cardHint.textContent = spec.hint;
    renderHighlightedCode(codeEl, spec.code);

    // Render live recognizer state pills (operator stays glued to the node it precedes on wrap)
    nodesHost.replaceChildren();
    pillById.clear();
    spec.nodes.forEach((node, idx) => {
      const item = document.createElement('span');
      item.className = 'comp-node-item';
      if (idx > 0) {
        const op = document.createElement('span');
        op.className = 'comp-op';
        op.setAttribute('aria-hidden', 'true');
        op.textContent = spec.operator;
        item.append(op);
      }
      const wrap = document.createElement('span');
      wrap.className = 'comp-node';
      wrap.dataset['state'] = node.initial;
      const nameEl = document.createElement('code');
      nameEl.textContent = node.label;
      const stateEl = document.createElement('span');
      stateEl.className = 'comp-node-state';
      stateEl.textContent = node.initial;
      wrap.append(nameEl, stateEl);
      item.append(wrap);
      nodesHost.append(item);
      pillById.set(node.id, { wrap, stateEl });
    });

    // Render simulation action buttons
    actionsHost.replaceChildren();
    for (const act of spec.actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'a11y-btn';
      btn.dataset['compAction'] = act.id;
      btn.textContent = act.label;
      btn.addEventListener('click', () => runSimulation(act.id));
      actionsHost.append(btn);
    }

    handle?.dispose();
    handle = attachSurface(stage, {
      plugins: [rafSchedulePlugin()],
      gestures: buildGestures(key),
      onFrame: (frame) => {
        if (frame.kind === 'direct' && frame.phase === 'down' && frame.active.length === frame.changed.length) {
          if (key !== 'exclusive' || pillById.get('comp-dbl')?.wrap.dataset['state'] !== 'waiting') {
            resetNodes();
          }
        }
        if (key === 'exclusive' && frame.kind === 'direct' && frame.phase === 'up' && frame.active.length === 0) {
          setNodeState('comp-dbl', 'waiting', 'waiting ITI');
          setNodeState('comp-sgl', 'waiting', 'deferred');
          statusEl.textContent = 'Single Tap deferred while Double Tap waits…';
        }
      },
      onEmit: (snap: GestureSnapshot) => {
        if (snap.state === 'cancelled') {
          setNodeState(String(snap.recognizerId), 'cancelled');
        }
      },
    });
  };

  for (const btn of modeBtns) {
    btn.addEventListener('click', () => {
      const next = btn.dataset['compMode'] as CombinatorKey | undefined;
      if (next && next in SPECS) mountCombinator(next);
    });
  }

  const unsubMotion = observeReducedMotion(window, (rm) => {
    reducedMotion = rm;
  });

  mountCombinator('simultaneous');

  return () => {
    clearSimTimers();
    cancelSpring();
    handle?.dispose();
    unsubMotion();
  };
}
