import { brotliCompressSync, constants } from 'node:zlib';
import { build } from 'esbuild';
import { resolve } from 'node:path';

const root = process.cwd();
const alias = {
  '@gestures/core/testing': resolve(root, 'packages/core/src/testing.ts'),
  '@gestures/core/geometry': resolve(root, 'packages/core/src/geometry.ts'),
  '@gestures/core/velocity': resolve(root, 'packages/core/src/velocity.ts'),
  '@gestures/core': resolve(root, 'packages/core/src/index.ts'),
  '@gestures/physics': resolve(root, 'packages/physics/src/index.ts'),
  '@gestures/recognizers': resolve(root, 'packages/recognizers/src/index.ts'),
  '@gestures/dom': resolve(root, 'packages/dom/src/index.ts'),
  '@gestures/devtools': resolve(root, 'packages/devtools/src/index.ts'),
};

const BUDGETS = [
  {
    name: '@gestures/core (full)',
    stdin: `export * from '@gestures/core';`,
    limitBytes: 3686, // 3.6 KB
  },
  {
    name: '@gestures/physics (full)',
    stdin: `export * from '@gestures/physics';`,
    limitBytes: 1638, // 1.6 KB
  },
  {
    name: '@gestures/dom (base + pointerSensor)',
    stdin: `export { attach, pointerSensor } from '@gestures/dom';`,
    limitBytes: 3481, // 3.4 KB (external core)
    external: ['@gestures/core'],
  },
  {
    name: '@gestures/dom (base + pointer + trackpad + webkit)',
    stdin: `export { attach, pointerSensor, trackpadSensor, webkitGestureSensor } from '@gestures/dom';`,
    limitBytes: 5427, // 5.3 KB (external core)
    external: ['@gestures/core'],
  },
  {
    name: 'Minimal app (core + pointer + pan + tap)',
    stdin: `
      import { attach, pointerSensor } from '@gestures/dom';
      import { pan, tap } from '@gestures/recognizers';
      export const boot = (el) => attach(el, {
        sensors: [pointerSensor()],
        gestures: [pan({ axis: 'x', onMove: () => {} }), tap({ onRecognize: () => {} })],
      });
    `,
    limitBytes: 10752, // 10.5 KB total brotli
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
