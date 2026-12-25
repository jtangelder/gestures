import type { TouchActionMode } from '@gestures/dom';
import type { EdgeSide, PanAxis } from '@gestures/recognizers';
import type { PlaygroundConfig } from './presets.js';

type PatchFn = (patch: Partial<PlaygroundConfig>) => void;

function makeCheck(
  id: string,
  label: string,
  checked: boolean,
  onChange: (next: boolean) => void,
  disabled = false,
): HTMLLabelElement {
  const wrap = document.createElement('label');
  wrap.className = 'check-label';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.id = id;
  input.checked = checked;
  input.disabled = disabled;
  input.addEventListener('change', () => onChange(input.checked));
  const text = document.createElement('span');
  text.textContent = label;
  wrap.append(input, text);
  return wrap;
}

function makeSelect<T extends string>(
  id: string,
  label: string,
  value: T,
  options: readonly (readonly [T, string])[],
  onChange: (next: T) => void,
  disabled = false,
): HTMLLabelElement {
  const wrap = document.createElement('label');
  wrap.className = 'field-label';
  const title = document.createElement('span');
  title.textContent = label;
  const sel = document.createElement('select');
  sel.id = id;
  sel.disabled = disabled;
  for (const [val, text] of options) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = text;
    if (val === value) opt.selected = true;
    sel.appendChild(opt);
  }
  sel.addEventListener('change', () => onChange(sel.value as T));
  wrap.append(title, sel);
  return wrap;
}

function makeNumber(
  id: string,
  label: string,
  value: number,
  min: number,
  max: number,
  step: number,
  onChange: (next: number) => void,
  disabled = false,
): HTMLLabelElement {
  const wrap = document.createElement('label');
  wrap.className = 'field-label';
  const title = document.createElement('span');
  title.textContent = label;
  const input = document.createElement('input');
  input.type = 'number';
  input.id = id;
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  let current = value;
  input.value = String(current);
  input.disabled = disabled;
  input.addEventListener('change', () => {
    const raw = input.value.trim();
    const n = raw === '' ? Number.NaN : Number(raw);
    if (!Number.isFinite(n)) {
      input.value = String(current);
      return;
    }
    const clamped = Math.max(min, Math.min(max, n));
    input.value = String(clamped);
    if (clamped !== current) {
      current = clamped;
      onChange(clamped);
    }
  });
  wrap.append(title, input);
  return wrap;
}

function makeSection(
  key: string,
  title: string,
  open: boolean,
  children: HTMLElement[],
): HTMLDetailsElement {
  const details = document.createElement('details');
  details.className = 'config-section';
  details.dataset['section'] = key;
  details.open = open;
  const summary = document.createElement('summary');
  summary.textContent = title;
  const body = document.createElement('div');
  body.className = 'section-body';
  body.append(...children);
  details.append(summary, body);
  return details;
}

function makeGroup(heading: string, ...children: HTMLElement[]): HTMLDivElement {
  const box = document.createElement('div');
  box.className = 'group-box';
  const h = document.createElement('h3');
  h.textContent = heading;
  box.append(h, ...children);
  return box;
}

function makeRow(...children: HTMLElement[]): HTMLDivElement {
  const row = document.createElement('div');
  row.className = 'inline-row';
  row.append(...children);
  return row;
}

function makeGrid(...children: HTMLElement[]): HTMLDivElement {
  const grid = document.createElement('div');
  grid.className = 'field-grid';
  grid.append(...children);
  return grid;
}

