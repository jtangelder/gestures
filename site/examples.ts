import { attach, pointerSensor, selectionArbiterPlugin } from '@gestures/dom';
import { swipe } from '@gestures/recognizers';

export interface ExampleTab {
  readonly id: string;
  readonly label: string;
  readonly install: string;
  readonly code: string;
}

export const QUICK_START_EXAMPLES: readonly ExampleTab[] = [
  {
    id: 'vanilla',
    label: 'Vanilla TS',
    install: 'pnpm add @gestures/core @gestures/dom @gestures/recognizers',
    code: `import { exclusive, simultaneous } from '@gestures/core';
import { attach, rafSchedulePlugin, standardPlugins, standardSensors } from '@gestures/dom';
import { pan, pinch, tap } from '@gestures/recognizers';

const ac = new AbortController();

const handle = attach(canvasEl, {
  sensors: standardSensors(),
  plugins: [
    ...standardPlugins(), // coordinator, surface policy, reduced motion, viewport, guards
    rafSchedulePlugin(),  // coalesces continuous onMove to same-frame rAF
  ],
  signal: ac.signal,
  gestures: [
    simultaneous(
      pan({ axis: 'both', onMove: (e) => camera.pan(e.deltaX, e.deltaY) }),
      pinch({ onMove: (e) => camera.zoomAt(e.deltaScale, e.focalX, e.focalY) }),
    ),
    exclusive(
      tap({ taps: 2, onRecognize: () => camera.reset() }),
      tap({ taps: 1, onRecognize: (e) => camera.selectAt(e.x, e.y) }),
    ),
  ],
});

// Update callbacks/options in place mid-drag without tearing down active state:
handle.update({ gestures: nextGestures });`,
  },
  {
    id: 'sequence',
    label: 'Sequence (Hold → Pan)',
    install: 'pnpm add @gestures/core @gestures/dom @gestures/recognizers',
    code: `import { sequence } from '@gestures/core';
import { attach, standardPlugins, standardSensors } from '@gestures/dom';
import { hold, pan } from '@gestures/recognizers';

const clearState = () => cardEl.classList.remove('pressing', 'lifted');

// Hold 300ms to lift a card, then hand the active contact straight to pan()
// without lifting the finger (use axis: 'x' or touchActionMode: 'manual' if
// native vertical page scroll must remain active on touchscreens):
attach(cardEl, {
  sensors: standardSensors(),
  plugins: standardPlugins(),
  gestures: [
    sequence(
      hold({
        delayMs: 300,
        onHighlight: () => cardEl.classList.add('pressing'),
        onStart: () => cardEl.classList.add('lifted'),
        onEnd: clearState,
        onCancel: clearState,
      }),
      pan({
        axis: 'both',
        onMove: (e) => cardEl.style.setProperty('--drag', \`\${e.totalX}px, \${e.totalY}px\`),
        onEnd: clearState,
        onCancel: clearState,
      }),
    ),
  ],
});`,
  },
  {
    id: 'react',
    label: 'React',
    install: 'pnpm add @gestures/core @gestures/dom @gestures/recognizers',
    code: `import { useEffect, useRef } from 'react';
import { simultaneous } from '@gestures/core';
import { attach, standardPlugins, standardSensors } from '@gestures/dom';
import { pan, pinch } from '@gestures/recognizers';

export function Canvas() {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const handle = attach(el, {
      sensors: standardSensors(),
      plugins: standardPlugins(),
      gestures: simultaneous(
        pan({ axis: 'both', onMove: (e) => console.log('pan', e.deltaX, e.deltaY) }),
        pinch({ onMove: (e) => console.log('scale', e.scale) }),
      ),
    });
    return () => handle.dispose();
  }, []);

  return <div ref={ref} tabIndex={0} role="region" aria-label="Interactive gesture canvas" className="canvas" />;
}`,
  },
  {
    id: 'vue',
    label: 'Vue',
    install: 'pnpm add @gestures/core @gestures/dom @gestures/recognizers',
    code: `<script setup lang="ts">
import { ref, watchEffect } from 'vue';
import { attach, standardPlugins, standardSensors } from '@gestures/dom';
import { pan, tap } from '@gestures/recognizers';

const target = ref<HTMLElement | null>(null);

watchEffect((onCleanup) => {
  if (!target.value) return;
  const handle = attach(target.value, {
    sensors: standardSensors(),
    plugins: standardPlugins(),
    gestures: [
      pan({ axis: 'x', onMove: (e) => console.log('dx', e.deltaX) }),
      tap({ onRecognize: () => console.log('tap') }),
    ],
  });
  onCleanup(() => handle.dispose());
});
</script>

<template>
  <div ref="target" class="card">Swipe or tap</div>
</template>`,
  },
  {
    id: 'svelte',
    label: 'Svelte',
    install: 'pnpm add @gestures/core @gestures/dom @gestures/recognizers',
    code: `<script lang="ts">
  import { attach, standardPlugins, standardSensors } from '@gestures/dom';
  import { pan } from '@gestures/recognizers';

  let x = $state(0);

  function gestures(node: HTMLElement) {
    const handle = attach(node, {
      sensors: standardSensors(),
      plugins: standardPlugins(),
      gestures: [pan({ axis: 'x', onMove: (e) => (x += e.deltaX) })],
    });
    return { destroy: () => handle.dispose() };
  }
</script>

<div use:gestures>Offset: {Math.round(x)}px</div>`,
  },
  {
    id: 'solid',
    label: 'Solid',
    install: 'pnpm add @gestures/core @gestures/dom @gestures/recognizers',
    code: `import { createSignal, onCleanup, onMount } from 'solid-js';
import { attach, standardPlugins, standardSensors } from '@gestures/dom';
import { pan } from '@gestures/recognizers';

export function Draggable() {
  let el: HTMLDivElement | undefined;
  const [pos, setPos] = createSignal({ x: 0, y: 0 });

  onMount(() => {
    if (!el) return;
    const handle = attach(el, {
      sensors: standardSensors(),
      plugins: standardPlugins(),
      gestures: [pan({ axis: 'both', onMove: (e) => setPos({ x: e.totalX, y: e.totalY }) })],
    });
    onCleanup(() => handle.dispose());
  });

  return <div ref={el}>({Math.round(pos().x)}, {Math.round(pos().y)})</div>;
}`,
  },
  {
    id: 'angular',
    label: 'Angular',
    install: 'pnpm add @gestures/core @gestures/dom @gestures/recognizers',
    code: `import { afterNextRender, Component, DestroyRef, ElementRef, inject, viewChild } from '@angular/core';
import { attach, standardPlugins, standardSensors } from '@gestures/dom';
import { pan } from '@gestures/recognizers';

@Component({
  selector: 'app-canvas',
  template: '<div #stage tabindex="0" role="region" aria-label="Interactive gesture canvas" class="stage"></div>',
})
export class CanvasComponent {
  readonly stage = viewChild<ElementRef<HTMLElement>>('stage');

  constructor() {
    const destroyRef = inject(DestroyRef);
    afterNextRender(() => {
      const el = this.stage()?.nativeElement;
      if (!el) return;
      const handle = attach(el, {
        sensors: standardSensors(),
        plugins: standardPlugins(),
        gestures: [pan({ axis: 'both', onMove: (e) => console.log(e.totalX, e.totalY) })],
      });
      destroyRef.onDestroy(() => handle.dispose());
    });
  }
}`,
  },
  {
    id: 'lit',
    label: 'Lit',
    install: 'pnpm add @gestures/core @gestures/dom @gestures/recognizers',
    code: `import { LitElement, html } from 'lit';
import { attach, standardPlugins, standardSensors, type GestureHandle } from '@gestures/dom';
import { pinch } from '@gestures/recognizers';

export class ZoomBox extends LitElement {
  #handle?: GestureHandle;

  override connectedCallback() {
    super.connectedCallback();
    this.#handle = attach(this, {
      sensors: standardSensors(),
      plugins: standardPlugins(),
      gestures: [pinch({ onMove: (e) => console.log('scale', e.scale) })],
    });
  }

  connectedMoveCallback() { this.#handle?.adopt(); }
  adoptedCallback() { this.#handle?.adopt(); }

  override disconnectedCallback() {
    this.#handle?.dispose();
    this.#handle = undefined;
    super.disconnectedCallback();
  }

  override render() {
    return html\`<slot></slot>\`;
  }
}`,
  },
];

