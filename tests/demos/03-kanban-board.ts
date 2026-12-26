/**
 * 03 · Kanban Board (Scrollable Columns + Nested Reorder)
 *
 * Demonstrates nested Surfaces arbitrated by the Coordinator (no `stopPropagation()`):
 * - Outer board: horizontal `pan({ axis: 'x' })` whose `canConsume` stops at the travel limits,
 *   so unconsumed deltas are yielded (Boundary Handoff) instead of absorbed.
 * - Inner cards: `sequence(hold(), pan())` — the drag only unlocks after a short hold, so quick
 *   horizontal swipes over a card still scroll the board.
 * - `touchActionMode: 'pan-y'` keeps native vertical page/column scrolling on both Surfaces.
 * - `selectionArbiterPlugin({ handleSelector })` lets the inline `<input>` keep native text editing
 *   while the drag handle always starts gestures; `viewportStabilizerPlugin()` absorbs keyboard shifts.
 * - `handle.adopt()` after reparenting a card into a new column.
 */
import { attachSurface, selectionArbiterPlugin, sequence, viewportStabilizerPlugin, type GestureHandle } from '@gestures/dom';
import { createMotion, withPhysics } from '@gestures/physics/motion';
import { hold, pan } from '@gestures/recognizers';
import { autoMount, clamp, el, log, report, setStatus, type DemoCleanup } from './shared.js';

/** Approximate column pitch (px) used to turn a drop offset into a column delta. */
const COLUMN_WIDTH_PX = 252;

