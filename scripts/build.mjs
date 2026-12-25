import { build } from 'esbuild';
import { copyFileSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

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

function pruneStaleDist(dir, distRoot, expectedFiles) {
  let remaining = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const childRemaining = pruneStaleDist(full, distRoot, expectedFiles);
      if (childRemaining === 0) rmdirSync(full);
      else remaining += childRemaining;
    } else {
      const rel = relative(distRoot, full);
      if (!expectedFiles.has(rel)) {
        rmSync(full, { force: true });
      } else {
        remaining++;
      }
    }
  }
  return remaining;
}

let totalModules = 0;
const rootLicense = resolve('LICENSE');

for (const pkg of PACKAGES) {
  const srcDir = resolve(pkg, 'src');
  const distDir = resolve(pkg, 'dist');
  const entryPoints = collectFiles(srcDir, '.ts');
  totalModules += entryPoints.length;

  const expectedFiles = new Set();
  for (const entry of entryPoints) {
    const stem = relative(srcDir, entry).slice(0, -3);
    expectedFiles.add(`${stem}.mjs`);
    expectedFiles.add(`${stem}.mjs.map`);
    expectedFiles.add(`${stem}.d.ts`);
  }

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
      /(\b(?:from|import)\s*\(?\s*['"])(\.\.?\/[^'"]+?)\.js(['"])/g,
      '$1$2.mjs$3',
    );
    if (rewritten !== src) writeFileSync(mjsFile, rewritten, 'utf8');
  }

  // Keep every publishable workspace package self-contained with root MIT LICENSE and prune orphaned outputs / .d.ts.map files
  copyFileSync(rootLicense, resolve(pkg, 'LICENSE'));
  pruneStaleDist(distDir, distDir, expectedFiles);
}

console.log(`Built ${totalModules} preserved ESM modules across ${PACKAGES.length} packages cleanly.`);
