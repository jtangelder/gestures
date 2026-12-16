import { appendFileSync, existsSync, readFileSync } from 'node:fs';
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

const REPO_URL = 'git+https://github.com/jtangelder/gestures.git';
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DIST_TAG_RE = /^[a-z0-9][a-z0-9._-]*$/i;

const args = process.argv.slice(2);
const tagFlagIdx = args.indexOf('--tag');
const gitTag = tagFlagIdx >= 0 ? (args[tagFlagIdx + 1] ?? '') : (process.env.RELEASE_TAG ?? '');
const distTagArgIdx = args.indexOf('--dist-tag');
const requestedDistTag = distTagArgIdx >= 0 ? (args[distTagArgIdx + 1] ?? 'auto') : (process.env.DIST_TAG ?? 'auto');

const errors = [];
const versions = new Set();

for (const dir of WORKSPACE_DIRS) {
  const manifestPath = resolve(dir, 'package.json');
  const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'));

  if (!pkg.name?.startsWith('@gestures/')) {
    errors.push(`${dir}: expected @gestures/* package name, got "${pkg.name}"`);
  }
  if (!pkg.version || !SEMVER_RE.test(pkg.version)) {
    errors.push(`${dir}: invalid semver version "${pkg.version}"`);
  } else {
    versions.add(pkg.version);
  }
  if (!pkg.description || typeof pkg.description !== 'string') {
    errors.push(`${dir}: missing description`);
  }
  if (pkg.license !== 'MIT') {
    errors.push(`${dir}: expected license "MIT", got "${pkg.license}"`);
  }
  if (!pkg.engines?.node) {
    errors.push(`${dir}: missing engines.node constraint`);
  }
  if (pkg.publishConfig?.access !== 'public') {
    errors.push(`${dir}: publishConfig.access must be "public"`);
  }
  if (pkg.repository?.url !== REPO_URL || pkg.repository?.directory !== dir) {
    errors.push(`${dir}: repository must match { url: "${REPO_URL}", directory: "${dir}" } for npm provenance`);
  }
  if (!existsSync(resolve(dir, 'LICENSE'))) {
    errors.push(`${dir}: missing LICENSE (run pnpm run build)`);
  }
  if (!existsSync(resolve(dir, 'README.md'))) {
    errors.push(`${dir}: missing README.md`);
  }
  const exportsMap = pkg.exports ?? {};
  if (!exportsMap['.']) {
    errors.push(`${dir}: missing root "." export entry`);
  }
  for (const [subpath, target] of Object.entries(exportsMap)) {
    if (!target || typeof target !== 'object') {
      errors.push(`${dir}: export "${subpath}" must specify { types, import }`);
      continue;
    }
    if (!target.import || !existsSync(resolve(dir, target.import))) {
      errors.push(`${dir}: export "${subpath}" missing import artifact "${target.import}" (run pnpm run build)`);
    }
    if (!target.types || !existsSync(resolve(dir, target.types))) {
      errors.push(`${dir}: export "${subpath}" missing types artifact "${target.types}" (run pnpm run build)`);
    }
  }
}

if (versions.size !== 1) {
  errors.push(`Workspace package versions must stay in lockstep; found: ${[...versions].join(', ')}`);
}

const version = [...versions][0] ?? '';
if (gitTag) {
  const expectedTag = `v${version}`;
  if (gitTag !== expectedTag) {
    errors.push(`Git tag "${gitTag}" does not match workspace package version "${version}" (expected "${expectedTag}")`);
  }
}

const distTag = requestedDistTag === 'auto' ? (version.includes('-') ? 'next' : 'latest') : requestedDistTag;
if (!DIST_TAG_RE.test(distTag) || SEMVER_RE.test(distTag)) {
  errors.push(`Invalid npm dist-tag "${distTag}"`);
}

const changelogPath = resolve('CHANGELOG.md');
if (!existsSync(changelogPath) || !readFileSync(changelogPath, 'utf8').includes(`## [${version}]`)) {
  errors.push(`CHANGELOG.md is missing a "## [${version}]" entry`);
}

if (errors.length > 0) {
  console.error('Release verification failed:\n- ' + errors.join('\n- '));
  process.exit(1);
}

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\ndist_tag=${distTag}\n`);
}
console.log(`Release check passed: ${WORKSPACE_DIRS.length} packages @ ${version} (dist-tag: ${distTag}).`);
