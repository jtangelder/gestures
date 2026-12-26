import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';

const root = process.cwd();
const outDir = resolve(root, 'playground/dist');
mkdirSync(outDir, { recursive: true });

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
  entryPoints: [resolve(root, 'playground/main.ts')],
  bundle: true,
  minify: true,
  format: 'iife',
  target: 'es2022',
  write: false,
  alias,
});

const css = readFileSync(resolve(root, 'playground/styles.css'), 'utf8');
const html = readFileSync(resolve(root, 'playground/index.html'), 'utf8');
const bundleJs = (jsResult.outputFiles[0]?.text ?? '').replace(/<\/script>/gi, '<\\/script>');

const standalone = html
  .replace('<!-- PLAYGROUND_STYLES -->', () => `<style>\n${css}\n</style>`)
  .replace('<!-- PLAYGROUND_SCRIPT -->', () => `<script>\n${bundleJs}\n</script>`);

const outFile = resolve(outDir, 'index.html');
const tmpFile = `${outFile}.${process.pid}.tmp`;
writeFileSync(tmpFile, standalone, 'utf8');
renameSync(tmpFile, outFile);
console.log(`Built standalone playground: ${outFile} (${(Buffer.byteLength(standalone) / 1024).toFixed(1)} KB)`);
