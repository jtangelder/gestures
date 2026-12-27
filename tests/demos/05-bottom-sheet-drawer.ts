/**
 * 05 · Bottom Sheet & Edge Navigation Drawer
 *
 * Demonstrates two independent Surfaces in an app shell:
 * - `pan({ axis: 'x', slopPx: 8 })` with `elementProjector` opening the drawer from within 40 px of the
 *   leading edge (left in LTR, right in RTL) and swiping it closed when open.
 * - A 3-detent bottom sheet: `withPhysics(pan({ axis: 'y' }), motion)` with `bounds` + `snap` detents
 *   + `'ios'` decay, so a fling lands on the nearest detent.
 * - `canConsume` for scroll-to-sheet handoff with the sheet's inner scrollable list.
 * - Dynamic `touchActionMode`: `'auto'` while collapsed/half-open so dragging works on touch, switching
 *   to `'pan-y'` once fully open so the inner list keeps native compositor scrolling.
 * - Escape keydown listener as the non-gesture dismiss path.
 */
import { attachSurface, elementProjector, type GestureHandle, type TouchActionMode } from '@gestures/dom';
import { createMotion, withPhysics } from '@gestures/physics';
import { pan } from '@gestures/recognizers';
import { autoMount, clamp, el, log, report, setStatus, type DemoCleanup } from './shared.js';

const DETENTS = [0, 140, 260] as const; // 0 = full open, 140 = half, 260 = collapsed
/** Closed drawer offset (px, along the inline axis). */
const DRAWER_CLOSED_X = -220;

