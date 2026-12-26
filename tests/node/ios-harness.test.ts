import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { compileToCdpSteps } from '../harness/trace-ir.js';
import { HarnessServer } from '../ios/harness-server.js';
import {
  clampToSafeTouchRegion,
  compileToW3cSegments,
  computeViewportTransform,
  MOBILE_SAFE_INSETS,
  toScreenPoint,
} from '../ios/w3c-actions.js';
import { WebDriverClient } from '../ios/webdriver-client.js';

describe('iOS Safari / Remote WebDriver Harness Infrastructure', () => {
  it('solves 2-tap affine viewport calibration accurately, enforces MOBILE_SAFE_INSETS, and rejects degenerate calibration taps', () => {
    const tf = computeViewportTransform(
      { screenX: 110, screenY: 240, clientX: 110, clientY: 142 },
      { screenX: 270, screenY: 440, clientX: 270, clientY: 342 },
      { screenMaxX: 390, screenMaxY: 844 },
    );
    expect(tf.scaleX).toBeCloseTo(1, 6);
    expect(tf.scaleY).toBeCloseTo(1, 6);
    expect(tf.offsetX).toBeCloseTo(0, 6);
    expect(tf.offsetY).toBeCloseTo(98, 6);

    // Maps CSS viewport point (150, 200) -> iOS screen point (150, 298) & clamps bounds
    expect(toScreenPoint(150, 200, tf)).toEqual({ x: 150, y: 298 });
    expect(toScreenPoint(900, 900, tf)).toEqual({ x: 386, y: 840 });

    // MOBILE_SAFE_INSETS protects iOS edge-back (32pt), Dynamic Island (62pt), Home indicator (36pt), Android Predictive Back (44dp)
    expect(clampToSafeTouchRegion(5, 10, { width: 390, height: 844 }, 'ios')).toEqual({
      x: MOBILE_SAFE_INSETS.iosHorizontalEdgePt,
      y: MOBILE_SAFE_INSETS.iosTopDynamicIslandPt,
    });
    expect(clampToSafeTouchRegion(385, 840, { width: 390, height: 844 }, 'ios')).toEqual({
      x: 390 - MOBILE_SAFE_INSETS.iosHorizontalEdgePt,
      y: 844 - MOBILE_SAFE_INSETS.iosBottomHomeIndicatorPt,
    });
    expect(clampToSafeTouchRegion(10, 10, { width: 412, height: 915 }, 'android')).toEqual({
      x: MOBILE_SAFE_INSETS.androidEdgeBackDp,
      y: 24,
    });

    const safeTf = computeViewportTransform(
      { screenX: 110, screenY: 240, clientX: 110, clientY: 142 },
      { screenX: 270, screenY: 440, clientX: 270, clientY: 342 },
      {
        screenMaxX: 390,
        screenMaxY: 844,
        safeInsets: {
          left: MOBILE_SAFE_INSETS.iosHorizontalEdgePt,
          right: MOBILE_SAFE_INSETS.iosHorizontalEdgePt,
          top: MOBILE_SAFE_INSETS.iosTopDynamicIslandPt,
          bottom: MOBILE_SAFE_INSETS.iosBottomHomeIndicatorPt,
        },
      },
    );
    expect(toScreenPoint(0, -100, safeTf)).toEqual({ x: 32, y: 62 });
    expect(toScreenPoint(900, 900, safeTf)).toEqual({ x: 358, y: 808 });

    expect(() =>
      computeViewportTransform(
        { screenX: 110, screenY: 240, clientX: 100, clientY: 100 },
        { screenX: 270, screenY: 440, clientX: 103, clientY: 300 },
      ),
    ).toThrow(/Degenerate calibration/);
  });

  it('compiles unified TraceAction[] into offset=0 W3C multi-touch segments with hold pinning and stagger coalescing', () => {
    const rect = { left: 30, top: 80, width: 300, height: 300 };
    const tf = computeViewportTransform(
      { screenX: 100, screenY: 200, clientX: 100, clientY: 100 },
      { screenX: 260, screenY: 400, clientX: 260, clientY: 300 },
    );

    // 1. Double-tap splits into 2 independent offset=0 segments with delayBeforeMs preserved
    const dblSegments = compileToW3cSegments(rect, tf, [
      { kind: 'down', id: 1, x: 100, y: 100, pointerType: 'touch' },
      { kind: 'wait', ms: 30 },
      { kind: 'up', id: 1, x: 100, y: 100, pointerType: 'touch' },
      { kind: 'wait', ms: 85 },
      { kind: 'down', id: 2, x: 100, y: 100, pointerType: 'touch' },
      { kind: 'wait', ms: 30 },
      { kind: 'up', id: 2, x: 100, y: 100, pointerType: 'touch' },
    ]);
    expect(dblSegments).toHaveLength(2);
    expect(dblSegments[0]?.delayBeforeMs).toBe(0);
    expect(dblSegments[1]?.delayBeforeMs).toBe(85);
    expect(dblSegments[0]?.sequences[0]?.actions[0]).toEqual({
      type: 'pointerMove',
      duration: 0,
      x: 130,
      y: 280,
      origin: 'viewport',
    });

    // 2. 2-finger pinch coalesces <=20ms down stagger into parallel finger tracks and pins long holds before moves
    const pinchSegments = compileToW3cSegments(rect, tf, [
      { kind: 'down', id: 1, x: 120, y: 150, pointerType: 'touch' },
      { kind: 'wait', ms: 10 },
      { kind: 'down', id: 2, x: 180, y: 150, pointerType: 'touch' },
      { kind: 'wait', ms: 90 },
      { kind: 'move', id: 1, x: 80, y: 150, pointerType: 'touch' },
      { kind: 'move', id: 2, x: 220, y: 150, pointerType: 'touch' },
      { kind: 'up', id: 1, pointerType: 'touch' },
      { kind: 'up', id: 2, pointerType: 'touch' },
    ]);
    expect(pinchSegments).toHaveLength(1);
    expect(pinchSegments[0]?.sequences).toHaveLength(2);
    // Both fingers start at offset=0 (no leading pause before pointerMove)
    expect(pinchSegments[0]?.sequences[0]?.actions[0]?.type).toBe('pointerMove');
    expect(pinchSegments[0]?.sequences[1]?.actions[0]?.type).toBe('pointerMove');
    // Long 90ms pause before move was pinned with an explicit pause before short move
    expect(pinchSegments[0]?.sequences[0]?.actions.some((a) => a.type === 'pause' && a.duration >= 60)).toBe(true);
  });

  it('drives W3C WebDriver session lifecycle (including Basic Auth headers, window rect, and error reporting) over node:http', async () => {
    const requests: Array<{ method: string; url: string; auth?: string | undefined; body?: unknown }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const body = text ? (JSON.parse(text) as unknown) : undefined;
        requests.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body });

        if (req.method === 'POST' && req.url === '/wd/hub/session') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ value: { sessionId: 'sess-42', capabilities: { browserName: 'Safari' } } }));
          return;
        }
        if (req.method === 'GET' && req.url === '/wd/hub/session/sess-42/window/rect') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ value: { x: 0, y: 0, width: 393, height: 852 } }));
          return;
        }
        if (req.method === 'GET' && req.url === '/wd/hub/session/sess-42/screenshot') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ value: Buffer.from('PNGDATA').toString('base64') }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ value: null }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;

    try {
      const client = await WebDriverClient.create(`http://demo:secret@127.0.0.1:${port}/wd/hub`, {
        platformName: 'iOS',
      });
      expect(client.sessionId).toBe('sess-42');
      expect(requests[0]?.auth).toBe(`Basic ${Buffer.from('demo:secret').toString('base64')}`);

      await client.navigate('http://127.0.0.1:4173/');
      const rect = await client.getWindowRect();
      expect(rect).toEqual({ x: 0, y: 0, width: 393, height: 852 });
      await client.performActions([]);
      await client.releaseActions();
      const png = await client.takeScreenshot();
      expect(png.toString('utf8')).toBe('PNGDATA');
      await client.deleteSession();

      expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        'POST /wd/hub/session',
        'POST /wd/hub/session/sess-42/url',
        'GET /wd/hub/session/sess-42/window/rect',
        'POST /wd/hub/session/sess-42/actions',
        'DELETE /wd/hub/session/sess-42/actions',
        'GET /wd/hub/session/sess-42/screenshot',
        'DELETE /wd/hub/session/sess-42',
      ]);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('serves esbuild-bundled harness-client.ts and bridges queued HTTP long-poll RPCs & browser errors cleanly', async () => {
    const srv = await HarnessServer.start('127.0.0.1', 0);
    try {
      // 1. HTML and bundled ESM client serve cleanly
      const htmlRes = await fetch(srv.url);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain('/bundle.js');

      const bundleRes = await fetch(`${srv.url}bundle.js`);
      expect(bundleRes.status).toBe(200);
      const bundleText = await bundleRes.text();
      expect(bundleText.length).toBeGreaterThan(2000);

      // 2. Long-poll RPC roundtrip (/next -> /reply)
      const pendingCall = srv.call('ping', {});
      const pollRes = await fetch(`${srv.url}next`);
      expect(srv.isConnected).toBe(true);
      const env = (await pollRes.json()) as { id: number; op: string };
      expect(env.op).toBe('ping');

      await fetch(`${srv.url}reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: env.id,
          ok: true,
          value: {
            userAgent: 'SafariTest',
            maxTouchPoints: 5,
            innerWidth: 390,
            innerHeight: 844,
            devicePixelRatio: 3,
            supportsPanYPinchZoom: true,
          },
        }),
      });
      const pingVal = await pendingCall;
      expect(pingVal.userAgent).toBe('SafariTest');

      // 3. Browser error reporting
      await fetch(`${srv.url}error`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'window.error: sample' }),
      });
      expect(srv.browserErrors).toEqual(['window.error: sample']);

      // 4. Same-tab reloadPage reconnection handshake (resets connection latch until reloaded client polls /next)
      expect(bundleText).toContain('reloadPage');
      srv.prepareReconnect();
      expect(srv.isConnected).toBe(false);
      const reconnectWait = srv.waitForClient(5_000);
      const reloadCall = srv.call('reloadPage', {});
      const reconnectPoll = await fetch(`${srv.url}next`);
      await reconnectWait;
      expect(srv.isConnected).toBe(true);
      const reloadEnv = (await reconnectPoll.json()) as { id: number; op: string };
      expect(reloadEnv.op).toBe('reloadPage');
      await fetch(`${srv.url}reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: reloadEnv.id, ok: true, value: { ok: true } }),
      });
      expect(await reloadCall).toEqual({ ok: true });
    } finally {
      await srv.close();
    }
  });

  it('maps CDP default buttons bitmasks accurately for mouse and pen middle/none buttons', () => {
    const rect = { left: 0, top: 0, width: 200, height: 200 };
    const mouseMid = compileToCdpSteps(rect, [
      { kind: 'down', id: 1, x: 50, y: 50, pointerType: 'mouse', button: 1 },
      { kind: 'up', id: 1, x: 50, y: 50, pointerType: 'mouse', button: 1 },
    ]);
    expect(mouseMid.find((s) => s.type === 'mouseDown')).toMatchObject({ button: 'middle', buttons: 4 });

    const mouseNone = compileToCdpSteps(rect, [
      { kind: 'down', id: 1, x: 50, y: 50, pointerType: 'mouse', button: -1 },
      { kind: 'up', id: 1, x: 50, y: 50, pointerType: 'mouse', button: -1 },
    ]);
    expect(mouseNone.find((s) => s.type === 'mouseDown')).toMatchObject({ button: 'none', buttons: 0 });

    const penMid = compileToCdpSteps(rect, [
      { kind: 'down', id: 2, x: 60, y: 60, pointerType: 'pen', button: 1 },
      { kind: 'up', id: 2, x: 60, y: 60, pointerType: 'pen', button: 1 },
    ]);
    expect(penMid.find((s) => s.type === 'penDown')).toMatchObject({ button: 'middle', buttons: 4 });

    const penNone = compileToCdpSteps(rect, [
      { kind: 'down', id: 2, x: 60, y: 60, pointerType: 'pen', button: -1 },
      { kind: 'up', id: 2, x: 60, y: 60, pointerType: 'pen', button: -1 },
    ]);
    expect(penNone.find((s) => s.type === 'penDown')).toMatchObject({ button: 'none', buttons: 0 });
  });

  it('rejects non-JSON (415), malformed JSON (400), oversized bodies (413), and prunes timed-out RPCs from queue', async () => {
    const srv = await HarnessServer.start('127.0.0.1', 0);
    try {
      const nonJsonReply = await fetch(`${srv.url}reply`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: '{}',
      });
      expect(nonJsonReply.status).toBe(415);

      const badJsonReply = await fetch(`${srv.url}reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not-json',
      });
      expect(badJsonReply.status).toBe(400);

      const badShapeReply = await fetch(`${srv.url}reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'oops', ok: true }),
      });
      expect(badShapeReply.status).toBe(400);

      const tooBigError = await fetch(`${srv.url}error`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'x'.repeat(1024 * 1024 + 64) }),
      });
      expect(tooBigError.status).toBe(413);

      const nonJsonError = await fetch(`${srv.url}error`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'hi',
      });
      expect(nonJsonError.status).toBe(415);

      const badJsonError = await fetch(`${srv.url}error`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{bad',
      });
      expect(badJsonError.status).toBe(400);

      // Timed-out command must be pruned from #commandQueue so the next poll does not see it
      await expect(srv.call('ping', {}, 25)).rejects.toThrow(/timed out/i);
      const nextCall = srv.call('reloadPage', {}, 5_000);
      const pollRes = await fetch(`${srv.url}next`);
      const env = (await pollRes.json()) as { id: number; op: string };
      expect(env.op).toBe('reloadPage');
      await fetch(`${srv.url}reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: env.id, ok: true, value: { ok: true } }),
      });
      expect(await nextCall).toEqual({ ok: true });
    } finally {
      await srv.close();
    }
  });

  it('emits lockstep tick columns for late-joining fingers and allows finger-ID reuse within a segment', () => {
    const rect = { left: 0, top: 0, width: 300, height: 300 };
    const tf = computeViewportTransform(
      { screenX: 100, screenY: 100, clientX: 100, clientY: 100 },
      { screenX: 200, screenY: 200, clientX: 200, clientY: 200 },
    );

    const stepDuration = (a: { type: string; duration?: number }): number =>
      a.type === 'pause' || a.type === 'pointerMove' ? (a.duration ?? 0) : 0;

    // Late-joining finger 2 (60ms after finger 1) + finger 2 lifts & re-presses while finger 1 stays down
    const segments = compileToW3cSegments(rect, tf, [
      { kind: 'down', id: 1, x: 100, y: 100, pointerType: 'touch' },
      { kind: 'wait', ms: 60 },
      { kind: 'down', id: 2, x: 200, y: 100, pointerType: 'touch' },
      { kind: 'wait', ms: 40 },
      { kind: 'move', id: 1, x: 110, y: 120, pointerType: 'touch' },
      { kind: 'up', id: 2, pointerType: 'touch' },
      { kind: 'wait', ms: 50 },
      { kind: 'down', id: 2, x: 210, y: 150, pointerType: 'touch' },
      { kind: 'wait', ms: 30 },
      { kind: 'up', id: 2, pointerType: 'touch' },
      { kind: 'up', id: 1, pointerType: 'touch' },
    ]);

    expect(segments).toHaveLength(1);
    const seqs = segments[0]?.sequences ?? [];
    expect(seqs).toHaveLength(2);

    const actions0 = seqs[0]?.actions ?? [];
    const actions1 = seqs[1]?.actions ?? [];
    expect(actions0.length).toBe(actions1.length);

    // Every tick column has identical duration across all fingers
    expect(actions0.map(stepDuration)).toEqual(actions1.map(stepDuration));

    // Finger 2 has two pointerDown/pointerUp cycles while finger 1 stays down for one cycle
    expect(actions0.filter((a) => a.type === 'pointerDown')).toHaveLength(1);
    expect(actions0.filter((a) => a.type === 'pointerUp')).toHaveLength(1);
    expect(actions1.filter((a) => a.type === 'pointerDown')).toHaveLength(2);
    expect(actions1.filter((a) => a.type === 'pointerUp')).toHaveLength(2);
  });

  it('orders same-tick W3C down->move and up->re-down causally and never coalesces reused finger IDs backwards', () => {
    const rect = { left: 0, top: 0, width: 300, height: 300 };
    const tf = computeViewportTransform(
      { screenX: 100, screenY: 100, clientX: 100, clientY: 100 },
      { screenX: 200, screenY: 200, clientX: 200, clientY: 200 },
    );

    // 1. Same-tick down -> move must preserve drag to (50, 50) after pointerDown at (10, 10)
    const dragSeg = compileToW3cSegments(rect, tf, [
      { kind: 'down', id: 1, x: 10, y: 10, pointerType: 'touch' },
      { kind: 'move', id: 1, x: 50, y: 50, pointerType: 'touch' },
      { kind: 'wait', ms: 20 },
      { kind: 'up', id: 1, x: 50, y: 50, pointerType: 'touch' },
    ]);
    const dragActions = dragSeg[0]?.sequences[0]?.actions ?? [];
    const downIdx = dragActions.findIndex((a) => a.type === 'pointerDown');
    const moveAfterDown = dragActions.slice(downIdx + 1).find((a) => a.type === 'pointerMove');
    expect(moveAfterDown).toMatchObject({ type: 'pointerMove', x: 50, y: 50 });

    // 2. Re-pressing finger 1 within coalesceStaggerMs (18ms <= 20ms) after lifting must keep two distinct down/up cycles
    const reuseSeg = compileToW3cSegments(rect, tf, [
      { kind: 'down', id: 1, x: 10, y: 10, pointerType: 'touch' },
      { kind: 'down', id: 2, x: 50, y: 10, pointerType: 'touch' },
      { kind: 'wait', ms: 15 },
      { kind: 'up', id: 1, pointerType: 'touch' },
      { kind: 'wait', ms: 3 },
      { kind: 'down', id: 1, x: 20, y: 10, pointerType: 'touch' },
      { kind: 'wait', ms: 20 },
      { kind: 'up', id: 1, pointerType: 'touch' },
      { kind: 'up', id: 2, pointerType: 'touch' },
    ]);
    const f1Actions = reuseSeg[0]?.sequences[0]?.actions ?? [];
    expect(f1Actions.filter((a) => a.type === 'pointerDown')).toHaveLength(2);
    expect(f1Actions.filter((a) => a.type === 'pointerUp')).toHaveLength(2);
    // Ensure first pointerUp appears before second pointerDown
    const firstUp = f1Actions.findIndex((a) => a.type === 'pointerUp');
    const secondDown = f1Actions.findIndex((a, idx) => idx > firstUp && a.type === 'pointerDown');
    expect(secondDown).toBeGreaterThan(firstUp);

    // 3. Same-tick up -> re-down on finger 1 while finger 2 stays down emits pointerUp before pointerDown
    const sameTickReuse = compileToW3cSegments(rect, tf, [
      { kind: 'down', id: 1, x: 10, y: 10, pointerType: 'touch' },
      { kind: 'down', id: 2, x: 50, y: 10, pointerType: 'touch' },
      { kind: 'wait', ms: 40 },
      { kind: 'up', id: 1, pointerType: 'touch' },
      { kind: 'down', id: 1, x: 25, y: 10, pointerType: 'touch' },
      { kind: 'wait', ms: 20 },
      { kind: 'up', id: 1, pointerType: 'touch' },
      { kind: 'up', id: 2, pointerType: 'touch' },
    ]);
    const stF1 = sameTickReuse[0]?.sequences[0]?.actions ?? [];
    const stFirstUp = stF1.findIndex((a) => a.type === 'pointerUp');
    const stSecondDown = stF1.findIndex((a, idx) => idx > stFirstUp && a.type === 'pointerDown');
    expect(stSecondDown).toBeGreaterThan(stFirstUp);

    // 4. Same-tick move -> drifting up -> re-down on finger 1 while finger 2 stays down emits move -> up -> down in order
    const driftReuse = compileToW3cSegments(rect, tf, [
      { kind: 'down', id: 1, x: 10, y: 10, pointerType: 'touch' },
      { kind: 'down', id: 2, x: 50, y: 10, pointerType: 'touch' },
      { kind: 'wait', ms: 40 },
      { kind: 'move', id: 1, x: 18, y: 10, pointerType: 'touch' },
      { kind: 'up', id: 1, x: 24, y: 10, pointerType: 'touch' },
      { kind: 'down', id: 1, x: 30, y: 10, pointerType: 'touch' },
      { kind: 'wait', ms: 20 },
      { kind: 'up', id: 1, pointerType: 'touch' },
      { kind: 'up', id: 2, pointerType: 'touch' },
    ]);
    const drF1 = driftReuse[0]?.sequences[0]?.actions ?? [];
    const drFirstUp = drF1.findIndex((a) => a.type === 'pointerUp');
    const drSecondDown = drF1.findIndex((a, idx) => idx > drFirstUp && a.type === 'pointerDown');
    expect(drF1.slice(0, drFirstUp).filter((a) => a.type === 'pointerDown')).toHaveLength(1);
    expect(drF1.slice(0, drFirstUp).some((a) => a.type === 'pointerMove' && a.x === 24 && a.y === 10)).toBe(true);
    expect(drSecondDown).toBeGreaterThan(drFirstUp);
  });

  it('scopes compileToCdpSteps cancel action to matching pointer id when provided', () => {
    const rect = { left: 0, top: 0, width: 200, height: 200 };
    const steps = compileToCdpSteps(rect, [
      { kind: 'down', id: 1, x: 40, y: 40, pointerType: 'touch' },
      { kind: 'down', id: 2, x: 80, y: 80, pointerType: 'mouse' },
      { kind: 'cancel', id: 2 },
    ]);
    // Cancelling mouse id=2 emits mouseUp without issuing touchCancel on touch id=1
    expect(steps.some((s) => s.type === 'mouseUp')).toBe(true);
    expect(steps.some((s) => s.type === 'touchCancel')).toBe(false);
    // Auto-release still cleans up touch id=1 afterwards
    expect(steps.at(-1)?.type).toBe('touchEnd');
  });
});
