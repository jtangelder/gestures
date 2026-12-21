import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOTS = ['packages', 'tests', 'site', 'playground', 'scripts'];
const SELF_PATH = join('scripts', 'floor-guard.mjs');
const FORBIDDEN_PATTERNS = [
  { name: 'ts-ignore', regex: /@ts-ignore\b/ },
  { name: 'ts-expect-error', regex: /@ts-expect-error\b/ },
  { name: 'ts-nocheck', regex: /@ts-nocheck\b/ },
  { name: 'eslint-disable', regex: /eslint-disable/ },
  { name: 'coverage-ignore', regex: /(?:v8|c8|istanbul)\s+ignore/ },
  { name: 'not-implemented-stub', regex: /throw\s+new\s+Error\s*\(\s*['"`]Not implemented/i },
  { name: 'skipped-or-focused-test', regex: /\b(?:it|test|describe)\.(?:skip|only|todo|fixme)\s*\(/ },
  { name: 'empty-catch', regex: /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/ },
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
    else if (
      (full.endsWith('.ts') || full.endsWith('.tsx') || full.endsWith('.mjs') || full.endsWith('.js')) &&
      relative(process.cwd(), full) !== SELF_PATH
    ) {
      out.push(full);
    }
  }
  return out;
}

const findings = [];
for (const root of ROOTS) {
  for (const file of walk(root)) {
    const content = readFileSync(file, 'utf8');
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of FORBIDDEN_PATTERNS) {
        if (rule.regex.test(line)) {
          findings.push(`${relative(process.cwd(), file)}:${i + 1} [${rule.name}] ${line.trim()}`);
        }
      }
      for (const rule of SECRET_PATTERNS) {
        if (rule.regex.test(line)) {
          findings.push(`${relative(process.cwd(), file)}:${i + 1} [${rule.name}] [REDACTED]`);
        }
      }
    }
  }
}

if (findings.length > 0) {
  console.error('Floor guard violations found:\n' + findings.join('\n'));
  process.exit(1);
}
console.log('Floor guard passed (0 violations).');