export function mount(root: HTMLElement): DemoCleanup {
  // --- DOM setup ---

  const board = el('div', { className: 'kanban-board', id: 'kanban-board' });
  const track = el('div', { className: 'kanban-track', id: 'kanban-track' });
  board.append(track);
  root.append(board);

  const cols = ['Todo', 'Doing', 'Done'].map((name, ci) => {
    const col = el('section', { className: 'kanban-col', id: `col-${ci}`, 'data-col': String(ci), 'aria-label': name }, el('strong', {}, name));
    track.append(col);
    return col;
  });

  const handles: GestureHandle[] = [];
  let minBoardX = -200;
  let boardScrollX = 0;
  let moves = 0;

  const updateState = () => {
    const layout = cols.map((col) => [...col.querySelectorAll('.kanban-card')].map((n) => n.id));
    setStatus(`Board x=${Math.round(boardScrollX)} · moves=${moves}`);
    report({ boardScrollX, moves, layout });
  };

  // Cache the horizontal scroll limit off the hot path via ResizeObserver so all columns are reachable
  // on narrow mobile viewports without ever calling layout getters inside pointermove.
  const measureBoard = () => {
    minBoardX = Math.min(0, board.clientWidth - track.scrollWidth);
  };
  measureBoard();
  const resizeObserver = new ResizeObserver(() => measureBoard());
  resizeObserver.observe(board);

  // --- Gestures: outer board ---

  const boardMotion = createMotion({
    bounds: () => ({ x: [minBoardX, 0] }),
    decay: 'ios',
    rubberBand: 45,
    onUpdate: (s) => {
      boardScrollX = s.x;
      track.style.transform = `translate3d(${s.x.toFixed(1)}px, 0, 0)`;
      updateState();
    },
    onSettle: (s) => {
      boardScrollX = s.x;
      updateState();
    },
  });

  // Outer board horizontal pan with boundary consumption and inertial glide.
  // Note: `.kanban-col` is an inner `overflow-y: auto` scroll container, so it also declares
  // `touch-action: pan-y` in CSS (per Pointer Events, `touch-action` stops at the nearest scroller).
  handles.push(
    attachSurface(board, {
      // Vertical touch scrolling stays with the browser compositor; only horizontal drags reach JS.
      touchActionMode: 'pan-y',
      gestures: withPhysics(
        pan({
          axis: 'x',
          // Report how much of each delta the board can actually use. At a limit nothing is consumed, so
          // pan yields the remainder to an ancestor Surface via the Coordinator (and wheel input passes
          // through to native scroll) rather than swallowing it.
          canConsume: (dx) => {
            const next = clamp(boardScrollX + dx, minBoardX, 0);
            return { consumedX: next - boardScrollX, consumedY: 0 };
          },
        }),
        boardMotion,
      ),
    }),
  );

  // --- Gestures: draggable cards (nested inside the board Surface) ---

  const makeCard = (id: string, title: string, colIdx: number) => {
    const colNames = cols.map((c) => c.getAttribute('aria-label') ?? c.dataset['col'] ?? '');
    const handleEl = el('span', { className: 'kanban-handle', role: 'button', tabindex: 0 }, '⋮⋮ Drag');
    const input = el('input', { type: 'text', value: title, id: `input-${id}` });
    const syncHandleLabel = (label: string) => {
      handleEl.setAttribute('aria-label', `Drag to move ${label} (use Left or Right arrow keys)`);
    };
    const syncCardLabels = (colIndex: number) => {
      const colLabel = colNames[colIndex] ?? `Column ${colIndex + 1}`;
      const label = input.value.trim() || title;
      input.setAttribute('aria-label', `Edit ${label} (${colLabel})`);
      syncHandleLabel(label);
    };
    input.addEventListener('input', () => {
      syncHandleLabel(input.value.trim() || title);
    });
    input.addEventListener('blur', () => {
      const currentCol = Number(card.parentElement?.getAttribute('data-col') ?? String(colIdx));
      syncCardLabels(currentCol);
    });
    syncCardLabels(colIdx);
    const card = el('article', { className: 'kanban-card', id }, handleEl, input);
    cols[colIdx]?.append(card);

    let dx = 0;
    let dy = 0;
    let panning = false;
    const setDragging = (active: boolean) => {
      if (active) {
        card.dataset['dragging'] = 'true';
        card.parentElement?.setAttribute('data-has-drag', 'true');
      } else {
        delete card.dataset['dragging'];
        card.parentElement?.removeAttribute('data-has-drag');
      }
    };
    const moveCard = (targetCol: number) => {
      const currentCol = Number(card.parentElement?.getAttribute('data-col') ?? '0');
      const clamped = clamp(targetCol, 0, cols.length - 1);
      if (clamped === currentCol) return;
      cols[clamped]?.appendChild(card);
      syncCardLabels(clamped);
      // The element moved in the DOM: adopt() cancels in-flight state, invalidates cached projector
      // geometry and rebinds sensors/plugins at the new position.
      h.adopt();
      moves++;
      log(`moved ${id} -> col ${clamped}`);
      updateState();
    };
    handleEl.addEventListener('keydown', (e) => {
      const currentCol = Number(card.parentElement?.getAttribute('data-col') ?? '0');
      if (e.key === 'ArrowRight') moveCard(currentCol + 1);
      else if (e.key === 'ArrowLeft') moveCard(currentCol - 1);
      else return;
      e.preventDefault();
      handleEl.focus();
    });
    const h = attachSurface(card, {
      // While idle, sequence() keeps native scrolling unlocked; once the drag is live an element-scoped
      // touchmove guard stops the page from scrolling under the card.
      touchActionMode: 'pan-y',
      // attachSurface already installs standardPlugins() (incl. the Coordinator); these are opt-in extras.
      plugins: [
        // Yield to native text selection/caret inside the <input>, but always allow drags from the handle.
        selectionArbiterPlugin({ handleSelector: '.kanban-handle' }),
        // Compensates visualViewport shifts (e.g. on-screen keyboard) mid-drag without velocity spikes.
        viewportStabilizerPlugin(),
      ],
      // sequence: pan stays locked until hold begins, so a plain swipe over a card is not a card drag
      // and the board pan can win arbitration instead.
      gestures: sequence(
        hold({
          delayMs: 120, // shorter than the 400 ms default: a quick "press to pick up" for a drag handle
          onStart: () => {
            setDragging(true);
            log(`hold -> grabbed ${id}`);
          },
          onEnd: () => {
            if (!panning) setDragging(false);
          },
          onCancel: () => {
            if (!panning) setDragging(false);
          },
        }),
        pan({
          axis: 'both', // cards move freely in 2D while lifted
          onStart: () => {
            panning = true;
            setDragging(true);
          },
          onChange: (p) => {
            dx += p.deltaX;
            dy += p.deltaY;
            card.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
          },
          onEnd: () => {
            panning = false;
            setDragging(false);
            const currentCol = Number(card.parentElement?.getAttribute('data-col') ?? '0');
            const colDelta = Math.round(dx / COLUMN_WIDTH_PX);
            dx = 0;
            dy = 0;
            card.style.transform = '';
            moveCard(currentCol + colDelta);
            updateState();
          },
          // e.g. preempted by the Coordinator or pointercancel: snap back without moving the card.
          onCancel: () => {
            panning = false;
            setDragging(false);
            dx = 0;
            dy = 0;
            card.style.transform = '';
          },
        }),
      ),
    });
    handles.push(h);
  };

  makeCard('card-1', 'Audit touch-action', 0);
  makeCard('card-2', 'Write E2E tests', 0);
  makeCard('card-3', 'Ship v1.0', 1);
  makeCard('card-4', 'Polish docs', 2);
  updateState();

  return () => {
    resizeObserver.disconnect();
    boardMotion.dispose();
    for (const h of handles) h.dispose();
  };
}

autoMount(mount);
