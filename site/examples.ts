import { attach, pointerSensor, selectionArbiterPlugin } from '@gestures/dom';
import { swipe } from '@gestures/recognizers';
import { createPoliteAnnouncer } from '../playground/overlay.js';

export interface ExampleTab {
  readonly id: string;
  readonly label: string;
  readonly install: string;
  readonly code: string;
}

export const QUICK_START_EXAMPLES: readonly ExampleTab[] = [
  {
    id: 'vanilla',
    label: 'Canvas',
    install: 'pnpm add @gestures/dom @gestures/recognizers',
    code: `import { attachSurface, exclusive, simultaneous } from '@gestures/dom';
import { pan, pinch, tap } from '@gestures/recognizers';

const handle = attachSurface(canvasEl, {
  gestures: [
    simultaneous(
      pan({ axis: 'both', onChange: (e) => camera.pan(e.deltaX, e.deltaY) }),
      pinch({ onChange: (e) => camera.zoomAt(e.deltaScale, e.focalX, e.focalY) }),
    ),
    exclusive(
      tap({ taps: 2, onRecognize: () => camera.reset() }),
      tap({ taps: 1, onRecognize: (e) => camera.selectAt(e.x, e.y) }),
    ),
  ],
});`,
  },
  {
    id: 'sequence',
    label: 'Hold → Drag',
    install: 'pnpm add @gestures/dom @gestures/recognizers',
    code: `import { attachSurface, sequence } from '@gestures/dom';
import { hold, pan } from '@gestures/recognizers';

const reset = () => cardEl.classList.remove('pressing', 'lifted');

attachSurface(cardEl, {
  gestures: sequence(
    hold({
      delayMs: 300,
      onHighlight: () => cardEl.classList.add('pressing'),
      onStart: () => cardEl.classList.add('lifted'),
      onEnd: reset,
      onCancel: reset,
    }),
    pan({
      onChange: (e) => cardEl.style.setProperty('--drag', \`\${e.totalX}px, \${e.totalY}px\`),
      onEnd: reset,
      onCancel: reset,
    }),
  ),
});`,
  },
  {
    id: 'physics',
    label: 'Physics',
    install: 'pnpm add @gestures/dom @gestures/recognizers @gestures/physics',
    code: `import { attachSurface, simultaneous } from '@gestures/dom';
import { createMotion, withPhysics } from '@gestures/physics/motion';
import { pan, pinch } from '@gestures/recognizers';

// Inline: wrap any recognizer with rubber-band bounds, fling decay & springs
attachSurface(trackEl, {
  gestures: withPhysics(pan({ axis: 'x' }), {
    bounds: { x: [-140, 140] },
    onUpdate: ({ x }) => {
      puckEl.style.transform = \`translate3d(\${x.toFixed(1)}px, 0, 0)\`;
    },
  }),
});

// Shared controller: wrap a combinator tree + drive imperative controls
const motion = createMotion({
  bounds: { x: [-200, 200], scale: [0.5, 3] },
  onUpdate: ({ x, y, scale }) => {
    cardEl.style.transform = \`translate3d(\${x}px, \${y}px, 0) scale(\${scale})\`;
  },
});

attachSurface(canvasEl, {
  gestures: withPhysics(simultaneous(pan(), pinch()), motion),
});
resetBtn.onclick = () => motion.animateTo({ x: 0, y: 0, scale: 1 });`,
  },
  {
    id: 'no-mouse',
    label: 'No Mouse',
    install: 'pnpm add @gestures/dom @gestures/recognizers',
    code: `import { attach, attachSurface, pointerSensor, simultaneous } from '@gestures/dom';
import { pan, swipe } from '@gestures/recognizers';

// Touch & stylus only — mouse keeps native clicks, text selection & wheel
attachSurface(carouselEl, {
  sensorOptions: {
    pointer: { allowedDeviceKinds: ['touch', 'pen'] },
    trackpad: false, // omit if you still want trackpad / wheel gestures
  },
  gestures: simultaneous(
    pan({ axis: 'x', onChange: (e) => carousel.offset(e.totalX) }),
    swipe({ directions: ['left', 'right'], onRecognize: (e) => carousel.step(e.direction) }),
  ),
});

// Or with bare attach(): filter pointerSensor directly (e.g. touch-only)
attach(cardEl, {
  sensors: [pointerSensor({ allowedDeviceKinds: ['touch'] })],
  gestures: swipe({ onRecognize: (e) => card.dismiss(e.direction) }),
});`,
  },
  {
    id: 'react',
    label: 'React',
    install: 'pnpm add @gestures/react @gestures/dom @gestures/recognizers @gestures/physics',
    code: `import { useRef } from 'react';
import { GestureSurface, useMotion, useSurface } from '@gestures/react';
import { simultaneous } from '@gestures/dom';
import { withPhysics } from '@gestures/physics/motion';
import { pan, pinch } from '@gestures/recognizers';

// Hook wrapper — updates in place without tearing down live drags
export function Canvas({ onPan, onZoom }: { onPan: (dx: number, dy: number) => void; onZoom: (s: number, fx: number, fy: number) => void }) {
  const { ref } = useSurface<HTMLDivElement>({
    gestures: simultaneous(
      pan({ onChange: (e) => onPan(e.deltaX, e.deltaY) }),
      pinch({ onChange: (e) => onZoom(e.deltaScale, e.focalX, e.focalY) }),
    ),
  });
  return <div ref={ref} tabIndex={0} className="canvas" />;
}

// Declarative component + persistent MotionController
export function DraggableCard() {
  const cardRef = useRef<HTMLDivElement>(null);
  const motion = useMotion({
    bounds: { x: [-120, 120] },
    onUpdate: ({ x }) => {
      if (cardRef.current) cardRef.current.style.transform = \`translate3d(\${x}px, 0, 0)\`;
    },
  });
  return <GestureSurface ref={cardRef} className="card" gestures={withPhysics(pan({ axis: 'x' }), motion)} />;
}`,
  },
  {
    id: 'headless',
    label: 'No DOM',
    install: 'pnpm add @gestures/core @gestures/recognizers',
    code: `import { asContactEpoch, GestureSession, simultaneous } from '@gestures/core';
import { createDirectContact, createManualClock } from '@gestures/core/testing';
import { pan, pinch } from '@gestures/recognizers';

const clock = createManualClock(0);
const session = new GestureSession({
  clock,
  metrics: { width: 800, height: 600 },
  gestures: simultaneous(
    pan({ onChange: (e) => console.log('pan', e.totalX, e.totalY) }),
    pinch({ onChange: (e) => console.log('pinch', e.scale.toFixed(2)) }),
  ),
});

const c1 = createDirectContact({ epoch: asContactEpoch(1), pointerId: 1, x: 100, y: 120, timeStamp: 0 });
session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, active: [c1], changed: [c1], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });`,
  },
  {
    id: 'vue',
    label: 'Vue',
    install: 'pnpm add @gestures/dom @gestures/recognizers',
    code: `<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { attachSurface, simultaneous } from '@gestures/dom';
import { pan, pinch } from '@gestures/recognizers';

const el = ref<HTMLElement | null>(null);
let handle: ReturnType<typeof attachSurface> | null = null;

onMounted(() => {
  if (!el.value) return;
  handle = attachSurface(el.value, {
    gestures: simultaneous(
      pan({ onChange: (e) => console.log(e.deltaX, e.deltaY) }),
      pinch({ onChange: (e) => console.log(e.scale) }),
    ),
  });
});

onBeforeUnmount(() => handle?.dispose());
</script>

<template><div ref="el" tabindex="0" class="canvas" /></template>`,
  },
  {
    id: 'svelte',
    label: 'Svelte',
    install: 'pnpm add @gestures/dom @gestures/recognizers',
    code: `<script lang="ts">
import { attachSurface, simultaneous } from '@gestures/dom';
import { pan, pinch } from '@gestures/recognizers';

function gesturable(node: HTMLElement) {
  const handle = attachSurface(node, {
    gestures: simultaneous(
      pan({ onChange: (e) => console.log(e.deltaX, e.deltaY) }),
      pinch({ onChange: (e) => console.log(e.scale) }),
    ),
  });
  return {
    destroy: () => handle.dispose(),
  };
}
</script>

<div use:gesturable tabindex="0" class="canvas" />`,
  },
  {
    id: 'replay',
    label: 'Replay',
    install: 'pnpm add -D @gestures/devtools',
    code: `// 1. In the browser: capture normalized zero-PII JSONL
import type { InputFrame } from '@gestures/core';
import { attachSurface } from '@gestures/dom';
import { serializeTrace } from '@gestures/devtools/trace';
const frames: InputFrame[] = [];
attachSurface(el, { onFrame: (f) => frames.push(f), gestures });
const jsonl = serializeTrace(frames); // strips nativeEvent

// 2. In Vitest (Node, zero DOM): replay the exact bug forever
import { GestureSession } from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import { parseTrace, replayTrace } from '@gestures/devtools/trace';
const parsed = parseTrace(jsonl, { mode: 'strict' });
const clock = createManualClock(parsed[0]?.timeStamp ?? 0);
const session = new GestureSession({ clock, metrics: { width: 800, height: 600 }, gestures });
replayTrace(parsed, session, clock, { flushMs: 500 });`,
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
  'true',
  'false',
]);

