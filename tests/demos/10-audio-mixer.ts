import { MOD_SHIFT } from '@gestures/core';
import { auditSurface, DomTraceRecorder } from '@gestures/devtools';
import { attachSurface, forceTouchSensor, simultaneous, standardSensors, type GestureHandle } from '@gestures/dom';
import { pan, tap } from '@gestures/recognizers';
import { autoMount, clamp, el, mountDemoShell, type DemoCleanup } from './shared.js';

export function mount(root: HTMLElement): DemoCleanup {
  const shell = mountDemoShell(
    root,
    '10 · Multi-Touch Audio Mixer & Dial Console',
    '6 independent concurrent sibling faders + fine-control Shift/ForceTouch dials + double-tap reset + live @gestures/devtools audit',
  );

  const grid = el('div', { className: 'mixer-grid', id: 'mixer-grid' });
  const diag = el('div', { className: 'mixer-diag', id: 'mixer-diag' }, 'Devtools: ready');
  shell.stage.append(grid, diag);

  const recorder = new DomTraceRecorder();
  recorder.start(grid);

  const channels = ['Kick', 'Snare', 'Bass', 'Keys', 'Vox', 'Master'];
  const faders = channels.map(() => 0.5);
  const pans = channels.map(() => 0);
  const handles: GestureHandle[] = [];

  const sync = () => {
    const anomalies = recorder.analyze({ includeOpenContacts: false });
    const warnings = auditSurface(grid);
    diag.textContent = `Devtools · anomalies=${anomalies.length} · auditWarnings=${warnings.length} · faders=[${faders.map((v) => Math.round(v * 100)).join(', ')}]`;
    shell.setStatus(`Active mixer · anomalies=${anomalies.length}`);
    shell.setState({
      faders: [...faders],
      pans: [...pans],
      anomalies: anomalies.map((a) => a.code),
      warnings: warnings.map((w) => w.code),
    });
  };

  channels.forEach((name, idx) => {
    const thumb = el('div', { className: 'fader-thumb', id: `fader-thumb-${idx}` });
    const track = el('div', { className: 'fader-track', id: `fader-track-${idx}`, tabindex: 0, 'aria-label': `${name} fader` }, thumb);
    const dial = el('div', { className: 'dial-knob', id: `dial-${idx}`, tabindex: 0, 'aria-label': `${name} pan` }, '50');
    const panLabel = el('small', { className: 'dial-pan', id: `dial-pan-${idx}` }, 'pan 0');
    const col = el('div', { className: 'fader-col' }, el('strong', {}, name), panLabel, dial, track);
    grid.append(col);

    const paintFader = () => {
      thumb.style.top = `${((1 - (faders[idx] ?? 0.5)) * 100).toFixed(1)}%`;
      // The knob above the fader shows the fader level (%); the dial's pan value lives in the label.
      dial.textContent = `${Math.round((faders[idx] ?? 0.5) * 100)}`;
    };
    const paintDial = () => {
      panLabel.textContent = `pan ${Math.round(pans[idx] ?? 0)}`;
    };
    paintFader();
    paintDial();

    handles.push(
      attachSurface(track, {
        gestures: simultaneous(
          pan({
            axis: 'y',
            slopPx: 2,
            onChange: (p) => {
              const scale = (p.modifiers & MOD_SHIFT) !== 0 ? 0.0015 : 0.006;
              faders[idx] = clamp((faders[idx] ?? 0.5) - p.deltaY * scale, 0, 1);
              paintFader();
              sync();
            },
          }),
          tap({
            taps: 2,
            onRecognize: () => {
              faders[idx] = 0.5;
              paintFader();
              shell.log(`reset ${name} fader -> 50%`);
              sync();
            },
          }),
        ),
      }),
    );

    handles.push(
      attachSurface(dial, {
        sensors: [...standardSensors(), forceTouchSensor()],
        gestures: simultaneous(
          pan({
            axis: 'y',
            slopPx: 2,
            onChange: (p) => {
              const gain = (p.modifiers & MOD_SHIFT) !== 0 ? 0.2 : 1;
              pans[idx] = clamp((pans[idx] ?? 0) - p.deltaY * gain, -50, 50);
              paintDial();
              sync();
            },
          }),
          tap({
            taps: 2,
            onRecognize: () => {
              pans[idx] = 0;
              paintDial();
              sync();
            },
          }),
        ),
        onFrame: (f) => {
          if (f.kind === 'indirect' && f.modality === 'force' && f.stage === 2) {
            pans[idx] = 0;
            paintDial();
            shell.log(`force-click reset ${name} dial`);
            sync();
          }
        },
      }),
    );
  });

  sync();

  return () => {
    recorder.stop();
    for (const h of handles) h.dispose();
  };
}

autoMount(mount);
