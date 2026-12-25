import { brotliCompressSync, constants } from 'node:zlib';
import { build } from 'esbuild';
import { resolve } from 'node:path';

const root = process.cwd();
// Measure built dist/ bundles (what npm consumers actually tree-shake), never unbundled src/
const alias = {
  '@gestures/core/algebra': resolve(root, 'packages/core/dist/algebra.mjs'),
  '@gestures/core/testing': resolve(root, 'packages/core/dist/testing.mjs'),
  '@gestures/core/geometry': resolve(root, 'packages/core/dist/geometry.mjs'),
  '@gestures/core/velocity': resolve(root, 'packages/core/dist/velocity.mjs'),
  '@gestures/core': resolve(root, 'packages/core/dist/index.mjs'),
  '@gestures/physics/motion': resolve(root, 'packages/physics/dist/motion.mjs'),
  '@gestures/physics': resolve(root, 'packages/physics/dist/index.mjs'),
  '@gestures/recognizers': resolve(root, 'packages/recognizers/dist/index.mjs'),
  '@gestures/dom/projectors': resolve(root, 'packages/dom/dist/projectors.mjs'),
  '@gestures/dom/helpers': resolve(root, 'packages/dom/dist/helpers.mjs'),
  '@gestures/dom': resolve(root, 'packages/dom/dist/index.mjs'),
  '@gestures/devtools/trace': resolve(root, 'packages/devtools/dist/trace.mjs'),
  '@gestures/devtools': resolve(root, 'packages/devtools/dist/index.mjs'),
};

const BUDGETS = [
  {
    name: '@gestures/core (full)',
    stdin: `export * from '@gestures/core';`,
    limitBytes: 4403, // 4.30 KB (guideline)
  },
  {
    name: '@gestures/physics (full)',
    stdin: `export * from '@gestures/physics';`,
    limitBytes: 1638, // 1.6 KB
  },
  {
    name: '@gestures/physics/motion',
    stdin: `export * from '@gestures/physics/motion';`,
    limitBytes: 4864, // 4.75 KB
  },
  {
    name: '@gestures/dom (base + pointerSensor)',
    stdin: `export { attach, pointerSensor } from '@gestures/dom';`,
    limitBytes: 4250, // 4.15 KB (external core)
    external: ['@gestures/core'],
  },
  {
    name: '@gestures/dom (base + pointer + trackpad + webkit)',
    stdin: `export { attach, pointerSensor, trackpadSensor, webkitGestureSensor } from '@gestures/dom';`,
    limitBytes: 6451, // 6.30 KB (external core, guideline)
    external: ['@gestures/core'],
  },
  {
    name: 'Minimal app (core + pointer + pan + tap)',
    stdin: `
      import { attach } from '@gestures/dom';
      import { pan, tap } from '@gestures/recognizers';
      export const boot = (el) => attach(el, {
        gestures: [pan({ axis: 'x', onChange: () => {} }), tap({ onRecognize: () => {} })],
      });
    `,
    limitBytes: 12800, // 12.50 KB total brotli (guideline)
  },
];

let failed = false;
for (const entry of BUDGETS) {
  const external = entry.external ?? [];
  const filteredAlias = Object.fromEntries(
    Object.entries(alias).filter(([k]) => !external.includes(k)),
  );
  const result = await build({
    stdin: { contents: entry.stdin, resolveDir: root, loader: 'ts' },
    bundle: true,
    minify: true,
    format: 'esm',
    target: 'es2022',
    write: false,
    treeShaking: true,
    alias: filteredAlias,
    external,
  });
  const code = result.outputFiles[0].contents;
  const brotli = brotliCompressSync(code, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
  });
  const kb = (brotli.byteLength / 1024).toFixed(2);
  const limitKb = (entry.limitBytes / 1024).toFixed(2);
  const status = brotli.byteLength <= entry.limitBytes ? 'PASS' : 'FAIL';
  console.log(`[${status}] ${entry.name}: ${kb} KB / ${limitKb} KB brotli (${brotli.byteLength} B)`);
  if (brotli.byteLength > entry.limitBytes) failed = true;
}

if (failed) {
  console.error('Bundle size budget exceeded!');
  process.exit(1);
}