const TOKEN_RE =
  /(\/\/[^\n]*|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:0x[\da-fA-F]+|\d+(?:\.\d+)?)\b|\b[A-Za-z_$][\w$]*\b(?=\s*\()|\b[A-Z][A-Za-z0-9_]*\b|\b[A-Za-z_$][\w$]*\b)/g;

/** Safely renders syntax-highlighted code using DOM text nodes (zero innerHTML). */
export function renderHighlightedCode(target: HTMLElement, code: string): void {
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
  tablist.setAttribute('aria-label', 'Quick start examples');

  const panelsHost = document.createElement('div');
  panelsHost.className = 'tab-panels';

  const statusSlotA = document.createElement('span');
  statusSlotA.className = 'sr-only';
  statusSlotA.setAttribute('role', 'status');
  statusSlotA.setAttribute('aria-live', 'polite');
  statusSlotA.setAttribute('aria-atomic', 'true');
  const statusSlotB = statusSlotA.cloneNode(false) as HTMLSpanElement;
  const announcePolite = createPoliteAnnouncer([statusSlotA, statusSlotB]);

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

  const copyTimers = new Set<ReturnType<typeof setTimeout>>();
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
    const setCopyFeedback = (label: string, announcement: string) => {
      copyBtn.textContent = label;
      announcePolite(announcement);
      if (resetCopyTimer) {
        clearTimeout(resetCopyTimer);
        copyTimers.delete(resetCopyTimer);
      }
      resetCopyTimer = setTimeout(() => {
        copyTimers.delete(resetCopyTimer as ReturnType<typeof setTimeout>);
        resetCopyTimer = null;
        copyBtn.textContent = 'Copy';
      }, 1500);
      copyTimers.add(resetCopyTimer);
    };
    copyBtn.addEventListener('click', () => {
      const text = example.code;
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        void navigator.clipboard
          .writeText(text)
          .then(
            () => {
              if (!disposed) setCopyFeedback('Copied', `Copied ${example.label} code example`);
            },
            () => {
              if (!disposed) setCopyFeedback('Copy failed', 'Clipboard permission denied');
            },
          );
      } else {
        setCopyFeedback('Unavailable', 'Clipboard unavailable');
      }
    });

    toolbar.append(install, copyBtn);

    const pre = document.createElement('pre');
    pre.className = 'code-pre';
    pre.tabIndex = 0;
    pre.setAttribute('aria-label', `${example.label} code example`);
    const codeEl = document.createElement('code');
    renderHighlightedCode(codeEl, example.code);
    pre.append(codeEl);

    panel.append(toolbar, pre);
    panelsHost.append(panel);
    panelEls.push(panel);
    preEls.push(pre);
  });

  root.append(tablist, panelsHost, statusSlotA, statusSlotB);

  // Touch/pen swipe between example tabs while preserving active text selection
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

  let disposed = false;
  return () => {
    disposed = true;
    for (const timer of copyTimers) clearTimeout(timer);
    copyTimers.clear();
    swipeHandle.dispose();
  };
}
