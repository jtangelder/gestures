import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { build } from 'esbuild';

const root = process.cwd();
const outDir = resolve(root, 'site/dist');
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

// 1. Build the standalone playground first and publish it alongside index.html as playground.html
execFileSync(process.execPath, [resolve(root, 'scripts/build-playground.mjs')], { stdio: 'inherit' });
copyFileSync(resolve(root, 'playground/dist/index.html'), resolve(outDir, 'playground.html'));

// 2. Build the landing page bundle with zero external dependencies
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

const jsResult = await build({
  entryPoints: [resolve(root, 'site/main.ts')],
  bundle: true,
  minify: true,
  format: 'iife',
  target: 'es2022',
  write: false,
  alias,
});

const css = readFileSync(resolve(root, 'site/styles.css'), 'utf8');
const html = readFileSync(resolve(root, 'site/index.html'), 'utf8');
const bundleJs = (jsResult.outputFiles[0]?.text ?? '').replace(/<\/script>/gi, '<\\/script>');

const landingHtml = html
  .replace('<!-- SITE_STYLES -->', () => `<style>\n${css}\n</style>`)
  .replace('<!-- SITE_SCRIPT -->', () => `<script>\n${bundleJs}\n</script>`);

writeFileSync(resolve(outDir, 'index.html'), landingHtml);
writeFileSync(resolve(outDir, '.nojekyll'), '');

// 3. Build searchable TypeScript API reference into site/dist/api
const typedocBin = resolve(root, 'node_modules/typedoc/bin/typedoc');
execFileSync(process.execPath, [typedocBin], { stdio: 'inherit' });

// 4. Publish the standalone real-life demos (each linking to its source on GitHub) into site/dist/demos
const { buildDemos } = await import('../tests/demos/build.mjs');
await buildDemos({ outDir: resolve(outDir, 'demos'), siteHome: '../index.html' });

console.log(
  `Built gh-pages site: ${outDir} (index.html ${(Buffer.byteLength(landingHtml) / 1024).toFixed(1)} KB + playground.html + api/ + demos/)`,
);
