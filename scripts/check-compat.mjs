import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';
import ts from 'typescript';

/**
 * Enforces the project browser support floor recorded in CONSTRAINTS.md:
 *   Chrome / Edge >= 90 (2021), Firefox >= 90 (2021), Safari / iOS >= 15.0 (2021), Android >= 5.0 (2014).
 *
 * Uses esbuild's browser syntax table (`chrome91`, `firefox90`, `safari15`) plus a real TypeScript AST
 * walk for the Chrome 90 optional-chaining edge cases, RegExp `/v` (`unicodeSets`), and post-2021 runtime APIs.
 */
export const COMPAT_BASELINE_TARGETS = ['chrome91', 'firefox90', 'safari15'];

export const FORBIDDEN_RUNTIME_APIS = [
  ['Array/String/TypedArray.prototype.at()', /\.\s*at\s*\(/],
  ['Object.hasOwn()', /\bObject\??\.hasOwn\b/],
  ['structuredClone()', /\bstructuredClone\b/],
  ['AbortSignal.any()/timeout()/throwIfAborted()', /\bAbortSignal\??\.(?:any|timeout)\b|\.\s*throwIfAborted\s*\(/],
  ['Array.fromAsync()', /\bArray\??\.fromAsync\b/],
  ['Array.prototype.findLast/findLastIndex()', /\.\s*findLast(?:Index)?\s*\(/],
  ['Array.prototype.toSorted/toReversed/toSpliced()/with()', /\.\s*(?:toSorted|toReversed|toSpliced|with)\s*\(/],
  ['String.prototype.isWellFormed()/toWellFormed()', /\.\s*(?:isWellFormed|toWellFormed)\s*\(/],
  ['Object/Map.groupBy()', /\b(?:Object|Map)\??\.groupBy\b/],
  ['Promise.withResolvers()', /\bPromise\??\.withResolvers\b/],
  ['URL.parse()/canParse()', /\bURL\??\.(?:parse|canParse)\b/],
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

const GLOBAL_REGEXP_ROOTS = new Set(['globalThis', 'window', 'self']);

/** Unwraps parentheses and checks whether a callee expression refers to the global `RegExp` constructor. */
function isGlobalRegExpExpr(expr) {
  while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
  if (ts.isIdentifier(expr)) return expr.text === 'RegExp';
  const isRegExpProp =
    (ts.isPropertyAccessExpression(expr) && expr.name.text === 'RegExp') ||
    (ts.isElementAccessExpression(expr) &&
      ts.isStringLiteralLike(expr.argumentExpression) &&
      expr.argumentExpression.text === 'RegExp');
  if (isRegExpProp) {
    let base = expr.expression;
    while (ts.isParenthesizedExpression(base)) base = base.expression;
    return ts.isIdentifier(base) && GLOBAL_REGEXP_ROOTS.has(base.text);
  }
  return false;
}

/**
 * Checks whether a `delete <expr>` operand itself contains a top-level optional chain
 * (Chrome 90 edge case), ignoring chains nested inside subscript keys `o[k?.x]`, call args `foo(k?.x)`,
 * or inner expressions like `({ a: x?.y })` / `(() => x?.y)`.
 */
function operandHasOptionalChain(expr) {
  while (ts.isParenthesizedExpression(expr) || ts.isNonNullExpression(expr)) expr = expr.expression;
  if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr) || ts.isCallExpression(expr)) {
    if (expr.questionDotToken) return true;
    return operandHasOptionalChain(expr.expression);
  }
  if (ts.isBinaryExpression(expr)) {
    // e.g. `delete (a || b)?.x` has BinaryExpression only inside parens (handled above); raw `delete a || b?.x`
    // cannot occur because `delete` binds tighter than binary ops.
    return false;
  }
  return false;
}

/**
 * Parses es2022 JS via TypeScript's real AST so regex literals, division, `for await`,
 * labeled blocks, function/class expressions, strings, and templates are never mislexed.
 */
function analyzeAst(code, label) {
  const sf = ts.createSourceFile(label, code, ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS);
  const maskedRanges = [];
  let hasDeleteOptionalChain = false;
  let hasUnicodeSetsRegExp = false;

  const visit = (node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      maskedRanges.push([node.getStart(sf), node.getEnd()]);
      return;
    }
    if (ts.isRegularExpressionLiteral(node)) {
      const text = node.text;
      const lastSlash = text.lastIndexOf('/');
      if (lastSlash !== -1 && text.slice(lastSlash + 1).includes('v')) {
        hasUnicodeSetsRegExp = true;
      }
      maskedRanges.push([node.getStart(sf), node.getEnd()]);
      return;
    }
    if (ts.isDeleteExpression(node) && operandHasOptionalChain(node.expression)) {
      hasDeleteOptionalChain = true;
    }
    if (
      !hasUnicodeSetsRegExp &&
      (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
      node.arguments &&
      node.arguments.length >= 2 &&
      isGlobalRegExpExpr(node.expression)
    ) {
      const flagsArg = node.arguments[1];
      if (
        (ts.isStringLiteral(flagsArg) || ts.isNoSubstitutionTemplateLiteral(flagsArg)) &&
        flagsArg.text.includes('v')
      ) {
        hasUnicodeSetsRegExp = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  let codeOnly = code;
  if (maskedRanges.length > 0) {
    // Blank out literal text contents with spaces so regex API checks stay exact on code tokens
    let out = '';
    let pos = 0;
    for (const [start, end] of maskedRanges) {
      if (start < pos) continue;
      out += code.slice(pos, start);
      const ch = code[start];
      out += ch === '/' ? '/_/' : ch === '`' ? '``' : '""';
      pos = end;
    }
    out += code.slice(pos);
    codeOnly = out;
  }

  return { codeOnly, hasDeleteOptionalChain, hasUnicodeSetsRegExp };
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
  // minifyWhitespace strips inline/multiline non-legal comments so only executable code is scanned
  const [es2022, baseline] = await Promise.all([
    transform(code, { loader, target: 'es2022', format: 'esm', legalComments: 'none', minifyWhitespace: true }),
    transform(code, { loader, target: COMPAT_BASELINE_TARGETS, format: 'esm', legalComments: 'none', minifyWhitespace: true }),
  ]);

  if (baseline.code !== es2022.code) {
    violations.push(`${label}: uses JS syntax newer than Chrome 90 / Firefox 90 / Safari 15.0`);
  }

  const { codeOnly, hasDeleteOptionalChain, hasUnicodeSetsRegExp } = analyzeAst(es2022.code, label);
  for (const [apiLabel, pattern] of FORBIDDEN_RUNTIME_APIS) {
    if (pattern.test(codeOnly)) {
      violations.push(`${label}: uses ${apiLabel} (unsupported on Chrome 90 / Firefox 90 / Safari 15.0)`);
    }
  }

  if (hasDeleteOptionalChain) {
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
