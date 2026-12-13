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
  const deps = pkg.dependencies ?? {};
  for (const [dep, version] of Object.entries(deps)) {
    if (!dep.startsWith('@gestures/') || version !== 'workspace:*') {
      errors.push(`${pkgPath}: disallowed runtime dependency "${dep}": "${version}"`);
    }
  }
}

if (errors.length > 0) {
  console.error('Dependency constraint violations:\n' + errors.join('\n'));
  process.exit(1);
}
console.log('Zero external runtime dependencies verified across all packages.');
