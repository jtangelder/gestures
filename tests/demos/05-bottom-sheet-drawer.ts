/**
 * 05 · Bottom Sheet & Edge Navigation Drawer
 *
 * Demonstrates two independent Surfaces in an app shell:
 * - `edge({ edge: 'inline-start' })` — a logical edge, so the drawer follows `direction` (LTR/RTL)
 *   after `session.updateMetrics({ direction })`.
 * - A 3-detent bottom sheet: `withPhysics(pan({ axis: 'y' }), motion)` with `bounds` + `snap` detents
 *   + `'ios'` decay, so a fling lands on the nearest detent.
 * - `canConsume` for scroll-to-sheet handoff with the sheet's inner scrollable list.
 * - `touchActionMode: 'pan-y'` so the inner list keeps native compositor scrolling.
 * - `bindDismiss()` (CloseWatcher / Escape) as the non-gesture dismiss path.
 */
import { attachSurface } from '@gestures/dom';
import { bindDismiss } from '@gestures/dom/helpers';
import { createMotion, withPhysics } from '@gestures/physics/motion';
import { edge, pan } from '@gestures/recognizers';
import { autoMount, clamp, el, mountDemoShell, type DemoCleanup } from './shared.js';

const DETENTS = [0, 140, 260] as const; // 0 = full open, 140 = half, 260 = collapsed
/** Closed drawer offset (px, along the inline axis). */
const DRAWER_CLOSED_X = -220;

