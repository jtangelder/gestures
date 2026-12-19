import {
  attachSurface,
  selectionArbiterPlugin,
  sequence,
  standardPlugins,
  viewportStabilizerPlugin,
  type GestureHandle,
} from '@gestures/dom';
import { hold, pan } from '@gestures/recognizers';
import { autoMount, clamp, el, mountDemoShell, type DemoCleanup } from './shared.js';

export function mount(root: HTMLElement): DemoCleanup {
  const shell = mountDemoShell(
    root,
    '03 · Kanban Board (Scrollable Columns + Nested Reorder)',
    'sequence(hold, pan) on touchActionMode: pan-y + selectionArbiter(handleSelector) + coordinator boundary yield + inline input',
  );

  const board = el('div', { className: 'kanban-board', id: 'kanban-board' });
  shell.stage.append(board);

  const cols = ['Todo', 'Doing', 'Done'].map((name, ci) => {
    const col = el('section', { className: 'kanban-col', id: `col-${ci}`, 'data-col': String(ci) }, el('strong', {}, name));
    board.append(col);
    return col;
  });

  const handles: GestureHandle[] = [];
  let boardScrollX = 0;
  let moves = 0;

  const updateState = () => {
    const layout = cols.map((col) => [...col.querySelectorAll('.kanban-card')].map((n) => n.id));
    shell.setStatus(`Board x=${Math.round(boardScrollX)} · moves=${moves}`);
    shell.setState({ boardScrollX, moves, layout });
  };

  // Outer board horizontal pan with boundary consumption
  handles.push(
    attachSurface(board, {
      touchActionMode: 'pan-y',
      gestures: pan({
        axis: 'x',
        canConsume: (dx) => {
          const next = clamp(boardScrollX + dx, -200, 0);
          return { consumedX: next - boardScrollX, consumedY: 0 };
        },
        onChange: (p) => {
          boardScrollX = clamp(boardScrollX + p.deltaX, -200, 0);
          board.style.transform = `translate3d(${boardScrollX}px, 0, 0)`;
          updateState();
        },
      }),
    }),
  );

  const makeCard = (id: string, title: string, colIdx: number) => {
    const handleEl = el('span', { className: 'kanban-handle' }, '⋮⋮ Drag');
    const input = el('input', { type: 'text', value: title, 'aria-label': `Edit ${title}`, id: `input-${id}` });
    const card = el('article', { className: 'kanban-card', id }, handleEl, input);
    cols[colIdx]?.append(card);

    let dx = 0;
    let dy = 0;
    const h = attachSurface(card, {
      touchActionMode: 'pan-y',
      plugins: [
        ...standardPlugins(),
        selectionArbiterPlugin({ handleSelector: '.kanban-handle' }),
        viewportStabilizerPlugin(),
      ],
      gestures: sequence(
        hold({
          delayMs: 120,
          onStart: () => {
            card.dataset['dragging'] = 'true';
            shell.log(`hold -> grabbed ${id}`);
          },
          onCancel: () => {
            delete card.dataset['dragging'];
          },
        }),
        pan({
          axis: 'both',
          onChange: (p) => {
            dx += p.deltaX;
            dy += p.deltaY;
            card.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
          },
          onEnd: () => {
            delete card.dataset['dragging'];
            const currentCol = Number(card.parentElement?.getAttribute('data-col') ?? '0');
            const colDelta = Math.round(dx / 220);
            const targetCol = clamp(currentCol + colDelta, 0, cols.length - 1);
            dx = 0;
            dy = 0;
            card.style.transform = '';
            if (targetCol !== currentCol) {
              cols[targetCol]?.appendChild(card);
              h.adopt();
              moves++;
              shell.log(`moved ${id} -> col ${targetCol}`);
            }
            updateState();
          },
          onCancel: () => {
            delete card.dataset['dragging'];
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
    for (const h of handles) h.dispose();
  };
}

autoMount(mount);
