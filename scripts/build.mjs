import { build } from 'esbuild';
import { copyFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const PACKAGES = [
  'packages/core',
  'packages/physics',
  'packages/recognizers',
  'packages/dom',
  'packages/react',
  'packages/devtools',
];

function collectFiles(dir, ext) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectFiles(full, ext));
    else if (entry.name.endsWith(ext) && !entry.name.endsWith('.d.ts')) files.push(full);
  }
  return files;
}

function stripDtsMaps(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) stripDtsMaps(full);
    else if (entry.name.endsWith('.d.ts.map')) rmSync(full, { force: true });
  }
}

let totalModules = 0;
const rootLicense = resolve('LICENSE');

for (const pkg of PACKAGES) {
  const srcDir = resolve(pkg, 'src');
  const distDir = resolve(pkg, 'dist');
  const entryPoints = collectFiles(srcDir, '.ts');
  totalModules += entryPoints.length;

  // Unbundled per-module ESM preserves native `export { ... } from ...` barrels so downstream bundlers
  // tree-shake at 100% file granularity without retaining unused external imports or duplicating shared state.
  await build({
    entryPoints,
    outdir: distDir,
    outbase: srcDir,
    outExtension: { '.js': '.mjs' },
    format: 'esm',
    target: 'es2022',
    bundle: false,
    sourcemap: true,
  });

  // Rewrite relative TypeScript `.js` specifiers to emitted `.mjs` files on import/export lines
  for (const mjsFile of collectFiles(distDir, '.mjs')) {
    const src = readFileSync(mjsFile, 'utf8');
    const rewritten = src.replace(
      /(\b(?:from|import)\s*['"])(\.\.?\/[^'"]+?)\.js(['"])/g,
      '$1$2.mjs$3',
    );
    if (rewritten !== src) writeFileSync(mjsFile, rewritten, 'utf8');
  }

  // Keep every publishable workspace package self-contained with root MIT LICENSE and no dangling .d.ts.map files
  copyFileSync(rootLicense, resolve(pkg, 'LICENSE'));
  stripDtsMaps(distDir);
}

console.log(`Built ${totalModules} preserved ESM modules across ${PACKAGES.length} packages cleanly.`);
