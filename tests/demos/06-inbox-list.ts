/**
 * 06 · Inbox List — swipe-to-action rows inside a pull-to-refresh list, plus hold-to-multiselect.
 *
 * Key API concepts:
 * - Nested **Surfaces**: an outer vertical `pan` on the list and 30 sibling horizontal `pan`s on rows.
 * - `withPhysics(pan, createMotion(...))`: the pan drives a shared `MotionController`, which adds
 *   `bounds`, `rubberBand`, and `snap` detents on release (no manual `onChange` needed).
 * - `canConsume` decides, per delta, how much of the pan the motion actually takes.
 * - `touchActionMode` and the auto-derived **Surface Policy** (`touch-action`).
 * - **Algebra**: `simultaneous(pan, exclusive(hold, tap))` so press-and-hold and tap share one row.
 */
import { attachSurface, exclusive, simultaneous, type GestureHandle } from '@gestures/dom';
import { createMotion, withPhysics, type MotionController } from '@gestures/physics/motion';
import { hold, pan, tap } from '@gestures/recognizers';
import { autoMount, el, mountDemoShell, type DemoCleanup } from './shared.js';

export function mount(root: HTMLElement): DemoCleanup {
  // --- DOM setup & demo state ---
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
  // motions[0] is the pull-to-refresh motion; row i's motion lives at motions[i + 1].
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

  // --- Gestures: outer pull-to-refresh ---
  // `bounds: { y: [0, 0] }` means any pull is overscroll: `rubberBand` damps it (90 px max stretch)
  // and the spring returns it to 0 on release. `decay: false` because a fling shouldn't keep pulling.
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
          // Return value = the share of (dx, dy) fed to `ptrMotion`; consuming 0 leaves the banner still.
          canConsume: (_dx, dy) => {
            if (dy > 0 && wrap.scrollTop <= 0) return { consumedX: 0, consumedY: dy };
            if (dy < 0 && ptrMotion.state.y > 0) return { consumedX: 0, consumedY: dy };
            wrap.scrollTop -= dy;
            return { consumedX: 0, consumedY: 0 };
          },
          // Read the pose *before* the spring settles back to 0 to decide whether to refresh.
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
    // --- DOM setup: row ---
    const rowWrap = el('div', { className: 'inbox-row-wrap', id: `row-wrap-${i}` });
    const row = el(
      'div',
      { className: 'inbox-row', id: `row-${i}`, tabindex: 0 },
      el('span', {}, `Message #${i + 1} — Quarterly gesture review`),
      el('small', {}, '10:42'),
    );
    rowWrap.append(row);
    wrap.append(rowWrap);

    // --- Gestures: row swipe ---
    // Snap detents: -160 archive, -80 reveal left actions, 0 closed, 80 reveal right action.
    // `decay: false` lets snap pick the nearest detent from the release position, not a fling projection.
    const rowMotion = createMotion({
      bounds: { x: [-160, 80] },
      snap: { x: [-160, -80, 0, 80] },
      decay: false,
      rubberBand: 45,
      onUpdate: (s) => {
        row.style.transform = `translate3d(${s.x.toFixed(1)}px, 0, 0)`;
      },
      // Commit side effects only once the spring has settled on a detent.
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
      // Rows only claim horizontal touch; `pan-y` keeps native vertical scrolling of the list
      // (handled by the outer surface's `canConsume`) working when a drag starts on a row.
      touchActionMode: 'pan-y',
      // `simultaneous`: swiping and hold/tap evaluate in parallel on the same Contact.
      gestures: simultaneous(
        withPhysics(
          pan({
            axis: 'x',
            // Only lock onto the row when the drag is within 25° of horizontal, so slightly
            // diagonal vertical drags remain list scrolls.
            lockAngleDeg: 25,
            // Imperative sibling close: only one row may be open at a time.
            onStart: () => {
              if (openRowIdx !== null && openRowIdx !== i) {
                motions[openRowIdx + 1]?.animateTo({ x: 0 });
                openRowIdx = null;
              }
            },
          }),
          rowMotion,
        ),
        // `exclusive` is priority-ordered: `tap` is blocked until `hold` fails (released before
        // `delayMs`), so a long press never also counts as a tap.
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
            // Same tap gesture, two meanings: toggle selection in selectMode, otherwise open.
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

  // Dispose every Surface handle and MotionController to release listeners, policy, and springs.
  return () => {
    for (const h of handles) h.dispose();
    for (const m of motions) m.dispose();
  };
}

autoMount(mount);
