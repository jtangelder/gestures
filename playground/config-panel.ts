import type { TouchActionMode } from '@gestures/dom';
import type { EdgeSide, PanAxis } from '@gestures/recognizers';
import type { PlaygroundConfig } from './presets.js';

type PatchFn = (patch: Partial<PlaygroundConfig>) => void;

function makeCheck(
  label: string,
  checked: boolean,
  onChange: (next: boolean) => void,
  disabled = false,
): HTMLLabelElement {
  const wrap = document.createElement('label');
  wrap.className = 'check-label';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.disabled = disabled;
  input.addEventListener('change', () => onChange(input.checked));
  const text = document.createElement('span');
  text.textContent = label;
  wrap.append(input, text);
  return wrap;
}

function makeSelect<T extends string>(
  label: string,
  value: T,
  options: readonly (readonly [T, string])[],
  onChange: (next: T) => void,
): HTMLLabelElement {
  const wrap = document.createElement('label');
  wrap.className = 'field-label';
  const title = document.createElement('span');
  title.textContent = label;
  const sel = document.createElement('select');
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
  label: string,
  value: number,
  min: number,
  max: number,
  step: number,
  onChange: (next: number) => void,
): HTMLLabelElement {
  const wrap = document.createElement('label');
  wrap.className = 'field-label';
  const title = document.createElement('span');
  title.textContent = label;
  const input = document.createElement('input');
  input.type = 'number';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  input.addEventListener('change', () => {
    const n = Number(input.value);
    if (Number.isFinite(n) && n >= min && n <= max) onChange(n);
  });
  wrap.append(title, input);
  return wrap;
}

function makeSection(title: string, open: boolean, children: HTMLElement[]): HTMLDetailsElement {
  const details = document.createElement('details');
  details.className = 'config-section';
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

/** Renders the live configuration panel using clean DOM nodes bound to patchConfig(). */
export function renderConfigPanel(container: HTMLElement, cfg: PlaygroundConfig, onPatch: PatchFn): void {
  container.replaceChildren();

  // 1. Sensors & Engine Policy
  const sensorsSection = makeSection('Sensors, Scheduling & Policy', true, [
    makeGroup(
      'Pointer Types',
      makeRow(
        makeCheck('Touch', cfg.pointerTouch, (v) => onPatch({ pointerTouch: v })),
        makeCheck('Pen / Stylus', cfg.pointerPen, (v) => onPatch({ pointerPen: v })),
        makeCheck('Mouse', cfg.pointerMouse, (v) => onPatch({ pointerMouse: v })),
        makeCheck('PalmGuard', cfg.enablePalmGuard, (v) => onPatch({ enablePalmGuard: v })),
      ),
    ),
    makeGroup(
      'Additional Sensors',
      makeRow(
        makeCheck('Trackpad Wheel', cfg.enableTrackpad, (v) => onPatch({ enableTrackpad: v })),
        makeCheck('Safari GestureEvent', cfg.enableWebKitGesture, (v) => onPatch({ enableWebKitGesture: v })),
        makeCheck('Force Touch', cfg.enableForceTouch, (v) => onPatch({ enableForceTouch: v })),
        makeCheck('A11y / Keyboard', cfg.enableA11y, (v) => onPatch({ enableA11y: v })),
      ),
    ),
    makeGroup(
      'Engine & Touch-Action Policy',
      makeGrid(
        makeSelect<'sync' | 'raf'>(
          'Schedule',
          cfg.schedule,
          [
            ['sync', 'sync (immediate)'],
            ['raf', 'raf (coalesce onChange)'],
          ],
          (v) => onPatch({ schedule: v }),
        ),
        makeSelect<TouchActionMode>(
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
        makeCheck('preservePinchZoom (WCAG 1.4.4 opt-in)', cfg.preservePinchZoom, (v) => onPatch({ preservePinchZoom: v })),
      ),
    ),
  ]);

  // 2. Recognizers & Algebra
  const recognizersSection = makeSection('Recognizers & Composition Algebra', true, [
    makeGroup(
      'Tap & Multi-Tap',
      makeRow(
        makeCheck('Single Tap', cfg.enableSingleTap, (v) => onPatch({ enableSingleTap: v })),
        makeCheck('Double Tap', cfg.enableDoubleTap, (v) => onPatch({ enableDoubleTap: v })),
        makeCheck('2-Finger Tap', cfg.enableTwoFingerTap, (v) => onPatch({ enableTwoFingerTap: v })),
        makeCheck(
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
        makeCheck('Hold', cfg.enableHold, (v) => onPatch({ enableHold: v, ...(v ? {} : { sequenceHoldToPan: false }) })),
        makeCheck('sequence(hold, pan)', cfg.sequenceHoldToPan, (v) => onPatch({ sequenceHoldToPan: v }), !cfg.enableHold),
      ),
      makeGrid(
        makeNumber('Highlight (ms)', cfg.holdHighlightMs, 0, 400, 25, (v) => onPatch({ holdHighlightMs: v })),
        makeNumber('Hold Delay (ms)', cfg.holdDelayMs, 150, 1500, 50, (v) => onPatch({ holdDelayMs: v })),
      ),
    ),
    makeGroup(
      'Pan & Swipe',
      makeRow(
        makeCheck('Pan', cfg.enablePan, (v) => onPatch({ enablePan: v })),
        makeCheck('Swipe (4-gate)', cfg.enableSwipe, (v) => onPatch({ enableSwipe: v })),
        makeCheck('simultaneous w/ Pinch+Rotate', cfg.panSimultaneousMulti, (v) => onPatch({ panSimultaneousMulti: v })),
      ),
      makeGrid(
        makeSelect<PanAxis>(
          'Pan Axis',
          cfg.panAxis,
          [
            ['both', 'both (2D)'],
            ['x', 'x (horizontal)'],
            ['y', 'y (vertical)'],
            ['lock', 'lock (sticky-rail)'],
          ],
          (v) => onPatch({ panAxis: v }),
        ),
        makeSelect<string>(
          'Min Pointers',
          String(cfg.panPointers),
          [
            ['1', '1 pointer'],
            ['2', '2 pointers'],
          ],
          (v) => onPatch({ panPointers: Number(v) }),
        ),
        makeNumber('Breakout (px)', cfg.panBreakoutPx, 10, 200, 4, (v) => onPatch({ panBreakoutPx: v })),
      ),
    ),
    makeGroup(
      'Pinch, Rotate, Transform, QuickScale & Edge',
      makeRow(
        makeCheck('Pinch', cfg.enablePinch, (v) => onPatch({ enablePinch: v })),
        makeCheck('Rotate', cfg.enableRotate, (v) => onPatch({ enableRotate: v })),
        makeCheck('Pinch + Rotate simultaneous', cfg.pinchRotateSimultaneous, (v) => onPatch({ pinchRotateSimultaneous: v })),
        makeCheck('Unified transform', cfg.enableTransform, (v) => onPatch({ enableTransform: v })),
        makeCheck('QuickScale', cfg.enableQuickScale, (v) => onPatch({ enableQuickScale: v })),
        makeCheck('Edge Swipe', cfg.enableEdge, (v) => onPatch({ enableEdge: v })),
      ),
      makeGrid(
        makeSelect<EdgeSide>(
          'Edge Side',
          cfg.edgeSide,
          [
            ['left', 'left'],
            ['right', 'right'],
            ['top', 'top'],
            ['bottom', 'bottom'],
          ],
          (v) => onPatch({ edgeSide: v }),
        ),
      ),
    ),
  ]);

  container.append(sensorsSection, recognizersSection);
}
