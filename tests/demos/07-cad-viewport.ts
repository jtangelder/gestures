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
import { pan, pinch, rotate, tap } from '@gestures/recognizers';
import { autoMount, clamp, el, log, report, setStatus, type DemoCleanup } from './shared.js';

export function mount(root: HTMLElement, controls: HTMLElement): DemoCleanup {
  // --- DOM setup & demo state ---

  const stage = el('div', { className: 'cad-stage', id: 'cad-stage', role: 'region', tabindex: 0, 'aria-label': '3D viewport' });
  const cube = el('div', { className: 'cad-cube', id: 'cad-cube' }, 'CAD Mesh');
  stage.append(cube);
  root.append(stage);

  let yaw = 20;
  let pitch = -15;
  let roll = 0;
  let tx = 0;
  let ty = 0;
  let zoom = 1;
  let ctxMenuCount = 0;
  let hoverMoves = 0;

  const cubeProj = planarHomographyProjector(cube);

  const render = () => {
    cube.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${zoom.toFixed(3)}) rotateX(${pitch.toFixed(1)}deg) rotateY(${yaw.toFixed(1)}deg) rotateZ(${roll.toFixed(1)}deg)`;
    cubeProj.invalidate();
    setStatus(
      `yaw=${Math.round(yaw)}° pitch=${Math.round(pitch)}° roll=${Math.round(roll)}° pan=(${Math.round(tx)},${Math.round(ty)}) zoom=${zoom.toFixed(2)}×`,
    );
    report({ yaw, pitch, roll, tx, ty, zoom, ctxMenuCount, hoverMoves });
  };

  const resetView = () => {
    yaw = 20;
    pitch = -15;
    roll = 0;
    tx = 0;
    ty = 0;
    zoom = 1;
    log('reset view');
    render();
  };

  // `suppressRightDragContextMenu` (below) only cancels the menu that follows a right-button *drag*.
  // A plain right-click still reaches this listener un-prevented, so app context menus keep working.
  stage.addEventListener('contextmenu', (ev) => {
    if (!ev.defaultPrevented) {
      ctxMenuCount++;
      ev.preventDefault();
      log(`contextmenu preserved #${ctxMenuCount}`);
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
    // `simultaneous`: desktop button pans and touch multi-finger controls coexist without interfering.
    gestures: simultaneous(
      pan({
        id: 'orbit',
        buttons: [0],
        // Cap at 1 pointer so a 2-finger touch gesture (pan/pinch/twist) doesn't also orbit.
        maxPointers: 1,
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
        // Opt out of indirect and semantic input so wheel/lock/arrow deltas only drive orbit.
        acceptWheel: false,
        acceptDelta: false,
        acceptSemantic: false,
        onChange: (p) => {
          // `buttons` filters mouse buttons only; guard deviceKind so touch uses 2-finger truck instead.
          if (p.deviceKind !== 'mouse') return;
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
        acceptSemantic: false,
        onChange: (p) => {
          if (p.deviceKind !== 'mouse') return;
          roll += p.deltaX * 0.5;
          render();
        },
      }),
      // Touch alternative to middle-drag: drag with two fingers to pan/truck the view.
      pan({
        id: 'truck-touch',
        pointers: 2,
        acceptWheel: false,
        acceptDelta: false,
        acceptSemantic: false,
        onChange: (p) => {
          tx += p.deltaX;
          ty += p.deltaY;
          render();
        },
      }),
      // Touch alternative to right-drag: twist with two fingers to roll the camera.
      rotate({
        id: 'roll-touch',
        onChange: (p) => {
          roll += (p.deltaRotationRad * 180) / Math.PI;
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
      // Quick double-tap anywhere resets the camera to the default angle and zoom.
      tap({
        id: 'reset-dtap',
        taps: 2,
        onRecognize: resetView,
      }),
    ),
    // `onFrame` observes raw Input Frames: here, hover frames from `hoverSensor()`.
    onFrame: (f) => {
      if (f.kind === 'direct' && f.phase === 'hover') {
        hoverMoves++;
      }
    },
  });

  // Also test planarHomographyProjector on the 3D-tilted cube face.
  // Using `tap` (not `pan`) lets drags starting directly on the cube orbit the camera cleanly while
  // tapping the face still resolves hit coordinates in the tilted face's own plane.
  const cubeHandle = attachSurface(cube, {
    projector: cubeProj,
    gestures: tap({
      id: 'cube-face',
      onRecognize: (p) => log(`cube face hit via homography (${Math.round(p.x)}, ${Math.round(p.y)})`),
    }),
  });

  // --- Controls ---
  const lockBtn = el('button', { id: 'btn-lock' }, 'Pointer Lock Fly');
  const resetBtn = el('button', { id: 'btn-reset' }, 'Reset View');
  // Pointer Lock must be requested from a user gesture; the helper handles browser quirks/fallbacks.
  lockBtn.addEventListener('click', () => {
    void requestSmartPointerLock(stage).catch(() => log('pointerLock rejected'));
  });
  resetBtn.addEventListener('click', resetView);
  controls.append(lockBtn, resetBtn);
  render();

  return () => {
    cubeHandle.dispose();
    handle.dispose();
  };
}

autoMount(mount);