/** Renders the live configuration panel while preserving disclosure open states and focused control ID. */
export function renderConfigPanel(container: HTMLElement, cfg: PlaygroundConfig, onPatch: PatchFn): void {
  const openSections = new Map<string, boolean>();
  for (const d of container.querySelectorAll<HTMLDetailsElement>('details[data-section]')) {
    const key = d.dataset['section'];
    if (key) openSections.set(key, d.open);
  }
  const activeEl = document.activeElement;
  const focusedId = activeEl instanceof HTMLElement && container.contains(activeEl) && activeEl.id ? activeEl.id : null;

  container.replaceChildren();

  const panActive = cfg.enablePan || (cfg.enableHold && cfg.sequenceHoldToPan);

  // 1. Sensors & Engine Policy
  const sensorsSection = makeSection('sensors', 'Sensors, Scheduling & Policy', openSections.get('sensors') ?? true, [
    makeGroup(
      'Pointer Types',
      makeRow(
        makeCheck('cfg-pointer-touch', 'Touch', cfg.pointerTouch, (v) => onPatch({ pointerTouch: v })),
        makeCheck('cfg-pointer-pen', 'Pen / Stylus', cfg.pointerPen, (v) => onPatch({ pointerPen: v })),
        makeCheck('cfg-pointer-mouse', 'Mouse', cfg.pointerMouse, (v) => onPatch({ pointerMouse: v })),
        makeCheck('cfg-palm-guard', 'PalmGuard', cfg.enablePalmGuard, (v) => onPatch({ enablePalmGuard: v })),
      ),
    ),
    makeGroup(
      'Additional Sensors',
      makeRow(
        makeCheck('cfg-trackpad', 'Trackpad Wheel', cfg.enableTrackpad, (v) => onPatch({ enableTrackpad: v })),
        makeCheck('cfg-webkit-gesture', 'Safari GestureEvent', cfg.enableWebKitGesture, (v) => onPatch({ enableWebKitGesture: v })),
        makeCheck('cfg-force-touch', 'Force Touch', cfg.enableForceTouch, (v) => onPatch({ enableForceTouch: v })),
        makeCheck('cfg-a11y', 'A11y / Keyboard', cfg.enableA11y, (v) => onPatch({ enableA11y: v })),
      ),
    ),
    makeGroup(
      'Engine & Touch-Action Policy',
      makeGrid(
        makeSelect<'sync' | 'raf'>(
          'cfg-schedule',
          'Schedule',
          cfg.schedule,
          [
            ['sync', 'sync (immediate)'],
            ['raf', 'raf (coalesce onChange)'],
          ],
          (v) => onPatch({ schedule: v }),
        ),
        makeSelect<TouchActionMode>(
          'cfg-touch-action-mode',
          'touchActionMode',
          cfg.touchActionMode,
          [
            ['auto', 'auto (SurfacePolicy)'],
            ['pan-y', 'pan-y (preserve vertical scroll)'],
            ['pan-x', 'pan-x (preserve horizontal scroll)'],
            ['manual', 'manual (untouched)'],
          ],
          (v) => onPatch({ touchActionMode: v }),
        ),
      ),
      makeRow(
        makeCheck(
          'cfg-preserve-pinch-zoom',
          'preservePinchZoom (WCAG 1.4.4 opt-in)',
          cfg.preservePinchZoom,
          (v) => onPatch({ preservePinchZoom: v }),
          !panActive,
        ),
      ),
    ),
  ]);

  // 2. Recognizers & Algebra
  const recognizersSection = makeSection('recognizers', 'Recognizers & Composition Algebra', openSections.get('recognizers') ?? true, [
    makeGroup(
      'Tap & Multi-Tap',
      makeRow(
        makeCheck('cfg-single-tap', 'Single Tap', cfg.enableSingleTap, (v) => onPatch({ enableSingleTap: v })),
        makeCheck('cfg-double-tap', 'Double Tap', cfg.enableDoubleTap, (v) => onPatch({ enableDoubleTap: v })),
        makeCheck('cfg-two-finger-tap', '2-Finger Tap', cfg.enableTwoFingerTap, (v) => onPatch({ enableTwoFingerTap: v })),
        makeCheck(
          'cfg-exclusive-double-tap',
          'exclusive(double, single)',
          cfg.exclusiveDoubleTap,
          (v) => onPatch({ exclusiveDoubleTap: v }),
          !cfg.enableSingleTap || !cfg.enableDoubleTap,
        ),
      ),
    ),
    makeGroup(
      'Two-Stage Hold',
      makeRow(
        makeCheck('cfg-hold', 'Hold', cfg.enableHold, (v) => onPatch({ enableHold: v, ...(v ? {} : { sequenceHoldToPan: false }) })),
        makeCheck('cfg-seq-hold-pan', 'sequence(hold, pan)', cfg.sequenceHoldToPan, (v) => onPatch({ sequenceHoldToPan: v }), !cfg.enableHold),
      ),
      makeGrid(
        makeNumber('cfg-hold-highlight-ms', 'Highlight (ms)', cfg.holdHighlightMs, 0, 400, 25, (v) => onPatch({ holdHighlightMs: v }), !cfg.enableHold),
        makeNumber('cfg-hold-delay-ms', 'Hold Delay (ms)', cfg.holdDelayMs, 150, 1500, 50, (v) => onPatch({ holdDelayMs: v }), !cfg.enableHold),
      ),
    ),
    makeGroup(
      'Pan & Swipe',
      makeRow(
        makeCheck('cfg-pan', 'Pan', cfg.enablePan, (v) => onPatch({ enablePan: v })),
        makeCheck('cfg-swipe', 'Swipe (4-gate)', cfg.enableSwipe, (v) => onPatch({ enableSwipe: v })),
        makeCheck(
          'cfg-pan-simul-multi',
          'simultaneous w/ Pinch+Rotate',
          cfg.panSimultaneousMulti,
          (v) => onPatch({ panSimultaneousMulti: v }),
          !cfg.enablePan || cfg.sequenceHoldToPan || (!cfg.enablePinch && !cfg.enableRotate),
        ),
      ),
      makeGrid(
        makeSelect<PanAxis>(
          'cfg-pan-axis',
          'Pan Axis',
          cfg.panAxis,
          [
            ['both', 'both (2D)'],
            ['x', 'x (horizontal)'],
            ['y', 'y (vertical)'],
            ['lock', 'lock (sticky-rail)'],
          ],
          (v) => onPatch({ panAxis: v }),
          !panActive,
        ),
        makeSelect<string>(
          'cfg-pan-pointers',
          'Min Pointers',
          String(cfg.panPointers),
          [
            ['1', '1 pointer'],
            ['2', '2 pointers'],
          ],
          (v) => onPatch({ panPointers: Number(v) }),
          !panActive,
        ),
        makeNumber(
          'cfg-pan-breakout-px',
          'Breakout (px)',
          cfg.panBreakoutPx,
          10,
          200,
          4,
          (v) => onPatch({ panBreakoutPx: v }),
          !panActive || cfg.panAxis !== 'lock',
        ),
      ),
    ),
    makeGroup(
      'Pinch, Rotate, Transform, QuickScale & Edge',
      makeRow(
        makeCheck('cfg-pinch', 'Pinch', cfg.enablePinch, (v) => onPatch({ enablePinch: v })),
        makeCheck('cfg-rotate', 'Rotate', cfg.enableRotate, (v) => onPatch({ enableRotate: v })),
        makeCheck(
          'cfg-pinch-rotate-simul',
          'Pinch + Rotate simultaneous',
          cfg.pinchRotateSimultaneous,
          (v) => onPatch({ pinchRotateSimultaneous: v }),
          !cfg.enablePinch || !cfg.enableRotate,
        ),
        makeCheck('cfg-transform', 'Unified transform', cfg.enableTransform, (v) => onPatch({ enableTransform: v })),
        makeCheck('cfg-quick-scale', 'QuickScale', cfg.enableQuickScale, (v) => onPatch({ enableQuickScale: v })),
        makeCheck('cfg-edge', 'Edge Swipe', cfg.enableEdge, (v) => onPatch({ enableEdge: v })),
      ),
      makeGrid(
        makeSelect<EdgeSide>(
          'cfg-edge-side',
          'Edge Side',
          cfg.edgeSide,
          [
            ['left', 'left'],
            ['right', 'right'],
            ['top', 'top'],
            ['bottom', 'bottom'],
          ],
          (v) => onPatch({ edgeSide: v }),
          !cfg.enableEdge,
        ),
      ),
    ),
  ]);

  container.append(sensorsSection, recognizersSection);
  if (focusedId) {
    const nextFocus = document.getElementById(focusedId);
    if (nextFocus instanceof HTMLElement && !nextFocus.hasAttribute('disabled')) {
      nextFocus.focus();
    }
  }
}
