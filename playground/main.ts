import type {
  DeviceKind,
  DirectContact,
  GestureNode,
  InputFrame,
  Recognizer,
  RecognizerState,
  Sensor,
} from '@gestures/core';
import { auditSurface, DomTraceRecorder, serializeTrace } from '@gestures/devtools';
import {
  a11ySensor,
  attach,
  exclusive,
  forceTouchSensor,
  hoverSensor,
  pointerSensor,
  race,
  rafSchedulePlugin,
  sequence,
  simultaneous,
  standardPlugins,
  trackpadSensor,
  webkitGestureSensor,
  type GestureHandle,
  type SemanticActionInput,
} from '@gestures/dom';
import { observeReducedMotion } from '@gestures/dom/helpers';
import { elementProjector } from '@gestures/dom/projectors';
import {
  edge,
  hold,
  pan,
  pinch,
  quickScale,
  rotate,
  swipe,
  tap,
  transform,
  withPalmGuard,
  type EdgePayload,
  type HoldPayload,
  type PanPayload,
  type PinchPayload,
  type QuickScalePayload,
  type RotatePayload,
  type SwipePayload,
  type TapPayload,
  type TransformPayload,
} from '@gestures/recognizers';
import { renderConfigPanel } from './config-panel.js';
import { createPoliteAnnouncer, renderPointerOverlay, TransformStageController } from './overlay.js';
import { BASE_CONFIG, configForPreset, PRESETS, readEnvRows, type PlaygroundConfig } from './presets.js';

interface LogItem {
  readonly seq: number;
  readonly relMs: number;
  readonly category: 'lifecycle' | 'move' | 'frame' | 'anomaly';
  readonly name: string;
  readonly summary: string;
}

const byId = <T extends HTMLElement | SVGSVGElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing playground element #${id}`);
  return el as T;
};

const round = (n: number, d = 1): number => Math.round(n * 10 ** d) / 10 ** d;

