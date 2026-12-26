import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import fc from 'fast-check';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  arbChaoticTrace,
  arbPanIntent,
  arbPinchIntent,
  arbRotateIntent,
  arbSwipeIntent,
  arbTapIntent,
} from '../fuzz/generators.js';
import type { ElementBox, TraceAction } from '../harness/trace-ir.js';
import { sleep } from '../harness/sleep.js';
import { HarnessServer } from './harness-server.js';
import {
  compileToW3cSegments,
  computeViewportTransform,
  MOBILE_SAFE_INSETS,
  type CompileW3cOptions,
  type ViewportTransform,
} from './w3c-actions.js';
import { WebDriverClient } from './webdriver-client.js';

const execFileAsync = promisify(execFile);
const WEBDRIVER_URL = process.env['IOS_WEBDRIVER_URL'] ?? 'http://127.0.0.1:4723';
const HARNESS_HOST = process.env['IOS_HARNESS_HOST'] ?? '127.0.0.1';
const HARNESS_PORT = Number.parseInt(process.env['IOS_HARNESS_PORT'] ?? '0', 10) || 0;
const FUZZ_RUNS = Number.parseInt(process.env['IOS_FUZZ_RUNS'] ?? '12', 10) || 12;
const CHAOTIC_RUNS = Number.parseInt(process.env['IOS_CHAOTIC_RUNS'] ?? '6', 10) || 6;
const IOS_INTER_SEGMENT_INTERVAL = 1800;

