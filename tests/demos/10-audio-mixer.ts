/**
 * 10 · Multi-Touch Audio Mixer & Dial Console — many independent sibling Surfaces at once.
 *
 * Key API concepts:
 * - One Surface per control: each finger becomes its own **Contact**, so six faders can move
 *   concurrently with no cross-talk (sibling Surfaces don't compete for ownership).
 * - `payload.modifiers & MOD_SHIFT` for fine-control dragging.
 * - Opt-in `forceTouchSensor()` and `onFrame` to react to raw **Indirect Manipulation** force frames.
 * - `simultaneous(pan, doubleTap)` for drag + double-tap-to-reset on the same control.
 * - `@gestures/devtools`: a passive `DomTraceRecorder` (**Trace Log**) and `auditSurface()` warnings.
 */
import { MOD_SHIFT } from '@gestures/core';
import { auditSurface, DomTraceRecorder } from '@gestures/devtools';
import { attachSurface, forceTouchSensor, simultaneous, standardSensors, type GestureHandle } from '@gestures/dom';
import { pan, tap } from '@gestures/recognizers';
import { autoMount, clamp, el, log, report, setStatus, type DemoCleanup } from './shared.js';

export function mount(root: HTMLElement): DemoCleanup {
  // --- DOM setup & demo state ---

  const grid = el('div', { className: 'mixer-grid', id: 'mixer-grid' });
  const diag = el('div', { className: 'mixer-diag', id: 'mixer-diag' }, 'Devtools: ready');
  root.append(grid, diag);

  // --- Devtools ---
  // Passively records canonical Input Frames under `grid` (zero observer effect on recognition);
  // `analyze()` then flags anomalies such as unmatched pointer-downs or non-monotonic timestamps.
  const recorder = new DomTraceRecorder();
  recorder.start(grid);

  const channels = ['Kick', 'Snare', 'Bass', 'Keys', 'Vox', 'Master'];
  const faders = channels.map(() => 0.5);
  const pans = channels.map(() => 0);
  const handles: GestureHandle[] = [];

  let anomalies: ReturnType<DomTraceRecorder['analyze']> = [];
  let warnings: ReturnType<typeof auditSurface> = [];

  // Cheap render: safe to call from pan onChange (i.e. every pointermove).
  const sync = () => {
    diag.textContent = `Devtools · anomalies=${anomalies.length} · auditWarnings=${warnings.length} · faders=[${faders.map((v) => Math.round(v * 100)).join(', ')}]`;
    setStatus(`Active mixer · anomalies=${anomalies.length}`);
    report({ faders: [...faders], pans: [...pans], anomalies: anomalies.map((a) => a.code), warnings: warnings.map((w) => w.code) });
  };

  // Expensive diagnostics: auditSurface() reads computed styles and analyze() walks the whole trace, so
  // they run only on discrete events (gesture end, taps, mount) - never inside the pointermove hot path.
  const runDiagnostics = () => {
    // `includeOpenContacts: false` ignores Contacts still down mid-drag, so they aren't reported as leaks.
    anomalies = recorder.analyze({ includeOpenContacts: false });
    // Static Surface audit across the actual attached interactive surfaces (not the non-surface grid wrapper).
    warnings = handles.flatMap((h) => auditSurface(h.element));
    sync();
  };

  channels.forEach((name, idx) => {
    // --- DOM setup: channel strip ---
    const thumb = el('div', { className: 'fader-thumb', id: `fader-thumb-${idx}` });
    const track = el(
      'div',
      {
        className: 'fader-track',
        id: `fader-track-${idx}`,
        role: 'slider',
        tabindex: 0,
        'aria-orientation': 'vertical',
        'aria-label': `${name} fader`,
        'aria-valuemin': '0',
        'aria-valuemax': '100',
        'aria-valuenow': '50',
      },
      thumb,
    );
    const dial = el(
      'div',
      {
        className: 'dial-knob',
        id: `dial-${idx}`,
        role: 'slider',
        tabindex: 0,
        'aria-orientation': 'vertical',
        'aria-label': `${name} pan`,
        'aria-valuemin': '-50',
        'aria-valuemax': '50',
        'aria-valuenow': '0',
      },
      '0',
    );
    const panLabel = el('small', { className: 'dial-pan', id: `dial-pan-${idx}` }, 'pan 0');
    const levelLabel = el('small', { className: 'fader-level', id: `fader-level-${idx}` }, '50%');
    const col = el('div', { className: 'fader-col' }, el('strong', {}, name), panLabel, dial, levelLabel, track);
    grid.append(col);

    const paintFader = () => {
      const pct = Math.round((faders[idx] ?? 0.5) * 100);
      thumb.style.top = `${((1 - (faders[idx] ?? 0.5)) * 100).toFixed(1)}%`;
      track.setAttribute('aria-valuenow', String(pct));
      levelLabel.textContent = `${pct}%`;
    };
    const paintDial = () => {
      const panVal = Math.round(pans[idx] ?? 0);
      panLabel.textContent = `pan ${panVal}`;
      dial.textContent = `${panVal}`;
      dial.setAttribute('aria-valuenow', String(panVal));
    };
    paintFader();
    paintDial();

    // --- Gestures: fader (vertical slider) ---
    handles.push(
      attachSurface(track, {
        // `simultaneous`: a double-tap reset never has to wait on (or cancel) the drag recognizer.
        gestures: simultaneous(
          pan({
            // `axis: 'y'` claims only vertical touch (auto touch-action: pan-x), leaving horizontal page scroll.
            axis: 'y',
            // Tiny Slop: faders should respond to the first couple of pixels of travel.
            slopPx: 2,
            // Relative control: per-frame `deltaY` nudges the level (drag up = louder), so grabbing
            // anywhere on the track never jumps the value. Shift = 4× finer resolution.
            onChange: (p) => {
              if (p.boundary === 'min') faders[idx] = 0;
              else if (p.boundary === 'max') faders[idx] = 1;
              else {
                const scale = (p.modifiers & MOD_SHIFT) !== 0 ? 0.0015 : 0.006;
                faders[idx] = clamp((faders[idx] ?? 0.5) - p.deltaY * scale, 0, 1);
              }
              paintFader();
              sync();
            },
            onEnd: runDiagnostics,
            onCancel: ({ reason }) => {
              if (reason !== 'disposed') runDiagnostics();
            },
          }),
          tap({
            taps: 2,
            onRecognize: () => {
              faders[idx] = 0.5;
              paintFader();
              log(`reset ${name} fader -> 50%`);
              runDiagnostics();
            },
          }),
        ),
      }),
    );

    // --- Gestures: pan dial (vertical drag on a knob) ---
    let forceResetDone = false;
    handles.push(
      attachSurface(dial, {
        // attachSurface already includes standardSensors(); this adds the opt-in Safari Force Touch sensor.
        sensors: [...standardSensors(), forceTouchSensor()],
        gestures: simultaneous(
          pan({
            axis: 'y',
            slopPx: 2,
            // Knob convention: drag up turns right. Shift = 5× finer.
            onChange: (p) => {
              if (p.boundary === 'min') pans[idx] = -50;
              else if (p.boundary === 'max') pans[idx] = 50;
              else {
                const gain = (p.modifiers & MOD_SHIFT) !== 0 ? 0.2 : 1;
                pans[idx] = clamp((pans[idx] ?? 0) - p.deltaY * gain, -50, 50);
              }
              paintDial();
              sync();
            },
            onEnd: runDiagnostics,
            onCancel: ({ reason }) => {
              if (reason !== 'disposed') runDiagnostics();
            },
          }),
          tap({
            taps: 2,
            onRecognize: () => {
              pans[idx] = 0;
              paintDial();
              runDiagnostics();
            },
          }),
        ),
        // No recognizer for force, so observe raw frames: edge-trigger stage 2 deep "force click" once per press.
        onFrame: (f) => {
          if (f.kind !== 'indirect' || f.modality !== 'force') return;
          if (f.phase === 'end' || f.phase === 'cancel' || f.stage < 2) {
            forceResetDone = false;
          } else if (f.stage === 2 && !forceResetDone) {
            forceResetDone = true;
            pans[idx] = 0;
            paintDial();
            log(`force-click reset ${name} dial`);
            runDiagnostics();
          }
        },
      }),
    );
  });

  runDiagnostics();

  return () => {
    recorder.stop();
    for (const h of handles) h.dispose();
  };
}

autoMount(mount);
