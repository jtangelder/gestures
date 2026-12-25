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
  ['optional-chaining private field edge case (Chrome 90)', /\?\.\s*#/],
];

/** Detects `delete obj?.prop` or `delete a[0]?.b` (Chrome 90 edge case) while allowing `delete o[k?.x ?? ""]`. */
function hasDeleteOptionalChain(code) {
  const re = /\bdelete\s+/g;
  let match;
  while ((match = re.exec(code)) !== null) {
    let i = match.index + match[0].length;
    let bracketDepth = 0;
    let parenDepth = 0;
    while (i < code.length) {
      const ch = code[i];
      if (ch === ';' || ch === '\n' || ch === ',' || ch === ')') {
        if (ch === ')' && parenDepth > 0) {
          parenDepth--;
          i++;
          continue;
        }
        break;
      }
      if (ch === '(') parenDepth++;
      else if (ch === '[') bracketDepth++;
      else if (ch === ']') {
        if (bracketDepth === 0) break;
        bracketDepth--;
      } else if (bracketDepth === 0 && parenDepth === 0 && ch === '?' && code[i + 1] === '.') {
        return true;
      }
      i++;
    }
  }
  return false;
}

/** Advances past a quoted string literal starting at `code[i]`; returns index just after closing quote. */
function skipQuoted(code, start) {
  const quote = code[start];
  let i = start + 1;
  while (i < code.length) {
    if (code[i] === '\\') {
      i += 2;
      continue;
    }
    if (code[i] === quote) return i + 1;
    i++;
  }
  return i;
}

/** Advances past a regex literal starting at `code[start] === '/'`; returns `{ end, flags }` or `null` if not a regex literal. */
function skipRegexLiteral(code, start) {
  let i = start + 1;
  let inClass = false;
  while (i < code.length) {
    const c = code[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      i++;
      const flagsStart = i;
      while (i < code.length && /[a-z]/i.test(code[i])) i++;
      return { end: i, flags: code.slice(flagsStart, i) };
    } else if (c === '\n') {
      return null;
    }
    i++;
  }
  return { end: i, flags: '' };
}

/** Returns true when a `/` at `pos` starts a regex literal rather than division. */
function canStartRegex(prevNonWs, prevIdent) {
  if (!prevNonWs) return true;
  if ('=(,:!&|?[{;+*-~%^<>'.includes(prevNonWs)) return true;
  return /^(?:return|throw|yield|await|case|of|in|typeof|void|delete|new|else|do)$/.test(prevIdent);
}

/** Advances through a template literal text segment starting after `` ` `` or interpolation `}`. */
function skipTemplateSegment(code, start, tplBraces, onInterp) {
  let i = start;
  while (i < code.length) {
    const c = code[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '$' && code[i + 1] === '{') {
      tplBraces.push(1);
      onInterp?.('${');
      return { next: i + 2, prevNonWs: '{', prevIdent: '' };
    }
    if (c === '`') {
      return { next: i + 1, prevNonWs: '`', prevIdent: '' };
    }
    i++;
  }
  return { next: i, prevNonWs: '`', prevIdent: '' };
}

