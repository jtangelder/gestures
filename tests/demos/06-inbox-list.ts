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
    'Swipe actions, pull-to-refresh and multi-select in one list.',
    {
      about: 'An email-style inbox: swipe rows to reveal actions, pull the list down to refresh, and press-and-hold to select several.',
      gestures: [
        { name: 'Swipe a row left', how: 'reveal its actions; swipe all the way to archive it' },
        { name: 'Swipe a row right', how: 'reveal a quick action; opening another row closes the first' },
        { name: 'Pull down at the top of the list', how: 'refresh, like in Twitter or Instagram: release past the ring to load new messages' },
        { name: 'Press and hold a row', how: 'start multi-select; then tap rows to add or remove them' },
        { name: 'Scroll', how: 'drag up or down to move through the list' },
      ],
    },
  );

  // frame (clips) > spinner (revealed behind the list) + wrap (the scroller) > list (translated while pulling)
  const frame = el('div', { className: 'inbox-frame', id: 'inbox-frame' });
  const spinner = el('div', { className: 'ptr-spinner', id: 'inbox-ptr', 'aria-hidden': 'true' });
  const wrap = el('div', { className: 'inbox-wrap', id: 'inbox-wrap' });
  const list = el('div', { className: 'inbox-list', id: 'inbox-list' });
  wrap.append(list);
  frame.append(spinner, wrap);
  shell.stage.append(frame);

  const handles: GestureHandle[] = [];
  // motions[0] is the pull-to-refresh motion; row i's motion lives at motions[i + 1].
  const motions: MotionController[] = [];
  let openRowIdx: number | null = null;
  let selectMode = false;
  const selected = new Set<number>();
  const archived = new Set<number>();
  let refreshes = 0;
  let nextId = 0;
  let refreshing = false;
  const PTR_THRESHOLD = 44; // rubber-banded pull distance (px) needed to trigger a refresh
  const PTR_HOLD = 56; // where the list rests while the refresh "request" is in flight
  const REFRESH_MS = 1200; // simulated network latency

  const sync = () => {
    shell.setStatus(`selected=${selected.size} · archived=${archived.size} · refreshes=${refreshes} · selectMode=${selectMode}`);
    shell.setState({ selected: [...selected], archived: [...archived], refreshes, selectMode, openRowIdx });
  };

  // --- Gestures: outer pull-to-refresh ---
  // Visual language (as in Twitter/iOS): the list follows the finger with rubber-band resistance, a ring
  // fills as you approach the threshold, then snaps to a spinner and holds while "loading".
  const setPull = (y: number) => {
    list.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0)`;
    const progress = Math.min(1, y / PTR_THRESHOLD);
    // Indicator sits centred in the revealed gap; grows and fades in with progress.
    spinner.style.opacity = progress.toFixed(2);
    spinner.style.transform = `translate3d(0, ${(y / 2 - 18).toFixed(1)}px, 0) scale(${(0.6 + 0.4 * progress).toFixed(2)})`;
    spinner.style.setProperty('--ptr-progress', `${(progress * 270).toFixed(0)}deg`);
    spinner.dataset['armed'] = String(y > PTR_THRESHOLD);
  };

  // `bounds: { y: [0, 0] }` means any pull is overscroll: `rubberBand` damps it and the spring returns it
  // to 0 on release. `decay: false` because a fling shouldn't keep pulling.
  const ptrMotion = createMotion({
    bounds: { y: [0, 0] },
    rubberBand: 90,
    decay: false,
    // While refreshing, the list is held open by CSS (see finishRefresh), so ignore the spring settling to 0.
    onUpdate: (s) => {
      if (!refreshing) setPull(Math.max(0, s.y));
    },
  });
  motions.push(ptrMotion);

  // Hold the list open at PTR_HOLD with a spinner, then "load" a new message and retract.
  // The hold is a plain CSS transition rather than a physics bound: it is app state, not gesture state.
  const startRefresh = () => {
    refreshing = true;
    refreshes++;
    shell.log(`pull-to-refresh #${refreshes}`);
    list.style.transition = 'transform 0.25s ease-out';
    spinner.style.transition = 'transform 0.25s ease-out, opacity 0.25s';
    setPull(PTR_HOLD);
    spinner.dataset['loading'] = 'true';
    sync();
    setTimeout(() => {
      addRow(nextId++, `New message — pulled in by refresh #${refreshes}`, 'now', true);
      refreshing = false;
      delete spinner.dataset['loading'];
      setPull(0);
      // Drop the transitions once retracted so the next pull tracks the finger 1:1 again.
      setTimeout(() => {
        list.style.transition = '';
        spinner.style.transition = '';
      }, 300);
      sync();
    }, REFRESH_MS);
  };

  // The surface owns vertical touch (auto → `touch-action: pan-x`): with `pan-y` the browser would
  // natively scroll and fire pointercancel, so the pull would never be seen. Native scrolling is
  // therefore replicated in `canConsume`: pull while at the top (or while already pulled), otherwise
  // scroll the list by the finger delta. Wheel/trackpad scrolling still passes through natively.
  handles.push(
    attachSurface(wrap, {
      gestures: withPhysics(
        pan({
          axis: 'y',
          // Return value = the share of (dx, dy) fed to `ptrMotion`; consuming 0 leaves the list still.
          // No new pull while a refresh is in flight.
          canConsume: (_dx, dy) => {
            if (!refreshing) {
              if (dy > 0 && wrap.scrollTop <= 0) return { consumedX: 0, consumedY: dy };
              if (dy < 0 && ptrMotion.state.y > 0) return { consumedX: 0, consumedY: dy };
            }
            wrap.scrollTop -= dy;
            return { consumedX: 0, consumedY: 0 };
          },
          // Read the pose *before* the spring settles back to 0 to decide whether to refresh.
          onEnd: () => {
            if (!refreshing && ptrMotion.state.y > PTR_THRESHOLD) startRefresh();
          },
        }),
        ptrMotion,
      ),
    }),
  );

  function addRow(i: number, title: string, time: string, prepend = false) {
    // --- DOM setup: row ---
    const rowWrap = el('div', { className: 'inbox-row-wrap', id: `row-wrap-${i}` });
    const row = el('div', { className: 'inbox-row', id: `row-${i}`, tabindex: 0 }, el('span', {}, title), el('small', {}, time));
    rowWrap.append(row);
    if (prepend) list.prepend(rowWrap);
    else list.append(rowWrap);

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

  // Row ids double as indexes into `motions` (offset by 1), so they must be created in id order.
  for (let n = 0; n < 30; n++) addRow(nextId++, `Message #${n + 1} — Quarterly gesture review`, '10:42');

  sync();

  // Dispose every Surface handle and MotionController to release listeners, policy, and springs.
  return () => {
    for (const h of handles) h.dispose();
    for (const m of motions) m.dispose();
  };
}

autoMount(mount);
