import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

function findPackageJsons(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) findPackageJsons(full, out);
    else if (name === 'package.json') out.push(full);
  }
  return out;
}

const errors = [];
for (const pkgPath of findPackageJsons('packages')) {
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  for (const field of ['dependencies', 'optionalDependencies']) {
    const deps = pkg[field] ?? {};
    for (const [dep, version] of Object.entries(deps)) {
      if (!dep.startsWith('@gestures/') || version !== 'workspace:*') {
        errors.push(`${pkgPath}: disallowed ${field} entry "${dep}": "${version}"`);
      }
    }
  }
  const peers = pkg.peerDependencies ?? {};
  for (const [dep, version] of Object.entries(peers)) {
    const isAllowedReact = pkg.name === '@gestures/react' && dep === 'react';
    const isAllowedInternal = dep.startsWith('@gestures/') && /^workspace:[*^]$/.test(version);
    if (!isAllowedReact && !isAllowedInternal) {
      errors.push(`${pkgPath}: disallowed peerDependencies entry "${dep}": "${version}"`);
    }
  }
  for (const field of ['bundledDependencies', 'bundleDependencies']) {
    const bundled = pkg[field];
    if (bundled === true || (Array.isArray(bundled) && bundled.length > 0)) {
      errors.push(`${pkgPath}: disallowed ${field}: ${JSON.stringify(bundled)}`);
    }
  }
}

if (errors.length > 0) {
  console.error('Dependency constraint violations:\n' + errors.join('\n'));
  process.exit(1);
}

const pnpmBin = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
try {
  execFileSync(pnpmBin, ['audit', '--audit-level=high'], { stdio: 'inherit', shell: process.platform === 'win32' });
} catch {
  console.error('Dependency vulnerability audit failed (high or critical advisories present, or audit unreachable).');
  process.exit(1);
}

console.log('Zero external runtime dependencies and zero high/critical dev vulnerabilities verified.');
