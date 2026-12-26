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
import { autoMount, el, log, report, setStatus, type DemoCleanup } from './shared.js';

export function mount(root: HTMLElement): DemoCleanup {
  // --- DOM setup & demo state ---

  // frame (clips) > spinner (revealed behind the list) + wrap (the scroller) > list (translated while pulling)
  const frame = el('div', { className: 'inbox-frame', id: 'inbox-frame' });
  const spinner = el('div', { className: 'ptr-spinner', id: 'inbox-ptr', 'aria-hidden': 'true' });
  const wrap = el('div', { className: 'inbox-wrap', id: 'inbox-wrap' });
  const list = el('div', { className: 'inbox-list', id: 'inbox-list', role: 'list', 'aria-label': 'Messages' });
  wrap.append(list);
  frame.append(spinner, wrap);
  root.append(frame);

  const rowEntries = new Map<number, { readonly handle: GestureHandle; readonly motion: MotionController; readonly setOpen: (side: 'none' | 'archive' | 'delete') => void }>();
  let openRowIdx: number | null = null;
  let emptyEl: HTMLElement | null = null;
  let selectMode = false;
  const selected = new Set<number>();
  const archived = new Set<number>();
  const deleted = new Set<number>();
  let refreshes = 0;
  let nextId = 0;
  let refreshing = false;
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  const PTR_THRESHOLD = 44; // rubber-banded pull distance (px) needed to trigger a refresh
  const PTR_HOLD = 56; // where the list rests while the refresh "request" is in flight
  const REFRESH_MS = 1200; // simulated network latency

  // Cached scroll geometry refreshed only on scroll, mount, row mutation, or resize (zero hot-path layout reads)
  let wrapScrollTop = 0;
  let maxScroll = 0;
  const updateMaxScroll = () => {
    maxScroll = Math.max(0, wrap.scrollHeight - wrap.clientHeight);
  };
  const resizeObserver = new ResizeObserver(updateMaxScroll);
  resizeObserver.observe(wrap);

  const scheduleTimeout = (fn: () => void, ms: number) => {
    const id = setTimeout(() => {
      pendingTimers.delete(id);
      fn();
    }, ms);
    pendingTimers.add(id);
  };

  const sync = () => {
    setStatus(`selected=${selected.size} · archived=${archived.size} · deleted=${deleted.size} · refreshes=${refreshes} · selectMode=${selectMode}`);
    report({ selected: [...selected], archived: [...archived], deleted: [...deleted], refreshes, selectMode, openRowIdx });
  };

  // --- Gestures: outer pull-to-refresh ---
  // Visual language (as in Twitter/iOS): the list follows the finger with rubber-band resistance, a ring
  // fills as you approach the threshold, then snaps to a spinner and holds while "loading".
  const setPull = (y: number) => {
    const t = `translate3d(0, ${y.toFixed(1)}px, 0)`;
    list.style.transform = t;
    if (emptyEl) emptyEl.style.transform = t;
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

  // Hold the list open at PTR_HOLD with a spinner, then "load" a new message and retract.
  // The hold is a plain CSS transition rather than a physics bound: it is app state, not gesture state.
  let retractTimer: ReturnType<typeof setTimeout> | null = null;
  const clearRetractTimer = () => {
    if (retractTimer !== null) {
      clearTimeout(retractTimer);
      pendingTimers.delete(retractTimer);
      retractTimer = null;
    }
  };
  const setPullTransition = (listT: string, spinnerT: string) => {
    list.style.transition = listT;
    if (emptyEl) emptyEl.style.transition = listT;
    spinner.style.transition = spinnerT;
  };
  const startRefresh = () => {
    clearRetractTimer();
    refreshing = true;
    refreshes++;
    log(`pull-to-refresh #${refreshes}`);
    const reduced = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
    setPullTransition(
      reduced ? '' : 'transform 0.25s ease-out',
      reduced ? '' : 'transform 0.25s ease-out, opacity 0.25s',
    );
    setPull(PTR_HOLD);
    spinner.dataset['loading'] = 'true';
    sync();
    scheduleTimeout(() => {
      addRow(nextId++, `New message — pulled in by refresh #${refreshes}`, 'now', true);
      refreshing = false;
      delete spinner.dataset['loading'];
      setPull(0);
      // Drop the transitions once retracted so the next pull tracks the finger 1:1 again.
      clearRetractTimer();
      retractTimer = setTimeout(() => {
        pendingTimers.delete(retractTimer as ReturnType<typeof setTimeout>);
        retractTimer = null;
        setPullTransition('', '');
      }, 300);
      pendingTimers.add(retractTimer);
      sync();
    }, REFRESH_MS);
  };

  // Scrolling strategy (why this is not simply `touch-action: pan-y`):
  // - Scrolled down (wrapScrollTop > 0): touch-action is `pan-y`, so the browser scrolls natively, with real
  //   compositor momentum and overscroll behaviour. We stay out of the way.
  // - At the very top: the surface must see the downward drag to pull-to-refresh, but the browser decides
  //   touch ownership at touchstart, so here the surface owns vertical touch (`auto` → `touch-action: pan-x`).
  //   Native scrolling is then replicated by hand (finger-following + a fling `MotionController`).
  // `scroll` events flip the mode, so a new touch always starts in the right one.
  const scrollFling = createMotion({
    bounds: { y: [0, 0] }, // widened at release time to [0, maxScroll]
    decay: 'ios',
    rubberBand: false,
    onUpdate: (st) => {
      wrapScrollTop = Math.max(0, Math.min(maxScroll, st.y));
      wrap.scrollTop = wrapScrollTop;
    },
  });
  let manualScroll = false; // true while a hand-driven (non-native) scroll gesture is in progress
  let scrollIntent: 'none' | 'vertical' | 'horizontal' = 'none';
  let startX = 0;
  let startY = 0;
  let lastY = 0;
  let lastT = 0;
  let fingerVy = 0; // smoothed finger velocity, px/s

  // The pull recognizer is only active at the top. When scrolled, it is switched off entirely so it can never
  // claim (and `preventDefault`) a touch that the browser should be scrolling natively.
  const pullGestures = (enabled: boolean) =>
    withPhysics(
      pan({
        axis: 'y',
        enabled,
        // Return value = the share of (dx, dy) fed to `ptrMotion`; consuming 0 leaves the list still.
        // Pure decision (no side effects): wheel interception also calls this to decide on passthrough.
        canConsume: (_dx, dy) => {
          if (!refreshing) {
            if (dy > 0 && wrapScrollTop <= 0) return { consumedX: 0, consumedY: dy };
            if (dy < 0 && ptrMotion.state.y > 0) return { consumedX: 0, consumedY: dy };
          }
          return { consumedX: 0, consumedY: 0 };
        },
        onStart: () => {
          clearRetractTimer();
          setPullTransition('', '');
        },
        // Read the pose *before* the spring settles back to 0 to decide whether to refresh.
        onEnd: () => {
          if (!refreshing && ptrMotion.state.y > PTR_THRESHOLD) startRefresh();
        },
      }),
      ptrMotion,
    );

  let touching = false;
  const releaseScroll = (timeStamp: number) => {
    // Hand-driven scroll release: continue with momentum like a native scroller. The pan's own `vy` is
    // 0 here (its `canConsume` consumes nothing), so use the finger velocity measured in `onFrame`.
    scrollFling.updateOptions({ bounds: { y: [0, maxScroll] } });
    scrollFling.jumpTo({ y: wrapScrollTop });
    // Ignore a stale velocity if the finger rested before lifting.
    scrollFling.fling({ vy: timeStamp - lastT > 80 ? 0 : -fingerVy });
  };

  const wrapHandle = attachSurface(wrap, {
    touchActionMode: 'auto',
    gestures: pullGestures(true),
    // Raw frames drive the hand-made scroll (touch only at the top; primary mouse drags always, as there is no native drag-scroll).
    onFrame: (frame) => {
      if (frame.kind !== 'direct') return;
      const c = frame.active[0];
      if (frame.phase === 'down' && frame.active.length === 1 && c) {
        touching = true;
        scrollFling.stop(); // touching the list stops momentum, like native
        startX = c.x;
        startY = c.y;
        lastY = c.y;
        lastT = frame.timeStamp;
        fingerVy = 0;
        scrollIntent = 'none';
        const primaryAllowed = c.deviceKind !== 'mouse' || c.button === 0;
        manualScroll = primaryAllowed && (c.deviceKind !== 'touch' || wrapScrollTop <= 0);
      } else if (frame.active.length > 1) {
        manualScroll = false;
        scrollIntent = 'none';
      } else if (frame.phase === 'move' && frame.active.length === 1 && c && manualScroll) {
        if (scrollIntent === 'none') {
          const adx = Math.abs(c.x - startX);
          const ady = Math.abs(c.y - startY);
          if (adx > 6 || ady > 6) {
            scrollIntent = adx > ady ? 'horizontal' : 'vertical';
          }
        }
        if (scrollIntent === 'horizontal') return;
        const dy = c.y - lastY;
        const dt = frame.timeStamp - lastT;
        if (dt > 0) fingerVy = 0.5 * fingerVy + 0.5 * ((dy / dt) * 1000);
        lastY = c.y;
        lastT = frame.timeStamp;
        if (scrollIntent !== 'vertical') return;
        // Not pulling → this drag scrolls the list.
        const pulling = !refreshing && ((dy > 0 && wrapScrollTop <= 0) || ptrMotion.state.y > 0);
        if (!pulling) {
          wrapScrollTop = Math.max(0, Math.min(maxScroll, wrapScrollTop - dy));
          wrap.scrollTop = wrapScrollTop;
        }
      } else if (frame.active.length === 0 && touching) {
        touching = false;
        if (frame.phase === 'up' && manualScroll && scrollIntent === 'vertical' && ptrMotion.state.y <= 0) {
          releaseScroll(frame.timeStamp);
        }
        manualScroll = false;
        scrollIntent = 'none';
        syncMode();
      }
    },
  });

  // Mode follows the scroll position: at the top the surface owns vertical touch (pull + hand-made scroll);
  // scrolled down, the browser does (native `pan-y`, pull recognizer off). Switching only happens between
  // touches, never mid-gesture, and only on the 0 ↔ >0 transition.
  let atTop = true;
  function syncMode() {
    wrapScrollTop = wrap.scrollTop;
    const wantTop = wrapScrollTop <= 0;
    if (touching || wantTop === atTop) return;
    atTop = wantTop;
    wrapHandle.update({ touchActionMode: wantTop ? 'auto' : 'pan-y', gestures: pullGestures(wantTop) });
  }
  wrap.addEventListener('scroll', syncMode, { passive: true });

  function addRow(i: number, title: string, time: string, prepend = false) {
    const hadEmptyFocus = emptyEl !== null && document.activeElement === emptyEl;
    emptyEl?.remove();
    emptyEl = null;
    // --- DOM setup: row ---
    const rowWrap = el('div', { className: 'inbox-row-wrap', id: `row-wrap-${i}`, role: 'listitem' });
    const deleteBtn = el('button', { type: 'button', className: 'inbox-action inbox-action-delete', id: `row-delete-${i}`, 'aria-label': `Delete ${title}`, tabindex: -1 }, 'Delete');
    const archiveBtn = el('button', { type: 'button', className: 'inbox-action inbox-action-archive', id: `row-archive-${i}`, 'aria-label': `Archive ${title}`, tabindex: -1 }, 'Archive');
    const actions = el('div', { className: 'inbox-actions' }, deleteBtn, archiveBtn);
    const row = el('div', { className: 'inbox-row', id: `row-${i}`, role: 'button', 'aria-pressed': 'false', tabindex: 0 }, el('span', {}, title), el('small', {}, time));
    const setOpen = (side: 'none' | 'archive' | 'delete') => {
      if (side !== 'none') rowWrap.dataset['open'] = 'true';
      else delete rowWrap.dataset['open'];
      const showArchive = side === 'archive';
      const showDelete = side === 'delete';
      archiveBtn.tabIndex = showArchive ? 0 : -1;
      archiveBtn.style.visibility = showArchive ? 'visible' : 'hidden';
      deleteBtn.tabIndex = showDelete ? 0 : -1;
      deleteBtn.style.visibility = showDelete ? 'visible' : 'hidden';
    };
    const setSelected = (isSelected: boolean) => {
      if (isSelected) {
        selected.add(i);
        row.dataset['selected'] = 'true';
        row.setAttribute('aria-pressed', 'true');
      } else {
        selected.delete(i);
        delete row.dataset['selected'];
        row.setAttribute('aria-pressed', 'false');
      }
    };
    rowWrap.append(actions, row);
    if (prepend) list.prepend(rowWrap);
    else list.append(rowWrap);
    if (hadEmptyFocus) row.focus();
    updateMaxScroll();

    let removed = false;
    const removeRow = (action: 'archive' | 'delete') => {
      if (removed) return;
      removed = true;
      const hadFocus = rowWrap.contains(document.activeElement);
      const nextRow = (rowWrap.nextElementSibling ?? rowWrap.previousElementSibling)?.querySelector<HTMLElement>('.inbox-row') ?? null;
      (action === 'archive' ? archived : deleted).add(i);
      setSelected(false);
      setOpen('none');
      if (openRowIdx === i) openRowIdx = null;
      rowWrap.remove();
      rowEntries.delete(i);
      rowHandle.dispose();
      rowMotion.dispose();
      updateMaxScroll();
      if (rowEntries.size === 0) {
        emptyEl = el('div', { id: 'inbox-empty', role: 'status', tabindex: -1 }, 'Inbox empty');
        if (list.style.transform) emptyEl.style.transform = list.style.transform;
        wrap.append(emptyEl);
        if (hadFocus) emptyEl.focus();
      } else if (hadFocus) {
        nextRow?.focus();
      }
      log(`${action === 'archive' ? 'archived' : 'deleted'} row #${i}`);
      sync();
    };
    archiveBtn.addEventListener('click', () => removeRow('archive'));
    deleteBtn.addEventListener('click', () => removeRow('delete'));
    const closeRow = () => {
      setOpen('none');
      rowMotion.animateTo({ x: 0 });
      if (openRowIdx === i) openRowIdx = null;
      sync();
    };
    const openAction = (side: 'archive' | 'delete', targetBtn: HTMLButtonElement, detentX: number) => {
      if (openRowIdx !== null && openRowIdx !== i) {
        const prevEntry = rowEntries.get(openRowIdx);
        prevEntry?.setOpen('none');
        prevEntry?.motion.animateTo({ x: 0 });
      }
      openRowIdx = i;
      setOpen(side);
      rowMotion.animateTo({ x: detentX });
      targetBtn.focus();
      sync();
    };
    rowWrap.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape' && openRowIdx === i) {
          e.preventDefault();
          closeRow();
          row.focus();
        } else if (e.target === row && e.key === 'ArrowLeft') {
          e.preventDefault();
          openAction('archive', archiveBtn, -80);
        } else if (e.target === row && e.key === 'ArrowRight') {
          e.preventDefault();
          openAction('delete', deleteBtn, 80);
        } else if (e.target === row && (e.key === ' ' || e.key === 'Enter')) {
          e.preventDefault();
          selectMode = true;
          setSelected(!selected.has(i));
          sync();
        }
      },
      { capture: true },
    );

    // --- Gestures: row swipe ---
    // Snap detents: -160 full-swipe archive, -80 reveal Archive, 0 closed, +80 reveal Delete, +160 full-swipe delete.
    // `decay: false` lets snap pick the nearest detent from the release position, not a fling projection.
    const rowMotion = createMotion({
      bounds: { x: [-160, 160] },
      snap: { x: [-160, -80, 0, 80, 160] },
      decay: false,
      rubberBand: 45,
      onUpdate: (s) => {
        row.style.transform = `translate3d(${s.x.toFixed(1)}px, 0, 0)`;
        if (s.phase === 'dragging' && Math.abs(s.x) > 10) {
          setOpen(s.x < 0 ? 'archive' : 'delete');
        }
      },
      // Commit side effects only once the spring has settled on a detent.
      onSettle: (s) => {
        if (s.x <= -150) {
          removeRow('archive');
        } else if (s.x >= 150) {
          removeRow('delete');
        } else if (Math.abs(s.x) > 10) {
          setOpen(s.x < 0 ? 'archive' : 'delete');
          openRowIdx = i;
          sync();
        } else {
          setOpen('none');
          if (openRowIdx === i) {
            openRowIdx = null;
            sync();
          }
        }
      },
    });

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
                const prevEntry = rowEntries.get(openRowIdx);
                prevEntry?.setOpen('none');
                prevEntry?.motion.animateTo({ x: 0 });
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
              setSelected(true);
              log(`hold -> selectMode on row #${i}`);
              sync();
            },
          }),
          tap({
            // Same tap gesture, two meanings: toggle selection in selectMode, otherwise open.
            onRecognize: () => {
              if (selectMode) {
                setSelected(!selected.has(i));
              } else {
                log(`open row #${i}`);
              }
              sync();
            },
          }),
        ),
      ),
    });
    rowEntries.set(i, { handle: rowHandle, motion: rowMotion, setOpen });
  }

  for (let n = 0; n < 30; n++) addRow(nextId++, `Message #${n + 1} — Quarterly gesture review`, '10:42');
  updateMaxScroll();
  sync();

  // Dispose every Surface handle, MotionController, timer, listener, and observer on teardown.
  return () => {
    for (const id of pendingTimers) clearTimeout(id);
    pendingTimers.clear();
    wrap.removeEventListener('scroll', syncMode);
    resizeObserver.disconnect();
    for (const entry of rowEntries.values()) {
      entry.handle.dispose();
      entry.motion.dispose();
    }
    rowEntries.clear();
    wrapHandle.dispose();
    ptrMotion.dispose();
    scrollFling.dispose();
  };
}

autoMount(mount);