const KEYWORDS = new Set([
  'import',
  'from',
  'export',
  'const',
  'let',
  'return',
  'new',
  'function',
  'class',
  'extends',
  'override',
  'readonly',
  'as',
  'type',
]);

const TOKEN_RE =
  /(\/\/[^\n]*|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:0x[\da-fA-F]+|\d+(?:\.\d+)?)\b|\b[A-Za-z_$][\w$]*\b(?=\s*\()|\b[A-Z][A-Za-z0-9_]*\b|\b[A-Za-z_$][\w$]*\b)/g;

/** Safely renders syntax-highlighted code using DOM text nodes (zero innerHTML). */
function renderHighlightedCode(target: HTMLElement, code: string): void {
  target.replaceChildren();
  let lastIndex = 0;
  for (const match of code.matchAll(TOKEN_RE)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      target.append(document.createTextNode(code.slice(lastIndex, start)));
    }
    const token = match[0];
    let cls: string | null = null;
    if (token.startsWith('//')) cls = 'tok-com';
    else if (token.startsWith("'") || token.startsWith('`')) cls = 'tok-str';
    else if (/^\d/.test(token)) cls = 'tok-num';
    else if (KEYWORDS.has(token)) cls = 'tok-kw';
    else if (/^[A-Z]/.test(token)) cls = 'tok-type';
    else if (code[start + token.length] === '(') cls = 'tok-fn';

    if (cls) {
      const span = document.createElement('span');
      span.className = cls;
      span.textContent = token;
      target.append(span);
    } else {
      target.append(document.createTextNode(token));
    }
    lastIndex = start + token.length;
  }
  if (lastIndex < code.length) {
    target.append(document.createTextNode(code.slice(lastIndex)));
  }
}

