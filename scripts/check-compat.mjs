import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

/**
 * Enforces the project browser support floor recorded in CONSTRAINTS.md:
 *   Chrome / Edge >= 90 (2021), Firefox >= 90 (2021), Safari / iOS >= 15.0 (2021), Android >= 5.0 (2014).
 *
 * Uses esbuild's browser syntax table (`chrome91`, `firefox90`, `safari15`) plus explicit guards for
 * the Chrome 90 optional-chaining edge cases and post-2021 unguarded runtime APIs.
 */
export const COMPAT_BASELINE_TARGETS = ['chrome91', 'firefox90', 'safari15'];

export const FORBIDDEN_RUNTIME_APIS = [
  ['Array/String/TypedArray.prototype.at()', /\.\s*at\s*\(/],
  ['Object.hasOwn()', /\bObject\.hasOwn\b/],
  ['structuredClone()', /\bstructuredClone\b/],
  ['AbortSignal.any()/timeout()', /\bAbortSignal\.(?:any|timeout)\b/],
  ['Array.prototype.findLast/findLastIndex()', /\.\s*findLast(?:Index)?\s*\(/],
  ['Array.prototype.toSorted/toReversed/toSpliced()', /\.\s*(?:toSorted|toReversed|toSpliced)\s*\(/],
  ['Object/Map.groupBy()', /\b(?:Object|Map)\.groupBy\b/],
  ['Promise.withResolvers()', /\bPromise\.withResolvers\b/],
  [
    'Set methods (union/intersection/difference/symmetricDifference/isSubsetOf/isSupersetOf/isDisjointFrom)',
    /\.\s*(?:union|intersection|difference|symmetricDifference|isSubsetOf|isSupersetOf|isDisjointFrom)\s*\(/,
  ],
  ['crypto.randomUUID()', /\brandomUUID\s*\(/],
  ['Element.prototype.checkVisibility()', /\.\s*checkVisibility\s*\(/],
  ['class static initialization block', /\bstatic\s*\{/],
  ['ergonomic brand check (#x in obj)', /#[A-Za-z_$][\w$]*\s+in\b/],
  ['delete optional-chaining edge case (Chrome 90)', /\bdelete\s+[^;\n]*\?\./],
  ['optional-chaining private field edge case (Chrome 90)', /\?\.\s*#/],
  [
    'RegExp /v unicodeSets flag',
    /(?:[=(,:!&|?]\s*|\b(?:return|throw|yield|await|case|of|in)\s+|=>\s*)\/(?:[^/\\\n]|\\.)+\/[dgimsuy]*v[dgimsuy]*|\bnew\s+RegExp\s*\([^)]*,\s*['"][^'"]*v[^'"]*['"]/,
  ],
];

const PACKAGES = ['core', 'physics', 'recognizers', 'dom', 'react', 'devtools'];

function walkFiles(dir, predicate, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, predicate, out);
    else if (predicate(entry.name)) out.push(full);
  }
  return out;
}

/** Validates a single JS/TS source string against the Chrome 90 / Firefox 90 / Safari 15.0 floor. */
export async function checkCodeCompatibility(code, label, loader = 'js') {
  const violations = [];
  const [es2022, baseline] = await Promise.all([
    transform(code, { loader, target: 'es2022', format: 'esm', legalComments: 'none' }),
    transform(code, { loader, target: COMPAT_BASELINE_TARGETS, format: 'esm', legalComments: 'none' }),
  ]);

  if (baseline.code !== es2022.code) {
    violations.push(`${label}: uses JS syntax newer than Chrome 90 / Firefox 90 / Safari 15.0`);
  }

  for (const [apiLabel, pattern] of FORBIDDEN_RUNTIME_APIS) {
    if (pattern.test(es2022.code)) {
      violations.push(`${label}: uses ${apiLabel} (unsupported on Chrome 90 / Firefox 90 / Safari 15.0)`);
    }
  }

  return violations;
}

/** Scans all workspace packages in either `src` (`.ts`) or `dist` (`.mjs`) mode. */
export async function checkPackagesCompatibility({ rootDir = process.cwd(), mode = 'src' } = {}) {
  const subDir = mode === 'dist' ? 'dist' : 'src';
  const loader = mode === 'dist' ? 'js' : 'ts';
  const matchFile = mode === 'dist'
    ? (name) => name.endsWith('.mjs')
    : (name) => name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts');

  const violations = [];
  let fileCount = 0;

  for (const pkg of PACKAGES) {
    const dir = join(rootDir, 'packages', pkg, subDir);
    let exists = false;
    try {
      exists = statSync(dir).isDirectory();
    } catch {
      // Missing dist/ directory is reported as a violation below
      exists = false;
    }
    if (!exists) {
      violations.push(`packages/${pkg}/${subDir}: directory missing`);
      continue;
    }

    const files = walkFiles(dir, matchFile);
    if (files.length === 0) {
      violations.push(`packages/${pkg}/${subDir}: no files found`);
      continue;
    }

    for (const file of files) {
      fileCount++;
      const rel = relative(rootDir, file);
      const raw = readFileSync(file, 'utf8');
      const found = await checkCodeCompatibility(raw, rel, loader);
      violations.push(...found);
    }
  }

  return { fileCount, violations };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const mode = process.argv.includes('--dist') ? 'dist' : 'src';
  const { fileCount, violations } = await checkPackagesCompatibility({ mode });
  if (violations.length > 0) {
    console.error('Browser compatibility constraint violations:\n' + violations.map((v) => `  - ${v}`).join('\n'));
    process.exit(1);
  }
  console.log(
    `Browser compatibility floor verified (${fileCount} ${mode} files: Chrome/Edge >= 90, Firefox >= 90, Safari/iOS >= 15.0).`,
  );
}