export function mount(root: HTMLElement, controls: HTMLElement): DemoCleanup {
  // --- DOM setup ---

  const stage = el('div', { className: 'shell-stage', id: 'shell-stage' });
  const drawer = el('aside', { className: 'shell-drawer', id: 'shell-drawer', 'aria-hidden': 'true' }, el('strong', {}, 'Navigation'), el('p', {}, 'Press Escape to dismiss'));
  const sheet = el('section', { className: 'shell-sheet', id: 'shell-sheet', tabindex: 0, 'aria-label': 'Bottom sheet' });
  const grip = el('div', { className: 'shell-sheet-grip' });
  const list = el('div', { className: 'shell-sheet-list', id: 'shell-sheet-list' });
  for (let i = 1; i <= 18; i++) list.append(el('p', {}, `Sheet item #${i}`));
  sheet.append(grip, list);
  stage.append(drawer, sheet);
  root.append(stage);

  let drawerOpen = false;
  let drawerX = DRAWER_CLOSED_X;
  let rtl = false;
  let listScrollTop = 0;
  let unbindDismiss: (() => void) | null = null;

  const onListScroll = () => {
    listScrollTop = list.scrollTop;
  };
  list.addEventListener('scroll', onListScroll, { passive: true });

  const syncDismiss = () => {
    const wantsDismiss = drawerOpen || sheetMotion.state.y < 250;
    if (wantsDismiss && !unbindDismiss) {
      const onKey = (ev: KeyboardEvent) => {
        if (ev.defaultPrevented || ev.key !== 'Escape') return;
        unbindDismiss?.();
        unbindDismiss = null;
        if (drawerOpen) {
          drawerOpen = false;
          drawerX = DRAWER_CLOSED_X;
          log('dismiss -> closed drawer');
          updateDrawer();
        } else if (sheetMotion.state.y < 250) {
          sheetMotion.animateTo({ y: 260 });
          log('dismiss -> collapsed sheet');
        }
        syncDismiss();
      };
      window.addEventListener('keydown', onKey, { passive: true });
      unbindDismiss = () => window.removeEventListener('keydown', onKey);
    } else if (!wantsDismiss && unbindDismiss) {
      unbindDismiss();
      unbindDismiss = null;
    }
  };

  let drawerToggleBtn: HTMLButtonElement | null = null;
  const updateDrawer = () => {
    const sign = rtl ? -1 : 1;
    drawer.style.transform = `translate3d(${(drawerX * sign).toFixed(1)}px, 0, 0)`;
    drawer.setAttribute('aria-hidden', String(!drawerOpen));
    drawerToggleBtn?.setAttribute('aria-pressed', String(drawerOpen));
    syncDismiss();
    report({ drawerOpen, rtl, sheetY: sheetMotion.state.y, sheetPhase: sheetMotion.state.phase });
    setStatus(`drawer=${drawerOpen ? 'open' : 'closed'} · sheetY=${Math.round(sheetMotion.state.y)} · dir=${rtl ? 'rtl' : 'ltr'}`);
  };

  // --- Motion (physics) ---

  // y = sheet's downward offset. On release, decay projects the fling, then `snap` springs to the
  // nearest detent; `bounds` + default rubber band resist dragging past full-open / collapsed.
  let sheetHandle: GestureHandle | null = null;
  let sheetTouchAction: TouchActionMode = 'auto';
  const syncSheetTouchAction = (y: number) => {
    const next: TouchActionMode = y <= 1 ? 'pan-y' : 'auto';
    if (next !== sheetTouchAction && sheetHandle) {
      sheetTouchAction = next;
      sheetHandle.update({ touchActionMode: next });
    }
  };
  const sheetMotion = createMotion({
    initial: { y: 260 },
    bounds: { y: [0, 260] },
    snap: { y: DETENTS },
    decay: 'ios',
    onUpdate: (s) => {
      sheet.style.transform = `translate3d(0, ${s.y.toFixed(1)}px, 0)`;
      syncSheetTouchAction(s.y);
      updateDrawer();
    },
    onSettle: (s) => {
      syncSheetTouchAction(s.y);
    },
  });

  // --- Gestures: edge drawer ---

  // Edge drawer swipe opens from within 40 px of the leading edge (left in LTR, right in RTL), or swipes closed when open
  let drawerDrag = false;
  let startDrawerX = DRAWER_CLOSED_X;
  const stageHandle = attachSurface(stage, {
    projector: elementProjector(stage),
    gestures: pan({
      axis: 'x',
      slopPx: 8,
      onStart: (p) => {
        const w = stageHandle.session.metrics.width;
        const fromEdge = rtl ? w - p.startX <= 40 : p.startX <= 40;
        drawerDrag = drawerOpen || fromEdge;
        startDrawerX = drawerOpen ? 0 : DRAWER_CLOSED_X;
      },
      // p.totalX is cumulative physical travel since activation; flip it in RTL so "inward" is positive.
      onChange: (p) => {
        if (!drawerDrag) return;
        const inward = rtl ? -p.totalX : p.totalX;
        drawerX = clamp(startDrawerX + inward, DRAWER_CLOSED_X, 0);
        updateDrawer();
      },
      // Open if released past halfway.
      onEnd: () => {
        if (!drawerDrag) return;
        drawerDrag = false;
        drawerOpen = drawerX > DRAWER_CLOSED_X / 2;
        drawerX = drawerOpen ? 0 : DRAWER_CLOSED_X;
        log(`drawer -> ${drawerOpen ? 'open' : 'closed'}`);
        updateDrawer();
      },
      onCancel: ({ reason }) => {
        drawerDrag = false;
        if (reason === 'disposed') return;
        drawerX = drawerOpen ? 0 : DRAWER_CLOSED_X;
        updateDrawer();
      },
    }),
  });

  // --- Gestures: bottom sheet ---

  // 3-detent bottom sheet with scroll-to-sheet handoff when cached listScrollTop === 0
  sheetHandle = attachSurface(sheet, {
    // Starts collapsed (y = 260) in 'auto' mode so touch dragging reaches JS; switches to 'pan-y' at full open.
    touchActionMode: 'auto',
    // withPhysics turns pan deltas + release velocity into sheet motion (drag, fling, detent snap).
    gestures: withPhysics(
      pan({
        axis: 'y',
        // canConsume decides, per delta, whether the sheet or the list owns the drag. Consuming 0 leaves
        // the movement to native list scrolling instead of moving the sheet.
        canConsume: (_dx, dy) => {
          // If sheet is fully open (y === 0) and dragging up (dy < 0) or list is scrolled down, let list scroll
          if (sheetMotion.state.y <= 1 && (dy < 0 || listScrollTop > 0)) {
            return { consumedX: 0, consumedY: 0 };
          }
          return { consumedX: 0, consumedY: dy };
        },
      }),
      sheetMotion,
    ),
  });

  // --- Controls ---
  const rtlBtn = el('button', { id: 'btn-rtl', 'aria-pressed': 'false' }, 'Toggle RTL');
  drawerToggleBtn = el('button', { id: 'btn-drawer', 'aria-pressed': 'false' }, 'Drawer');
  const openSheetBtn = el('button', { id: 'btn-open-sheet' }, 'Half Sheet');
  drawerToggleBtn.addEventListener('click', () => {
    drawerOpen = !drawerOpen;
    drawerX = drawerOpen ? 0 : DRAWER_CLOSED_X;
    log(`button -> ${drawerOpen ? 'opened' : 'closed'} drawer`);
    updateDrawer();
  });
  rtlBtn.addEventListener('click', () => {
    rtl = !rtl;
    stage.dir = rtl ? 'rtl' : 'ltr';
    rtlBtn.setAttribute('aria-pressed', String(rtl));
    // Keep session layout direction in sync with stage.dir.
    stageHandle.session.updateMetrics({ direction: rtl ? 'rtl' : 'ltr' });
    updateDrawer();
  });
  openSheetBtn.addEventListener('click', () => sheetMotion.animateTo({ y: 140 }));
  controls.append(drawerToggleBtn, rtlBtn, openSheetBtn);

  sheet.style.transform = `translate3d(0, ${sheetMotion.state.y}px, 0)`;
  updateDrawer();

  return () => {
    list.removeEventListener('scroll', onListScroll);
    stageHandle.dispose();
    sheetHandle.dispose();
    sheetMotion.dispose();
    unbindDismiss?.();
    unbindDismiss = null;
  };
}

autoMount(mount);
