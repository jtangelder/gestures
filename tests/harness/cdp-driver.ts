import type { CDPSession, Page } from '@playwright/test';
import { build } from 'esbuild';
import { resolve } from 'node:path';
import { sleep } from './sleep.js';
import {
  compileToCdpSteps,
  type CdpBatchStep,
  type CompileCdpOptions,
  type ElementBox,
  type TraceAction,
} from './trace-ir.js';

let cachedBundle: string | null = null;

/** Builds an in-memory IIFE exposing `@gestures/{core,physics,recognizers,dom,devtools}` on `window.__G`. */
export async function getGesturesBrowserBundle(): Promise<string> {
  if (cachedBundle !== null) return cachedBundle;
  const root = process.cwd();
  const result = await build({
    stdin: {
      contents: `
        import * as core from '@gestures/core';
        import * as physics from '@gestures/physics';
        import * as physicsMotion from '@gestures/physics/motion';
        import * as recognizers from '@gestures/recognizers';
        import * as dom from '@gestures/dom';
        import * as domProjectors from '@gestures/dom/projectors';
        import * as devtools from '@gestures/devtools';
        window.__G = { core, physics, physicsMotion, recognizers, dom, domProjectors, devtools };
      `,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    format: 'iife',
    target: 'es2022',
    write: false,
    alias: {
      '@gestures/core/algebra': resolve(root, 'packages/core/src/algebra.ts'),
      '@gestures/core/testing': resolve(root, 'packages/core/src/testing.ts'),
      '@gestures/core/geometry': resolve(root, 'packages/core/src/geometry.ts'),
      '@gestures/core/velocity': resolve(root, 'packages/core/src/velocity.ts'),
      '@gestures/core': resolve(root, 'packages/core/src/index.ts'),
      '@gestures/physics/motion': resolve(root, 'packages/physics/src/motion.ts'),
      '@gestures/physics': resolve(root, 'packages/physics/src/index.ts'),
      '@gestures/recognizers': resolve(root, 'packages/recognizers/src/index.ts'),
      '@gestures/dom/projectors': resolve(root, 'packages/dom/src/projectors.ts'),
      '@gestures/dom/helpers': resolve(root, 'packages/dom/src/helpers.ts'),
      '@gestures/dom': resolve(root, 'packages/dom/src/index.ts'),
      '@gestures/devtools/trace': resolve(root, 'packages/devtools/src/trace.ts'),
      '@gestures/devtools': resolve(root, 'packages/devtools/src/index.ts'),
    },
  });
  cachedBundle = result.outputFiles[0]?.text ?? '';
  return cachedBundle;
}

/** Enables Chromium CDP multi-touch emulation with up to `maxTouchPoints` simultaneous touches. */
export async function enableCdpTouch(cdp: CDPSession, maxTouchPoints = 5): Promise<void> {
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints });
}

export interface ExecuteCdpOptions {
  /** Pass deterministic Unix-second virtual timestamps to CDP Input calls instead of wall-clock jitter. */
  readonly useVirtualTimestamps?: boolean;
  /** Starting Unix-second virtual timestamp (defaults to `Date.now() / 1000`). */
  readonly initialTimestampSec?: number;
  /** Dispatch `touchCancel` in `finally` if an error occurs while touch points are active (default true). */
  readonly releaseOnError?: boolean;
}

const LAST_VIRTUAL_TS = new WeakMap<CDPSession, number>();