describe('Real iOS Mobile Safari / Remote WebDriver E2E & Fuzz', () => {
  let harness: HarnessServer;
  let wd: WebDriverClient;
  let vpTransform: ViewportTransform;

  async function dispatchTrace(
    rect: ElementBox,
    actions: readonly TraceAction[],
    opts?: CompileW3cOptions & { readonly settleMs?: number },
  ): Promise<void> {
    const segments = compileToW3cSegments(rect, vpTransform, actions, opts);
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (!seg) continue;
      if (seg.delayBeforeMs > 0) await sleep(seg.delayBeforeMs);
      await wd.performActions(seg.sequences);
    }
    if (opts?.settleMs) await sleep(opts.settleMs);
  }

  beforeAll(async () => {
    harness = await HarnessServer.start(HARNESS_HOST, HARNESS_PORT);

    const capabilities: Record<string, unknown> = {
      platformName: 'iOS',
      'appium:automationName': 'XCUITest',
      'appium:bundleId': 'com.apple.mobilesafari',
      'appium:newCommandTimeout': 300,
      'appium:useNewWDA': false,
    };
    if (process.env['IOS_UDID']) {
      capabilities['appium:udid'] = process.env['IOS_UDID'];
      capabilities['appium:noReset'] = true;
      capabilities['appium:simulatorStartupTimeout'] = 240_000;
      capabilities['appium:wdaLaunchTimeout'] = 240_000;
      capabilities['appium:wdaStartupRetries'] = 4;
      capabilities['appium:showXcodeLog'] = true;
    }
    if (process.env['IOS_IS_HEADLESS'] === 'true') {
      capabilities['appium:isHeadless'] = true;
    }
    if (process.env['IOS_DEVICE_NAME']) capabilities['appium:deviceName'] = process.env['IOS_DEVICE_NAME'];
    if (process.env['IOS_PLATFORM_VERSION']) capabilities['appium:platformVersion'] = process.env['IOS_PLATFORM_VERSION'];
    if (process.env['IOS_PREBUILT_WDA_PATH']) {
      capabilities['appium:prebuiltWDAPath'] = process.env['IOS_PREBUILT_WDA_PATH'];
      capabilities['appium:usePreinstalledWDA'] = true;
    } else if (process.env['IOS_WDA_DERIVED_DATA']) {
      capabilities['appium:derivedDataPath'] = process.env['IOS_WDA_DERIVED_DATA'];
      if (process.env['IOS_USE_PREBUILT_WDA'] === 'true') capabilities['appium:usePrebuiltWDA'] = true;
    }

    wd = await WebDriverClient.create(WEBDRIVER_URL, capabilities, 480_000);

    const openUrl = process.env['IOS_HARNESS_PUBLIC_URL'] ?? harness.url;
    if (process.env['IOS_UDID']) {
      await execFileAsync('xcrun', ['simctl', 'openurl', process.env['IOS_UDID'], openUrl]);
    } else {
      await wd.navigate(openUrl);
    }
    await harness.waitForClient(45_000);

    // 2-tap affine calibration solving native screen points <-> Safari CSS viewport
    await harness.call('startCalibration', { label: 'point-A' });
    await wd.performActions([
      {
        type: 'pointer',
        id: 'cal-a',
        parameters: { pointerType: 'touch' },
        actions: [
          { type: 'pointerMove', duration: 0, x: 110, y: 240, origin: 'viewport' },
          { type: 'pointerDown', button: 0 },
          { type: 'pause', duration: 30 },
          { type: 'pointerUp', button: 0 },
        ],
      },
    ]);
    const hitA = await harness.call('readCalibration', { timeoutMs: 10_000 });

    await harness.call('startCalibration', { label: 'point-B' });
    await wd.performActions([
      {
        type: 'pointer',
        id: 'cal-b',
        parameters: { pointerType: 'touch' },
        actions: [
          { type: 'pointerMove', duration: 0, x: 270, y: 440, origin: 'viewport' },
          { type: 'pointerDown', button: 0 },
          { type: 'pause', duration: 30 },
          { type: 'pointerUp', button: 0 },
        ],
      },
    ]);
    const hitB = await harness.call('readCalibration', { timeoutMs: 10_000 });

    const winRect = await wd.getWindowRect().catch(() => null);
    vpTransform = computeViewportTransform(
      { screenX: 110, screenY: 240, clientX: hitA.clientX, clientY: hitA.clientY },
      { screenX: 270, screenY: 440, clientX: hitB.clientX, clientY: hitB.clientY },
      {
        ...(winRect && winRect.width > 100 ? { screenMaxX: winRect.width } : {}),
        ...(winRect && winRect.height > 100 ? { screenMaxY: winRect.height } : {}),
        safeInsets: {
          left: MOBILE_SAFE_INSETS.iosHorizontalEdgePt,
          right: MOBILE_SAFE_INSETS.iosHorizontalEdgePt,
          top: MOBILE_SAFE_INSETS.iosTopDynamicIslandPt,
          bottom: MOBILE_SAFE_INSETS.iosBottomHomeIndicatorPt,
        },
      },
    );
  }, 540_000);

  afterEach(async () => {
    // Mandatory releaseActions teardown preventing leaked WebDriver pointer state across tests
    if (wd) {
      await wd.releaseActions().catch(() => {
        // Best-effort release if simulator session closed
      });
    }
    if (harness) {
      const errors = [...harness.browserErrors];
      harness.browserErrors.length = 0;
      expect(errors).toEqual([]);
    }
  });

  afterAll(async () => {
    if (wd) {
      if (process.env['IOS_ARTIFACT_DIR']) {
        try {
          mkdirSync(process.env['IOS_ARTIFACT_DIR'], { recursive: true });
          const png = await wd.takeScreenshot();
          writeFileSync(path.join(process.env['IOS_ARTIFACT_DIR'], 'ios-final.png'), png);
        } catch {
          // Best-effort artifact capture
        }
      }
      await wd.deleteSession();
    }
    if (harness) await harness.close();
  });

  it('recognizes real iOS Safari touch tap, double-tap, pan, pinch, rotate, and Shadow/SVG targets', async () => {
    const setup = await harness.call('setupStage', {
      label: 'core-suite',
      stageKind: 'box',
      preset: 'full',
      opts: { maxIntervalMs: IOS_INTER_SEGMENT_INTERVAL },
    });
    const cx = Math.round(setup.rect.width / 2);
    const cy = Math.round(setup.rect.height / 2);

    // 1. Single Tap & Double Tap (wait past dbl's maxIntervalMs so exclusive(dbl, sgl) flushes sgl:ended)
    await harness.call('clearEvents', {});
    await dispatchTrace(setup.rect, [
      { kind: 'down', id: 1, x: cx, y: cy, pointerType: 'touch' },
      { kind: 'wait', ms: 35 },
      { kind: 'up', id: 1, x: cx, y: cy, pointerType: 'touch' },
    ], { settleMs: IOS_INTER_SEGMENT_INTERVAL + 350 });
    let res = await harness.call('collect', { waitQuiescentMs: 500 });
    expect(res.violations).toEqual([]);
    expect(res.events.map((e) => `${e.kind}:${e.state}`)).toContain('tap:ended');

    await harness.call('clearEvents', {});
    await dispatchTrace(setup.rect, [
      { kind: 'down', id: 1, x: cx, y: cy, pointerType: 'touch' },
      { kind: 'wait', ms: 30 },
      { kind: 'up', id: 1, x: cx, y: cy, pointerType: 'touch' },
      { kind: 'wait', ms: 90 },
      { kind: 'down', id: 2, x: cx + 2, y: cy, pointerType: 'touch' },
      { kind: 'wait', ms: 30 },
      { kind: 'up', id: 2, x: cx + 2, y: cy, pointerType: 'touch' },
    ], { settleMs: 120 });
    res = await harness.call('collect', { waitQuiescentMs: 600 });
    expect(res.violations).toEqual([]);
    expect(
      res.events.some((e) => e.kind === 'tap' && e.state === 'ended' && (e.payload as { taps?: number })?.taps === 2),
    ).toBe(true);

    // 2. Horizontal Pan
    await harness.call('clearEvents', {});
    await dispatchTrace(setup.rect, [
      { kind: 'down', id: 1, x: cx - 70, y: cy, pointerType: 'touch' },
      { kind: 'wait', ms: 20 },
      { kind: 'move', id: 1, x: cx, y: cy, pointerType: 'touch' },
      { kind: 'wait', ms: 20 },
      { kind: 'move', id: 1, x: cx + 70, y: cy, pointerType: 'touch' },
      { kind: 'wait', ms: 50 },
      { kind: 'up', id: 1, x: cx + 70, y: cy, pointerType: 'touch' },
    ], { settleMs: 60 });
    res = await harness.call('collect', { waitQuiescentMs: 500 });
    expect(res.violations).toEqual([]);
    expect(res.events.map((e) => `${e.kind}:${e.state}`)).toContain('pan:began');
    expect(res.events.map((e) => `${e.kind}:${e.state}`)).toContain('pan:ended');

    // 3. 2-finger Pinch spread
    await harness.call('clearEvents', {});
    await dispatchTrace(setup.rect, [
      { kind: 'down', id: 1, x: cx - 35, y: cy, pointerType: 'touch' },
      { kind: 'down', id: 2, x: cx + 35, y: cy, pointerType: 'touch' },
      { kind: 'wait', ms: 20 },
      { kind: 'move', id: 1, x: cx - 95, y: cy, pointerType: 'touch' },
      { kind: 'move', id: 2, x: cx + 95, y: cy, pointerType: 'touch' },
      { kind: 'wait', ms: 30 },
      { kind: 'up', id: 1, pointerType: 'touch' },
      { kind: 'up', id: 2, pointerType: 'touch' },
    ], { settleMs: 80 });
    res = await harness.call('collect', { waitQuiescentMs: 500 });
    expect(res.violations).toEqual([]);
    expect(res.events.map((e) => `${e.kind}:${e.state}`)).toContain('pinch:ended');

    // 4. 2-finger Rotate (60deg CW arc)
    await harness.call('clearEvents', {});
    const rotR = 65;
    await dispatchTrace(setup.rect, [
      { kind: 'down', id: 1, x: cx - rotR, y: cy, pointerType: 'touch' },
      { kind: 'down', id: 2, x: cx + rotR, y: cy, pointerType: 'touch' },
      { kind: 'wait', ms: 20 },
      { kind: 'move', id: 1, x: Math.round(cx - rotR * Math.cos(Math.PI / 6)), y: Math.round(cy - rotR * Math.sin(Math.PI / 6)), pointerType: 'touch' },
      { kind: 'move', id: 2, x: Math.round(cx + rotR * Math.cos(Math.PI / 6)), y: Math.round(cy + rotR * Math.sin(Math.PI / 6)), pointerType: 'touch' },
      { kind: 'wait', ms: 20 },
      { kind: 'move', id: 1, x: Math.round(cx - rotR * Math.cos(Math.PI / 3)), y: Math.round(cy - rotR * Math.sin(Math.PI / 3)), pointerType: 'touch' },
      { kind: 'move', id: 2, x: Math.round(cx + rotR * Math.cos(Math.PI / 3)), y: Math.round(cy + rotR * Math.sin(Math.PI / 3)), pointerType: 'touch' },
      { kind: 'wait', ms: 30 },
      { kind: 'up', id: 1, pointerType: 'touch' },
      { kind: 'up', id: 2, pointerType: 'touch' },
    ], { settleMs: 80 });
    res = await harness.call('collect', { waitQuiescentMs: 500 });
    expect(res.violations).toEqual([]);
    expect(res.events.map((e) => `${e.kind}:${e.state}`)).toContain('rotate:ended');

    // 5. Shadow DOM (open/closed) & SVG
    for (const variant of ['shadow-open', 'shadow-closed', 'svg', 'transformed'] as const) {
      const domSetup = await harness.call('setupStage', {
        label: `dom-${variant}`,
        stageKind: 'box',
        domVariant: variant,
        preset: 'pan',
        opts: { axis: 'x', slopPx: 8 },
      });
      // Center horizontally around the stage midpoint so touches land inside the 220x180 transformed inner target.
      const dcx = Math.round(domSetup.rect.width / 2);
      const dcy = 130;
      await dispatchTrace(domSetup.rect, [
        { kind: 'down', id: 1, x: dcx - 65, y: dcy, pointerType: 'touch' },
        { kind: 'wait', ms: 20 },
        { kind: 'move', id: 1, x: dcx + 65, y: dcy, pointerType: 'touch' },
        { kind: 'wait', ms: 40 },
        { kind: 'up', id: 1, x: dcx + 65, y: dcy, pointerType: 'touch' },
      ], { settleMs: 50 });
      res = await harness.call('collect', { waitQuiescentMs: 400 });
      expect(res.violations, `dom-${variant} invariant violations`).toEqual([]);
      expect(res.events.some((e) => e.kind === 'pan' && e.state === 'ended'), `dom-${variant} pan:ended`).toBe(true);
    }
  }, 180_000);

  it('preserves native UIScrollView vertical scroll and native 2-finger Safari pinch-zoom when opted in', async () => {
    const scrollSetup = await harness.call('setupStage', {
      label: 'scroll-y-handoff',
      stageKind: 'scroll-y',
      preset: 'pan',
      opts: { axis: 'x', slopPx: 8 },
    });
    expect(scrollSetup.touchAction).toContain('pan-y');
    await harness.call('resetScroll', { scrollTop: 300 });

    await dispatchTrace(scrollSetup.rect, [
      { kind: 'down', id: 1, x: 140, y: 210, pointerType: 'touch' },
      { kind: 'wait', ms: 24 },
      { kind: 'move', id: 1, x: 140, y: 70, pointerType: 'touch' },
      { kind: 'wait', ms: 240 },
      { kind: 'up', id: 1, x: 140, y: 70, pointerType: 'touch' },
    ]);
    const settled = await harness.call('waitScrollIdle', { timeoutMs: 3000 });
    expect(settled.scrollTop).toBeGreaterThan(315);

    const env = await harness.call('ping', {});
    const zoomSetup = await harness.call('setupStage', {
      label: 'native-pinch-zoom',
      stageKind: 'box',
      allowPinchZoom: true,
      preset: env.supportsPanYPinchZoom ? 'pan' : 'tap',
      opts: env.supportsPanYPinchZoom ? { axis: 'x', preservePinchZoom: true } : {},
    });
    try {
      expect(zoomSetup.touchAction).toContain(env.supportsPanYPinchZoom ? 'pinch-zoom' : 'manipulation');
      const cx = Math.round(zoomSetup.rect.width / 2);
      const cy = Math.round(zoomSetup.rect.height / 2);
      await dispatchTrace(zoomSetup.rect, [
        { kind: 'down', id: 1, x: cx - 30, y: cy, pointerType: 'touch' },
        { kind: 'down', id: 2, x: cx + 30, y: cy, pointerType: 'touch' },
        { kind: 'wait', ms: 30 },
        { kind: 'move', id: 1, x: cx - 55, y: cy, pointerType: 'touch' },
        { kind: 'move', id: 2, x: cx + 55, y: cy, pointerType: 'touch' },
        { kind: 'wait', ms: 35 },
        { kind: 'move', id: 1, x: cx - 80, y: cy, pointerType: 'touch' },
        { kind: 'move', id: 2, x: cx + 80, y: cy, pointerType: 'touch' },
        { kind: 'wait', ms: 35 },
        { kind: 'move', id: 1, x: cx - 105, y: cy, pointerType: 'touch' },
        { kind: 'move', id: 2, x: cx + 105, y: cy, pointerType: 'touch' },
        { kind: 'wait', ms: 35 },
        { kind: 'move', id: 1, x: cx - 125, y: cy, pointerType: 'touch' },
        { kind: 'move', id: 2, x: cx + 125, y: cy, pointerType: 'touch' },
        { kind: 'wait', ms: 50 },
        { kind: 'up', id: 1, pointerType: 'touch' },
        { kind: 'up', id: 2, pointerType: 'touch' },
      ], { settleMs: 300 });
      const res = await harness.call('collect', { waitQuiescentMs: 400 });
      expect(res.violations).toEqual([]);
      expect(res.viewportScale).toBeGreaterThan(1.05);
    } finally {
      // On iOS Mobile Safari, dynamically restoring `maximum-scale=1` via JS does not reset `UIScrollView.zoomScale`
      // once pinch-zoomed (`visualViewport.scale > 1`), leaving subsequent tests zoomed in (shifting stage coordinates
      // off-screen). Reloading in the same tab resets `UIScrollView.zoomScale` cleanly back to `1.0`.
      await harness.call('reloadPage', {});
      harness.prepareReconnect();
      await harness.waitForClient(30_000);
    }
  }, 180_000);

  it('fuzzes randomized real iOS Safari touch intents and chaotic multi-touch traces with sentinel recovery', async () => {
    const arbScenario = fc.oneof(
      arbTapIntent({ pointerTypes: ['touch'], maxPointers: 2, maxTaps: 2, maxDurationMs: 240, maxIntervalMs: IOS_INTER_SEGMENT_INTERVAL })
        .map((intent) => ({ kind: 'tap' as const, intent })),
      arbPanIntent({ pointerTypes: ['touch'], slopPx: 10, stepMsRange: [18, 24], pauseBeforeUpMs: 0 })
        .map((intent) => ({ kind: 'pan' as const, intent })),
      arbSwipeIntent({ pointerTypes: ['touch'], stepMsRange: [20, 26] })
        .map((intent) => ({ kind: 'swipe' as const, intent })),
      arbPinchIntent({ stepMs: 20 }).map((intent) => ({ kind: 'pinch' as const, intent })),
      arbRotateIntent({ stepMs: 20, maxSweep: 160 }).map((intent) => ({ kind: 'rotate' as const, intent })),
    );

    let positiveRuns = 0;
    let positiveRecognitions = 0;

    await fc.assert(
      fc.asyncProperty(arbScenario, async (scenario) => {
        const stage = await harness.call('setupStage', {
          label: `fuzz-${scenario.kind}`,
          stageKind: 'box',
          preset: scenario.kind,
          opts:
            scenario.kind === 'tap'
              ? { taps: scenario.intent.taps, pointers: scenario.intent.pointers, maxIntervalMs: IOS_INTER_SEGMENT_INTERVAL }
              : scenario.kind === 'pan'
                ? { axis: scenario.intent.axis, slopPx: 10 }
                : scenario.kind === 'swipe'
                  ? { directions: scenario.intent.allowedDirections }
                  : {},
        });
        await dispatchTrace(stage.rect, scenario.intent.actions, { minMoveDurationMs: 12, settleMs: 40 });
        const res = await harness.call('collect', { waitQuiescentMs: 450 });
        expect(res.violations).toEqual([]);
        if (scenario.intent.positive) {
          positiveRuns++;
          if (res.events.some((e) => e.kind === scenario.kind && e.state === 'ended')) {
            positiveRecognitions++;
          }
        }
      }),
      { numRuns: FUZZ_RUNS, endOnFailure: true },
    );
    // Non-vacuous guard: positive iOS Safari intents must actually recognize gestures
    expect(positiveRuns, 'Expected at least one positive iOS fuzz run').toBeGreaterThan(0);
    expect(positiveRecognitions, `Expected recognitions among ${positiveRuns} positive iOS runs`).toBeGreaterThan(0);

    const chaosStage = await harness.call('setupStage', {
      label: 'fuzz-chaos-ios',
      stageKind: 'box',
      preset: 'full',
    });

    await fc.assert(
      fc.asyncProperty(
        arbChaoticTrace({
          maxPointers: 3,
          minSteps: 5,
          maxSteps: 14,
          pointerTypes: ['touch'],
          allowMalformed: false,
          maxWaitMs: 25,
          width: Math.floor(chaosStage.rect.width - 20),
          height: Math.floor(chaosStage.rect.height - 20),
        }),
        async (actions) => {
          await harness.call('clearEvents', {});
          await dispatchTrace(chaosStage.rect, actions, { minMoveDurationMs: 12, settleMs: 30 });
          const res = await harness.call('collect', { waitQuiescentMs: 350 });
          expect(res.violations).toEqual([]);
        },
      ),
      { numRuns: CHAOTIC_RUNS, endOnFailure: true },
    );

    // Release any lingering XCUITest/WDA virtual pointer state and re-measure stage rect before Sentinel recovery probe
    await wd.releaseActions().catch(() => {
      // Best-effort release
    });
    const freshChaos = await harness.call('resetScroll', { scrollTop: 0, scrollLeft: 0 });
    await harness.call('clearEvents', {});
    await dispatchTrace(freshChaos.rect, [
      { kind: 'down', id: 1, x: 55, y: 140, pointerType: 'touch' },
      { kind: 'wait', ms: 20 },
      { kind: 'move', id: 1, x: 220, y: 140, pointerType: 'touch' },
      { kind: 'wait', ms: 40 },
      { kind: 'up', id: 1, x: 220, y: 140, pointerType: 'touch' },
    ], { settleMs: 60 });
    const sentinel = await harness.call('collect', { waitQuiescentMs: 350 });
    expect(sentinel.violations).toEqual([]);
    expect(sentinel.events.some((e) => e.kind === 'pan' && e.state === 'ended')).toBe(true);
    expect(harness.browserErrors).toEqual([]);
  }, 300_000);
});
