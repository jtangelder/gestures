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
  { id: '01-photo-lightbox', title: '01 · Photo Lightbox & Cropper' },
  { id: '02-card-deck', title: '02 · Swipeable Card Deck' },
  { id: '03-kanban-board', title: '03 · Kanban Board' },
  { id: '04-inking-canvas', title: '04 · Stylus Inking Canvas' },
  { id: '05-bottom-sheet-drawer', title: '05 · Bottom Sheet & Edge Drawer' },
  { id: '06-inbox-list', title: '06 · Inbox Swipe-to-Action & PTR' },
  { id: '07-cad-viewport', title: '07 · 3D Turntable / CAD Viewport' },
  { id: '08-whiteboard-nodes', title: '08 · Infinite Whiteboard & Nodes' },
  { id: '09-video-timeline', title: '09 · Video Timeline Scrubber' },
  { id: '10-audio-mixer', title: '10 · Multi-Touch Audio Mixer' },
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
<main id="demo-root">
  <header class="demo-header">
    <div>
      ${siteHome ? `<a class="demo-back" href="${siteHome}">← @gestures</a>` : ''}
      <h1>Real-Life Demos</h1>
      <p class="demo-sub">10 standalone apps built with @gestures/*. Each demo links to its source — a good way to learn the API.</p>
    </div>
    <a class="demo-source" href="${SOURCE_BASE}" target="_blank" rel="noopener noreferrer">All source ↗</a>
  </header>
  <ul class="demo-index-list">${DEMOS.map(
    (d) =>
      `<li class="demo-index-item"><a class="demo-index-link" data-demo="${d.id}.html" href="${d.id}.html">${d.title}</a><a class="demo-source" href="${SOURCE_BASE}/${d.id}.ts" target="_blank" rel="noopener noreferrer">View source ↗</a></li>`,
  ).join('')}</ul>
</main>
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
