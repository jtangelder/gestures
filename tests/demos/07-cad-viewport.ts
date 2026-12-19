/**
 * 07 · CAD Viewport — desktop-class mouse/trackpad camera controls on a single Surface.
 *
 * Key API concepts:
 * - `buttons`: three `pan` recognizers split by mouse button (L = orbit, M = truck, R = roll).
 * - `simultaneous(...)` so each button's pan (and trackpad `pinch`) runs independently.
 * - Opt-in **Sensors**: `pointerLockSensor()` (relative deltas) and `hoverSensor()` (hover frames).
 * - **Surface Policy** options via `standardPlugins({ surfacePolicy })` to tame middle/right/side buttons.
 * - `acceptWheel` / `acceptDelta`: routing **Indirect Manipulation** frames to the orbit pan only.
 * - `planarHomographyProjector` for hit-testing a 3D-transformed element.
 */
import { attachSurface, hoverSensor, pointerLockSensor, simultaneous, standardPlugins, standardSensors } from '@gestures/dom';
import { requestSmartPointerLock } from '@gestures/dom/helpers';
import { planarHomographyProjector } from '@gestures/dom/projectors';
import { pan, pinch } from '@gestures/recognizers';
import { autoMount, clamp, el, mountDemoShell, type DemoCleanup } from './shared.js';

export function mount(root: HTMLElement): DemoCleanup {
  // --- DOM setup & demo state ---
  const shell = mountDemoShell(root, '07 · 3D Turntable / CAD Viewport', 'Mouse-button camera controls for a 3D viewport.', {
    about: 'A desktop-style 3D viewport where each mouse button controls the camera differently, like in CAD or Blender.',
    gestures: [
      { name: 'Left-drag', how: 'orbit the model' },
      { name: 'Middle-drag', how: 'pan the view' },
      { name: 'Right-drag', how: 'roll the camera; a plain right-click still opens the context menu' },
      { name: 'Scroll or trackpad pinch', how: 'zoom in and out' },
      { name: 'Pointer Lock Fly button', how: 'capture the mouse for unlimited movement; press Esc to release' },
      { name: 'Reset View button', how: 'return to the starting camera' },
    ],
  });

  const stage = el('div', { className: 'cad-stage', id: 'cad-stage', tabindex: 0, 'aria-label': '3D viewport' });
  const cube = el('div', { className: 'cad-cube', id: 'cad-cube' }, 'CAD Mesh');
  stage.append(cube);
  shell.stage.append(stage);

  let yaw = 20;
  let pitch = -15;
  let roll = 0;
  let tx = 0;
  let ty = 0;
  let zoom = 1;
  let ctxMenuCount = 0;
  let hoverMoves = 0;

  const render = () => {
    cube.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${zoom.toFixed(3)}) rotateX(${pitch.toFixed(1)}deg) rotateY(${yaw.toFixed(1)}deg) rotateZ(${roll.toFixed(1)}deg)`;
    shell.setStatus(
      `yaw=${Math.round(yaw)}° pitch=${Math.round(pitch)}° roll=${Math.round(roll)}° pan=(${Math.round(tx)},${Math.round(ty)}) zoom=${zoom.toFixed(2)}×`,
    );
    shell.setState({ yaw, pitch, roll, tx, ty, zoom, ctxMenuCount, hoverMoves });
  };

  // `suppressRightDragContextMenu` (below) only cancels the menu that follows a right-button *drag*.
  // A plain right-click still reaches this listener un-prevented, so app context menus keep working.
  stage.addEventListener('contextmenu', (ev) => {
    if (!ev.defaultPrevented) {
      ctxMenuCount++;
      ev.preventDefault();
      shell.log(`contextmenu preserved #${ctxMenuCount}`);
      render();
    }
  });

  // --- Gestures ---
  const handle = attachSurface(stage, {
    // attachSurface already includes standardSensors(); same-ID entries merge, and the two opt-in
    // sensors are added: relative mouse deltas while pointer-locked, and hover (no button) frames.
    sensors: [...standardSensors(), pointerLockSensor(), hoverSensor()],
    // Overrides the default surface-policy plugin so non-primary buttons don't trigger browser UI.
    plugins: standardPlugins({
      surfacePolicy: { suppressMiddleClickAutoscroll: true, suppressRightDragContextMenu: true, suppressSideButtonNavigation: true },
    }),
    // `simultaneous`: the button filters already make these mutually exclusive in practice, and
    // pinch must coexist with any of them, so no priority ordering is needed.
    gestures: simultaneous(
      pan({
        id: 'orbit',
        buttons: [0],
        // Orbit is also the target for trackpad two-finger scroll (wheel) and pointer-lock deltas.
        acceptWheel: true,
        acceptDelta: true,
        // `deltaX/deltaY` are per-frame increments, so they map directly onto angle accumulators.
        onChange: (p) => {
          yaw += p.deltaX * 0.6;
          pitch = clamp(pitch - p.deltaY * 0.6, -85, 85);
          render();
        },
      }),
      pan({
        id: 'truck',
        buttons: [1],
        // Opt out of indirect input so wheel/lock deltas aren't applied twice (orbit handles them).
        acceptWheel: false,
        acceptDelta: false,
        onChange: (p) => {
          tx += p.deltaX;
          ty += p.deltaY;
          render();
        },
      }),
      pan({
        id: 'roll',
        buttons: [2],
        acceptWheel: false,
        acceptDelta: false,
        onChange: (p) => {
          roll += p.deltaX * 0.5;
          render();
        },
      }),
      // Trackpad pinch / Safari GestureEvent / two-finger touch; `deltaScale` is multiplicative per frame.
      pinch({
        onChange: (p) => {
          zoom = clamp(zoom * p.deltaScale, 0.3, 4);
          render();
        },
      }),
    ),
    // `onFrame` observes raw Input Frames: here, hover frames from `hoverSensor()`.
    onFrame: (f) => {
      if (f.kind === 'direct' && f.phase === 'hover') {
        hoverMoves++;
      }
    },
  });

  // Also test planarHomographyProjector on the 3D-tilted cube face
  // The projector inverts the cube's 3D CSS transform so coordinates are in the face's own plane.
  const cubeProj = planarHomographyProjector(cube);
  const cubeHandle = attachSurface(cube, {
    projector: cubeProj,
    gestures: pan({ id: 'cube-face', buttons: [0], onStart: () => shell.log('cube face hit via homography') }),
  });

  // --- Controls ---
  const lockBtn = el('button', { id: 'btn-lock' }, 'Pointer Lock Fly');
  const resetBtn = el('button', { id: 'btn-reset' }, 'Reset View');
  // Pointer Lock must be requested from a user gesture; the helper handles browser quirks/fallbacks.
  lockBtn.addEventListener('click', () => {
    void requestSmartPointerLock(stage).catch(() => shell.log('pointerLock rejected'));
  });
  resetBtn.addEventListener('click', () => {
    yaw = 20;
    pitch = -15;
    roll = 0;
    tx = 0;
    ty = 0;
    zoom = 1;
    render();
  });
  shell.controls.append(lockBtn, resetBtn);
  render();

  return () => {
    cubeHandle.dispose();
    handle.dispose();
  };
}

autoMount(mount);
