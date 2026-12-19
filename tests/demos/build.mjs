import console from 'node:console';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { build } from 'esbuild';

const root = process.cwd();
const demosDir = resolve(root, 'tests/demos');
const defaultOutDir = resolve(demosDir, 'dist');
export const SOURCE_BASE = 'https://github.com/jtangelder/gestures/blob/main/tests/demos';

export const DEMOS = [
  { id: '01-photo-lightbox', title: '01 · Photo Lightbox & Cropper', blurb: "Pinch-to-zoom photo viewer with momentum, rubber-banded edges and a swipe to flip between photos." },
  { id: '02-card-deck', title: '02 · Swipeable Card Deck', blurb: "A Tinder-style card deck: swipe the top card away to like or pass, with the next card revealing as you drag." },
  { id: '03-kanban-board', title: '03 · Kanban Board', blurb: "A kanban board where cards can be dragged between columns without breaking scrolling." },
  { id: '04-inking-canvas', title: '04 · Stylus Inking Canvas', blurb: "A drawing canvas that tells pens, fingers and palms apart, with a camera you move with two fingers." },
  { id: '05-bottom-sheet-drawer', title: '05 · Bottom Sheet & Edge Drawer', blurb: "An app shell with a navigation drawer you pull out from the screen edge and a bottom sheet with three resting heights." },
  { id: '06-inbox-list', title: '06 · Inbox Swipe-to-Action & PTR', blurb: "An email-style inbox: swipe rows to reveal actions, pull the list down to refresh, and press-and-hold to select several." },
  { id: '07-cad-viewport', title: '07 · 3D Turntable / CAD Viewport', blurb: "A desktop-style 3D viewport where each mouse button controls the camera differently, like in CAD or Blender." },
  { id: '08-whiteboard-nodes', title: '08 · Infinite Whiteboard & Nodes', blurb: "An infinite whiteboard with sticky notes: move the canvas and the notes independently, even with several fingers at once." },
  { id: '09-video-timeline', title: '09 · Video Timeline Scrubber', blurb: "A video player with a scrubbable timeline, plus tap shortcuts on the picture like YouTube." },
  { id: '10-audio-mixer', title: '10 · Multi-Touch Audio Mixer', blurb: "A mixing console with six faders and six dials that you can play with several fingers at once, plus a live diagnostics readout." },
];

const alias = {
  '@gestures/core/algebra': resolve(root, 'packages/core/src/algebra.ts'),
  '@gestures/core/testing': resolve(root, 'packages/core/src/testing.ts'),
  '@gestures/core/geometry': resolve(root, 'packages/core/src/geometry.ts'),
  '@gestures/core/velocity': resolve(root, 'packages/core/src/velocity.ts'),
  '@gestures/core': resolve(root, 'packages/core/src/index.ts'),
  '@gestures/physics/motion': resolve(root, 'packages/physics/src/motion.ts'),
  '@gestures/physics': resolve(root, 'packages/physics/src/index.ts'),
  '@gestures/recognizers': resolve(root, 'packages/recognizers/src/index.ts'),
  '@gestures/dom/projectors': resolve(root, 'packages/dom/src/projectors.ts'),
  '@gestures/dom/helpers': resolve(root, 'packages/dom/src/helpers.ts'),
  '@gestures/dom': resolve(root, 'packages/dom/src/index.ts'),
  '@gestures/devtools/trace': resolve(root, 'packages/devtools/src/trace.ts'),
  '@gestures/devtools': resolve(root, 'packages/devtools/src/index.ts'),
};

const css = readFileSync(resolve(demosDir, 'demos.css'), 'utf8');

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
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${demo.title}</title>
<style>${css}</style>
</head>
<body>
<div id="demo-root"></div>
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
<title>Gestures Demos</title>
<style>${css}</style>
</head>
<body>
<div id="demo-root">
  <header class="demo-splash">
    <div class="demo-wide demo-topbar">
      <a class="demo-brand" href="${siteHome || 'index.html'}">@gestures</a>
      <nav class="demo-nav" aria-label="Primary">
        ${siteHome ? `<a href="${siteHome}">Home</a>` : ''}
        <a href="https://github.com/jtangelder/gestures" target="_blank" rel="noopener noreferrer">GitHub ↗</a>
      </nav>
    </div>
    <div class="demo-wide demo-hero">
      <h1>Real-life demos</h1>
      <p class="demo-sub">Ten standalone apps built with @gestures. Each one lists the gestures to try and links to its source, a good way to learn the API.</p>
      <a class="demo-source" href="${SOURCE_BASE}" target="_blank" rel="noopener noreferrer">All source on GitHub <span aria-hidden="true">↗</span></a>
    </div>
  </header>
  <main class="demo-wide demo-main">
    <ul class="demo-index-list">${DEMOS.map(
      (d) =>
        `<li class="demo-index-item"><a class="demo-index-link" data-demo="${d.id}.html" href="${d.id}.html"><strong>${d.title}</strong><span class="demo-index-blurb">${d.blurb}</span></a><a class="demo-index-source" href="${SOURCE_BASE}/${d.id}.ts" target="_blank" rel="noopener noreferrer">View source ↗</a></li>`,
    ).join('')}</ul>
  </main>
</div>
<script>
(() => {
  const path = location.pathname;
  const base = path.endsWith('/')
    ? path
    : path.endsWith('.html')
      ? path.slice(0, path.lastIndexOf('/') + 1)
      : path + '/';
  for (const a of document.querySelectorAll('a[data-demo]')) {
    const file = a.getAttribute('data-demo');
    if (file) a.setAttribute('href', base + file);
  }
})();
</script>
</body>
</html>`;
  writeFileSync(resolve(outDir, 'index.html'), indexHtml, 'utf8');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await buildDemos();
  console.log(`Built ${DEMOS.length} standalone demos into ${defaultOutDir}`);
}
