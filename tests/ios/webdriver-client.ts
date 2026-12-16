import http from 'node:http';
import https from 'node:https';
import type { W3cActionSequence } from './w3c-actions.js';

interface WdResponse {
  readonly value?: unknown;
}

interface HttpJsonResult {
  readonly status: number;
  readonly text: string;
}

/**
 * Raw `node:http` / `node:https` JSON request helper with an explicit socket timeout.
 * Avoids Node's `fetch` (undici) fixed 300s headers timeout during cold WebDriverAgent builds
 * and seamlessly supports both local Appium (`http://127.0.0.1:4723`) and remote WebDriver
 * cloud grids (`https://user:key@hub.example.com/wd/hub`).
 */
function httpJsonRequest(
  urlStr: string,
  method: string,
  bodyStr: string | undefined,
  timeoutMs: number,
): Promise<HttpJsonResult> {
  return new Promise<HttpJsonResult>((resolve, reject) => {
    const parsed = new URL(urlStr);
    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const headers: Record<string, string | number> = {
      accept: 'application/json',
    };
    if (parsed.username || parsed.password) {
      const token = Buffer.from(
        `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`,
      ).toString('base64');
      headers['authorization'] = `Basic ${token}`;
    }
    if (bodyStr !== undefined) {
      headers['content-type'] = 'application/json; charset=utf-8';
      headers['content-length'] = Buffer.byteLength(bodyStr);
    }

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('end', () => {
          clearTimeout(timer);
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy(new Error(`WebDriver ${method} ${parsed.pathname} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    if (bodyStr !== undefined) req.write(bodyStr);
    req.end();
  });
}

async function wdRequest(
  baseUrl: string,
  method: string,
  endpoint: string,
  body?: unknown,
  timeoutMs = 120_000,
): Promise<unknown> {
  const url = `${baseUrl.replace(/\/$/, '')}${endpoint}`;
  const res = await httpJsonRequest(
    url,
    method,
    body === undefined ? undefined : JSON.stringify(body),
    timeoutMs,
  );
  let data: WdResponse;
  try {
    data = res.text ? (JSON.parse(res.text) as WdResponse) : {};
  } catch {
    throw new Error(`WebDriver ${method} ${endpoint} returned non-JSON (${res.status}): ${res.text.slice(0, 240)}`);
  }
  const value = data.value;
  if (
    res.status < 200 ||
    res.status >= 300 ||
    (value && typeof value === 'object' && 'error' in (value as Record<string, unknown>))
  ) {
    const errObj = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
    const code = typeof errObj['error'] === 'string' ? errObj['error'] : `HTTP ${res.status}`;
    const msg = typeof errObj['message'] === 'string' ? errObj['message'] : res.text.slice(0, 240);
    throw new Error(`WebDriver ${method} ${endpoint} failed [${code}]: ${msg}`);
  }
  return value;
}

/**
 * Minimal zero-dependency W3C WebDriver client for Appium XCUITest (macOS CI iOS Simulator)
 * and remote real-device WebDriver clouds (BrowserStack, Sauce Labs, LambdaTest via `IOS_WEBDRIVER_URL`).
 */
export class WebDriverClient {
  readonly baseUrl: string;
  readonly sessionId: string;
  readonly capabilities: Record<string, unknown>;

  private constructor(baseUrl: string, sessionId: string, capabilities: Record<string, unknown>) {
    this.baseUrl = baseUrl;
    this.sessionId = sessionId;
    this.capabilities = capabilities;
  }

  static async create(
    baseUrl: string,
    alwaysMatch: Record<string, unknown>,
    timeoutMs = 480_000,
  ): Promise<WebDriverClient> {
    const value = (await wdRequest(
      baseUrl,
      'POST',
      '/session',
      { capabilities: { alwaysMatch, firstMatch: [{}] } },
      timeoutMs,
    )) as { sessionId?: string; capabilities?: Record<string, unknown> };
    if (!value?.sessionId) {
      throw new Error(`WebDriver POST /session did not return a sessionId: ${JSON.stringify(value)}`);
    }
    return new WebDriverClient(baseUrl, value.sessionId, value.capabilities ?? {});
  }

  async navigate(url: string): Promise<void> {
    await wdRequest(this.baseUrl, 'POST', `/session/${this.sessionId}/url`, { url });
  }

  async performActions(actions: readonly W3cActionSequence[]): Promise<void> {
    await wdRequest(this.baseUrl, 'POST', `/session/${this.sessionId}/actions`, { actions });
  }

  async releaseActions(): Promise<void> {
    await wdRequest(this.baseUrl, 'DELETE', `/session/${this.sessionId}/actions`);
  }

  async getWindowRect(): Promise<{ readonly x: number; readonly y: number; readonly width: number; readonly height: number }> {
    return (await wdRequest(this.baseUrl, 'GET', `/session/${this.sessionId}/window/rect`)) as {
      x: number;
      y: number;
      width: number;
      height: number;
    };
  }

  async takeScreenshot(): Promise<Buffer> {
    const b64 = (await wdRequest(this.baseUrl, 'GET', `/session/${this.sessionId}/screenshot`)) as string;
    return Buffer.from(b64, 'base64');
  }

  async deleteSession(): Promise<void> {
    try {
      await wdRequest(this.baseUrl, 'DELETE', `/session/${this.sessionId}`, undefined, 30_000);
    } catch {
      // Best-effort cleanup if remote session already closed
    }
  }
}
