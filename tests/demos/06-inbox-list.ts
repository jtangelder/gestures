import { attachSurface, exclusive, simultaneous, type GestureHandle } from '@gestures/dom';
import { createMotion, withPhysics, type MotionController } from '@gestures/physics/motion';
import { hold, pan, tap } from '@gestures/recognizers';
import { autoMount, el, mountDemoShell, type DemoCleanup } from './shared.js';

export function mount(root: HTMLElement): DemoCleanup {
  const shell = mountDemoShell(
    root,
    '06 · Inbox List (Swipe-to-Action, Pull-to-Refresh & Multi-Select)',
    '30 sibling swipeable rows + imperative sibling close + pull-to-refresh pan + hold-to-multiselect mode switch',
  );

  const wrap = el('div', { className: 'inbox-wrap', id: 'inbox-wrap' });
  const ptrBanner = el('div', { className: 'inbox-ptr', id: 'inbox-ptr' }, 'Pull down to refresh');
  wrap.append(ptrBanner);
  shell.stage.append(wrap);

  const handles: GestureHandle[] = [];
  const motions: MotionController[] = [];
  let openRowIdx: number | null = null;
  let selectMode = false;
  const selected = new Set<number>();
  const archived = new Set<number>();
  let refreshes = 0;

  const sync = () => {
    shell.setStatus(`selected=${selected.size} · archived=${archived.size} · refreshes=${refreshes} · selectMode=${selectMode}`);
    shell.setState({ selected: [...selected], archived: [...archived], refreshes, selectMode, openRowIdx });
  };

  // Outer pull-to-refresh
  const ptrMotion = createMotion({
    bounds: { y: [0, 0] },
    rubberBand: 90,
    decay: false,
    onUpdate: (s) => {
      ptrBanner.style.transform = `translate3d(0, ${Math.max(0, s.y).toFixed(1)}px, 0)`;
      ptrBanner.textContent = s.y > 55 ? 'Release to refresh' : 'Pull down to refresh';
    },
  });
  motions.push(ptrMotion);
  handles.push(
    attachSurface(wrap, {
      touchActionMode: 'pan-y',
      gestures: withPhysics(
        pan({
          axis: 'y',
          canConsume: (_dx, dy) => (wrap.scrollTop <= 0 && dy > 0 ? { consumedX: 0, consumedY: dy } : { consumedX: 0, consumedY: 0 }),
          onEnd: () => {
            if (ptrMotion.state.y > 55) {
              refreshes++;
              shell.log(`pull-to-refresh #${refreshes}`);
              sync();
            }
          },
        }),
        ptrMotion,
      ),
    }),
  );

  for (let i = 0; i < 30; i++) {
    const rowWrap = el('div', { className: 'inbox-row-wrap', id: `row-wrap-${i}` });
    const row = el(
      'div',
      { className: 'inbox-row', id: `row-${i}`, tabindex: 0 },
      el('span', {}, `Message #${i + 1} — Quarterly gesture review`),
      el('small', {}, '10:42'),
    );
    rowWrap.append(row);
    wrap.append(rowWrap);

    const rowMotion = createMotion({
      bounds: { x: [-160, 80] },
      snap: { x: [-160, -80, 0, 80] },
      decay: false,
      rubberBand: 45,
      onUpdate: (s) => {
        row.style.transform = `translate3d(${s.x.toFixed(1)}px, 0, 0)`;
      },
      onSettle: (s) => {
        if (s.x <= -150) {
          archived.add(i);
          rowWrap.style.display = 'none';
          if (openRowIdx === i) openRowIdx = null;
          shell.log(`archived row #${i}`);
          sync();
        } else if (Math.abs(s.x) > 10) {
          openRowIdx = i;
          sync();
        } else if (openRowIdx === i) {
          openRowIdx = null;
          sync();
        }
      },
    });
    motions.push(rowMotion);

    const rowHandle = attachSurface(row, {
      touchActionMode: 'pan-y',
      gestures: simultaneous(
        withPhysics(
          pan({
            axis: 'x',
            lockAngleDeg: 25,
            onStart: () => {
              if (openRowIdx !== null && openRowIdx !== i) {
                motions[openRowIdx + 1]?.animateTo({ x: 0 });
                openRowIdx = null;
              }
            },
          }),
          rowMotion,
        ),
        exclusive(
          hold({
            delayMs: 180,
            onStart: () => {
              selectMode = true;
              selected.add(i);
              row.dataset['selected'] = 'true';
              shell.log(`hold -> selectMode on row #${i}`);
              sync();
            },
          }),
          tap({
            onRecognize: () => {
              if (selectMode) {
                if (selected.has(i)) {
                  selected.delete(i);
                  delete row.dataset['selected'];
                } else {
                  selected.add(i);
                  row.dataset['selected'] = 'true';
                }
              } else {
                shell.log(`open row #${i}`);
              }
              sync();
            },
          }),
        ),
      ),
    });
    handles.push(rowHandle);
  }

  sync();

  return () => {
    for (const h of handles) h.dispose();
    for (const m of motions) m.dispose();
  };
}

autoMount(mount);