/** Executes compiled `CdpBatchStep[]` on a reused Chromium `CDPSession`. */
export async function executeCdpSteps(
  cdp: CDPSession,
  steps: readonly CdpBatchStep[],
  opts?: ExecuteCdpOptions,
): Promise<void> {
  const useVTime = Boolean(opts?.useVirtualTimestamps);
  const prevVTime = LAST_VIRTUAL_TS.get(cdp) ?? 0;
  let vTimeSec = opts?.initialTimestampSec ?? Math.max(Date.now() / 1000, useVTime ? prevVTime + 0.001 : 0);
  const releaseOnError = opts?.releaseOnError ?? true;
  let touchActive = false;
  let activeMouse: { x: number; y: number; button: 'none' | 'left' | 'right' | 'middle' } | null = null;
  let activePen: { x: number; y: number; button: 'none' | 'left' | 'right' | 'middle' } | null = null;
  let failed = false;

  try {
    for (const step of steps) {
      const tsField = useVTime ? { timestamp: vTimeSec } : {};
      switch (step.type) {
        case 'wait':
          if (step.ms > 0) {
            vTimeSec += step.ms / 1000;
            if (!useVTime) await sleep(step.ms);
          }
          break;
        case 'touchStart':
        case 'touchMove':
        case 'touchEnd': {
          const nextTouchActive = step.type !== 'touchEnd' || step.points.length > 0;
          if (nextTouchActive) touchActive = true;
          await cdp.send('Input.dispatchTouchEvent', {
            type: step.type,
            ...tsField,
            touchPoints: step.points.map((p) => ({
              id: p.id,
              x: p.x,
              y: p.y,
              radiusX: 8,
              radiusY: 8,
              force: p.force ?? 0.5,
            })),
          });
          if (!nextTouchActive) touchActive = false;
          break;
        }
        case 'touchCancel':
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', ...tsField, touchPoints: [] });
          touchActive = false;
          break;
        case 'mouseMove':
        case 'mouseDown':
        case 'mouseUp': {
          const type =
            step.type === 'mouseMove'
              ? 'mouseMoved'
              : step.type === 'mouseDown'
                ? 'mousePressed'
                : 'mouseReleased';
          const button =
            step.type === 'mouseMove' && step.button === 'none'
              ? step.buttons & 1
                ? 'left'
                : step.buttons & 2
                  ? 'right'
                  : step.buttons & 4
                    ? 'middle'
                    : 'none'
              : step.button;
          if (step.type === 'mouseDown') activeMouse = { x: step.x, y: step.y, button };
          else if (activeMouse) {
            activeMouse.x = step.x;
            activeMouse.y = step.y;
          }
          await cdp.send('Input.dispatchMouseEvent', {
            type,
            ...tsField,
            x: step.x,
            y: step.y,
            button,
            buttons: step.buttons,
            clickCount: step.type === 'mouseMove' ? 0 : 1,
            pointerType: 'mouse',
          });
          if (step.type === 'mouseUp') activeMouse = null;
          break;
        }
        case 'penMove':
        case 'penDown':
        case 'penUp': {
          const type =
            step.type === 'penMove'
              ? 'mouseMoved'
              : step.type === 'penDown'
                ? 'mousePressed'
                : 'mouseReleased';
          const button =
            step.type === 'penMove' && step.button === 'none'
              ? step.buttons & 1
                ? 'left'
                : step.buttons & 2
                  ? 'right'
                  : step.buttons & 4
                    ? 'middle'
                    : 'none'
              : step.button;
          if (step.type === 'penDown') activePen = { x: step.x, y: step.y, button };
          else if (activePen) {
            activePen.x = step.x;
            activePen.y = step.y;
          }
          await cdp.send('Input.dispatchMouseEvent', {
            type,
            ...tsField,
            x: step.x,
            y: step.y,
            button,
            buttons: step.buttons,
            clickCount: step.type === 'penMove' ? 0 : 1,
            pointerType: 'pen',
            force: step.force ?? 0.5,
            tiltX: 12,
            tiltY: -8,
          });
          if (step.type === 'penUp') activePen = null;
          break;
        }
        case 'mouseWheel':
          await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            ...tsField,
            x: step.x,
            y: step.y,
            deltaX: step.deltaX,
            deltaY: step.deltaY,
            modifiers: step.modifiers,
          });
          break;
      }
    }
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    const cleanupTs = useVTime ? vTimeSec + 0.001 : undefined;
    const cleanupTsOpt = cleanupTs !== undefined ? { timestamp: cleanupTs } : {};
    if (failed && releaseOnError) {
      if (touchActive) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [], ...cleanupTsOpt }).catch(() => {
          // Best-effort CDP touch cleanup when session is already closing
        });
      }
      if (activeMouse) {
        await cdp
          .send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: activeMouse.x,
            y: activeMouse.y,
            button: activeMouse.button,
            buttons: 0,
            clickCount: 1,
            pointerType: 'mouse',
            ...cleanupTsOpt,
          })
          .catch(() => {});
      }
      if (activePen) {
        await cdp
          .send('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: activePen.x,
            y: activePen.y,
            button: activePen.button,
            buttons: 0,
            clickCount: 1,
            pointerType: 'pen',
            ...cleanupTsOpt,
          })
          .catch(() => {});
      }
    }
    if (useVTime) {
      const finalTs = failed && releaseOnError && (touchActive || activeMouse || activePen) ? vTimeSec + 0.001 : vTimeSec;
      LAST_VIRTUAL_TS.set(cdp, Math.max(LAST_VIRTUAL_TS.get(cdp) ?? 0, finalTs));
    }
  }
}

/** Measures an element's interior box and replays `TraceAction[]` through real Chromium CDP. */
export async function runCdpTrace(
  cdp: CDPSession,
  page: Page,
  selector: string,
  actions: readonly TraceAction[],
  opts?: CompileCdpOptions & ExecuteCdpOptions,
): Promise<void> {
  const box = await page.locator(selector).evaluate((el): ElementBox => {
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      top: r.top,
      width: el.clientWidth > 8 ? el.clientWidth : r.width,
      height: el.clientHeight > 8 ? el.clientHeight : r.height,
    };
  });
  const steps = compileToCdpSteps(box, actions, opts);
  if (steps.length > 0) await executeCdpSteps(cdp, steps, opts);
}

/** Waits until scroll position stays identical across 6 consecutive rAF frames (~100ms). */
export async function waitScrollSettled(page: Page, selector?: string): Promise<{ scrollTop: number; scrollLeft: number }> {
  return page.evaluate(async (sel) => {
    const read = () => {
      if (!sel) return { scrollTop: window.scrollY, scrollLeft: window.scrollX };
      const el = document.querySelector(sel);
      return { scrollTop: el?.scrollTop ?? 0, scrollLeft: el?.scrollLeft ?? 0 };
    };
    let stable = 0;
    let last = read();
    for (let i = 0; i < 90 && stable < 6; i++) {
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
      const cur = read();
      if (cur.scrollTop === last.scrollTop && cur.scrollLeft === last.scrollLeft) stable++;
      else {
        stable = 0;
        last = cur;
      }
    }
    return read();
  }, selector ?? null);
}
