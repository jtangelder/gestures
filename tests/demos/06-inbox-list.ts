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
  const PTR_THRESHOLD = 40; // rubber-banded pull distance (px) needed to trigger a refresh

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
      ptrBanner.textContent = s.y > PTR_THRESHOLD ? 'Release to refresh' : 'Pull down to refresh';
    },
  });
  motions.push(ptrMotion);
  // The surface owns vertical touch (auto → `touch-action: pan-x`): with `pan-y` the browser would
  // natively scroll and fire pointercancel, so the pull would never be seen. Native scrolling is
  // therefore replicated in `canConsume`: pull while at the top (or while already pulled), otherwise
  // scroll the list by the finger delta. Wheel/trackpad scrolling still passes through natively.
  handles.push(
    attachSurface(wrap, {
      gestures: withPhysics(
        pan({
          axis: 'y',
          canConsume: (_dx, dy) => {
            if (dy > 0 && wrap.scrollTop <= 0) return { consumedX: 0, consumedY: dy };
            if (dy < 0 && ptrMotion.state.y > 0) return { consumedX: 0, consumedY: dy };
            wrap.scrollTop -= dy;
            return { consumedX: 0, consumedY: 0 };
          },
          onEnd: () => {
            if (ptrMotion.state.y > PTR_THRESHOLD) {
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
