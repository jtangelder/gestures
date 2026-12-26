import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOTS = ['packages', 'tests', 'site', 'playground', 'scripts'];
const ROOT_FILES = [
  'eslint.config.js',
  'vitest.config.ts',
  'vitest.ios.config.ts',
  'playwright.config.ts',
  '.dependency-cruiser.cjs',
];
const SELF_PATH = join('scripts', 'floor-guard.mjs');
const CODE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/;
const FORBIDDEN_PATTERNS = [
  { name: 'ts-ignore', regex: /@ts-ignore\b/ },
  { name: 'ts-expect-error', regex: /@ts-expect-error\b/ },
  { name: 'ts-nocheck', regex: /@ts-nocheck\b/ },
  { name: 'eslint-disable', regex: /eslint-disable/ },
  { name: 'coverage-ignore', regex: /(?:v8|c8|istanbul)\s+ignore/ },
  { name: 'not-implemented-stub', regex: /throw\s+new\s+Error\s*\(\s*['"`]Not implemented/i },
  {
    name: 'skipped-or-focused-test',
    regex: /\b(?:it|test|describe)(?:\.\w+)*\.(?:skip|only|todo|fixme|skipIf|runIf)(?:\.\w+)*\s*\(/,
  },
];

const MULTILINE_FORBIDDEN_PATTERNS = [
  { name: 'empty-catch', regex: /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g },
];

const SECRET_PATTERNS = [
  { name: 'secret-private-key', regex: /-----BEGIN\s+(?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
  { name: 'secret-aws-key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'secret-github-token', regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/ },
  { name: 'secret-npm-token', regex: /\bnpm_[A-Za-z0-9]{36,}\b/ },
  { name: 'secret-google-api-key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'secret-slack-token', regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
];

function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    // Directory may not exist in sparse checkouts
    return out;
  }
  for (const name of entries) {
    if (name === 'node_modules' || name === 'dist' || name === 'coverage') continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (CODE_EXT_RE.test(full) && relative(process.cwd(), full) !== SELF_PATH) {
      out.push(full);
    }
  }
  return out;
}

function lineNumberAt(content, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

const filesToScan = [];
for (const root of ROOTS) filesToScan.push(...walk(root));
for (const file of ROOT_FILES) {
  try {
    if (statSync(file).isFile()) filesToScan.push(file);
  } catch {
    // Optional root config may not exist
  }
}

const findings = [];
for (const file of filesToScan) {
    const content = readFileSync(file, 'utf8');
    const relFile = relative(process.cwd(), file);
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of FORBIDDEN_PATTERNS) {
        if (rule.regex.test(line)) {
          findings.push(`${relFile}:${i + 1} [${rule.name}] ${line.trim()}`);
        }
      }
      for (const rule of SECRET_PATTERNS) {
        if (rule.regex.test(line)) {
          findings.push(`${relFile}:${i + 1} [${rule.name}] [REDACTED]`);
        }
      }
    }
    for (const rule of MULTILINE_FORBIDDEN_PATTERNS) {
      rule.regex.lastIndex = 0;
      let match;
      while ((match = rule.regex.exec(content)) !== null) {
        const lineNum = lineNumberAt(content, match.index);
        findings.push(`${relFile}:${lineNum} [${rule.name}] ${match[0].replace(/\s+/g, ' ').trim()}`);
      }
    }
  }

if (findings.length > 0) {
  console.error('Floor guard violations found:\n' + findings.join('\n'));
  process.exit(1);
}
console.log('Floor guard passed (0 violations).');