/** Checks whether a `RegExp(...)` call starting at `parenStart` (`code[parenStart] === '('`) passes a `/v` flag literal. */
function hasUnicodeSetsFlagArg(code, parenStart) {
  let p = parenStart + 1;
  let depth = 1;
  let commaAtDepth1 = -1;
  let prevNonWs = '(';
  let prevIdent = '';
  const tplBraces = [];

  while (p < code.length && depth > 0) {
    const c = code[p];
    if (c === "'" || c === '"') {
      p = skipQuoted(code, p);
      prevNonWs = c;
      prevIdent = '';
      continue;
    }
    if (c === '`') {
      const res = skipTemplateSegment(code, p + 1, tplBraces);
      p = res.next;
      prevNonWs = res.prevNonWs;
      prevIdent = res.prevIdent;
      continue;
    }
    if (c === '}' && tplBraces.length > 0) {
      const top = tplBraces.length - 1;
      tplBraces[top]--;
      if (tplBraces[top] === 0) {
        tplBraces.pop();
        const res = skipTemplateSegment(code, p + 1, tplBraces);
        p = res.next;
        prevNonWs = res.prevNonWs;
        prevIdent = res.prevIdent;
        continue;
      }
    }
    if (c === '{' && tplBraces.length > 0) {
      tplBraces[tplBraces.length - 1]++;
      prevNonWs = '{';
      prevIdent = '';
      p++;
      continue;
    }
    if (c === '/' && canStartRegex(prevNonWs, prevIdent)) {
      const rx = skipRegexLiteral(code, p);
      if (rx) {
        p = rx.end;
        prevNonWs = '/';
        prevIdent = '';
        continue;
      }
    }
    if (tplBraces.length === 0) {
      if (c === '(') depth++;
      else if (c === ')') depth--;
      else if (c === ',' && depth === 1 && commaAtDepth1 === -1) commaAtDepth1 = p;
      if (depth === 0) break;
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = p + 1;
      while (j < code.length && /[\w$]/.test(code[j])) j++;
      const ident = code.slice(p, j);
      prevIdent = prevNonWs === '.' ? '' : ident;
      prevNonWs = ident[ident.length - 1];
      p = j;
      continue;
    }
    if (!/\s/.test(c)) {
      prevNonWs = c;
      prevIdent = '';
    }
    p++;
  }

  if (commaAtDepth1 === -1) return false;
  const flagsArg = code.slice(commaAtDepth1 + 1, p).trim();
  const strMatch = flagsArg.match(/^(['"`])([dgimsuyv]*)\1$/);
  return Boolean(strMatch && strMatch[2].includes('v'));
}

/**
 * Single-pass scanner that strips string/template text contents (keeping `${...}` interpolations
 * intact) and checks for RegExp `/v` (`unicodeSets`) in both regex literals and `RegExp(...)` calls.
 */
function scanCode(code) {
  let out = '';
  let hasUnicodeSetsRegExp = false;
  let i = 0;
  let prevNonWs = '';
  let prevIdent = '';
  let prevIdentBeforeDot = '';
  // Stack tracks brace depth inside active `${...}` template interpolations
  const tplBraces = [];
  const append = (s) => {
    out += s;
  };

  while (i < code.length) {
    const ch = code[i];
    if (ch === "'" || ch === '"') {
      out += ch + ch;
      i = skipQuoted(code, i);
      prevNonWs = ch;
      prevIdent = '';
      prevIdentBeforeDot = '';
      continue;
    }
    if (ch === '`') {
      out += '``';
      const res = skipTemplateSegment(code, i + 1, tplBraces, append);
      i = res.next;
      prevNonWs = res.prevNonWs;
      prevIdent = res.prevIdent;
      prevIdentBeforeDot = '';
      continue;
    }
    if (ch === '}' && tplBraces.length > 0) {
      const top = tplBraces.length - 1;
      tplBraces[top]--;
      if (tplBraces[top] === 0) {
        tplBraces.pop();
        out += '}';
        const res = skipTemplateSegment(code, i + 1, tplBraces, append);
        i = res.next;
        prevNonWs = res.prevNonWs;
        prevIdent = res.prevIdent;
        prevIdentBeforeDot = '';
        continue;
      }
    }
    if (ch === '{' && tplBraces.length > 0) {
      tplBraces[tplBraces.length - 1]++;
    }
    if (ch === '/' && canStartRegex(prevNonWs, prevIdent)) {
      const rx = skipRegexLiteral(code, i);
      if (rx) {
        if (rx.flags.includes('v')) hasUnicodeSetsRegExp = true;
        out += '/_/';
        i = rx.end;
        prevNonWs = '/';
        prevIdent = '';
        prevIdentBeforeDot = '';
        continue;
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < code.length && /[\w$]/.test(code[j])) j++;
      const ident = code.slice(i, j);
      const isGlobalRegExp =
        ident === 'RegExp' &&
        (prevNonWs !== '.' ||
          prevIdentBeforeDot === 'globalThis' ||
          prevIdentBeforeDot === 'window' ||
          prevIdentBeforeDot === 'self');
      if (!hasUnicodeSetsRegExp && isGlobalRegExp) {
        let k = j;
        while (k < code.length && /\s/.test(code[k])) k++;
        if (code[k] === '(' && hasUnicodeSetsFlagArg(code, k)) {
          hasUnicodeSetsRegExp = true;
        }
      }
      out += ident;
      prevIdent = prevNonWs === '.' ? '' : ident;
      prevIdentBeforeDot = '';
      prevNonWs = ident[ident.length - 1];
      i = j;
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) {
      prevIdentBeforeDot = ch === '.' ? prevIdent : '';
      prevNonWs = ch;
      prevIdent = '';
    }
    i++;
  }
  return { codeOnly: out, hasUnicodeSetsRegExp };
}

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
  // minifyWhitespace strips inline/multiline non-legal comments so they never confuse scanCode()
  const [es2022, baseline] = await Promise.all([
    transform(code, { loader, target: 'es2022', format: 'esm', legalComments: 'none', minifyWhitespace: true }),
    transform(code, { loader, target: COMPAT_BASELINE_TARGETS, format: 'esm', legalComments: 'none', minifyWhitespace: true }),
  ]);

  if (baseline.code !== es2022.code) {
    violations.push(`${label}: uses JS syntax newer than Chrome 90 / Firefox 90 / Safari 15.0`);
  }

  const { codeOnly, hasUnicodeSetsRegExp } = scanCode(es2022.code);
  for (const [apiLabel, pattern] of FORBIDDEN_RUNTIME_APIS) {
    if (pattern.test(codeOnly)) {
      violations.push(`${label}: uses ${apiLabel} (unsupported on Chrome 90 / Firefox 90 / Safari 15.0)`);
    }
  }

  if (hasDeleteOptionalChain(codeOnly)) {
    violations.push(`${label}: uses delete optional-chaining edge case (Chrome 90) (unsupported on Chrome 90 / Firefox 90 / Safari 15.0)`);
  }

  if (hasUnicodeSetsRegExp) {
    violations.push(`${label}: uses RegExp /v unicodeSets flag (unsupported on Chrome 90 / Firefox 90 / Safari 15.0)`);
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
