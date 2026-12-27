import console from 'node:console';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = process.cwd();
const demosDir = resolve(root, 'tests/demos');
const defaultOutDir = resolve(demosDir, 'dist');
const REPO = 'https://github.com/jtangelder/gestures';
export const SOURCE_BASE = `${REPO}/blob/main/tests/demos`;

export const DEMOS = [
  {
    id: '01-photo-lightbox',
    title: '01 · Photo Lightbox & Cropper',
    subtitle: 'Zoom, pan and swipe through photos with natural momentum.',
    about: 'Pinch-to-zoom photo viewer with momentum, rubber-banded edges and a swipe to flip between photos.',
    gestures: [
      { name: 'Pinch or Ctrl/⌘ + scroll', how: 'zoom in and out (two fingers on touch, the wheel or a trackpad pinch on desktop)' },
      { name: 'Drag', how: 'pan around a zoomed-in photo; it glides to a stop and bounces softly at the edges' },
      { name: 'Double-tap', how: 'zoom into the spot you tapped; double-tap again to zoom back out' },
      { name: 'Tap, then drag up or down', how: 'one-finger zoom, like in Maps' },
      { name: 'Single tap', how: 'show or hide the photo caption and controls' },
      { name: 'Quick horizontal swipe', how: 'jump to the next photo (when not zoomed in)' },
    ],
  },
  {
    id: '02-card-deck',
    title: '02 · Swipeable Card Deck',
    subtitle: 'Swipe cards away like Tinder, with undo.',
    about: 'A Tinder-style card deck: swipe the top card away to like or pass, with the next card revealing as you drag.',
    gestures: [
      { name: 'Drag the card left or right', how: 'it follows your finger and tilts; release past the middle to commit, or let go earlier to snap back' },
      { name: 'Quick flick', how: 'a fast swipe commits even over a short distance' },
      { name: 'Like / Nope / Undo buttons', how: 'the same actions without gestures, so the deck stays keyboard and screen-reader friendly' },
    ],
  },
  {
    id: '03-kanban-board',
    title: '03 · Kanban Board (Scrollable Columns + Nested Reorder)',
    subtitle: 'Drag cards between scrolling columns without fighting the scroll.',
    about: 'A kanban board where cards can be dragged between columns without breaking scrolling.',
    gestures: [
      { name: 'Swipe sideways', how: 'scroll the board horizontally' },
      { name: 'Scroll up or down', how: 'scroll a column normally' },
      { name: 'Press and hold a card, then drag', how: 'pick it up and move it to another column; the short hold is what separates dragging from scrolling' },
      { name: 'Edit a card title', how: "type in a card's text field; text selection and the caret still work" },
      { name: 'Keyboard', how: 'focus a card handle and press ArrowLeft/ArrowRight to move it between columns' },
    ],
  },
  {
    id: '04-inking-canvas',
    title: '04 · Stylus Drawing & Inking Canvas',
    subtitle: 'Draw with a pen while two fingers move the canvas.',
    about: 'A drawing canvas that tells pens, fingers and palms apart, with a camera you move with two fingers.',
    gestures: [
      { name: 'Draw with a pen, mouse or finger', how: 'one contact draws a smooth, pressure-sensitive stroke' },
      { name: 'Two fingers: pinch, twist and move', how: 'zoom, rotate and pan the canvas instead of drawing' },
      { name: 'Double-tap with two fingers', how: 'undo the last stroke' },
      { name: 'Double-tap with three fingers', how: 'redo it' },
      { name: 'Hover a pen or mouse', how: 'shows a cursor preview before you touch down' },
      { name: 'Pen-Only Mode button', how: 'ignore finger and palm touches so you can rest your hand on the screen' },
    ],
  },
  {
    id: '05-bottom-sheet-drawer',
    title: '05 · Bottom Sheet & Edge Navigation Drawer',
    subtitle: 'Edge-swipe drawer and a three-height bottom sheet.',
    about: 'An app shell with a navigation drawer you pull out from the screen edge and a bottom sheet with three resting heights.',
    gestures: [
      { name: 'Swipe in from the left edge', how: 'pull out the navigation drawer; it follows the reading direction' },
      { name: 'Drag the sheet up or down', how: 'it settles at the nearest of three heights, and a flick carries it further' },
      { name: 'Scroll the list inside the sheet', how: 'scrolls the list first; the sheet only moves once the list reaches its top' },
      { name: 'Esc', how: 'closes the drawer or sheet' },
      { name: 'Toggle RTL button', how: 'flips the layout to right-to-left; the drawer then comes from the right' },
    ],
  },
  {
    id: '06-inbox-list',
    title: '06 · Inbox List (Swipe-to-Action, Pull-to-Refresh & Multi-Select)',
    subtitle: 'Swipe actions, pull-to-refresh and multi-select in one list.',
    about: 'An email-style inbox: swipe rows to reveal actions, pull the list down to refresh, and press-and-hold to select several.',
    gestures: [
      { name: 'Swipe a row left', how: 'reveal Archive; tap it or swipe all the way to archive and remove the message' },
      { name: 'Swipe a row right', how: 'reveal Delete; tap it or swipe all the way to delete and remove the message' },
      { name: 'Pull down at the top of the list', how: 'refresh, like in Twitter or Instagram: release past the ring to load new messages' },
      { name: 'Press and hold a row', how: 'start multi-select; then tap rows to add or remove them' },
      { name: 'Scroll', how: 'drag up or down to move through the list' },
      { name: 'Keyboard', how: 'focus a row, then press ArrowLeft/ArrowRight to reveal Archive/Delete, Escape to close, or Enter/Space to toggle selection' },
    ],
  },
  {
    id: '07-cad-viewport',
    title: '07 · 3D Turntable / CAD Viewport',
    subtitle: 'Mouse-button and multi-touch camera controls for a 3D viewport.',
    about: 'A 3D viewport where each mouse button and touch gesture controls the camera differently, like in CAD or Blender.',
    gestures: [
      { name: 'One-finger drag or left-drag (or scroll)', how: 'orbit the model' },
      { name: 'Two-finger drag or middle-drag', how: 'pan the view' },
      { name: 'Two-finger twist or right-drag', how: 'roll the camera (Windows preserves plain right-click context menu; macOS/Linux suppress it on pointerdown so right-drag never aborts)' },
      { name: 'Pinch or Ctrl/⌘ + scroll', how: 'zoom in and out' },
      { name: 'Double-tap or Reset View button', how: 'return to the starting camera' },
    ],
  },
  {
    id: '08-whiteboard-nodes',
    title: '08 · Infinite Whiteboard & Node Graph',
    subtitle: 'An infinite canvas with movable, editable notes.',
    about: 'An infinite whiteboard with sticky notes: move the canvas and the notes independently, even with several fingers at once.',
    gestures: [
      { name: 'Drag the background', how: 'pan the whiteboard (Hand tool, or Select tool with two fingers)' },
      { name: 'Pinch or Ctrl/⌘ + scroll', how: 'zoom the whole board' },
      { name: 'Twist a note with two fingers', how: 'rotate that sticky note' },
      { name: 'Drag a note', how: 'move it; adding a second finger takes over and moves the whole board instead' },
      { name: 'Double-tap a note', how: 'edit its text; tap outside or press Esc to finish' },
      { name: 'Tool button', how: 'switch between Select and Hand' },
      { name: 'Keyboard', how: 'focus a note and press Arrow keys (Shift for 40px) to move it, or Enter to edit' },
    ],
  },
  {
    id: '09-video-timeline',
    title: '09 · Video Timeline Scrubber & Media Player',
    subtitle: 'Scrub a timeline, double-tap to seek, hold for 2× speed.',
    about: 'A video player with a scrubbable timeline, plus tap shortcuts on the picture like YouTube.',
    gestures: [
      { name: 'Drag the timeline', how: 'scrub through the video; flick it and it keeps gliding' },
      { name: 'Pinch the timeline', how: 'zoom the time scale in and out' },
      { name: '← / → on the focused timeline', how: 'step back and forward with the keyboard' },
      { name: 'Double-tap the left or right half of the screen', how: 'skip 10 seconds back or forward' },
      { name: 'Tap the screen', how: 'play or pause' },
      { name: 'Press and hold the screen', how: 'play at 2× speed while you hold' },
    ],
  },
  {
    id: '10-audio-mixer',
    title: '10 · Multi-Touch Audio Mixer & Dial Console',
    subtitle: 'Many controls, many fingers, no cross-talk.',
    about: 'A mixing console with six faders and six dials that you can play with several fingers at once, plus a live trace readout.',
    gestures: [
      { name: 'Drag a fader up or down', how: "change that channel's level (shown as a percentage in its column)" },
      { name: 'Use several fingers', how: 'move different faders at the same time without interfering' },
      { name: 'Swipe left or right (small screens)', how: 'scroll across channels horizontally without moving the faders' },
      { name: 'Hold Shift while dragging', how: 'fine control for precise adjustments' },
      { name: 'Drag a dial up or down', how: "adjust the channel's pan (shown as “pan N”)" },
      { name: 'Double-tap a fader or dial', how: 'reset it to the default' },
    ],
  },
];