export function mount(root: HTMLElement): DemoCleanup {
  // --- DOM setup ---
  const shell = mountDemoShell(root, '05 · Bottom Sheet & Edge Navigation Drawer', 'Edge-swipe drawer and a three-height bottom sheet.', {
    about: 'An app shell with a navigation drawer you pull out from the screen edge and a bottom sheet with three resting heights.',
    gestures: [
      { name: 'Swipe in from the left edge', how: 'pull out the navigation drawer; it follows the reading direction' },
      { name: 'Drag the sheet up or down', how: 'it settles at the nearest of three heights, and a flick carries it further' },
      { name: 'Scroll the list inside the sheet', how: 'scrolls the list first; the sheet only moves once the list reaches its top' },
      { name: 'Esc or the system Back gesture', how: 'closes the drawer or sheet' },
      { name: 'Toggle RTL button', how: 'flips the layout to right-to-left; the drawer then comes from the right' },
    ],
  });

  const stage = el('div', { className: 'shell-stage', id: 'shell-stage' });
  const drawer = el('aside', { className: 'shell-drawer', id: 'shell-drawer' }, el('strong', {}, 'Navigation'), el('p', {}, 'Press Escape to dismiss'));
  const sheet = el('section', { className: 'shell-sheet', id: 'shell-sheet', tabindex: 0, 'aria-label': 'Bottom sheet' });
  const grip = el('div', { className: 'shell-sheet-grip' });
  const list = el('div', { className: 'shell-sheet-list', id: 'shell-sheet-list' });
  for (let i = 1; i <= 18; i++) list.append(el('p', {}, `Sheet item #${i}`));
  sheet.append(grip, list);
  stage.append(drawer, sheet);
  shell.stage.append(stage);

  let drawerOpen = false;
  let drawerX = DRAWER_CLOSED_X;
  let rtl = false;

  const updateDrawer = () => {
    const sign = rtl ? -1 : 1;
    drawer.style.transform = `translate3d(${(drawerX * sign).toFixed(1)}px, 0, 0)`;
    shell.setState({ drawerOpen, rtl, sheetY: sheetMotion.state.y, sheetPhase: sheetMotion.state.phase });
    shell.setStatus(`drawer=${drawerOpen ? 'open' : 'closed'} · sheetY=${Math.round(sheetMotion.state.y)} · dir=${rtl ? 'rtl' : 'ltr'}`);
  };

  // --- Motion (physics) ---

  // y = sheet's downward offset. On release, decay projects the fling, then `snap` springs to the
  // nearest detent; `bounds` + default rubber band resist dragging past full-open / collapsed.
  const sheetMotion = createMotion({
    initial: { y: 260 },
    bounds: { y: [0, 260] },
    snap: { y: DETENTS },
    decay: 'ios',
    onUpdate: (s) => {
      sheet.style.transform = `translate3d(0, ${s.y.toFixed(1)}px, 0)`;
      updateDrawer();
    },
  });

  // --- Gestures: edge drawer ---

  // Edge drawer swipe works directly on offset elements with attachSurface (originX/originY synced automatically)
  const stageHandle = attachSurface(stage, {
    gestures: edge({
      // Logical edge: left in LTR, right in RTL — resolved from the Surface's direction metrics.
      edge: 'inline-start',
      edgeWidthPx: 40, // activation zone: contacts must start within 40 px of the edge
      slopPx: 8, // small slop so the drawer responds almost immediately
      // p.totalX is cumulative physical travel since activation; flip it in RTL so "inward" is positive.
      onChange: (p) => {
        const inward = rtl ? -p.totalX : p.totalX;
        drawerX = clamp(DRAWER_CLOSED_X + inward, DRAWER_CLOSED_X, 0);
        updateDrawer();
      },
      // Open if released past halfway.
      onEnd: () => {
        drawerOpen = drawerX > DRAWER_CLOSED_X / 2;
        drawerX = drawerOpen ? 0 : DRAWER_CLOSED_X;
        shell.log(`drawer -> ${drawerOpen ? 'open' : 'closed'}`);
        updateDrawer();
      },
    }),
  });

  // --- Gestures: bottom sheet ---

  // 3-detent bottom sheet with scroll-to-sheet handoff when list.scrollTop === 0
  const sheetHandle = attachSurface(sheet, {
    // Vertical touch panning stays native-capable so the inner list can scroll on the compositor.
    touchActionMode: 'pan-y',
    // withPhysics turns pan deltas + release velocity into sheet motion (drag, fling, detent snap).
    gestures: withPhysics(
      pan({
        axis: 'y',
        // canConsume decides, per delta, whether the sheet or the list owns the drag. Consuming 0 leaves
        // the movement to native list scrolling instead of moving the sheet.
        canConsume: (_dx, dy) => {
          // If sheet is fully open (y === 0) and dragging up (dy < 0) or list is scrolled down, let list scroll
          if (sheetMotion.state.y <= 1 && (dy < 0 || list.scrollTop > 0)) {
            return { consumedX: 0, consumedY: 0 };
          }
          return { consumedX: 0, consumedY: dy };
        },
      }),
      sheetMotion,
    ),
  });

  // --- Non-gesture dismiss (Escape / CloseWatcher, incl. assistive-tech back gestures) ---
  const unbindDismiss = bindDismiss(window, () => {
    if (drawerOpen) {
      drawerOpen = false;
      drawerX = DRAWER_CLOSED_X;
      shell.log('dismiss -> closed drawer');
      updateDrawer();
    } else if (sheetMotion.state.y < 250) {
      sheetMotion.animateTo({ y: 260 });
      shell.log('dismiss -> collapsed sheet');
    }
  });

  // --- Controls ---
  const rtlBtn = el('button', { id: 'btn-rtl', 'aria-pressed': 'false' }, 'Toggle RTL');
  const openSheetBtn = el('button', { id: 'btn-open-sheet' }, 'Half Sheet');
  rtlBtn.addEventListener('click', () => {
    rtl = !rtl;
    stage.dir = rtl ? 'rtl' : 'ltr';
    rtlBtn.setAttribute('aria-pressed', String(rtl));
    // Tell the session the direction changed so 'inline-start' (Logical Axes) re-resolves to the other side.
    stageHandle.session.updateMetrics({ direction: rtl ? 'rtl' : 'ltr' });
    updateDrawer();
  });
  openSheetBtn.addEventListener('click', () => sheetMotion.animateTo({ y: 140 }));
  shell.controls.append(rtlBtn, openSheetBtn);

  sheet.style.transform = `translate3d(0, ${sheetMotion.state.y}px, 0)`;
  updateDrawer();

  return () => {
    unbindDismiss();
    stageHandle.dispose();
    sheetHandle.dispose();
    sheetMotion.dispose();
  };
}

autoMount(mount);
