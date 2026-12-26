import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const WORKSPACE_DIRS = [
  'packages/core',
  'packages/physics',
  'packages/recognizers',
  'packages/dom',
  'packages/react',
  'packages/devtools',
];

const REPO_URL = 'git+https://github.com/jtangelder/gestures.git';
const SEMVER_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const DIST_TAG_RE = /^[a-z0-9][a-z0-9._-]*$/i;

const rawArgs = process.argv.slice(2);
const args = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;
const errors = [];
let gitTag = process.env.RELEASE_TAG ?? '';
let requestedDistTag = process.env.DIST_TAG || 'auto';

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--tag' || arg.startsWith('--tag=')) {
    const val = arg === '--tag' ? args[++i] : arg.slice('--tag='.length);
    if (!val || (arg === '--tag' && val.startsWith('--'))) {
      errors.push('Missing value for --tag');
      if (arg === '--tag' && val?.startsWith('--')) i--;
    } else gitTag = val;
  } else if (arg === '--dist-tag' || arg.startsWith('--dist-tag=')) {
    const val = arg === '--dist-tag' ? args[++i] : arg.slice('--dist-tag='.length);
    if (!val || (arg === '--dist-tag' && val.startsWith('--'))) {
      errors.push('Missing value for --dist-tag');
      if (arg === '--dist-tag' && val?.startsWith('--')) i--;
    } else requestedDistTag = val;
  } else {
    errors.push(`Unknown flag "${arg}"`);
  }
}

const versions = new Set();

for (const dir of WORKSPACE_DIRS) {
  const manifestPath = resolve(dir, 'package.json');
  const pkg = JSON.parse(readFileSync(manifestPath, 'utf8'));

  const expectedName = `@gestures/${dir.split('/').pop()}`;
  if (pkg.name !== expectedName) {
    errors.push(`${dir}: expected package name "${expectedName}", got "${pkg.name}"`);
  }
  if (!pkg.version || !SEMVER_RE.test(pkg.version)) {
    errors.push(`${dir}: invalid semver version "${pkg.version}"`);
  } else {
    versions.add(pkg.version);
  }
  if (pkg.type !== 'module') {
    errors.push(`${dir}: expected type "module", got "${pkg.type}"`);
  }
  if (pkg.sideEffects !== false) {
    errors.push(`${dir}: expected sideEffects false`);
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
  if (
    pkg.repository?.type !== 'git' ||
    pkg.repository?.url !== REPO_URL ||
    pkg.repository?.directory !== dir
  ) {
    errors.push(
      `${dir}: repository must match { type: "git", url: "${REPO_URL}", directory: "${dir}" } for npm provenance`,
    );
  }
  const filesList = Array.isArray(pkg.files) ? pkg.files : [];
  for (const requiredFile of ['dist', 'LICENSE', 'README.md']) {
    if (!filesList.includes(requiredFile)) {
      errors.push(`${dir}: files array must include "${requiredFile}"`);
    }
  }
  if (!existsSync(resolve(dir, 'LICENSE'))) {
    errors.push(`${dir}: missing LICENSE (run pnpm run build)`);
  }
  if (!existsSync(resolve(dir, 'README.md'))) {
    errors.push(`${dir}: missing README.md`);
  }
  const exportsMap = pkg.exports ?? {};
  const rootExport = exportsMap['.'];
  if (!rootExport) {
    errors.push(`${dir}: missing root "." export entry`);
  } else if (typeof rootExport === 'object') {
    if (pkg.main !== rootExport.import) {
      errors.push(`${dir}: main ("${pkg.main}") must match exports["."].import ("${rootExport.import}")`);
    }
    if (pkg.types !== rootExport.types) {
      errors.push(`${dir}: types ("${pkg.types}") must match exports["."].types ("${rootExport.types}")`);
    }
  }
  for (const [subpath, target] of Object.entries(exportsMap)) {
    if (!target || typeof target !== 'object') {
      errors.push(`${dir}: export "${subpath}" must specify { types, import }`);
      continue;
    }
    const keys = Object.keys(target);
    const typesIdx = keys.indexOf('types');
    const importIdx = keys.indexOf('import');
    const defaultIdx = keys.indexOf('default');
    if (typesIdx !== -1 && importIdx !== -1 && typesIdx > importIdx) {
      errors.push(`${dir}: export "${subpath}" must list "types" before "import"`);
    }
    if (defaultIdx !== -1 && defaultIdx !== keys.length - 1) {
      errors.push(`${dir}: export "${subpath}" must list "default" last`);
    }
    if (!target.import || !existsSync(resolve(dir, target.import))) {
      errors.push(`${dir}: export "${subpath}" missing import artifact "${target.import}" (run pnpm run build)`);
    }
    if (target.default !== target.import) {
      errors.push(`${dir}: export "${subpath}" default ("${target.default}") must match import ("${target.import}")`);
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

const distTag =
  requestedDistTag === 'auto' ? (version.split('+')[0].includes('-') ? 'next' : 'latest') : requestedDistTag;
const SEMVER_LIKE_TAG_RE = /^v?\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/i;
if (!DIST_TAG_RE.test(distTag) || SEMVER_LIKE_TAG_RE.test(distTag)) {
  errors.push(`Invalid npm dist-tag "${distTag}"`);
}

const changelogPath = resolve('CHANGELOG.md');
const versionHeadingRe = new RegExp(`^## \\[${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]`, 'm');
if (!existsSync(changelogPath) || !versionHeadingRe.test(readFileSync(changelogPath, 'utf8'))) {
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