const alias = {
  '@gestures/core/algebra': resolve(root, 'packages/core/src/algebra.ts'),
  '@gestures/core/testing': resolve(root, 'packages/core/src/testing.ts'),
  '@gestures/core/geometry': resolve(root, 'packages/core/src/geometry.ts'),
  '@gestures/core/velocity': resolve(root, 'packages/core/src/velocity.ts'),
  '@gestures/core': resolve(root, 'packages/core/src/index.ts'),
  '@gestures/physics': resolve(root, 'packages/physics/src/index.ts'),
  '@gestures/recognizers': resolve(root, 'packages/recognizers/src/index.ts'),
  '@gestures/dom': resolve(root, 'packages/dom/src/index.ts'),
  '@gestures/devtools/trace': resolve(root, 'packages/devtools/src/trace.ts'),
  '@gestures/devtools': resolve(root, 'packages/devtools/src/index.ts'),
};

const css = readFileSync(resolve(demosDir, 'demos.css'), 'utf8');

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export async function buildDemos({ outDir = defaultOutDir, siteHome = '' } = {}) {
  mkdirSync(outDir, { recursive: true });
  for (const demo of DEMOS) {
    const res = await build({
      entryPoints: [resolve(demosDir, `${demo.id}.ts`)],
      bundle: true,
      minify: false,
      format: 'iife',
      target: 'es2022',
      write: false,
      alias,
    });
    const js = (res.outputFiles[0]?.text ?? '').replace(/<\/script>/gi, '<\\/script>');
    const gesturesHtml = demo.gestures.map((g) => `<li><strong>${esc(g.name)}</strong> — ${esc(g.how)}</li>`).join('');
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="light dark" />
<title>${esc(demo.title)}</title>
<style>${css}</style>
</head>
<body>
<a class="skip-link" href="#demo-main">Skip to demo</a>
<div id="demo-root">
  <header class="demo-splash">
    <div class="demo-wide demo-topbar">
      <a class="demo-brand" href="${esc(siteHome || 'index.html')}">@gestures</a>
      <nav class="demo-nav" aria-label="Primary">
        ${siteHome ? `<a href="${esc(siteHome)}">Home</a>` : ''}
        <a class="demo-back" href="index.html">All demos</a>
        ${siteHome ? '<a href="../api/index.html">API</a><a href="../playground.html">Playground</a>' : ''}
        <a href="${REPO}" target="_blank" rel="noopener noreferrer">GitHub ↗</a>
      </nav>
    </div>
    <div class="demo-wide demo-hero">
      <h1>${esc(demo.title)}</h1>
      <p class="demo-sub">${esc(demo.subtitle)}</p>
      <a class="demo-source" id="demo-source" href="${SOURCE_BASE}/${demo.id}.ts" target="_blank" rel="noopener noreferrer">View source on GitHub <span aria-hidden="true">↗</span></a>
    </div>
  </header>
  <main class="demo-wide demo-main" id="demo-main" tabindex="-1">
    <section class="demo-intro" id="demo-intro" aria-label="About this demo">
      <p class="demo-about">${esc(demo.about)}</p>
      <h2>Gestures to try</h2>
      <ul class="demo-gestures">${gesturesHtml}</ul>
    </section>
    <section class="demo-showcase">
      <div class="demo-controls" id="demo-controls"></div>
      <div class="demo-statusbar">
        <span class="demo-dot" aria-hidden="true"></span>
        <div class="demo-status" id="demo-status">Ready</div>
      </div>
      <div class="demo-stage" id="demo-stage"></div>
    </section>
    <details class="demo-logbox">
      <summary>Event log</summary>
      <pre class="demo-log" id="demo-log" tabindex="0" aria-label="Event log"></pre>
    </details>
  </main>
</div>
<script>${js}</script>
</body>
</html>`;
    writeFileSync(resolve(outDir, `${demo.id}.html`), html, 'utf8');
  }

  const indexHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="light dark" />
<title>Gestures Demos</title>
<style>${css}</style>
</head>
<body>
<a class="skip-link" href="#demo-main">Skip to demos</a>
<div id="demo-root">
  <header class="demo-splash">
    <div class="demo-wide demo-topbar">
      <a class="demo-brand" href="${esc(siteHome || 'index.html')}">@gestures</a>
      <nav class="demo-nav" aria-label="Primary">
        ${siteHome ? `<a href="${esc(siteHome)}">Home</a><a href="../api/index.html">API</a><a href="../playground.html">Playground</a>` : ''}
        <a href="${REPO}" target="_blank" rel="noopener noreferrer">GitHub ↗</a>
      </nav>
    </div>
    <div class="demo-wide demo-hero">
      <h1>Real-life demos</h1>
      <p class="demo-sub">Ten standalone apps built with @gestures. Each one lists the gestures to try and links to its source, a good way to learn the API.</p>
      <a class="demo-source" href="${SOURCE_BASE}" target="_blank" rel="noopener noreferrer">All source on GitHub <span aria-hidden="true">↗</span></a>
    </div>
  </header>
  <main class="demo-wide demo-main" id="demo-main" tabindex="-1">
    <ul class="demo-index-list">${DEMOS.map(
      (d) =>
        `<li class="demo-index-item"><a class="demo-index-link" data-demo="${d.id}.html" href="${d.id}.html"><strong>${esc(d.title)}</strong><span class="demo-index-blurb">${esc(d.about)}</span></a><a class="demo-index-source" href="${SOURCE_BASE}/${d.id}.ts" target="_blank" rel="noopener noreferrer">View source ↗</a></li>`,
    ).join('')}</ul>
  </main>
</div>
<script>
(() => {
  const path = location.pathname;
  const noSlashDir = !path.endsWith('/') && !path.endsWith('.html');
  const base = path.endsWith('/')
    ? path
    : path.endsWith('.html')
      ? path.slice(0, path.lastIndexOf('/') + 1)
      : path + '/';
  for (const a of document.querySelectorAll('a[data-demo]')) {
    const file = a.getAttribute('data-demo');
    if (file) a.setAttribute('href', base + file);
  }
  if (noSlashDir) {
    for (const a of document.querySelectorAll('header a[href^="../"]')) {
      const href = a.getAttribute('href');
      if (href) a.setAttribute('href', href.slice(3));
    }
  }
})();
</script>
</body>
</html>`;
  writeFileSync(resolve(outDir, 'index.html'), indexHtml, 'utf8');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await buildDemos();
  console.log(`Built ${DEMOS.length} standalone demos into ${defaultOutDir}`);
}
