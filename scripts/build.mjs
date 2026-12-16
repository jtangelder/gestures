import { build } from 'esbuild';
import { copyFileSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ENTRIES = [
  { pkg: 'packages/core', entry: 'src/index.ts', out: 'dist/index.mjs' },
  { pkg: 'packages/core', entry: 'src/testing.ts', out: 'dist/testing.mjs' },
  { pkg: 'packages/core', entry: 'src/geometry.ts', out: 'dist/geometry.mjs' },
  { pkg: 'packages/core', entry: 'src/velocity.ts', out: 'dist/velocity.mjs' },
  { pkg: 'packages/physics', entry: 'src/index.ts', out: 'dist/index.mjs' },
  { pkg: 'packages/recognizers', entry: 'src/index.ts', out: 'dist/index.mjs' },
  { pkg: 'packages/dom', entry: 'src/index.ts', out: 'dist/index.mjs' },
  { pkg: 'packages/devtools', entry: 'src/index.ts', out: 'dist/index.mjs' },
  { pkg: 'packages/adapters/react', entry: 'src/index.ts', out: 'dist/index.mjs' },
  { pkg: 'packages/adapters/vue', entry: 'src/index.ts', out: 'dist/index.mjs' },
  { pkg: 'packages/adapters/svelte', entry: 'src/index.ts', out: 'dist/index.mjs' },
  { pkg: 'packages/adapters/solid', entry: 'src/index.ts', out: 'dist/index.mjs' },
  { pkg: 'packages/adapters/angular', entry: 'src/index.ts', out: 'dist/index.mjs' },
  { pkg: 'packages/adapters/lit', entry: 'src/index.ts', out: 'dist/index.mjs' },
];

const EXTERNAL = [
  '@gestures/*',
  'react',
  'vue',
  'svelte',
  'svelte/*',
  'solid-js',
  '@angular/core',
  'lit',
];

function stripDtsMaps(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) stripDtsMaps(full);
    else if (entry.name.endsWith('.d.ts.map')) rmSync(full, { force: true });
  }
}

for (const { pkg, entry, out } of ENTRIES) {
  await build({
    entryPoints: [resolve(pkg, entry)],
    outfile: resolve(pkg, out),
    format: 'esm',
    target: 'es2022',
    bundle: true,
    sourcemap: true,
    external: EXTERNAL,
    treeShaking: true,
  });
}

// Keep every publishable workspace package self-contained with root MIT LICENSE and no dangling .d.ts.map files
const rootLicense = resolve('LICENSE');
for (const pkg of new Set(ENTRIES.map((e) => e.pkg))) {
  copyFileSync(rootLicense, resolve(pkg, 'LICENSE'));
  stripDtsMaps(resolve(pkg, 'dist'));
}

console.log(`Built ${ENTRIES.length} ESM bundles cleanly.`);
