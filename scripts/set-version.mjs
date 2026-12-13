import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const WORKSPACE_DIRS = [
  'packages/core',
  'packages/physics',
  'packages/recognizers',
  'packages/dom',
  'packages/devtools',
  'packages/adapters/react',
  'packages/adapters/vue',
  'packages/adapters/svelte',
  'packages/adapters/solid',
  'packages/adapters/angular',
  'packages/adapters/lit',
];

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const nextVersion = process.argv[2];

if (!nextVersion || !SEMVER_RE.test(nextVersion)) {
  console.error('Usage: pnpm run version:set -- <semver> (e.g. 0.2.0 or 1.0.0-beta.1)');
  process.exit(1);
}

for (const dir of WORKSPACE_DIRS) {
  const manifestPath = resolve(dir, 'package.json');
  const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'));
  pkg.version = nextVersion;
  writeFileSync(manifestPath, `${JSON.stringify(pkg, null, 2)}\n`);
}

console.log(`Updated ${WORKSPACE_DIRS.length} @gestures/* packages to ${nextVersion}.`);
