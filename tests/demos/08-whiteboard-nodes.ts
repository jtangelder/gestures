/**
 * 08 · Infinite Whiteboard & Node Graph — nested Surfaces with cross-tree arbitration.
 *
 * Key API concepts:
 * - Nested `attachSurface`: a canvas `transform` on the viewport, with child note Surfaces inside it.
 * - **Coordinator** **Subtree Escalation**: a 1-finger note drag is preempted by the canvas's
 *   2-finger transform when a second finger lands — no `stopPropagation()` involved.
 * - `handle.update({ gestures })` to swap recognizer configuration live (tool mode, edit mode).
 * - `enabled` flags to switch recognizers off without detaching the Surface.
 * - `exclusive(doubleTap, singleTap)` priority so a double-tap doesn't also fire a single tap.
 * - `elementProjector` + `transform({ origin, getState })` for a `transform-origin: 0 0` camera.
 */
import { attachSurface, exclusive, simultaneous, standardPlugins, type GestureHandle } from '@gestures/dom';
import { elementProjector } from '@gestures/dom/projectors';
import { pan, rotate, tap, transform } from '@gestures/recognizers';
import { autoMount, el, log, report, setStatus, type DemoCleanup } from './shared.js';

interface StickyNote {
  id: string;
  x: number;
  y: number;
  rot: number;
  text: string;
  editing: boolean;
}

export function mount(root: HTMLElement, controls: HTMLElement): DemoCleanup {
  // --- DOM setup & demo state ---

  const viewport = el('div', { className: 'wb-viewport', id: 'wb-viewport', role: 'region', 'aria-label': 'Whiteboard canvas', tabindex: 0 });
  const world = el('div', { className: 'wb-world', id: 'wb-world' });
  viewport.append(world);
  root.append(viewport);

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
    setStatus(`tool=${tool} · cam=(${Math.round(cam.x)},${Math.round(cam.y)}) ${cam.scale.toFixed(2)}×`);
    report({ tool, cam: { ...cam }, notes: notes.map((n) => ({ ...n })) });
  };

  // --- Gestures: canvas (parent Surface) ---
  // Rebuilt on tool change: in 'select' mode one finger/mouse is left for the notes and the canvas
  // only pans/zooms with 2 fingers, trackpad, or wheel; in 'hand' mode one pointer pans the canvas.
  const buildCanvasGestures = () =>
    transform({
      allowSinglePointerPan: tool === 'hand',
      allowRotate: false,
      minScale: 0.35,
      maxScale: 3,
      // Matches `.wb-world`'s `transform-origin: 0 0` so pinch zoom stays pinned under the fingers.
      origin: 'top-left',
      // Seeds the recognizer from our camera at gesture start, keeping app state the source of truth.
      getState: () => ({ x: cam.x, y: cam.y, scale: cam.scale, rotationRad: 0 }),
      // `p` is the absolute next pose (not a delta), so it replaces the camera directly.
      onChange: (p) => {
        cam = { x: p.x, y: p.y, scale: p.scale };
        sync();
      },
    });

  const canvasHandle = attachSurface(viewport, {
    // Element-local coordinates (rect cached off the hot path) for focal-point math.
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
    // --- DOM setup: note ---
    const body = el('div', { className: 'wb-node-text', contenteditable: 'false', id: `${note.id}-text` }, note.text);
    const noteLabel = () => `${note.id}: ${note.text}. Press Enter to edit or arrow keys to move.`;
    const nodeEl = el(
      'div',
      {
        className: 'wb-node',
        id: note.id,
        role: 'group',
        tabindex: 0,
        'aria-label': noteLabel(),
        'data-editing': 'false',
      },
      el('strong', {}, note.id),
      body,
    );
    const paintNote = () => {
      nodeEl.style.transform = `translate3d(${note.x.toFixed(1)}px, ${note.y.toFixed(1)}px, 0) rotate(${note.rot.toFixed(1)}deg)`;
    };
    nodeEl.addEventListener('keydown', (e) => {
      if (note.editing) return;
      if (e.key === 'Enter' && e.target === nodeEl) {
        e.preventDefault();
        setEditing(true);
        return;
      }
      const step = e.shiftKey ? 40 : 10;
      if (e.key === 'ArrowLeft') note.x -= step;
      else if (e.key === 'ArrowRight') note.x += step;
      else if (e.key === 'ArrowUp') note.y -= step;
      else if (e.key === 'ArrowDown') note.y += step;
      else return;
      e.preventDefault();
      paintNote();
      sync();
    });
    paintNote();
    world.append(nodeEl);

    const setEditing = (next: boolean) => {
      if (note.editing === next) return;
      note.editing = next;
      body.setAttribute('contenteditable', String(next));
      nodeEl.setAttribute('data-editing', String(next));
      if (next) {
        body.setAttribute('role', 'textbox');
        body.setAttribute('aria-multiline', 'true');
        body.setAttribute('aria-label', `${note.id} text`);
        body.focus();
      } else {
        body.removeAttribute('role');
        body.removeAttribute('aria-multiline');
        body.removeAttribute('aria-label');
        note.text = body.textContent ?? '';
        nodeEl.setAttribute('aria-label', noteLabel());
        if (document.activeElement === body) body.blur();
        window.getSelection()?.removeAllRanges();
      }
      // Rebuild so pan/rotate are disabled while editing (drags select text instead of moving).
      nodeHandle.update({ gestures: buildNodeGestures() });
      log(`${note.id} editing=${note.editing}`);
      sync();
    };

    // --- Gestures: note (child Surface) ---
    const buildNodeGestures = () => {
      const movable = tool === 'select' && !note.editing;
      // `simultaneous`: a note can be dragged and twisted at once; taps are evaluated alongside.
      return simultaneous(
        pan({
          id: `${note.id}-pan`,
          axis: 'both',
          enabled: movable,
          acceptWheel: false,
          // Deltas arrive in screen px; divide by camera scale to move in world units.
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
        // Priority order: the single tap waits until the double-tap fails, so a double-tap
        // toggles edit mode without also logging a selection.
        exclusive(
          tap({
            id: `${note.id}-dtap`,
            taps: 2,
            enabled: !note.editing,
            onRecognize: () => {
              setEditing(true);
            },
          }),
          tap({
            id: `${note.id}-tap`,
            taps: 1,
            onRecognize: () => {
              for (const n of world.querySelectorAll<HTMLElement>('.wb-node')) {
                n.dataset['selected'] = String(n === nodeEl);
              }
              log(`selected ${note.id}`);
            },
          }),
        ),
      );
    };

    const nodeHandle = attachSurface(nodeEl, {
      // Already the attachSurface default; listed to make explicit that the coordinator plugin
      // registers this child with the per-document Coordinator, enabling 1F -> 2F escalation to the canvas.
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
        nodeEl.focus();
      }
    });
  }

  // --- Controls ---
  // Tool switch: `update()` swaps recognizers in place on the existing Surfaces (no re-attach).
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
  controls.append(toolBtn);
  sync();

  return () => {
    viewport.removeEventListener('pointerdown', onViewportPointerDown, { capture: true });
    for (const h of handles) h.dispose();
  };
}

autoMount(mount);
