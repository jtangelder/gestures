import { attachSurface, hoverSensor, simultaneous } from '@gestures/dom';
import { createDelegatedInkBridge } from '@gestures/dom/helpers';
import { elementProjector } from '@gestures/dom/projectors';
import { OneEuroFilter2D } from '@gestures/physics';
import { asyncRecognizer, tap, transform, withPalmGuard, type StrokePoint } from '@gestures/recognizers';
import { autoMount, el, mountDemoShell, type DemoCleanup } from './shared.js';

interface InkSegment {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly width: number;
  readonly eraser: boolean;
}

export function mount(root: HTMLElement): DemoCleanup {
  const shell = mountDemoShell(
    root,
    '04 · Stylus Drawing & Inking Canvas',
    'raw coalesced samples + OneEuroFilter2D + withPalmGuard(penOnly + allowMultiTouch) + 2F transform + 2F/3F tap undo/redo + hoverSensor + asyncRecognizer',
  );

  const wrap = el('div', { className: 'ink-wrap', id: 'ink-wrap' });
  const canvas = el('canvas', { className: 'ink-canvas', id: 'ink-canvas' });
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
  let activeStroke: InkSegment[] = [];
  const history: InkSegment[][] = [];
  const undone: InkSegment[][] = [];
  let cssWidth = 0;
  let cssHeight = 0;

  const paintSegment = (seg: InkSegment) => {
    if (!ctx2d) return;
    ctx2d.beginPath();
    ctx2d.lineCap = 'round';
    ctx2d.lineJoin = 'round';
    ctx2d.strokeStyle = seg.eraser ? '#fffdf8' : '#14181f';
    ctx2d.lineWidth = seg.width;
    ctx2d.moveTo(seg.x0, seg.y0);
    ctx2d.lineTo(seg.x1, seg.y1);
    ctx2d.stroke();
  };

  const redraw = () => {
    if (!ctx2d) return;
    ctx2d.clearRect(0, 0, cssWidth, cssHeight);
    for (const stroke of history) {
      for (const seg of stroke) paintSegment(seg);
    }
    for (const seg of activeStroke) paintSegment(seg);
  };

  const resizeCanvas = () => {
    const rect = wrap.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (canvas.width === targetW && canvas.height === targetH && cssWidth === w && cssHeight === h) return;
    cssWidth = w;
    cssHeight = h;
    canvas.width = targetW;
    canvas.height = targetH;
    ctx2d?.setTransform(dpr, 0, 0, dpr, 0, 0);
    redraw();
  };

  resizeCanvas();
  const resizeObserver = new ResizeObserver(() => resizeCanvas());
  resizeObserver.observe(wrap);

  const toCanvasPt = (x: number, y: number): { x: number; y: number } => {
    const dx = x - cam.x;
    const dy = y - cam.y;
    if (cam.rot === 0) return { x: dx / cam.scale, y: dy / cam.scale };
    const rad = (-cam.rot * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    return {
      x: (dx * cos - dy * sin) / cam.scale,
      y: (dx * sin + dy * cos) / cam.scale,
    };
  };

  const sync = () => {
    shell.setStatus(`strokes=${strokes} · undo=${undoCount} · redo=${redoCount} · shapes=${shapeCount} · scale=${cam.scale.toFixed(2)}×`);
    shell.setState({
      penOnly,
      strokes,
      undoCount,
      redoCount,
      shapeCount,
      hoverCount,
      cam: { ...cam },
      lastPt: lastPt ? { ...lastPt } : null,
      canvasSize: { cssWidth, cssHeight, width: canvas.width, height: canvas.height },
    });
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
          origin: 'top-left',
          getState: () => ({ x: cam.x, y: cam.y, scale: cam.scale, rotationRad: (cam.rot * Math.PI) / 180 }),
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
            const popped = history.pop();
            if (popped) {
              undone.push(popped);
              redraw();
            }
            shell.log('2F double-tap -> Undo');
            sync();
          },
        }),
        tap({
          taps: 2,
          pointers: 3,
          onRecognize: () => {
            redoCount++;
            const restored = undone.pop();
            if (restored) {
              history.push(restored);
              redraw();
            }
            shell.log('3F double-tap -> Redo');
            sync();
          },
        }),
        shapeMatcher,
      ),
      { penOnly, allowMultiTouchDuringCooldown: true, touchDeferralMs: 35 },
    );

  const finishStroke = () => {
    if (activeStroke.length > 0) {
      history.push(activeStroke);
      undone.length = 0;
      activeStroke = [];
    }
    drawing = false;
    lastPt = null;
  };

  const handle = attachSurface(wrap, {
    projector: elementProjector(wrap),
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
          activeStroke = [];
          filter.reset();
          lastPt = toCanvasPt(c.x, c.y);
          strokes++;
          sync();
        } else if (drawing && frame.phase === 'move' && ctx2d) {
          if (frame.nativeEvent && 'pointerId' in frame.nativeEvent) {
            inkBridge.update(frame.nativeEvent as PointerEvent, '#14181f', Math.max(2, (c.pressure || 0.5) * 6));
          }
          for (const sample of frame.coalesced) {
            const raw = toCanvasPt(sample.x, sample.y);
            const pt = filter.filter({ x: raw.x, y: raw.y, timeStamp: sample.timeStamp });
            if (lastPt) {
              const seg: InkSegment = {
                x0: lastPt.x,
                y0: lastPt.y,
                x1: pt.x,
                y1: pt.y,
                width: Math.max(1.5, (sample.pressure || 0.5) * 6),
                eraser: sample.isEraser,
              };
              activeStroke.push(seg);
              paintSegment(seg);
            }
            lastPt = { x: pt.x, y: pt.y };
          }
          sync();
        }
      } else if (frame.phase === 'up' || frame.phase === 'cancel' || frame.active.length >= 2) {
        finishStroke();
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
    resizeObserver.disconnect();
    inkBridge.dispose();
    handle.dispose();
  };
}

autoMount(mount);
