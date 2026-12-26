import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { buildDemos } from '../demos/build.mjs';

/** Build shared site, playground, and standalone demo bundles once before parallel Playwright workers start. */
export default async function globalSetup(): Promise<void> {
  const root = process.cwd();
  // build-site.mjs builds playground/dist/index.html, site/dist/*, site/dist/api/*, and site/dist/demos/*
  execFileSync(process.execPath, [resolve(root, 'scripts/build-site.mjs')], { stdio: 'inherit' });
  // demos.e2e.spec.ts serves standalone bundles from tests/demos/dist/
  await buildDemos();
}
