import console from 'node:console';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { build } from 'esbuild';

const root = process.cwd();
const demosDir = resolve(root, 'tests/demos');
const outDir = resolve(demosDir, 'dist');
mkdirSync(outDir, { recursive: true });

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

export async function buildDemos() {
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
<html lang="en"><head><meta charset="utf-8" /><title>Gestures Demos</title><style>${css}</style></head>
<body><main id="demo-root"><h1>Gestures Real-Life Standalone Demos</h1><ul>${DEMOS.map(
    (d) => `<li><a href="./${d.id}.html">${d.title}</a></li>`,
  ).join('')}</ul></main></body></html>`;
  writeFileSync(resolve(outDir, 'index.html'), indexHtml, 'utf8');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await buildDemos();
  console.log(`Built ${DEMOS.length} standalone demos into ${outDir}`);
}
