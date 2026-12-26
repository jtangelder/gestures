import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const WORKSPACE_DIRS = [
  'packages/core',
  'packages/physics',
  'packages/recognizers',
  'packages/dom',
  'packages/react',
  'packages/devtools',
];

const SEMVER_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const rawArgs = process.argv.slice(2);
const args = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;
const nextVersion = args[0];

if (args.length !== 1 || !nextVersion || !SEMVER_RE.test(nextVersion)) {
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
