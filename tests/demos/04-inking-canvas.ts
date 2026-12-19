import { attachSurface, hoverSensor, simultaneous } from '@gestures/dom';
import { createDelegatedInkBridge } from '@gestures/dom/helpers';
import { OneEuroFilter2D } from '@gestures/physics';
import { asyncRecognizer, tap, transform, withPalmGuard, type StrokePoint } from '@gestures/recognizers';
import { autoMount, el, mountDemoShell, type DemoCleanup } from './shared.js';

export function mount(root: HTMLElement): DemoCleanup {
  const shell = mountDemoShell(
    root,
    '04 · Stylus Drawing & Inking Canvas',
    'raw coalesced samples + OneEuroFilter2D + withPalmGuard(penOnly + allowMultiTouch) + 2F transform + 2F/3F tap undo/redo + hoverSensor + asyncRecognizer',
  );

  const wrap = el('div', { className: 'ink-wrap', id: 'ink-wrap' });
  const canvas = el('canvas', { className: 'ink-canvas', id: 'ink-canvas', width: 800, height: 380 });
  const cursor = el('div', { className: 'ink-cursor', id: 'ink-cursor' });
  wrap.append(canvas, cursor);
  shell.stage.append(wrap);

  const ctx2d = canvas.getContext('2d');
  const inkBridge = createDelegatedInkBridge(canvas);
  void inkBridge.attach();
  const filter = new OneEuroFilter2D({ minCutoff: 1.5, beta: 0.01 });

  let penOnly = false;
  let strokes = 0;
  let undoCount = 0;
  let redoCount = 0;
  let shapeCount = 0;
  let hoverCount = 0;
  let cam = { x: 0, y: 0, scale: 1, rot: 0 };
  let drawing = false;
  let lastPt: { x: number; y: number } | null = null;

  const sync = () => {
    shell.setStatus(`strokes=${strokes} · undo=${undoCount} · redo=${redoCount} · shapes=${shapeCount} · scale=${cam.scale.toFixed(2)}×`);
    shell.setState({ penOnly, strokes, undoCount, redoCount, shapeCount, hoverCount, cam: { ...cam } });
  };
  const shapeMatcher = asyncRecognizer<{ readonly kind: 'loop' }>({
    id: 'shape-loop',
    classify: async (pts: readonly StrokePoint[]) => {
      if (pts.length < 6) return null;
      const first = pts[0];
      const last = pts[pts.length - 1];
      if (!first || !last) return null;
      return Math.hypot(last.x - first.x, last.y - first.y) < 30 ? { kind: 'loop' } : null;
    },
    onRecognize: () => {
      shapeCount++;
      shell.log('asyncRecognizer -> closed loop');
      sync();
    },
  });

  const buildGestures = () =>
    withPalmGuard(
      simultaneous(
        transform({
          allowSinglePointerPan: false,
          onChange: (p) => {
            cam = { x: p.x, y: p.y, scale: p.scale, rot: p.rotationDeg };
            canvas.style.transform = `translate3d(${cam.x.toFixed(1)}px, ${cam.y.toFixed(1)}px, 0) scale(${cam.scale.toFixed(3)}) rotate(${cam.rot.toFixed(1)}deg)`;
            sync();
          },
        }),
        tap({
          taps: 2,
          pointers: 2,
          onRecognize: () => {
            undoCount++;
            shell.log('2F double-tap -> Undo');
            sync();
          },
        }),
        tap({
          taps: 2,
          pointers: 3,
          onRecognize: () => {
            redoCount++;
            shell.log('3F double-tap -> Redo');
            sync();
          },
        }),
        shapeMatcher,
      ),
      { penOnly, allowMultiTouchDuringCooldown: true, touchDeferralMs: 35 },
    );

  const handle = attachSurface(canvas, {
    sensors: [hoverSensor()],
    gestures: buildGestures(),
    onFrame: (frame) => {
      if (frame.kind !== 'direct') return;
      if (frame.phase === 'hover') {
        const pt = frame.changed[0];
        if (pt) {
          hoverCount++;
          cursor.style.opacity = '1';
          cursor.style.left = `${pt.x}px`;
          cursor.style.top = `${pt.y}px`;
          sync();
        }
        return;
      }
      if (frame.active.length === 1) {
        const c = frame.active[0];
        if (!c || (penOnly && c.deviceKind === 'touch')) return;
        if (frame.phase === 'down') {
          drawing = true;
          filter.reset();
          lastPt = { x: c.x, y: c.y };
          strokes++;
          sync();
        } else if (drawing && frame.phase === 'move' && ctx2d) {
          if (frame.nativeEvent && 'pointerId' in frame.nativeEvent) {
            inkBridge.update(frame.nativeEvent as PointerEvent, '#14181f', Math.max(2, (c.pressure || 0.5) * 6));
          }
          for (const sample of frame.coalesced) {
            const pt = filter.filter({ x: sample.x, y: sample.y, timeStamp: sample.timeStamp });
            if (lastPt) {
              ctx2d.beginPath();
              ctx2d.strokeStyle = sample.isEraser ? '#fffdf8' : '#14181f';
              ctx2d.lineWidth = Math.max(1.5, (sample.pressure || 0.5) * 6);
              ctx2d.moveTo(lastPt.x, lastPt.y);
              ctx2d.lineTo(pt.x, pt.y);
              ctx2d.stroke();
            }
            lastPt = { x: pt.x, y: pt.y };
          }
        }
      } else if (frame.phase === 'up' || frame.phase === 'cancel') {
        drawing = false;
        lastPt = null;
      }
    },
  });

  const penOnlyBtn = el('button', { id: 'btn-pen-only', 'aria-pressed': 'false' }, 'Pen-Only Mode');
  penOnlyBtn.addEventListener('click', () => {
    penOnly = !penOnly;
    penOnlyBtn.setAttribute('aria-pressed', String(penOnly));
    handle.update({ gestures: buildGestures() });
    sync();
  });
  shell.controls.append(penOnlyBtn);
  sync();

  return () => {
    inkBridge.dispose();
    handle.dispose();
  };
}

autoMount(mount);
