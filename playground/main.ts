import {
  exclusive,
  race,
  sequence,
  simultaneous,
  type CoordinateProjector,
  type DeviceKind,
  type DirectContact,
  type GestureNode,
  type InputFrame,
  type RecognizerState,
  type Sensor,
} from '@gestures/core';
import { auditSurface, DomTraceRecorder, serializeTrace } from '@gestures/devtools';
import {
  a11ySensor,
  attach,
  forceTouchSensor,
  hoverSensor,
  observeReducedMotion,
  pointerSensor,
  rafSchedulePlugin,
  standardPlugins,
  trackpadSensor,
  webkitGestureSensor,
  type GestureHandle,
} from '@gestures/dom';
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
import { renderPointerOverlay, TransformStageController } from './overlay.js';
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

function createStageProjector(
  stage: HTMLElement,
  isBusy: () => boolean,
): {
  readonly projector: CoordinateProjector;
  readonly getSize: () => { readonly width: number; readonly height: number };
} {
  let rect = stage.getBoundingClientRect();
  // viewportMetricsPlugin triggers invalidate() on scroll/resize/DPR; never force layout reflow mid-drag (W113)
  const refresh = () => {
    if (isBusy()) return;
    rect = stage.getBoundingClientRect();
  };

  return {
    projector: {
      id: 'playground-stage-local',
      invalidate: refresh,
      projectPoint(clientX: number, clientY: number) {
        return { x: clientX - rect.left, y: clientY - rect.top };
      },
      projectDelta(px: number, py: number, cx: number, cy: number) {
        return { dx: cx - px, dy: cy - py };
      },
    },
    getSize: () => ({ width: rect.width, height: rect.height }),
  };
}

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
  const { projector, getSize } = createStageProjector(stage, () => activeContacts.length > 0);
  const recorder = new DomTraceRecorder();
  recorder.start(stage);

  let config: PlaygroundConfig = configForPreset('all');
  let handle: GestureHandle | null = null;
  let persist = false;
  let childClicks = 0;
  let flashTimer: ReturnType<typeof setTimeout> | null = null;
  let announcerSlot = 0;

  const startEpochMs = performance.now();
  let logSeq = 0;
  const logs: LogItem[] = [];
  const recordedFrames: InputFrame[] = [];
  let lastPayloadJson = '';
  let lastAnomalyCount = 0;

  // Baseline transform for non-cumulative gestures
  let originTx = 0;
  let originTy = 0;
  let originScale = 1;
  let originRot = 0;

  // TAT08: Progressive ariaNotify with dual-slot polite live regions so repeated announcements always fire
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
    const slots = [stageAnnouncer, stageAnnouncerB].filter((el): el is HTMLElement => el !== null);
    if (slots.length === 0) return;
    const slot = slots[announcerSlot % slots.length] as HTMLElement;
    const other = slots[(announcerSlot + 1) % slots.length];
    announcerSlot++;
    if (other && other !== slot) other.textContent = '';
    slot.textContent = message;
  };

  const renderLogs = () => {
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

  const pushLog = (category: LogItem['category'], name: string, summary: string) => {
    logSeq++;
    logs.push({ seq: logSeq, relMs: performance.now() - startEpochMs, category, name, summary });
    if (logs.length > 400) logs.shift();
    renderLogs();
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
      (_k, v: unknown) => (typeof v === 'number' ? round(v, 3) : v),
      2,
    );
    payloadCode.textContent = lastPayloadJson;
    payloadMeta.textContent = `${name} (${state}) @ +${Math.round(performance.now() - startEpochMs)}ms`;
  };

  const settleIfNotPersisting = (vx = 0, vy = 0) => {
    if (!persist) {
      stageCtrl.springTo({ tx: 0, ty: 0, scale: 1, rotDeg: 0 }, vx * 0.25, vy * 0.25);
    }
  };

  const syncAnomalies = () => {
    const anomalies = recorder.analyze();
    anomalyBadge.textContent = `${anomalies.length} ${anomalies.length === 1 ? 'anomaly' : 'anomalies'}`;
    anomalyBadge.dataset['warn'] = anomalies.length > 0 ? 'true' : 'false';
    if (anomalies.length > lastAnomalyCount) {
      for (let i = lastAnomalyCount; i < anomalies.length; i++) {
        const a = anomalies[i];
        if (a) pushLog('anomaly', a.code, a.message);
      }
      lastAnomalyCount = anomalies.length;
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
    const wrapPalm = <T>(rec: ReturnType<typeof pan> extends infer _ ? Parameters<typeof withPalmGuard<T>>[0] : never) =>
      cfg.enablePalmGuard ? withPalmGuard(rec) : rec;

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
      ? wrapPalm(tap({ id: 'double-tap', taps: 2, onRecognize: makeTapCb('Double Tap', true) }))
      : null;
    const sgl = cfg.enableSingleTap
      ? wrapPalm(
          tap({
            id: 'single-tap',
            taps: 1,
            onRecognize: makeTapCb(dbl && cfg.exclusiveDoubleTap ? 'Single Tap (Confirmed)' : 'Single Tap'),
          }),
        )
      : null;

    if (dbl && sgl) {
      nodes.push(cfg.exclusiveDoubleTap ? exclusive(dbl, sgl) : race(dbl, sgl));
    } else {
      if (dbl) nodes.push(dbl);
      if (sgl) nodes.push(sgl);
    }

    if (cfg.enableTwoFingerTap) {
      nodes.push(wrapPalm(tap({ id: 'two-finger-tap', taps: 1, pointers: 2, onRecognize: makeTapCb('2-Finger Tap') })));
    }

    // 2. Pan helper
    const createPanRecognizer = (id: string) =>
      wrapPalm(
        pan({
          id,
          axis: cfg.panAxis,
          pointers: cfg.panPointers,
          preservePinchZoom: cfg.preservePinchZoom,
          ...(cfg.panAxis === 'lock' ? { breakoutDistancePx: cfg.panBreakoutPx } : {}),
          onStart: (p: PanPayload) => {
            originTx = stageCtrl.current.tx;
            originTy = stageCtrl.current.ty;
            showDetected(`Pan (${p.lockedAxis ?? cfg.panAxis})`, 'began', p.modality, p, {
              delta: `dx=${round(p.totalX)} dy=${round(p.totalY)} px`,
              velocity: `${Math.round(p.speed)} px/s`,
              pointers: `${p.pointers} active`,
            });
            pushLog('lifecycle', 'Pan:start', `axis=${p.lockedAxis ?? cfg.panAxis} modality=${p.modality}`);
          },
          onMove: (p: PanPayload) => {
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
            pushLog('move', 'Pan:move', `dx=${round(p.deltaX)} dy=${round(p.deltaY)} v=${Math.round(p.speed)}`);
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
            showDetected('Pan', 'cancelled', 'direct', { reason });
            pushLog('lifecycle', 'Pan:cancel', `reason=${reason}`);
            settleIfNotPersisting();
          },
        }),
      );

    const panRec = cfg.enablePan && !cfg.sequenceHoldToPan ? createPanRecognizer('pan') : null;
    const seqPanActive = cfg.enableHold && cfg.sequenceHoldToPan;
    const hasAnyPan = Boolean(panRec || seqPanActive || cfg.enableTransform);

    // 3. Swipe recognizer — when composed alongside pan/transform, stays armed across the entire pan
    // and recognizes on release whenever velocity meets the threshold; standalone keeps 4-gate defaults.
    const swipeRec = cfg.enableSwipe
      ? wrapPalm(
          swipe({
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
                  maxDurationMs: Infinity,
                  maxAngleDeg: cfg.panAxis === 'x' || cfg.panAxis === 'y' ? 35 : 45,
                  requireDisplacementAlignment: false,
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
          }),
        )
      : null;

    let swipePlaced = false;

    // 4. Hold & optional sequence(hold, simultaneous(pan, swipe))
    if (cfg.enableHold) {
      const holdRec = wrapPalm(
        hold({
          id: 'hold',
          highlightDelayMs: cfg.holdHighlightMs,
          delayMs: cfg.holdDelayMs,
          onHighlight: (p: HoldPayload) => {
            showDetected('Hold (Highlight)', 'highlight', p.deviceKind, p, {
              delta: `(${Math.round(p.x)}, ${Math.round(p.y)}) px`,
            });
            pushLog('lifecycle', 'Hold:highlight', `${Math.round(p.durationMs)}ms`);
          },
          onStart: (p: HoldPayload) => {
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
            pushLog('lifecycle', 'Hold:cancel', `reason=${reason}`);
          },
        }),
      );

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
      ? wrapPalm(
          pinch({
            id: 'pinch',
            onStart: (p: PinchPayload) => {
              originScale = stageCtrl.current.scale;
              showDetected('Pinch', 'began', p.modality, p, {
                scaleRot: `${p.scale.toFixed(2)}× · ${stageCtrl.current.rotDeg.toFixed(1)}°`,
              });
              pushLog('lifecycle', 'Pinch:start', `modality=${p.modality} span=${round(p.span)}px`);
            },
            onMove: (p: PinchPayload) => {
              const nextScale = p.modality === 'direct' ? originScale * p.scale : stageCtrl.current.scale * p.deltaScale;
              stageCtrl.apply({ scale: nextScale });
              showDetected('Pinch', 'changed', p.modality, p, {
                scaleRot: `${stageCtrl.current.scale.toFixed(2)}× · ${stageCtrl.current.rotDeg.toFixed(1)}°`,
              });
              pushLog('move', 'Pinch:move', `scale=${p.scale.toFixed(2)}× Δ=${p.deltaScale.toFixed(3)}`);
            },
            onEnd: (p: PinchPayload) => {
              showDetected('Pinch', 'ended', p.modality, p);
              pushLog('lifecycle', 'Pinch:end', `scale=${p.scale.toFixed(2)}×`);
              settleIfNotPersisting();
            },
          }),
        )
      : null;

    const rotateRec = cfg.enableRotate
      ? wrapPalm(
          rotate({
            id: 'rotate',
            onStart: (p: RotatePayload) => {
              originRot = stageCtrl.current.rotDeg;
              showDetected('Rotate', 'began', p.modality, p, {
                scaleRot: `${stageCtrl.current.scale.toFixed(2)}× · ${p.rotationDeg.toFixed(1)}°`,
              });
              pushLog('lifecycle', 'Rotate:start', `deg=${p.rotationDeg.toFixed(1)}°`);
            },
            onMove: (p: RotatePayload) => {
              const nextDeg = p.modality === 'direct' ? originRot + p.rotationDeg : stageCtrl.current.rotDeg + (p.deltaRotationRad * 180) / Math.PI;
              stageCtrl.apply({ rotDeg: nextDeg });
              showDetected('Rotate', 'changed', p.modality, p, {
                scaleRot: `${stageCtrl.current.scale.toFixed(2)}× · ${stageCtrl.current.rotDeg.toFixed(1)}°`,
              });
              pushLog('move', 'Rotate:move', `rot=${p.rotationDeg.toFixed(1)}°`);
            },
            onEnd: (p: RotatePayload) => {
              showDetected('Rotate', 'ended', p.modality, p);
              pushLog('lifecycle', 'Rotate:end', `rot=${p.rotationDeg.toFixed(1)}°`);
              settleIfNotPersisting();
            },
          }),
        )
      : null;

    if (cfg.panSimultaneousMulti && panRec && (pinchRec || rotateRec)) {
      const simGroup: GestureNode[] = [panRec];
      if (swipeRec && !swipePlaced) {
        simGroup.push(swipeRec);
        swipePlaced = true;
      }
      if (pinchRec) simGroup.push(pinchRec);
      if (rotateRec) simGroup.push(rotateRec);
      nodes.push(simultaneous(...simGroup));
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
      const transformRec = wrapPalm(
        transform({
          id: 'transform',
          minScale: 0.35,
          maxScale: 4,
          onStart: (p: TransformPayload) => {
            showDetected('Transform (2D Camera)', 'began', p.modality, p);
            pushLog('lifecycle', 'Transform:start', `modality=${p.modality}`);
          },
          onMove: (p: TransformPayload) => {
            stageCtrl.apply({
              tx: stageCtrl.current.tx + p.deltaX,
              ty: stageCtrl.current.ty + p.deltaY,
              scale: stageCtrl.current.scale * p.deltaScale,
              rotDeg: stageCtrl.current.rotDeg + (p.deltaRotationRad * 180) / Math.PI,
            });
            showDetected('Transform (2D Camera)', 'changed', p.modality, p, {
              delta: `dx=${round(p.deltaX)} dy=${round(p.deltaY)} px`,
              scaleRot: `${p.scale.toFixed(2)}× · ${((p.rotationRad * 180) / Math.PI).toFixed(1)}°`,
            });
            pushLog('move', 'Transform:move', `s=${p.scale.toFixed(2)}× r=${((p.rotationRad * 180) / Math.PI).toFixed(1)}°`);
          },
          onEnd: (p: TransformPayload) => {
            showDetected('Transform (2D Camera)', 'ended', p.modality, p);
            pushLog('lifecycle', 'Transform:end', `s=${p.scale.toFixed(2)}×`);
            settleIfNotPersisting();
          },
        }),
      );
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

    // 7. QuickScale
    if (cfg.enableQuickScale) {
      nodes.push(
        wrapPalm(
          quickScale({
            id: 'quick-scale',
            onStart: (p: QuickScalePayload) => {
              originScale = stageCtrl.current.scale;
              showDetected('QuickScale', 'began', 'direct', p, {
                scaleRot: `${p.scale.toFixed(2)}× · ${stageCtrl.current.rotDeg.toFixed(1)}°`,
              });
              pushLog('lifecycle', 'QuickScale:start', `focal=(${Math.round(p.focalX)},${Math.round(p.focalY)})`);
            },
            onMove: (p: QuickScalePayload) => {
              stageCtrl.apply({ scale: originScale * p.scale });
              showDetected('QuickScale', 'changed', 'direct', p, {
                scaleRot: `${stageCtrl.current.scale.toFixed(2)}× · ${stageCtrl.current.rotDeg.toFixed(1)}°`,
              });
              pushLog('move', 'QuickScale:move', `scale=${p.scale.toFixed(2)}× dy=${round(p.deltaY)}`);
            },
            onEnd: (p: QuickScalePayload) => {
              showDetected('QuickScale', 'ended', 'direct', p);
              pushLog('lifecycle', 'QuickScale:end', `scale=${p.scale.toFixed(2)}×`);
              settleIfNotPersisting();
            },
          }),
        ),
      );
    }

    // 8. Edge Swipe
    if (cfg.enableEdge) {
      nodes.push(
        wrapPalm(
          edge({
            id: 'edge',
            edge: cfg.edgeSide,
            thresholdPx: 36,
            onStart: (p: EdgePayload) => {
              showDetected(`Edge (${p.edge})`, 'began', 'direct', p, {
                delta: `progress=${Math.round(p.progress * 100)}%`,
              });
              pushLog('lifecycle', `Edge:${p.edge}:start`, `x=${round(p.x)} y=${round(p.y)}`);
            },
            onMove: (p: EdgePayload) => {
              stageCtrl.apply({ tx: p.totalX, ty: p.totalY });
              showDetected(`Edge (${p.edge})`, 'changed', 'direct', p, {
                delta: `progress=${Math.round(p.progress * 100)}%`,
              });
              pushLog('move', `Edge:${p.edge}:move`, `progress=${Math.round(p.progress * 100)}%`);
            },
            onEnd: (p: EdgePayload) => {
              showDetected(`Edge (${p.edge})`, 'ended', 'direct', p);
              pushLog('lifecycle', `Edge:${p.edge}:end`, `progress=${Math.round(p.progress * 100)}%`);
              settleIfNotPersisting(p.vx, p.vy);
            },
          }),
        ),
      );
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

  const mountEngine = () => {
    handle?.dispose();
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
        recordedFrames.push(frame);
        if (recordedFrames.length > 500) recordedFrames.shift();

        if (frame.kind === 'direct') {
          activeContacts = frame.active;
          const sz = getSize();
          renderPointerOverlay(pointerOverlay, sz.width, sz.height, activeContacts);
          telPointers.textContent = `${activeContacts.length} active${activeContacts[0] ? ` (${activeContacts[0].deviceKind})` : ''}`;
          if (frame.phase !== 'hover') {
            pushLog('frame', `direct:${frame.phase}`, `active=${frame.active.length} trusted=${frame.isTrusted}`);
          }
        } else if (frame.kind === 'indirect') {
          pushLog('frame', `indirect:${frame.modality}`, `phase=${frame.phase}`);
          if (frame.modality === 'force') {
            showDetected(`Force Touch (Stage ${frame.stage})`, frame.phase === 'end' ? 'ended' : 'changed', 'force', frame, {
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
    renderConfigPanel(configPanelBody, config, patchConfig);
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

  const patchConfig = (patch: Partial<PlaygroundConfig>) => {
    const next: PlaygroundConfig = { ...config, ...patch, preset: 'custom' };
    // Ensure sequence(hold, pan) cannot stay stranded when Hold is disabled
    config = next.enableHold ? next : { ...next, sequenceHoldToPan: false };
    mountEngine();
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
    chip.addEventListener('click', () => applyPreset(p.id));
    presetChips.appendChild(chip);
  }

  presetSelect.addEventListener('change', () => {
    if (presetSelect.value !== 'custom') applyPreset(presetSelect.value);
  });

  resetAllBtn.addEventListener('click', () => {
    config = { ...BASE_CONFIG };
    childClicks = 0;
    childClickCount.textContent = '0';
    persist = false;
    persistToggle.checked = false;
    stageCtrl.reset(true);
    recorder.clear();
    lastAnomalyCount = 0;
    syncAnomalies();
    mountEngine();
  });

  persistToggle.addEventListener('change', () => {
    persist = persistToggle.checked;
    if (!persist) stageCtrl.reset(true);
  });

  centerBtn.addEventListener('click', () => stageCtrl.reset(true));

  // WCAG 2.2 SC 2.5.1 & 2.5.7: Single-pointer button equivalents routed through handle.trigger() + polite announcement (WAT01 / TAT08)
  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-stage-action]')) {
    btn.addEventListener(
      'click',
      () => {
        if (!handle) return;
        const action = btn.dataset['stageAction'];
        const t = performance.now();
        const before = { ...stageCtrl.current };
        if (action === 'pan-left') handle.trigger({ kind: 'semantic', action: 'nudge', deltaX: -24, deltaY: 0, timeStamp: t, isTrusted: true });
        else if (action === 'pan-right') handle.trigger({ kind: 'semantic', action: 'nudge', deltaX: 24, deltaY: 0, timeStamp: t, isTrusted: true });
        else if (action === 'pan-up') handle.trigger({ kind: 'semantic', action: 'nudge', deltaX: 0, deltaY: -24, timeStamp: t, isTrusted: true });
        else if (action === 'pan-down') handle.trigger({ kind: 'semantic', action: 'nudge', deltaX: 0, deltaY: 24, timeStamp: t, isTrusted: true });
        else if (action === 'zoom-in') handle.trigger({ kind: 'semantic', action: 'zoom', scaleFactor: 1.2, timeStamp: t, isTrusted: true });
        else if (action === 'zoom-out') handle.trigger({ kind: 'semantic', action: 'zoom', scaleFactor: 1 / 1.2, timeStamp: t, isTrusted: true });
        else if (action === 'rot-cw') handle.trigger({ kind: 'semantic', action: 'rotate', deltaRotationRad: Math.PI / 12, timeStamp: t, isTrusted: true });
        else if (action === 'rot-ccw') handle.trigger({ kind: 'semantic', action: 'rotate', deltaRotationRad: -Math.PI / 12, timeStamp: t, isTrusted: true });

        // Fallback when preset gates pan behind sequence(hold, pan) so toolbar controls never silently no-op (WAT01)
        const unchanged =
          stageCtrl.current.tx === before.tx &&
          stageCtrl.current.ty === before.ty &&
          stageCtrl.current.scale === before.scale &&
          stageCtrl.current.rotDeg === before.rotDeg;
        if (unchanged && config.sequenceHoldToPan) {
          if (action === 'pan-left') stageCtrl.apply({ tx: before.tx - 24 });
          else if (action === 'pan-right') stageCtrl.apply({ tx: before.tx + 24 });
          else if (action === 'pan-up') stageCtrl.apply({ ty: before.ty - 24 });
          else if (action === 'pan-down') stageCtrl.apply({ ty: before.ty + 24 });
          else if (action === 'zoom-in') stageCtrl.apply({ scale: before.scale * 1.2 });
          else if (action === 'zoom-out') stageCtrl.apply({ scale: before.scale / 1.2 });
          else if (action === 'rot-cw') stageCtrl.apply({ rotDeg: before.rotDeg + 15 });
          else if (action === 'rot-ccw') stageCtrl.apply({ rotDeg: before.rotDeg - 15 });
          showDetected(`Semantic ${btn.getAttribute('aria-label') ?? action ?? 'action'}`, 'ended', 'semantic', {
            action,
            transform: stageCtrl.current,
          });
          return;
        }
        const label = btn.getAttribute('aria-label') ?? action ?? 'Transform';
        const cur = stageCtrl.current;
        announcePolite(`${label}: (${Math.round(cur.tx)}, ${Math.round(cur.ty)}) px, ${cur.scale.toFixed(2)}x, ${Math.round(cur.rotDeg)} degrees`);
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
      logs.length = 0;
      recordedFrames.length = 0;
      recorder.clear();
      lastAnomalyCount = 0;
      syncAnomalies();
      renderLogs();
    },
    { signal: pageAc.signal },
  );

  copyPayloadBtn.addEventListener(
    'click',
    () => {
      if (!lastPayloadJson) return;
      void navigator.clipboard
        ?.writeText(lastPayloadJson)
        .then(() => {
          copyPayloadBtn.textContent = 'Copied!';
          setTimeout(() => { copyPayloadBtn.textContent = 'Copy JSON'; }, 1200);
        })
        .catch(() => {
          copyPayloadBtn.textContent = 'Copy failed';
          setTimeout(() => { copyPayloadBtn.textContent = 'Copy JSON'; }, 1200);
        });
    },
    { signal: pageAc.signal },
  );

  copyTraceBtn.addEventListener(
    'click',
    () => {
      const jsonl = serializeTrace(recordedFrames);
      if (!jsonl) return;
      void navigator.clipboard
        ?.writeText(jsonl)
        .then(() => {
          copyTraceBtn.textContent = 'Copied JSONL!';
          setTimeout(() => { copyTraceBtn.textContent = 'Copy JSONL'; }, 1200);
        })
        .catch(() => {
          copyTraceBtn.textContent = 'Copy failed';
          setTimeout(() => { copyTraceBtn.textContent = 'Copy JSONL'; }, 1200);
        });
    },
    { signal: pageAc.signal },
  );

  window.addEventListener(
    'pagehide',
    () => {
      if (flashTimer !== null) clearTimeout(flashTimer);
      stageCtrl.stopSpring();
      recorder.stop();
      handle?.dispose();
      unsubMotion();
      pageAc.abort();
    },
    { once: true },
  );

  mountEngine();
}

boot();