function boot(): void {
  const pageAc = new AbortController();
  const presetSelect = byId<HTMLSelectElement>('presetSelect');
  const presetChips = byId<HTMLElement>('presetChips');
  const resetAllBtn = byId<HTMLButtonElement>('resetAllBtn');
  const persistToggle = byId<HTMLInputElement>('persistToggle');
  const centerBtn = byId<HTMLButtonElement>('centerBtn');
  const stage = byId<HTMLDivElement>('stage');
  const pointerOverlay = byId<SVGSVGElement>('pointerOverlay');
  const transformCard = byId<HTMLDivElement>('transformCard');
  const cardGestureLabel = byId<HTMLElement>('cardGestureLabel');
  const cardTransformMeta = byId<HTMLElement>('cardTransformMeta');
  const childButton = byId<HTMLButtonElement>('childButton');
  const childClickCount = byId<HTMLElement>('childClickCount');
  const appliedTouchAction = byId<HTMLElement>('appliedTouchAction');
  const presetDescription = byId<HTMLElement>('presetDescription');
  const activeEngineMeta = byId<HTMLElement>('activeEngineMeta');
  const activePresetTag = byId<HTMLElement>('activePresetTag');

  const detectedHud = byId<HTMLElement>('detectedHud');
  const hudGestureName = byId<HTMLElement>('hudGestureName');
  const hudStatePill = byId<HTMLElement>('hudStatePill');
  const stageAnnouncer = document.getElementById('stageAnnouncer');
  const stageAnnouncerB = document.getElementById('stageAnnouncerB');

  const telGesture = byId<HTMLElement>('telGesture');
  const telModality = byId<HTMLElement>('telModality');
  const telPointers = byId<HTMLElement>('telPointers');
  const telDelta = byId<HTMLElement>('telDelta');
  const telVelocity = byId<HTMLElement>('telVelocity');
  const telScaleRot = byId<HTMLElement>('telScaleRot');

  const payloadMeta = byId<HTMLElement>('payloadMeta');
  const payloadCode = byId<HTMLElement>('payloadCode');
  const copyPayloadBtn = byId<HTMLButtonElement>('copyPayloadBtn');

  const logCount = byId<HTMLElement>('logCount');
  const anomalyBadge = byId<HTMLElement>('anomalyBadge');
  const filterLifecycle = byId<HTMLInputElement>('filterLifecycle');
  const filterMove = byId<HTMLInputElement>('filterMove');
  const filterFrame = byId<HTMLInputElement>('filterFrame');
  const filterAnomaly = byId<HTMLInputElement>('filterAnomaly');
  const copyTraceBtn = byId<HTMLButtonElement>('copyTraceBtn');
  const clearLogBtn = byId<HTMLButtonElement>('clearLogBtn');
  const eventLogCode = byId<HTMLElement>('eventLogCode');

  const configPanelBody = byId<HTMLElement>('configPanelBody');
  const envTableBody = byId<HTMLElement>('envTableBody');
  const auditWarnings = byId<HTMLElement>('auditWarnings');

  const stageCtrl = new TransformStageController(transformCard, cardTransformMeta);
  const unsubMotion = observeReducedMotion(window, (reduced) => stageCtrl.setReducedMotion(reduced));

  let activeContacts: readonly DirectContact[] = [];
  const projector = elementProjector(stage);
  let stageWidth = stage.clientWidth;
  let stageHeight = stage.clientHeight;
  let cardOriginX = transformCard.offsetLeft + transformCard.offsetWidth * 0.5;
  let cardOriginY = transformCard.offsetTop + transformCard.offsetHeight * 0.5;
  window.addEventListener(
    'resize',
    () => {
      if (activeContacts.length === 0) {
        stageWidth = stage.clientWidth;
        stageHeight = stage.clientHeight;
        cardOriginX = transformCard.offsetLeft + transformCard.offsetWidth * 0.5;
        cardOriginY = transformCard.offsetTop + transformCard.offsetHeight * 0.5;
      }
    },
    { passive: true, signal: pageAc.signal },
  );
  const getSize = () => ({ width: stageWidth, height: stageHeight });
  const recorder = new DomTraceRecorder();
  recorder.start(stage);

  let config: PlaygroundConfig = configForPreset('all');
  let handle: GestureHandle | null = null;
  let persist = false;
  let childClicks = 0;
  let flashTimer: ReturnType<typeof setTimeout> | null = null;
  let logRenderRaf: number | null = null;
  let payloadRenderRaf: number | null = null;
  const copyTimers = new Set<ReturnType<typeof setTimeout>>();

  const startEpochMs = performance.now();
  let logSeq = 0;
  const logs: LogItem[] = [];
  const recordedFrames: InputFrame[] = [];
  let lastPayloadJson = '';
  let lastPayloadMeta = 'No events yet';
  const seenAnomalies = new Set<string>();

  // Baseline transform for non-cumulative gestures
  let originTx = 0;
  let originTy = 0;
  let originScale = 1;
  let originRot = 0;

  // Progressive ariaNotify with dual-slot polite live regions so repeated announcements always fire
  const announcePolite = createPoliteAnnouncer([stageAnnouncer, stageAnnouncerB]);

  const flushPayload = () => {
    payloadRenderRaf = null;
    payloadCode.textContent = lastPayloadJson;
    payloadMeta.textContent = lastPayloadMeta;
  };

  const schedulePayloadRender = () => {
    if (payloadRenderRaf !== null) return;
    payloadRenderRaf = requestAnimationFrame(flushPayload);
  };

  const renderLogs = () => {
    logRenderRaf = null;
    logCount.textContent = String(logs.length);
    const lines = logs
      .filter((item) => {
        if (item.category === 'lifecycle') return filterLifecycle.checked;
        if (item.category === 'move') return filterMove.checked;
        if (item.category === 'frame') return filterFrame.checked;
        return filterAnomaly.checked;
      })
      .slice(-150)
      .reverse()
      .map(
        (e) =>
          `#${String(e.seq).padStart(3, '0')} +${e.relMs.toFixed(0).padStart(5, ' ')}ms  ${e.name.padEnd(18, ' ')} ${e.summary}`,
      );
    eventLogCode.textContent =
      lines.length > 0
        ? lines.join('\n')
        : 'Waiting for gestures… Touch, drag, swipe, pinch, rotate, hold, or use trackpad/keyboard above.';
  };

  const scheduleRenderLogs = () => {
    if (logRenderRaf !== null) return;
    logRenderRaf = requestAnimationFrame(renderLogs);
  };

  const pushLog = (category: LogItem['category'], name: string, summary: string) => {
    logSeq++;
    logs.push({ seq: logSeq, relMs: performance.now() - startEpochMs, category, name, summary });
    if (logs.length > 400) logs.shift();
    scheduleRenderLogs();
  };

  const flashStage = () => {
    stage.dataset['flash'] = 'true';
    if (flashTimer !== null) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      delete stage.dataset['flash'];
      flashTimer = null;
    }, 220);
  };

  const showDetected = (
    name: string,
    state: RecognizerState | 'highlight' | 'click',
    modality: string,
    payload: unknown,
    telemetry?: {
      readonly delta?: string;
      readonly velocity?: string;
      readonly scaleRot?: string;
      readonly pointers?: string;
    },
  ) => {
    detectedHud.dataset['state'] = state;
    hudGestureName.textContent = name;
    hudStatePill.textContent = state;
    cardGestureLabel.textContent = name;
    if (state !== 'changed') announcePolite(`${name} (${state})`);

    telGesture.textContent = name;
    telModality.textContent = `${modality} · ${state}`;
    if (telemetry?.pointers) telPointers.textContent = telemetry.pointers;
    if (telemetry?.delta) telDelta.textContent = telemetry.delta;
    if (telemetry?.velocity) telVelocity.textContent = telemetry.velocity;
    if (telemetry?.scaleRot) telScaleRot.textContent = telemetry.scaleRot;

    lastPayloadJson = JSON.stringify(
      { gesture: name, state, modality, payload },
      (k, v: unknown) => (k === 'nativeEvent' ? undefined : typeof v === 'number' ? round(v, 3) : v),
      2,
    );
    lastPayloadMeta = `${name} (${state}) @ +${Math.round(performance.now() - startEpochMs)}ms`;
    schedulePayloadRender();
  };

  const settleIfNotPersisting = (vx = 0, vy = 0) => {
    if (!persist && activeContacts.length === 0) {
      stageCtrl.springTo({ tx: 0, ty: 0, scale: 1, rotDeg: 0 }, vx * 0.25, vy * 0.25);
    }
  };

  const syncAnomalies = () => {
    const anomalies = recorder.analyze();
    anomalyBadge.textContent = `${anomalies.length} ${anomalies.length === 1 ? 'anomaly' : 'anomalies'}`;
    anomalyBadge.dataset['warn'] = anomalies.length > 0 ? 'true' : 'false';
    for (const a of anomalies) {
      const key = `${a.timeStamp}:${a.code}:${a.message}`;
      if (!seenAnomalies.has(key)) {
        seenAnomalies.add(key);
        if (seenAnomalies.size > 1000) {
          const oldest = seenAnomalies.values().next().value;
          if (oldest !== undefined) seenAnomalies.delete(oldest);
        }
        pushLog('anomaly', a.code, a.message);
      }
    }
  };

  const renderEnvAndAudit = () => {
    envTableBody.replaceChildren();
    for (const [k, v] of readEnvRows()) {
      const tr = document.createElement('tr');
      const th = document.createElement('th');
      th.scope = 'row';
      th.textContent = k;
      const td = document.createElement('td');
      td.textContent = v;
      tr.append(th, td);
      envTableBody.appendChild(tr);
    }
    const warns = auditSurface(stage);
    auditWarnings.replaceChildren();
    if (warns.length === 0) {
      const ok = document.createElement('div');
      ok.className = 'audit-ok';
      ok.textContent = 'auditSurface(): 0 WCAG / touch-action warnings.';
      auditWarnings.appendChild(ok);
    } else {
      for (const w of warns) {
        const div = document.createElement('div');
        div.className = 'audit-item';
        div.textContent = `${w.code}: ${w.message}`;
        auditWarnings.appendChild(div);
      }
    }
  };

  const buildGestures = (cfg: PlaygroundConfig): GestureNode[] => {
    const nodes: GestureNode[] = [];

    // 1. Tap family
    const makeTapCb = (label: string, toggleZoom = false) => (p: TapPayload) => {
      flashStage();
      if (toggleZoom) {
        const nextScale = stageCtrl.current.scale > 1.25 ? 1 : 1.6;
        stageCtrl.springTo({ ...stageCtrl.current, scale: nextScale });
      }
      showDetected(label, 'ended', p.deviceKind, p, {
        delta: `(${Math.round(p.x)}, ${Math.round(p.y)}) px`,
        pointers: `${p.pointers} ptr · ${p.taps} tap${p.taps > 1 ? 's' : ''}`,
      });
      pushLog('lifecycle', label, `pos=(${Math.round(p.x)},${Math.round(p.y)}) via=${p.deviceKind}`);
    };

    const dbl = cfg.enableDoubleTap
      ? tap({ id: 'double-tap', taps: 2, onRecognize: makeTapCb('Double Tap', true) })
      : null;
    const sgl = cfg.enableSingleTap
      ? tap({
          id: 'single-tap',
          taps: 1,
          onRecognize: makeTapCb(dbl && cfg.exclusiveDoubleTap ? 'Single Tap (Confirmed)' : 'Single Tap'),
        })
      : null;

    if (dbl && sgl) {
      nodes.push(cfg.exclusiveDoubleTap ? exclusive(dbl, sgl) : simultaneous(dbl, sgl));
    } else {
      if (dbl) nodes.push(dbl);
      if (sgl) nodes.push(sgl);
    }

    if (cfg.enableTwoFingerTap) {
      nodes.push(tap({ id: 'two-finger-tap', taps: 1, pointers: 2, onRecognize: makeTapCb('2-Finger Tap') }));
    }

    // 2. Pan helper
    const createPanRecognizer = (id: string) =>
      pan({
        id,
        axis: cfg.panAxis,
        pointers: cfg.panPointers,
        preservePinchZoom: cfg.preservePinchZoom,
        ...(cfg.panAxis === 'lock' ? { breakoutDistancePx: cfg.panBreakoutPx } : {}),
        onStart: (p: PanPayload) => {
          originTx = stageCtrl.current.tx;
          originTy = stageCtrl.current.ty;
          pushLog('lifecycle', 'Pan:start', `axis=${p.lockedAxis ?? cfg.panAxis} modality=${p.modality}`);
        },
        onChange: (p: PanPayload) => {
          if (p.modality === 'wheel' || p.modality === 'semantic' || p.modality === 'delta') {
            stageCtrl.apply({ tx: stageCtrl.current.tx + p.deltaX, ty: stageCtrl.current.ty + p.deltaY });
          } else {
            stageCtrl.apply({ tx: originTx + p.totalX, ty: originTy + p.totalY });
          }
          showDetected(`Pan (${p.lockedAxis ?? cfg.panAxis})`, 'changed', p.modality, p, {
            delta: `dx=${round(p.totalX)} dy=${round(p.totalY)} px`,
            velocity: `${Math.round(p.speed)} px/s`,
            pointers: `${p.pointers} active`,
          });
          pushLog('move', 'Pan:change', `dx=${round(p.deltaX)} dy=${round(p.deltaY)} v=${Math.round(p.speed)}`);
        },
        onEnd: (p: PanPayload) => {
          showDetected(`Pan (${p.lockedAxis ?? cfg.panAxis})`, 'ended', p.modality, p, {
            delta: `dx=${round(p.totalX)} dy=${round(p.totalY)} px`,
            velocity: `${Math.round(p.speed)} px/s`,
          });
          pushLog('lifecycle', 'Pan:end', `total=(${round(p.totalX)},${round(p.totalY)}) v=${Math.round(p.speed)}`);
          settleIfNotPersisting(p.vx, p.vy);
        },
        onCancel: ({ reason }) => {
          if (reason === 'disposed') return;
          if (reason !== 'arbitration-denied' && reason !== 'escalated') {
            showDetected('Pan', 'cancelled', 'direct', { reason });
          }
          pushLog('lifecycle', 'Pan:cancel', `reason=${reason}`);
          settleIfNotPersisting();
        },
      });

    const panRec = cfg.enablePan && !cfg.sequenceHoldToPan ? createPanRecognizer('pan') : null;
    const seqPanActive = cfg.enableHold && cfg.sequenceHoldToPan;
    const hasAnyPan = Boolean(panRec || seqPanActive || cfg.enableTransform);

    // 3. Swipe recognizer — when composed alongside pan/transform, uses fling mode so fast release always flicks
    const swipeRec = cfg.enableSwipe
      ? swipe({
          id: 'swipe',
          pointers: hasAnyPan && !cfg.enableTransform ? cfg.panPointers : 1,
          directions:
            cfg.panAxis === 'x'
              ? (['left', 'right'] as const)
              : cfg.panAxis === 'y'
                ? (['up', 'down'] as const)
                : (['left', 'right', 'up', 'down'] as const),
          ...(hasAnyPan
            ? {
                mode: 'fling' as const,
                maxAngleDeg: cfg.panAxis === 'x' || cfg.panAxis === 'y' ? 35 : 45,
              }
            : {}),
          onRecognize: (p: SwipePayload) => {
            flashStage();
            showDetected(`Swipe (${p.direction})`, 'ended', 'direct', p, {
              delta: `dx=${round(p.deltaX)} dy=${round(p.deltaY)} px`,
              velocity: `${Math.round(p.speed)} px/s`,
            });
            pushLog('lifecycle', `Swipe:${p.direction}`, `dist=(${round(p.deltaX)},${round(p.deltaY)}) v=${Math.round(p.speed)}`);
            settleIfNotPersisting(p.vx * 0.6, p.vy * 0.6);
          },
        })
      : null;

    let swipePlaced = false;

    // 4. Hold & optional sequence(hold, simultaneous(pan, swipe))
    if (cfg.enableHold) {
      let holdDevice = 'touch';
      const holdRec = hold({
        id: 'hold',
        highlightDelayMs: cfg.holdHighlightMs,
        delayMs: cfg.holdDelayMs,
        onHighlight: (p: HoldPayload) => {
          holdDevice = p.deviceKind;
          showDetected('Hold (Highlight)', 'highlight', p.deviceKind, p, {
            delta: `(${Math.round(p.x)}, ${Math.round(p.y)}) px`,
          });
          pushLog('lifecycle', 'Hold:highlight', `${Math.round(p.durationMs)}ms`);
        },
        onStart: (p: HoldPayload) => {
          holdDevice = p.deviceKind;
          flashStage();
          showDetected('Hold (Held)', 'began', p.deviceKind, p, {
            delta: `(${Math.round(p.x)}, ${Math.round(p.y)}) px`,
          });
          pushLog('lifecycle', 'Hold:start', `held ${Math.round(p.durationMs)}ms`);
        },
        onEnd: (p: HoldPayload) => {
          showDetected('Hold', 'ended', p.deviceKind, p);
          pushLog('lifecycle', 'Hold:end', `duration=${Math.round(p.durationMs)}ms`);
        },
        onCancel: ({ reason }) => {
          if (reason === 'disposed') return;
          pushLog('lifecycle', 'Hold:cancel', `reason=${reason}`);
          if (reason !== 'arbitration-denied' && reason !== 'escalated') {
            showDetected('Hold', 'cancelled', holdDevice, { reason });
          }
        },
      });

      if (cfg.sequenceHoldToPan) {
        const seqPan = createPanRecognizer('seq-pan');
        if (swipeRec) {
          nodes.push(sequence(holdRec, simultaneous(seqPan, swipeRec)));
          swipePlaced = true;
        } else {
          nodes.push(sequence(holdRec, seqPan));
        }
      } else {
        nodes.push(holdRec);
      }
    }

    // 5. Pinch, Rotate, Pan & Swipe composition (pan ordered before swipe so swipe wins release HUD on flick)
    const pinchRec = cfg.enablePinch
      ? pinch({
          id: 'pinch',
          onStart: (p: PinchPayload) => {
            originScale = stageCtrl.current.scale;
            pushLog('lifecycle', 'Pinch:start', `modality=${p.modality} span=${round(p.span)}px`);
          },
          onChange: (p: PinchPayload) => {
            const nextScale = p.modality === 'direct' ? originScale * p.scale : stageCtrl.current.scale * p.deltaScale;
            stageCtrl.apply({ scale: nextScale });
            showDetected('Pinch', 'changed', p.modality, p, {
              scaleRot: `${stageCtrl.current.scale.toFixed(2)}× · ${stageCtrl.current.rotDeg.toFixed(1)}°`,
            });
            pushLog('move', 'Pinch:change', `scale=${p.scale.toFixed(2)}× Δ=${p.deltaScale.toFixed(3)}`);
          },
          onEnd: (p: PinchPayload) => {
            showDetected('Pinch', 'ended', p.modality, p);
            pushLog('lifecycle', 'Pinch:end', `scale=${p.scale.toFixed(2)}×`);
            settleIfNotPersisting();
          },
          onCancel: ({ reason }) => {
            if (reason === 'disposed') return;
            pushLog('lifecycle', 'Pinch:cancel', `reason=${reason}`);
            settleIfNotPersisting();
            if (reason !== 'arbitration-denied' && reason !== 'escalated') {
              showDetected('Pinch', 'cancelled', 'direct', { reason });
            }
          },
        })
      : null;

    const rotateRec = cfg.enableRotate
      ? rotate({
          id: 'rotate',
          onStart: (p: RotatePayload) => {
            originRot = stageCtrl.current.rotDeg;
            pushLog('lifecycle', 'Rotate:start', `deg=${p.rotationDeg.toFixed(1)}°`);
          },
          onChange: (p: RotatePayload) => {
            const nextDeg = p.modality === 'direct' ? originRot + p.rotationDeg : stageCtrl.current.rotDeg + (p.deltaRotationRad * 180) / Math.PI;
            stageCtrl.apply({ rotDeg: nextDeg });
            showDetected('Rotate', 'changed', p.modality, p, {
              scaleRot: `${stageCtrl.current.scale.toFixed(2)}× · ${stageCtrl.current.rotDeg.toFixed(1)}°`,
            });
            pushLog('move', 'Rotate:change', `rot=${p.rotationDeg.toFixed(1)}°`);
          },
          onEnd: (p: RotatePayload) => {
            showDetected('Rotate', 'ended', p.modality, p);
            pushLog('lifecycle', 'Rotate:end', `rot=${p.rotationDeg.toFixed(1)}°`);
            settleIfNotPersisting();
          },
          onCancel: ({ reason }) => {
            if (reason === 'disposed') return;
            pushLog('lifecycle', 'Rotate:cancel', `reason=${reason}`);
            settleIfNotPersisting();
            if (reason !== 'arbitration-denied' && reason !== 'escalated') {
              showDetected('Rotate', 'cancelled', 'direct', { reason });
            }
          },
        })
      : null;

    // 5. Specialized 1F drags (QuickScale, Edge) precede generic Pan/Transform so they win race ties
    if (cfg.enableQuickScale) {
      nodes.push(
        quickScale({
          id: 'quick-scale',
          onStart: (p: QuickScalePayload) => {
            originScale = stageCtrl.current.scale;
            pushLog('lifecycle', 'QuickScale:start', `focal=(${Math.round(p.focalX)},${Math.round(p.focalY)})`);
          },
          onChange: (p: QuickScalePayload) => {
            stageCtrl.apply({ scale: originScale * p.scale });
            showDetected('QuickScale', 'changed', 'direct', p, {
              scaleRot: `${stageCtrl.current.scale.toFixed(2)}× · ${stageCtrl.current.rotDeg.toFixed(1)}°`,
            });
            pushLog('move', 'QuickScale:change', `scale=${p.scale.toFixed(2)}× dy=${round(p.deltaY)}`);
          },
          onEnd: (p: QuickScalePayload) => {
            showDetected('QuickScale', 'ended', 'direct', p);
            pushLog('lifecycle', 'QuickScale:end', `scale=${p.scale.toFixed(2)}×`);
            settleIfNotPersisting();
          },
          onCancel: ({ reason }) => {
            if (reason === 'disposed') return;
            pushLog('lifecycle', 'QuickScale:cancel', `reason=${reason}`);
            settleIfNotPersisting();
            if (reason !== 'arbitration-denied' && reason !== 'escalated') {
              showDetected('QuickScale', 'cancelled', 'direct', { reason });
            }
          },
        }),
      );
    }

    if (cfg.enableEdge) {
      let edgeOriginTx = 0;
      let edgeOriginTy = 0;
      nodes.push(
        edge({
          id: 'edge',
          edge: cfg.edgeSide,
          edgeWidthPx: 36,
          onStart: (p: EdgePayload) => {
            edgeOriginTx = stageCtrl.current.tx;
            edgeOriginTy = stageCtrl.current.ty;
            pushLog('lifecycle', `Edge:${p.edge}:start`, `x=${round(p.x)} y=${round(p.y)}`);
          },
          onChange: (p: EdgePayload) => {
            stageCtrl.apply({ tx: edgeOriginTx + p.totalX, ty: edgeOriginTy + p.totalY });
            showDetected(`Edge (${p.edge})`, 'changed', 'direct', p, {
              delta: `progress=${Math.round(p.progress * 100)}%`,
            });
            pushLog('move', `Edge:${p.edge}:change`, `progress=${Math.round(p.progress * 100)}%`);
          },
          onEnd: (p: EdgePayload) => {
            showDetected(`Edge (${p.edge})`, 'ended', 'direct', p);
            pushLog('lifecycle', `Edge:${p.edge}:end`, `progress=${Math.round(p.progress * 100)}%`);
            settleIfNotPersisting(p.vx, p.vy);
          },
          onCancel: ({ reason }) => {
            if (reason === 'disposed') return;
            pushLog('lifecycle', `Edge:${cfg.edgeSide}:cancel`, `reason=${reason}`);
            settleIfNotPersisting();
            if (reason !== 'arbitration-denied' && reason !== 'escalated') {
              showDetected(`Edge (${cfg.edgeSide})`, 'cancelled', 'direct', { reason });
            }
          },
        }),
      );
    }

    if (cfg.panSimultaneousMulti && panRec && (pinchRec || rotateRec)) {
      const rest: GestureNode[] = [];
      if (swipeRec && !swipePlaced) {
        rest.push(swipeRec);
        swipePlaced = true;
      }
      if (pinchRec) rest.push(pinchRec);
      if (rotateRec) rest.push(rotateRec);
      const [second, ...more] = rest;
      if (second) nodes.push(simultaneous(panRec, second, ...more));
    } else {
      if (panRec) {
        if (swipeRec && !swipePlaced) {
          nodes.push(simultaneous(panRec, swipeRec));
          swipePlaced = true;
        } else {
          nodes.push(panRec);
        }
      }
      if (pinchRec && rotateRec) {
        nodes.push(cfg.pinchRotateSimultaneous ? simultaneous(pinchRec, rotateRec) : race(pinchRec, rotateRec));
      } else {
        if (pinchRec) nodes.push(pinchRec);
        if (rotateRec) nodes.push(rotateRec);
      }
    }

    // 6. Unified Transform (2D Camera)
    if (cfg.enableTransform) {
      const transformRec: Recognizer<TransformPayload> = transform({
        id: 'transform',
        minScale: 0.35,
        maxScale: 4,
        origin: {
          get x() {
            return cardOriginX;
          },
          get y() {
            return cardOriginY;
          },
        },
        getState: () => ({
          x: stageCtrl.current.tx,
          y: stageCtrl.current.ty,
          scale: stageCtrl.current.scale,
          rotationRad: (stageCtrl.current.rotDeg * Math.PI) / 180,
        }),
        onStart: (p: TransformPayload) => {
          pushLog('lifecycle', 'Transform:start', `modality=${p.modality}`);
        },
        onChange: (p: TransformPayload) => {
          stageCtrl.apply({
            tx: p.x,
            ty: p.y,
            scale: p.scale,
            rotDeg: p.rotationDeg,
          });
          showDetected('Transform (2D Camera)', 'changed', p.modality, p, {
            delta: `dx=${round(p.deltaX)} dy=${round(p.deltaY)} px`,
            scaleRot: `${p.scale.toFixed(2)}× · ${p.rotationDeg.toFixed(1)}°`,
          });
          pushLog('move', 'Transform:change', `s=${p.scale.toFixed(2)}× r=${p.rotationDeg.toFixed(1)}°`);
        },
        onEnd: (p: TransformPayload) => {
          showDetected('Transform (2D Camera)', 'ended', p.modality, p);
          pushLog('lifecycle', 'Transform:end', `s=${p.scale.toFixed(2)}×`);
          settleIfNotPersisting();
        },
        onCancel: ({ reason }) => {
          if (reason === 'disposed') return;
          pushLog('lifecycle', 'Transform:cancel', `reason=${reason}`);
          settleIfNotPersisting();
          if (reason !== 'arbitration-denied' && reason !== 'escalated') {
            showDetected('Transform (2D Camera)', 'cancelled', 'direct', { reason });
          }
        },
      });
      if (swipeRec && !swipePlaced) {
        nodes.push(simultaneous(transformRec, swipeRec));
        swipePlaced = true;
      } else {
        nodes.push(transformRec);
      }
    }

    if (swipeRec && !swipePlaced) {
      nodes.push(swipeRec);
    }

    // Wrap the composed gesture tree once so PalmGuard shares one pen/palm/cooldown state across all recognizers
    if (cfg.enablePalmGuard && nodes.length > 0) {
      const first = nodes[0] as GestureNode;
      const second = nodes[1];
      const combined = second ? simultaneous(first, second, ...nodes.slice(2)) : first;
      return [withPalmGuard(combined)];
    }
    return nodes;
  };

  const buildSensors = (cfg: PlaygroundConfig): Sensor<Element>[] => {
    const allowed: DeviceKind[] = [];
    if (cfg.pointerTouch) allowed.push('touch');
    if (cfg.pointerPen) allowed.push('pen');
    if (cfg.pointerMouse) allowed.push('mouse');

    const sensors: Sensor<Element>[] = [
      pointerSensor({ allowedDeviceKinds: allowed }),
    ];
    if (cfg.enablePalmGuard) sensors.push(hoverSensor({ allowedDeviceKinds: allowed }));
    if (cfg.enableTrackpad) sensors.push(trackpadSensor());
    if (cfg.enableWebKitGesture) sensors.push(webkitGestureSensor());
    if (cfg.enableForceTouch) sensors.push(forceTouchSensor());
    if (cfg.enableA11y) sensors.push(a11ySensor());
    return sensors;
  };

  const mountEngine = (rebuildPanel = true) => {
    handle?.dispose();
    activeContacts = [];
    renderPointerOverlay(pointerOverlay, stageWidth, stageHeight, []);
    telPointers.textContent = '0 active';

    const sensors = buildSensors(config);
    const gestures = buildGestures(config);
    const plugins = [
      ...standardPlugins(),
      ...(config.schedule === 'raf' ? [rafSchedulePlugin()] : []),
    ];

    handle = attach(stage, {
      sensors,
      plugins,
      gestures,
      projector,
      touchActionMode: config.touchActionMode,
      onFrame: (frame) => {
        if (frame.kind === 'direct' && frame.phase === 'hover') return;
        recordedFrames.push(frame);
        if (recordedFrames.length > 500) recordedFrames.shift();

        if (frame.kind === 'direct') {
          activeContacts = frame.active;
          const sz = getSize();
          renderPointerOverlay(pointerOverlay, sz.width, sz.height, activeContacts);
          telPointers.textContent = `${activeContacts.length} active${activeContacts[0] ? ` (${activeContacts[0].deviceKind})` : ''}`;
          pushLog('frame', `direct:${frame.phase}`, `active=${frame.active.length} trusted=${frame.isTrusted}`);
        } else if (frame.kind === 'indirect') {
          pushLog('frame', `indirect:${frame.modality}`, `phase=${frame.phase}`);
          if (frame.modality === 'force') {
            const forceState = frame.phase === 'end' ? 'ended' : frame.phase === 'cancel' ? 'cancelled' : 'changed';
            showDetected(`Force Touch (Stage ${frame.stage})`, forceState, 'force', frame, {
              delta: `stage=${frame.stage} (${Math.round(frame.stageProgress * 100)}%)`,
            });
          }
        } else if (frame.kind === 'semantic') {
          pushLog('frame', `semantic:${frame.action}`, `trusted=${frame.isTrusted}`);
        }
        if (
          (frame.kind === 'direct' && (frame.phase === 'up' || frame.phase === 'cancel') && activeContacts.length === 0) ||
          (frame.kind === 'indirect' && frame.phase === 'end')
        ) {
          syncAnomalies();
        }
      },
    });

    const applied = stage.style.getPropertyValue('touch-action') || '(unset)';
    appliedTouchAction.textContent = applied;
    activeEngineMeta.textContent = `sensors: ${sensors.map((s) => s.id).join(', ')} · schedule: ${config.schedule}`;
    activePresetTag.textContent = config.preset;

    const presetObj = PRESETS.find((p) => p.id === config.preset);
    presetDescription.textContent = presetObj
      ? presetObj.description
      : 'Custom setup — live configuration active.';

    syncPresetUi();
    if (rebuildPanel) renderConfigPanel(configPanelBody, config, patchConfig);
    renderEnvAndAudit();
  };

  const syncPresetUi = () => {
    // Update select
    const hasCustom = Array.from(presetSelect.options).some((o) => o.value === 'custom');
    if (config.preset === 'custom' && !hasCustom) {
      const opt = document.createElement('option');
      opt.value = 'custom';
      opt.textContent = 'Preset: Custom';
      presetSelect.appendChild(opt);
    } else if (config.preset !== 'custom' && hasCustom) {
      presetSelect.querySelector('option[value="custom"]')?.remove();
    }
    presetSelect.value = config.preset;

    // Update quick preset chips
    for (const btn of presetChips.querySelectorAll<HTMLButtonElement>('.preset-chip')) {
      btn.setAttribute('aria-pressed', String(btn.dataset['preset'] === config.preset));
    }
  };

  const applyPreset = (id: string) => {
    config = configForPreset(id);
    stageCtrl.reset(true);
    pushLog('lifecycle', 'Preset', id);
    mountEngine();
  };

  const NUMERIC_ONLY_KEYS = new Set<keyof PlaygroundConfig>(['holdHighlightMs', 'holdDelayMs', 'panBreakoutPx']);
  const patchConfig = (patch: Partial<PlaygroundConfig>) => {
    const next: PlaygroundConfig = { ...config, ...patch, preset: 'custom' };
    // Ensure sequence(hold, pan) cannot stay stranded when Hold is disabled
    config = next.enableHold ? next : { ...next, sequenceHoldToPan: false };
    const numericOnly = Object.keys(patch).every((k) => NUMERIC_ONLY_KEYS.has(k as keyof PlaygroundConfig));
    mountEngine(!numericOnly);
  };

  // Populate preset select + quick preset chips
  for (const p of PRESETS) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.label;
    presetSelect.appendChild(opt);

    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'preset-chip';
    chip.dataset['preset'] = p.id;
    chip.textContent = p.shortLabel;
    chip.setAttribute('aria-pressed', String(p.id === config.preset));
    chip.addEventListener('click', () => applyPreset(p.id), { signal: pageAc.signal });
    presetChips.appendChild(chip);
  }

  presetSelect.addEventListener(
    'change',
    () => {
      if (presetSelect.value !== 'custom') applyPreset(presetSelect.value);
    },
    { signal: pageAc.signal },
  );

  resetAllBtn.addEventListener(
    'click',
    () => {
      config = { ...BASE_CONFIG };
      childClicks = 0;
      childClickCount.textContent = '0';
      persist = false;
      persistToggle.checked = false;
      stageCtrl.reset(true);
      logs.length = 0;
      recordedFrames.length = 0;
      logSeq = 0;
      lastPayloadJson = '';
      lastPayloadMeta = 'No events yet';
      if (flashTimer !== null) {
        clearTimeout(flashTimer);
        flashTimer = null;
      }
      delete stage.dataset['flash'];
      if (logRenderRaf !== null) {
        cancelAnimationFrame(logRenderRaf);
        logRenderRaf = null;
      }
      if (payloadRenderRaf !== null) {
        cancelAnimationFrame(payloadRenderRaf);
        payloadRenderRaf = null;
      }
      payloadCode.textContent = '{\n  "hint": "Interact on the stage (or press Arrow / + / - / [ / ] keys) to inspect canonical event data."\n}';
      payloadMeta.textContent = 'No events yet';
      detectedHud.dataset['state'] = 'idle';
      hudGestureName.textContent = 'Ready — interact on stage';
      hudStatePill.textContent = 'idle';
      cardGestureLabel.textContent = 'Touch · Drag · Pinch · Scroll';
      telGesture.textContent = '—';
      telModality.textContent = '—';
      telPointers.textContent = '0 active';
      telDelta.textContent = '0, 0 px';
      telVelocity.textContent = '0 px/s';
      telScaleRot.textContent = '1.00× · 0.0°';
      recorder.clear();
      seenAnomalies.clear();
      syncAnomalies();
      renderLogs();
      mountEngine();
    },
    { signal: pageAc.signal },
  );

  persistToggle.addEventListener(
    'change',
    () => {
      persist = persistToggle.checked;
      if (!persist) stageCtrl.reset(true);
    },
    { signal: pageAc.signal },
  );

  centerBtn.addEventListener('click', () => stageCtrl.reset(true), { signal: pageAc.signal });

  const STAGE_ACTIONS: Record<
    string,
    readonly [
      semantic: SemanticActionInput,
      fallback: (before: typeof stageCtrl.current) => Partial<typeof stageCtrl.current>,
    ]
  > = {
    'pan-left': [{ action: 'nudge', deltaX: -24 }, (b) => ({ tx: b.tx - 24 })],
    'pan-right': [{ action: 'nudge', deltaX: 24 }, (b) => ({ tx: b.tx + 24 })],
    'pan-up': [{ action: 'nudge', deltaY: -24 }, (b) => ({ ty: b.ty - 24 })],
    'pan-down': [{ action: 'nudge', deltaY: 24 }, (b) => ({ ty: b.ty + 24 })],
    'zoom-in': [{ action: 'zoom', scaleFactor: 1.2 }, (b) => ({ scale: b.scale * 1.2 })],
    'zoom-out': [{ action: 'zoom', scaleFactor: 1 / 1.2 }, (b) => ({ scale: b.scale / 1.2 })],
    'rot-cw': [{ action: 'rotate', deltaRotationRad: Math.PI / 12 }, (b) => ({ rotDeg: b.rotDeg + 15 })],
    'rot-ccw': [{ action: 'rotate', deltaRotationRad: -Math.PI / 12 }, (b) => ({ rotDeg: b.rotDeg - 15 })],
  };

  // WCAG 2.2 SC 2.5.1 & 2.5.7: Single-pointer button equivalents routed synchronously via handle.trigger()
  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-stage-action]')) {
    btn.addEventListener(
      'click',
      (ev) => {
        if (!handle) return;
        const action = btn.dataset['stageAction'] ?? '';
        const spec = STAGE_ACTIONS[action];
        const before = { ...stageCtrl.current };
        const handled = spec ? handle.trigger(spec[0], ev) : false;

        // Apply directly when active preset disables that recognizer so toolbar controls stay responsive
        if (!handled) {
          if (spec) stageCtrl.apply(spec[1](before));
          showDetected(`Semantic ${btn.getAttribute('aria-label') ?? (action || 'action')}`, 'ended', 'semantic', {
            action,
            transform: stageCtrl.current,
          });
        }
      },
      { signal: pageAc.signal },
    );
  }

  childButton.addEventListener(
    'click',
    () => {
      childClicks++;
      childClickCount.textContent = String(childClicks);
      showDetected('Child Button Click', 'click', 'dom', { clicks: childClicks, preservedByDeferredCapture: true });
      pushLog('lifecycle', 'ChildButtonClick', `native click #${childClicks}`);
    },
    { signal: pageAc.signal },
  );

  filterLifecycle.addEventListener('change', renderLogs, { signal: pageAc.signal });
  filterMove.addEventListener('change', renderLogs, { signal: pageAc.signal });
  filterFrame.addEventListener('change', renderLogs, { signal: pageAc.signal });
  filterAnomaly.addEventListener('change', renderLogs, { signal: pageAc.signal });
  clearLogBtn.addEventListener(
    'click',
    () => {
      if (logRenderRaf !== null) {
        cancelAnimationFrame(logRenderRaf);
        logRenderRaf = null;
      }
      logs.length = 0;
      recordedFrames.length = 0;
      recorder.clear();
      seenAnomalies.clear();
      syncAnomalies();
      renderLogs();
    },
    { signal: pageAc.signal },
  );

  let disposed = false;
  const bindCopyButton = (btn: HTMLButtonElement, getText: () => string, okLabel: string, idleLabel: string) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const setFeedback = (label: string) => {
      btn.textContent = label;
      if (timer !== null) {
        clearTimeout(timer);
        copyTimers.delete(timer);
      }
      timer = setTimeout(() => {
        copyTimers.delete(timer as ReturnType<typeof setTimeout>);
        timer = null;
        btn.textContent = idleLabel;
      }, 1200);
      copyTimers.add(timer);
    };
    btn.addEventListener(
      'click',
      () => {
        const text = getText();
        if (!text) {
          setFeedback('Nothing to copy');
          return;
        }
        if (navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(text).then(
            () => {
              if (!disposed) setFeedback(okLabel);
            },
            () => {
              if (!disposed) setFeedback('Copy failed');
            },
          );
        } else {
          setFeedback('Clipboard unavailable');
        }
      },
      { signal: pageAc.signal },
    );
  };
  bindCopyButton(copyPayloadBtn, () => lastPayloadJson, 'Copied!', 'Copy JSON');
  bindCopyButton(copyTraceBtn, () => serializeTrace(recordedFrames), 'Copied JSONL!', 'Copy JSONL');

  window.addEventListener(
    'pagehide',
    (ev) => {
      if (ev.persisted) return;
      disposed = true;
      if (flashTimer !== null) clearTimeout(flashTimer);
      if (logRenderRaf !== null) cancelAnimationFrame(logRenderRaf);
      if (payloadRenderRaf !== null) cancelAnimationFrame(payloadRenderRaf);
      for (const timer of copyTimers) clearTimeout(timer);
      copyTimers.clear();
      stageCtrl.stopSpring();
      recorder.stop();
      handle?.dispose();
      unsubMotion();
      pageAc.abort();
    },
    { signal: pageAc.signal },
  );

  mountEngine();
}

boot();
