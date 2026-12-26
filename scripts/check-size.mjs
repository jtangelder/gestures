import { brotliCompressSync, constants } from 'node:zlib';
import { build } from 'esbuild';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
// Measure built dist/ bundles (what npm consumers actually tree-shake), never unbundled src/
export const alias = {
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

export const BUDGETS = [
  {
    name: '@gestures/core (full)',
    stdin: `export * from '@gestures/core';`,
    limitBytes: 5837, // 5.70 KB (guideline)
  },
  {
    name: '@gestures/physics (full)',
    stdin: `export * from '@gestures/physics';`,
    limitBytes: 1843, // 1.80 KB (guideline)
  },
  {
    name: '@gestures/physics/motion',
    stdin: `export * from '@gestures/physics/motion';`,
    limitBytes: 5939, // 5.80 KB (guideline)
  },
  {
    name: '@gestures/dom (base + pointerSensor)',
    stdin: `export { attach, pointerSensor } from '@gestures/dom';`,
    limitBytes: 4506, // 4.40 KB (external core, guideline)
    external: ['@gestures/core'],
  },
  {
    name: '@gestures/dom (base + pointer + trackpad + webkit)',
    stdin: `export { attach, pointerSensor, trackpadSensor, webkitGestureSensor } from '@gestures/dom';`,
    limitBytes: 6810, // 6.65 KB (external core, guideline)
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
    limitBytes: 14746, // 14.40 KB total brotli (guideline)
  },
];

/** Builds and brotli-compresses a single budget entry against dist/. */
export async function measureBudget(entry) {
  const external = entry.external ?? [];
  const filteredAlias = Object.fromEntries(
    Object.entries(alias).filter(([k]) => !external.some((e) => k === e || k.startsWith(`${e}/`))),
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
  return brotliCompressSync(code, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
  }).byteLength;
}

async function runCli() {
  let failed = false;
  for (const entry of BUDGETS) {
    const brotliBytes = await measureBudget(entry);
    const kb = (brotliBytes / 1024).toFixed(2);
    const limitKb = (entry.limitBytes / 1024).toFixed(2);
    const status = brotliBytes <= entry.limitBytes ? 'PASS' : 'FAIL';
    console.log(`[${status}] ${entry.name}: ${kb} KB / ${limitKb} KB brotli (${brotliBytes} B)`);
    if (brotliBytes > entry.limitBytes) failed = true;
  }

  if (failed) {
    console.error('Bundle size budget exceeded!');
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await runCli();
}