/** Mounts accessible WAI-ARIA APG tabs with keyboard, find-in-page, copy, and touch swipe navigation. */
export function mountCodeTabs(root: HTMLElement): () => void {
  root.replaceChildren();

  const tablist = document.createElement('div');
  tablist.className = 'tablist-wrap';
  tablist.setAttribute('role', 'tablist');
  tablist.setAttribute('aria-label', 'Framework quick start examples');

  const panelsHost = document.createElement('div');
  panelsHost.className = 'tab-panels';

  const statusLive = document.createElement('span');
  statusLive.className = 'sr-only';
  statusLive.setAttribute('role', 'status');
  statusLive.setAttribute('aria-live', 'polite');

  const tabButtons: HTMLButtonElement[] = [];
  const panelEls: HTMLDivElement[] = [];
  const preEls: HTMLPreElement[] = [];
  let activeIndex = 0;

  const selectTab = (index: number, focus = false) => {
    activeIndex = Math.max(0, Math.min(QUICK_START_EXAMPLES.length - 1, index));
    tabButtons.forEach((btn, i) => {
      const selected = i === activeIndex;
      btn.setAttribute('aria-selected', String(selected));
      btn.tabIndex = selected ? 0 : -1;
    });
    panelEls.forEach((panel, i) => {
      if (i === activeIndex) {
        panel.removeAttribute('hidden');
      } else {
        panel.setAttribute('hidden', 'until-found');
      }
    });
    const activeBtn = tabButtons[activeIndex];
    if (focus) activeBtn?.focus();
    activeBtn?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  };

  QUICK_START_EXAMPLES.forEach((example, idx) => {
    const tabId = `qs-tab-${example.id}`;
    const panelId = `qs-panel-${example.id}`;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = tabId;
    btn.className = 'tab-btn';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-controls', panelId);
    btn.setAttribute('aria-selected', String(idx === 0));
    btn.tabIndex = idx === 0 ? 0 : -1;
    btn.textContent = example.label;
    btn.addEventListener('click', () => selectTab(idx));
    btn.addEventListener('keydown', (e) => {
      const count = QUICK_START_EXAMPLES.length;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        selectTab((idx + 1) % count, true);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        selectTab((idx - 1 + count) % count, true);
      } else if (e.key === 'Home') {
        e.preventDefault();
        selectTab(0, true);
      } else if (e.key === 'End') {
        e.preventDefault();
        selectTab(count - 1, true);
      }
    });
    tablist.append(btn);
    tabButtons.push(btn);

    const panel = document.createElement('div');
    panel.id = panelId;
    panel.className = 'tab-panel';
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', tabId);
    if (idx !== 0) panel.setAttribute('hidden', 'until-found');
    panel.addEventListener('beforematch', () => selectTab(idx));

    const toolbar = document.createElement('div');
    toolbar.className = 'code-toolbar';

    const install = document.createElement('code');
    install.className = 'install-cmd';
    install.textContent = example.install;

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'copy-btn';
    copyBtn.textContent = 'Copy';
    copyBtn.setAttribute('aria-label', `Copy ${example.label} example`);
    let resetCopyTimer: ReturnType<typeof setTimeout> | null = null;
    copyBtn.addEventListener('click', () => {
      const text = example.code;
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        void navigator.clipboard
          .writeText(text)
          .then(() => {
            copyBtn.textContent = 'Copied';
            statusLive.textContent = `Copied ${example.label} code example`;
            if (resetCopyTimer) clearTimeout(resetCopyTimer);
            resetCopyTimer = setTimeout(() => {
              copyBtn.textContent = 'Copy';
            }, 1500);
          })
          .catch(() => {
            copyBtn.textContent = 'Copy failed';
            statusLive.textContent = 'Clipboard permission denied';
            if (resetCopyTimer) clearTimeout(resetCopyTimer);
            resetCopyTimer = setTimeout(() => {
              copyBtn.textContent = 'Copy';
            }, 1500);
          });
      }
    });

    toolbar.append(install, copyBtn);

    const pre = document.createElement('pre');
    pre.className = 'code-pre';
    pre.tabIndex = 0;
    const codeEl = document.createElement('code');
    renderHighlightedCode(codeEl, example.code);
    pre.append(codeEl);

    panel.append(toolbar, pre);
    panelsHost.append(panel);
    panelEls.push(panel);
    preEls.push(pre);
  });

  root.append(tablist, panelsHost, statusLive);

  // Touch/pen swipe between example tabs while preserving active text selection (W108)
  const swipeHandle = attach(panelsHost, {
    sensors: [pointerSensor({ allowedDeviceKinds: ['touch', 'pen'] })],
    plugins: [selectionArbiterPlugin({ allowTouchSwipeOnText: true })],
    touchActionMode: 'manual',
    gestures: [
      swipe({
        directions: ['left', 'right'],
        minVelocityPxPerSec: 180,
        onRecognize: (ev) => {
          const pre = preEls[activeIndex];
          const canRight = pre ? pre.scrollLeft + pre.clientWidth < pre.scrollWidth - 2 : false;
          const canLeft = pre ? pre.scrollLeft > 2 : false;
          if (ev.direction === 'left' && !canRight && activeIndex < QUICK_START_EXAMPLES.length - 1) {
            selectTab(activeIndex + 1);
          } else if (ev.direction === 'right' && !canLeft && activeIndex > 0) {
            selectTab(activeIndex - 1);
          }
        },
      }),
    ],
  });

  return () => swipeHandle.dispose();
}
