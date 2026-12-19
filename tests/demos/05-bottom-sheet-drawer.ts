import { attachSurface } from '@gestures/dom';
import { bindDismiss } from '@gestures/dom/helpers';
import { createMotion, withPhysics } from '@gestures/physics/motion';
import { edge, pan } from '@gestures/recognizers';
import { autoMount, clamp, el, mountDemoShell, type DemoCleanup } from './shared.js';

const DETENTS = [0, 140, 260] as const; // 0 = full open, 140 = half, 260 = collapsed

export function mount(root: HTMLElement): DemoCleanup {
  const shell = mountDemoShell(
    root,
    '05 · Bottom Sheet & Edge Navigation Drawer',
    'edge(inline-start) RTL-aware drawer + 3-detent snapped bottom sheet over scrollable list + bindDismiss(CloseWatcher/Escape)',
  );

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
  let drawerX = -220;
  let rtl = false;

  const updateDrawer = () => {
    const sign = rtl ? -1 : 1;
    drawer.style.transform = `translate3d(${(drawerX * sign).toFixed(1)}px, 0, 0)`;
    shell.setState({ drawerOpen, rtl, sheetY: sheetMotion.state.y, sheetPhase: sheetMotion.state.phase });
    shell.setStatus(`drawer=${drawerOpen ? 'open' : 'closed'} · sheetY=${Math.round(sheetMotion.state.y)} · dir=${rtl ? 'rtl' : 'ltr'}`);
  };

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

  // Edge drawer swipe works directly on offset elements with attachSurface (originX/originY synced automatically)
  const stageHandle = attachSurface(stage, {
    gestures: edge({
      edge: 'inline-start',
      edgeWidthPx: 40,
      slopPx: 8,
      onChange: (p) => {
        const inward = rtl ? -p.totalX : p.totalX;
        drawerX = clamp(-220 + inward, -220, 0);
        updateDrawer();
      },
      onEnd: () => {
        drawerOpen = drawerX > -110;
        drawerX = drawerOpen ? 0 : -220;
        shell.log(`drawer -> ${drawerOpen ? 'open' : 'closed'}`);
        updateDrawer();
      },
    }),
  });

  // 3-detent bottom sheet with scroll-to-sheet handoff when list.scrollTop === 0
  const sheetHandle = attachSurface(sheet, {
    touchActionMode: 'pan-y',
    gestures: withPhysics(
      pan({
        axis: 'y',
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

  const unbindDismiss = bindDismiss(window, () => {
    if (drawerOpen) {
      drawerOpen = false;
      drawerX = -220;
      shell.log('dismiss -> closed drawer');
      updateDrawer();
    } else if (sheetMotion.state.y < 250) {
      sheetMotion.animateTo({ y: 260 });
      shell.log('dismiss -> collapsed sheet');
    }
  });

  const rtlBtn = el('button', { id: 'btn-rtl', 'aria-pressed': 'false' }, 'Toggle RTL');
  const openSheetBtn = el('button', { id: 'btn-open-sheet' }, 'Half Sheet');
  rtlBtn.addEventListener('click', () => {
    rtl = !rtl;
    stage.dir = rtl ? 'rtl' : 'ltr';
    rtlBtn.setAttribute('aria-pressed', String(rtl));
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
