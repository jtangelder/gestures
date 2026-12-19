import {
  attachSurface,
  hoverSensor,
  pointerLockSensor,
  simultaneous,
  standardPlugins,
  standardSensors,
} from '@gestures/dom';
import { requestSmartPointerLock } from '@gestures/dom/helpers';
import { planarHomographyProjector } from '@gestures/dom/projectors';
import { pan, pinch } from '@gestures/recognizers';
import { autoMount, clamp, el, mountDemoShell, type DemoCleanup } from './shared.js';

export function mount(root: HTMLElement): DemoCleanup {
  const shell = mountDemoShell(
    root,
    '07 · 3D Turntable / CAD Viewport',
    'multi-button pan (L=orbit, M=pan, R=roll) + right-drag contextmenu policy + pointerLockSensor + trackpad pinch + planarHomographyProjector',
  );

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
    shell.setStatus(`yaw=${Math.round(yaw)}° pitch=${Math.round(pitch)}° roll=${Math.round(roll)}° pan=(${Math.round(tx)},${Math.round(ty)}) zoom=${zoom.toFixed(2)}×`);
    shell.setState({ yaw, pitch, roll, tx, ty, zoom, ctxMenuCount, hoverMoves });
  };

  stage.addEventListener('contextmenu', (ev) => {
    if (!ev.defaultPrevented) {
      ctxMenuCount++;
      ev.preventDefault();
      shell.log(`contextmenu preserved #${ctxMenuCount}`);
      render();
    }
  });

  const handle = attachSurface(stage, {
    sensors: [...standardSensors(), pointerLockSensor(), hoverSensor()],
    plugins: standardPlugins({
      surfacePolicy: {
        suppressMiddleClickAutoscroll: true,
        suppressRightDragContextMenu: true,
        suppressSideButtonNavigation: true,
      },
    }),
    gestures: simultaneous(
      pan({
        id: 'orbit',
        buttons: [0],
        acceptWheel: true,
        acceptDelta: true,
        onChange: (p) => {
          yaw += p.deltaX * 0.6;
          pitch = clamp(pitch - p.deltaY * 0.6, -85, 85);
          render();
        },
      }),
      pan({
        id: 'truck',
        buttons: [1],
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
      pinch({
        onChange: (p) => {
          zoom = clamp(zoom * p.deltaScale, 0.3, 4);
          render();
        },
      }),
    ),
    onFrame: (f) => {
      if (f.kind === 'direct' && f.phase === 'hover') {
        hoverMoves++;
      }
    },
  });

  // Also test planarHomographyProjector on the 3D-tilted cube face
  const cubeProj = planarHomographyProjector(cube);
  const cubeHandle = attachSurface(cube, {
    projector: cubeProj,
    gestures: pan({
      id: 'cube-face',
      buttons: [0],
      onStart: () => shell.log('cube face hit via homography'),
    }),
  });

  const lockBtn = el('button', { id: 'btn-lock' }, 'Pointer Lock Fly');
  const resetBtn = el('button', { id: 'btn-reset' }, 'Reset View');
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
