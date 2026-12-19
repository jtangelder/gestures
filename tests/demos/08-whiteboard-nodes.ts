import {
  attachSurface,
  exclusive,
  simultaneous,
  standardPlugins,
  type GestureHandle,
} from '@gestures/dom';
import { elementProjector } from '@gestures/dom/projectors';
import { pan, rotate, tap, transform } from '@gestures/recognizers';
import { autoMount, el, mountDemoShell, type DemoCleanup } from './shared.js';

interface StickyNote {
  id: string;
  x: number;
  y: number;
  rot: number;
  text: string;
  editing: boolean;
}

export function mount(root: HTMLElement): DemoCleanup {
  const shell = mountDemoShell(
    root,
    '08 · Infinite Whiteboard & Node Graph',
    'nested attachSurface (canvas transform + child node pan/rotate/double-tap edit) + 1F->2F escalation + tool-mode update()',
  );

  const viewport = el('div', { className: 'wb-viewport', id: 'wb-viewport', tabindex: 0 });
  const world = el('div', { className: 'wb-world', id: 'wb-world' });
  viewport.append(world);
  shell.stage.append(viewport);

  let tool: 'select' | 'hand' = 'select';
  let cam = { x: 0, y: 0, scale: 1 };
  const notes: StickyNote[] = [
    { id: 'note-1', x: 60, y: 50, rot: 0, text: 'Double-tap to edit', editing: false },
    { id: 'note-2', x: 260, y: 120, rot: -4, text: 'Pinch me -> escalates to canvas', editing: false },
  ];
  const handles: GestureHandle[] = [];
  const exitEditors: Array<(target?: EventTarget | null) => void> = [];

  const sync = () => {
    world.style.transform = `translate3d(${cam.x.toFixed(1)}px, ${cam.y.toFixed(1)}px, 0) scale(${cam.scale.toFixed(3)})`;
    shell.setStatus(`tool=${tool} · cam=(${Math.round(cam.x)},${Math.round(cam.y)}) ${cam.scale.toFixed(2)}×`);
    shell.setState({ tool, cam: { ...cam }, notes: notes.map((n) => ({ ...n })) });
  };

  const buildCanvasGestures = () =>
    transform({
      allowSinglePointerPan: tool === 'hand',
      allowRotate: false,
      minScale: 0.35,
      maxScale: 3,
      origin: 'top-left',
      getState: () => ({ x: cam.x, y: cam.y, scale: cam.scale, rotationRad: 0 }),
      onChange: (p) => {
        cam = { x: p.x, y: p.y, scale: p.scale };
        sync();
      },
    });

  const canvasHandle = attachSurface(viewport, {
    projector: elementProjector(viewport),
    gestures: buildCanvasGestures(),
  });
  handles.push(canvasHandle);

  // Tapping anywhere outside an editing note exits edit mode cleanly (works for touch & mouse)
  const onViewportPointerDown = (e: PointerEvent) => {
    for (const exitIfOutside of exitEditors) exitIfOutside(e.target);
  };
  viewport.addEventListener('pointerdown', onViewportPointerDown, { capture: true });

  const nodeUpdaters: Array<() => void> = [];

  for (const note of notes) {
    const body = el('div', { className: 'wb-node-text', contenteditable: 'false', id: `${note.id}-text` }, note.text);
    const nodeEl = el('div', { className: 'wb-node', id: note.id, 'data-editing': 'false' }, el('strong', {}, note.id), body);
    const paintNote = () => {
      nodeEl.style.transform = `translate3d(${note.x.toFixed(1)}px, ${note.y.toFixed(1)}px, 0) rotate(${note.rot.toFixed(1)}deg)`;
    };
    paintNote();
    world.append(nodeEl);

    const setEditing = (next: boolean) => {
      if (note.editing === next) return;
      note.editing = next;
      body.setAttribute('contenteditable', String(next));
      nodeEl.setAttribute('data-editing', String(next));
      if (next) {
        body.focus();
      } else {
        note.text = body.textContent ?? '';
        if (document.activeElement === body) body.blur();
        window.getSelection()?.removeAllRanges();
      }
      nodeHandle.update({ gestures: buildNodeGestures() });
      shell.log(`${note.id} editing=${note.editing}`);
      sync();
    };

    const buildNodeGestures = () => {
      const movable = tool === 'select' && !note.editing;
      return simultaneous(
        pan({
          id: `${note.id}-pan`,
          axis: 'both',
          enabled: movable,
          onChange: (p) => {
            note.x += p.deltaX / cam.scale;
            note.y += p.deltaY / cam.scale;
            paintNote();
            sync();
          },
        }),
        rotate({
          id: `${note.id}-rotate`,
          enabled: movable,
          onChange: (p) => {
            note.rot += p.deltaRotationRad * (180 / Math.PI);
            paintNote();
            sync();
          },
        }),
        exclusive(
          tap({
            id: `${note.id}-dtap`,
            taps: 2,
            onRecognize: () => {
              setEditing(!note.editing);
            },
          }),
          tap({
            id: `${note.id}-tap`,
            taps: 1,
            onRecognize: () => {
              shell.log(`selected ${note.id}`);
            },
          }),
        ),
      );
    };

    const nodeHandle = attachSurface(nodeEl, {
      plugins: standardPlugins(),
      gestures: buildNodeGestures(),
    });
    handles.push(nodeHandle);
    nodeUpdaters.push(() => nodeHandle.update({ gestures: buildNodeGestures() }));
    exitEditors.push((target) => {
      if (note.editing && (!(target instanceof Node) || !nodeEl.contains(target))) {
        setEditing(false);
      }
    });

    body.addEventListener('blur', () => setEditing(false));
    body.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' || (e.key === 'Enter' && !e.shiftKey)) {
        e.preventDefault();
        setEditing(false);
      }
    });
  }

  const toolBtn = el('button', { id: 'btn-tool', 'aria-pressed': 'false' }, 'Tool: Select');
  toolBtn.addEventListener('click', () => {
    for (const exitIfOutside of exitEditors) exitIfOutside(null);
    tool = tool === 'select' ? 'hand' : 'select';
    toolBtn.textContent = tool === 'hand' ? 'Tool: Hand' : 'Tool: Select';
    toolBtn.setAttribute('aria-pressed', String(tool === 'hand'));
    canvasHandle.update({ gestures: buildCanvasGestures() });
    for (const u of nodeUpdaters) u();
    sync();
  });
  shell.controls.append(toolBtn);
  sync();

  return () => {
    viewport.removeEventListener('pointerdown', onViewportPointerDown, { capture: true });
    for (const h of handles) h.dispose();
  };
}

autoMount(mount);
