import { build } from 'esbuild';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RpcEnvelope, RpcOp, RpcRequestMap, RpcResponseMap } from './harness-protocol.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const clientEntry = path.join(__dirname, 'harness-client.ts');

const HARNESS_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
<title>@gestures iOS Safari Harness</title>
</head>
<body>
<script type="module" src="/bundle.js"></script>
</body>
</html>
`;

const MAX_BODY_BYTES = 1024 * 1024;

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body exceeds 1 MiB limit');
    this.name = 'PayloadTooLargeError';
  }
}

function isJsonRequest(req: IncomingMessage): boolean {
  const ct = req.headers['content-type'];
  if (typeof ct !== 'string') return false;
  return ct.trim().toLowerCase().startsWith('application/json');
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) throw new PayloadTooLargeError();
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Local zero-dependency HTTP + long-poll RPC server that bundles `harness-client.ts` via esbuild
 * and bridges Node tests to real Mobile Safari without relying on Appium's flaky WEBVIEW debugger.
 */
export class HarnessServer {
  readonly url: string;
  readonly port: number;
  readonly browserErrors: string[] = [];

  #server: Server;
  #bundleJs: string;
  #nextRpcId = 1;
  #commandQueue: RpcEnvelope[] = [];
  #pendingRpcs = new Map<number, PendingRpc>();
  #activePollRes: ServerResponse | null = null;
  #activePollTimer: ReturnType<typeof setTimeout> | null = null;
  #clientConnected = false;
  #closed = false;
  #clientWaiters: Array<{ resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];

  private constructor(server: Server, host: string, port: number, bundleJs: string) {
    this.#server = server;
    this.port = port;
    this.url = `http://${host}:${port}/`;
    this.#bundleJs = bundleJs;
  }

  get isConnected(): boolean {
    return this.#clientConnected;
  }

  static async start(host = '127.0.0.1', port = 0): Promise<HarnessServer> {
    const result = await build({
      entryPoints: [clientEntry],
      bundle: true,
      format: 'esm',
      target: 'es2022',
      write: false,
      alias: {
        '@gestures/core/algebra': path.resolve(repoRoot, 'packages/core/src/algebra.ts'),
        '@gestures/core/testing': path.resolve(repoRoot, 'packages/core/src/testing.ts'),
        '@gestures/core/geometry': path.resolve(repoRoot, 'packages/core/src/geometry.ts'),
        '@gestures/core/velocity': path.resolve(repoRoot, 'packages/core/src/velocity.ts'),
        '@gestures/core': path.resolve(repoRoot, 'packages/core/src/index.ts'),
        '@gestures/physics': path.resolve(repoRoot, 'packages/physics/src/index.ts'),
        '@gestures/recognizers': path.resolve(repoRoot, 'packages/recognizers/src/index.ts'),
        '@gestures/dom': path.resolve(repoRoot, 'packages/dom/src/index.ts'),
      },
    });
    const bundleJs = result.outputFiles[0]?.text ?? '';

    let instance!: HarnessServer;
    const server = createServer((req, res) => {
      void instance.#handleRequest(req, res).catch((err: unknown) => {
        if (!res.headersSent) {
          res.writeHead(err instanceof PayloadTooLargeError ? 413 : 500, { 'content-type': 'text/plain; charset=utf-8' });
        }
        if (!res.writableEnded) {
          res.end(err instanceof PayloadTooLargeError ? 'Payload Too Large' : 'Internal Server Error');
        }
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        const addr = server.address() as AddressInfo;
        instance = new HarnessServer(server, host, addr.port, bundleJs);
        resolve();
      });
    });
    return instance;
  }

  #markConnected(): void {
    if (!this.#clientConnected) {
      this.#clientConnected = true;
      for (const w of this.#clientWaiters) {
        clearTimeout(w.timer);
        w.resolve();
      }
      this.#clientWaiters = [];
    }
  }

  #flushQueue(): void {
    if (!this.#activePollRes || this.#commandQueue.length === 0) return;
    const env = this.#commandQueue.shift();
    if (!env) return;
    const res = this.#activePollRes;
    this.#activePollRes = null;
    if (this.#activePollTimer) {
      clearTimeout(this.#activePollTimer);
      this.#activePollTimer = null;
    }
    const payload = JSON.stringify(env);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload),
      'cache-control': 'no-store',
    });
    res.end(payload);
  }

  async #handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = (req.url ?? '/').split('?')[0];

    if (req.method === 'GET' && pathname === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(HARNESS_HTML),
        'cache-control': 'no-store',
      });
      res.end(HARNESS_HTML);
      return;
    }

    if (req.method === 'GET' && pathname === '/bundle.js') {
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'content-length': Buffer.byteLength(this.#bundleJs),
        'cache-control': 'no-store',
      });
      res.end(this.#bundleJs);
      return;
    }

    if (req.method === 'GET' && pathname === '/next') {
      if (this.#closed) {
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Server closed');
        return;
      }
      this.#markConnected();
      this.#endActivePoll();
      this.#activePollRes = res;
      req.once('close', () => {
        if (this.#activePollRes === res) {
          this.#activePollRes = null;
          if (this.#activePollTimer) {
            clearTimeout(this.#activePollTimer);
            this.#activePollTimer = null;
          }
        }
      });
      this.#activePollTimer = setTimeout(() => {
        if (this.#activePollRes === res) {
          this.#endActivePoll();
        }
      }, 25_000);
      this.#flushQueue();
      return;
    }

    if (req.method === 'POST' && pathname === '/reply') {
      if (!isJsonRequest(req)) {
        res.writeHead(415, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Unsupported Media Type');
        return;
      }
      let payload: { id: number; ok: boolean; value?: unknown; error?: string };
      try {
        const body = await readBody(req);
        const parsed = JSON.parse(body) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object' || typeof parsed['id'] !== 'number' || typeof parsed['ok'] !== 'boolean') {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('Invalid RPC reply payload');
          return;
        }
        payload = parsed as unknown as typeof payload;
      } catch (err) {
        const code = err instanceof PayloadTooLargeError ? 413 : 400;
        res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(code === 413 ? 'Payload Too Large' : 'Invalid JSON');
        return;
      }
      const pending = this.#pendingRpcs.get(payload.id);
      if (pending) {
        this.#pendingRpcs.delete(payload.id);
        clearTimeout(pending.timer);
        if (payload.ok) pending.resolve(payload.value);
        else pending.reject(new Error(`iOS Safari RPC error: ${payload.error ?? 'unknown error'}`));
      }
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'POST' && pathname === '/error') {
      if (!isJsonRequest(req)) {
        res.writeHead(415, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Unsupported Media Type');
        return;
      }
      try {
        const body = await readBody(req);
        const { message } = JSON.parse(body) as { message?: string };
        if (message) this.browserErrors.push(message);
      } catch (err) {
        const code = err instanceof PayloadTooLargeError ? 413 : 400;
        res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(code === 413 ? 'Payload Too Large' : 'Invalid JSON');
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  }

  #endActivePoll(): void {
    if (this.#activePollTimer) {
      clearTimeout(this.#activePollTimer);
      this.#activePollTimer = null;
    }
    const res = this.#activePollRes;
    this.#activePollRes = null;
    if (res && !res.headersSent && !res.writableEnded) {
      res.writeHead(204);
      res.end();
    }
  }

  /** Resets connection latch before an in-tab page reload so `waitForClient()` awaits the reloaded client. */
  prepareReconnect(): void {
    this.#clientConnected = false;
    this.#commandQueue = [];
    this.#endActivePoll();
    for (const pending of this.#pendingRpcs.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('HarnessServer reconnecting'));
    }
    this.#pendingRpcs.clear();
  }

  async waitForClient(timeoutMs = 30_000): Promise<void> {
    if (this.#closed) throw new Error('HarnessServer closed');
    if (this.#clientConnected) return;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#clientWaiters = this.#clientWaiters.filter((w) => w.resolve !== resolve);
        reject(new Error(`Mobile Safari did not connect to ${this.url} within ${timeoutMs}ms`));
      }, timeoutMs);
      this.#clientWaiters.push({ resolve, reject, timer });
    });
  }

  async call<K extends RpcOp>(op: K, params: RpcRequestMap[K], timeoutMs = 15_000): Promise<RpcResponseMap[K]> {
    if (this.#closed) throw new Error('HarnessServer closed');
    const id = this.#nextRpcId++;
    const envelope: RpcEnvelope<K> = { id, op, params };
    return new Promise<RpcResponseMap[K]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingRpcs.delete(id);
        this.#commandQueue = this.#commandQueue.filter((entry) => entry.id !== id);
        reject(new Error(`iOS Safari RPC "${op}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.#pendingRpcs.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      this.#commandQueue.push(envelope);
      this.#flushQueue();
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#clientConnected = false;
    this.#commandQueue = [];
    this.#endActivePoll();
    for (const pending of this.#pendingRpcs.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('HarnessServer closed'));
    }
    this.#pendingRpcs.clear();
    for (const w of this.#clientWaiters) {
      clearTimeout(w.timer);
      w.reject(new Error('HarnessServer closed'));
    }
    this.#clientWaiters = [];
    this.#server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
    });
  }
}
