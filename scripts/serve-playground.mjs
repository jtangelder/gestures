import { execFileSync } from 'node:child_process';
import { readFileSync, watch } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';

const root = process.cwd();
const port = Number(process.env['PORT'] ?? 4173);
const host = process.env['HOST'] ?? '127.0.0.1';

function rebuild() {
  try {
    execFileSync(process.execPath, [resolve(root, 'scripts/build-playground.mjs')], { stdio: 'inherit' });
  } catch (err) {
    console.error('Playground rebuild failed:', err);
  }
}

rebuild();

let debounceTimer = null;
const scheduleRebuild = () => {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    rebuild();
  }, 120);
};

for (const dir of ['playground', 'packages']) {
  try {
    watch(resolve(root, dir), { recursive: true }, (_event, filename) => {
      if (!filename || /(?:^|[\\/])(?:dist|node_modules)(?:[\\/]|$)/.test(filename) || filename.endsWith('.tsbuildinfo')) return;
      scheduleRebuild();
    });
  } catch {
    // Fallback cleanly if recursive fs.watch is unavailable on a platform
  }
}

const server = createServer((req, res) => {
  const url = req.url?.split('?')[0] ?? '/';
  if (url === '/' || url === '/index.html') {
    try {
      const html = readFileSync(resolve(root, 'playground/dist/index.html'), 'utf8');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
    } catch {
      // Handle transient missing dist/index.html during rebuild cleanly instead of crashing the dev server
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('Playground bundle is building — retry shortly.');
    }
    return;
  }
  if (url === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

server.listen(port, host, () => {
  console.log(`@gestures V1 Playground dev server listening on http://${host}:${port}`);
});
