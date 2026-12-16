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
    }
  }
}

if (findings.length > 0) {
  console.error('Floor guard violations found:\n' + findings.join('\n'));
  process.exit(1);
}
console.log('Floor guard passed (0 violations).');
