import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import { describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');
const tscBin = path.join(rootDir, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');

interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly pureZeroDom: boolean;
}

const WORKSPACE_PACKAGES: readonly WorkspacePackage[] = [
  { name: '@gestures/core', dir: 'packages/core', pureZeroDom: true },
  { name: '@gestures/physics', dir: 'packages/physics', pureZeroDom: true },
  { name: '@gestures/recognizers', dir: 'packages/recognizers', pureZeroDom: true },
  { name: '@gestures/dom', dir: 'packages/dom', pureZeroDom: false },
  { name: '@gestures/devtools', dir: 'packages/devtools', pureZeroDom: false },
  { name: '@gestures/react', dir: 'packages/adapters/react', pureZeroDom: false },
  { name: '@gestures/vue', dir: 'packages/adapters/vue', pureZeroDom: false },
  { name: '@gestures/svelte', dir: 'packages/adapters/svelte', pureZeroDom: false },
  { name: '@gestures/solid', dir: 'packages/adapters/solid', pureZeroDom: false },
  { name: '@gestures/angular', dir: 'packages/adapters/angular', pureZeroDom: false },
  { name: '@gestures/lit', dir: 'packages/adapters/lit', pureZeroDom: false },
];

function newestMtimeMs(dir: string): number {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestMtimeMs(full));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      newest = Math.max(newest, statSync(full).mtimeMs);
    }
  }
  return newest;
}

/** Creates an isolated external-consumer directory with node_modules/@gestures/* symlinked to workspace packages. */
function withExternalConsumer<T>(fn: (consumerDir: string) => T | Promise<T>): Promise<T> {
  const consumerDir = mkdtempSync(path.join(os.tmpdir(), 'gestures-pkg-consumer-'));
  const scopeDir = path.join(consumerDir, 'node_modules', '@gestures');
  mkdirSync(scopeDir, { recursive: true });
  writeFileSync(path.join(consumerDir, 'package.json'), JSON.stringify({ name: 'consumer-app', private: true, type: 'module' }));

  for (const pkg of WORKSPACE_PACKAGES) {
    const shortName = pkg.name.replace('@gestures/', '');
    symlinkSync(path.join(rootDir, pkg.dir), path.join(scopeDir, shortName), 'dir');
  }
  // Link peer framework types so external consumer tsc checks cover all 6 framework adapters too
  for (const peer of ['react', 'vue', 'svelte', 'solid-js', 'lit']) {
    const src = path.join(rootDir, 'node_modules', peer);
    if (existsSync(src)) symlinkSync(src, path.join(consumerDir, 'node_modules', peer), 'dir');
  }
  const typesScope = path.join(consumerDir, 'node_modules', '@types');
  mkdirSync(typesScope, { recursive: true });
  const reactTypes = path.join(rootDir, 'node_modules', '@types', 'react');
  if (existsSync(reactTypes)) symlinkSync(reactTypes, path.join(typesScope, 'react'), 'dir');
  const angularScope = path.join(consumerDir, 'node_modules', '@angular');
  mkdirSync(angularScope, { recursive: true });
  const angularCore = path.join(rootDir, 'node_modules', '@angular', 'core');
  if (existsSync(angularCore)) symlinkSync(angularCore, path.join(angularScope, 'core'), 'dir');

  return Promise.resolve()
    .then(() => fn(consumerDir))
    .finally(() => {
      rmSync(consumerDir, { recursive: true, force: true });
    });
}

describe('Published Package Contract, SSR Safety, Tree-Shaking & External .d.ts', () => {
  it('verifies manifest contract, ESM dist artifacts, source maps, and .d.ts freshness for all 11 packages', () => {
    for (const pkg of WORKSPACE_PACKAGES) {
      const pkgDir = path.join(rootDir, pkg.dir);
      const manifest = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as {
        name: string;
        type: string;
        sideEffects: boolean;
        exports: Record<string, { types: string; import: string }>;
        files: string[];
      };

      expect(manifest.name, `${pkg.dir} name`).toBe(pkg.name);
      expect(manifest.type, `${pkg.name} ESM type`).toBe('module');
      expect(manifest.sideEffects, `${pkg.name} sideEffects`).toBe(false);
      expect(manifest.exports['.']?.import, `${pkg.name} import export`).toBe('./dist/index.mjs');
      expect(manifest.exports['.']?.types, `${pkg.name} types export`).toBe('./dist/index.d.ts');
      expect(manifest.files, `${pkg.name} published files`).toContain('dist');

      // Validate every declared export subpath (including @gestures/core/{testing,geometry,velocity})
      for (const [subpath, target] of Object.entries(manifest.exports)) {
        const mjsPath = path.join(pkgDir, target.import);
        const mapPath = `${mjsPath}.map`;
        const dtsPath = path.join(pkgDir, target.types);

        expect(existsSync(mjsPath), `${pkg.name} (${subpath}) missing ${target.import} (run pnpm run build)`).toBe(true);
        expect(existsSync(mapPath), `${pkg.name} (${subpath}) missing ${target.import}.map`).toBe(true);
        expect(existsSync(dtsPath), `${pkg.name} (${subpath}) missing ${target.types}`).toBe(true);

        expect(statSync(mjsPath).size, `${pkg.name} (${subpath}) non-empty bundle`).toBeGreaterThan(20);
        expect(statSync(dtsPath).size, `${pkg.name} (${subpath}) non-empty types`).toBeGreaterThan(20);

        const map = JSON.parse(readFileSync(mapPath, 'utf8')) as {
          version: number;
          sources: string[];
          sourcesContent?: string[];
        };
        expect(map.version, `${pkg.name} (${subpath}) source map v3`).toBe(3);
        expect(map.sources.length, `${pkg.name} (${subpath}) source map sources`).toBeGreaterThan(0);
        expect(map.sourcesContent?.length ?? 0, `${pkg.name} (${subpath}) source map sourcesContent`).toBeGreaterThan(0);

        // Freshness guard: dist artifact should not lag source edits by > 5s
        const srcNewest = newestMtimeMs(path.join(pkgDir, 'src'));
        const distMtime = statSync(mjsPath).mtimeMs;
        expect(
          distMtime + 5000,
          `${pkg.name} (${subpath}) ${target.import} appears stale relative to src/ — run pnpm run build`,
        ).toBeGreaterThanOrEqual(srcNewest);
      }
    }
  });

  it('imports all 11 built ESM packages (incl. all 6 adapters) cleanly in plain Node 22+ SSR without DOM globals or global pollution (T79 / W120)', async () => {
    await withExternalConsumer((consumerDir) => {
      const probeScript = path.join(consumerDir, 'ssr-probe.mjs');
      writeFileSync(
        probeScript,
        `
const globalsBefore = new Set(Object.keys(globalThis));
if (typeof window !== 'undefined' || typeof document !== 'undefined') {
  throw new Error('Expected pure Node SSR environment without window/document');
}
if (typeof navigator !== 'object') {
  throw new Error('Expected Node 22+ global navigator object in SSR probe');
}

const core = await import('@gestures/core');
const coreTesting = await import('@gestures/core/testing');
const coreGeometry = await import('@gestures/core/geometry');
const coreVelocity = await import('@gestures/core/velocity');
const physics = await import('@gestures/physics');
const recognizers = await import('@gestures/recognizers');
const dom = await import('@gestures/dom');
const devtools = await import('@gestures/devtools');
const reactAdapter = await import('@gestures/react');
const svelteAdapter = await import('@gestures/svelte');
const solidAdapter = await import('@gestures/solid');
const litAdapter = await import('@gestures/lit');

const globalsAfter = Object.keys(globalThis).filter((k) => !globalsBefore.has(k));
if (globalsAfter.length > 0) {
  throw new Error('Unexpected global pollution on import: ' + globalsAfter.join(', '));
}

// Vue and Angular peer frameworks intentionally define their own dev-mode globals (__VUE_*, ngDevMode)
const vueAdapter = await import('@gestures/vue');
const angularAdapter = await import('@gestures/angular');

// Verify key exports exist across all 11 packages and core subpaths (incl. Round 2 opt-in modules)
const checks = [
  ['core.GestureSession', typeof core.GestureSession === 'function'],
  ['core.simultaneous', typeof core.simultaneous === 'function'],
  ['core.exclusive', typeof core.exclusive === 'function'],
  ['core.sequence', typeof core.sequence === 'function'],
  ['core.race', typeof core.race === 'function'],
  ['core/testing.createManualClock', typeof coreTesting.createManualClock === 'function'],
  ['core/geometry.MultiTouchGeometry', typeof coreGeometry.MultiTouchGeometry === 'function'],
  ['core/geometry.projectLogicalAxes', typeof coreGeometry.projectLogicalAxes === 'function'],
  ['core/geometry.tiltToSpherical', typeof coreGeometry.tiltToSpherical === 'function'],
  ['core/geometry.sphericalToTilt', typeof coreGeometry.sphericalToTilt === 'function'],
  ['core/velocity.VelocityEngine', typeof coreVelocity.VelocityEngine === 'function'],
  ['physics.projectDecay', typeof physics.projectDecay === 'function'],
  ['physics.rubberBand', typeof physics.rubberBand === 'function'],
  ['physics.Spring', typeof physics.Spring === 'function'],
  ['physics.OneEuroFilter2D', typeof physics.OneEuroFilter2D === 'function'],
  ['recognizers.pan', typeof recognizers.pan === 'function'],
  ['recognizers.hold', typeof recognizers.hold === 'function'],
  ['recognizers.tap', typeof recognizers.tap === 'function'],
  ['recognizers.pinch', typeof recognizers.pinch === 'function'],
  ['recognizers.rotate', typeof recognizers.rotate === 'function'],
  ['recognizers.swipe', typeof recognizers.swipe === 'function'],
  ['recognizers.transform', typeof recognizers.transform === 'function'],
  ['recognizers.quickScale', typeof recognizers.quickScale === 'function'],
  ['recognizers.edge', typeof recognizers.edge === 'function'],
  ['recognizers.PalmGuard', typeof recognizers.PalmGuard === 'function'],
  ['recognizers.asyncRecognizer', typeof recognizers.asyncRecognizer === 'function'],
  ['dom.attach', typeof dom.attach === 'function'],
  ['dom.standardSensors', typeof dom.standardSensors === 'function'],
  ['dom.standardPlugins', typeof dom.standardPlugins === 'function'],
  ['dom.rafSchedulePlugin', typeof dom.rafSchedulePlugin === 'function'],
  ['dom.hoverSensor', typeof dom.hoverSensor === 'function'],
  ['dom.pointerSensor', typeof dom.pointerSensor === 'function'],
  ['dom.selectionArbiterPlugin', typeof dom.selectionArbiterPlugin === 'function'],
  ['dom.viewportStabilizerPlugin', typeof dom.viewportStabilizerPlugin === 'function'],
  ['dom.contentRectProjector', typeof dom.contentRectProjector === 'function'],
  ['dom.createDelegatedInkBridge', typeof dom.createDelegatedInkBridge === 'function'],
  ['dom.normalizeStylusTelemetry', typeof dom.normalizeStylusTelemetry === 'function'],
  ['dom.bindDismiss', typeof dom.bindDismiss === 'function'],
  ['dom.observeDevicePixelRatio', typeof dom.observeDevicePixelRatio === 'function'],
  ['dom.DocumentCoordinator', typeof dom.DocumentCoordinator === 'function'],
  ['devtools.serializeTrace', typeof devtools.serializeTrace === 'function'],
  ['devtools.DomTraceRecorder', typeof devtools.DomTraceRecorder === 'function'],
  ['devtools.auditSurface', typeof devtools.auditSurface === 'function'],
  ['react.useGestures', typeof reactAdapter.useGestures === 'function'],
  ['react.useGestureRef', typeof reactAdapter.useGestureRef === 'function'],
  ['vue.useGestures', typeof vueAdapter.useGestures === 'function'],
  ['vue.vGesture', typeof vueAdapter.vGesture === 'object'],
  ['svelte.gestures', typeof svelteAdapter.gestures === 'function'],
  ['svelte.createGestureAttachment', typeof svelteAdapter.createGestureAttachment === 'function'],
  ['solid.createGestures', typeof solidAdapter.createGestures === 'function'],
  ['solid.gestureDirective', typeof solidAdapter.gestureDirective === 'function'],
  ['angular.injectGestures', typeof angularAdapter.injectGestures === 'function'],
  ['lit.GestureController', typeof litAdapter.GestureController === 'function'],
];
const missing = checks.filter(([, ok]) => !ok).map(([name]) => name);
if (missing.length > 0) {
  throw new Error('Missing expected exports: ' + missing.join(', '));
}

// Lit SSR guard: constructing & calling hostConnected/hostMoved/hostAdopted without window/document is a safe no-op (W120)
const litCtrl = new litAdapter.GestureController({ addController() {}, removeController() {} }, { gestures: [recognizers.tap()] });
litCtrl.hostConnected();
litCtrl.hostMoved();
litCtrl.hostAdopted();
litCtrl.hostDisconnected();

// Execute a live headless sequence(hold -> pan) inside plain Node SSR
const clock = coreTesting.createManualClock(0);
const events = [];
const session = new core.GestureSession({
  clock,
  gestures: core.sequence(
    recognizers.hold({ delayMs: 250, onStart: () => events.push('hold:start') }),
    recognizers.pan({ axis: 'both', onStart: () => events.push('pan:start'), onEnd: () => events.push('pan:end') }),
  ),
});
const contact = (x, y, t) => ({
  epoch: core.asContactEpoch(1),
  pointerId: 1,
  deviceKind: 'touch',
  isPrimary: true,
  x, y,
  width: 10, height: 10,
  pressure: 0.5,
  hasPressure: true,
  altitudeAngle: Math.PI / 2,
  azimuthAngle: 0,
  tiltX: 0, tiltY: 0, twist: 0,
  tangentialPressure: 0,
  button: 0, buttons: 1,
  isEraser: false,
  timeStamp: t,
  isTrusted: true,
});
const frame = (phase, active, changed, timeStamp) => ({
  kind: 'direct',
  phase,
  active,
  changed,
  coalesced: [],
  predicted: [],
  modifiers: 0,
  timeStamp,
  isTrusted: true,
});
const c0 = contact(100, 100, 0);
const c1 = contact(140, 100, 280);
const c2 = contact(140, 100, 300);
session.dispatch(frame('down', [c0], [c0], 0));
clock.advance(260);
session.dispatch(frame('move', [c1], [c1], 280));
session.dispatch(frame('up', [], [c2], 300));
session.dispose();
process.stdout.write(JSON.stringify({ events }));
`,
      );

      const out = execFileSync(process.execPath, [probeScript], {
        cwd: consumerDir,
        encoding: 'utf8',
      });
      const parsed = JSON.parse(out) as { events: string[] };
      expect(parsed.events).toEqual(['hold:start', 'pan:start', 'pan:end']);
    });
  });

  it('tree-shakes unused recognizers, sensors, and physics primitives cleanly via esbuild', async () => {
    await withExternalConsumer(async (consumerDir) => {
      // Baseline: full @gestures/dom + @gestures/recognizers export surface
      const fullEntry = path.join(consumerDir, 'entry-full.mjs');
      writeFileSync(
        fullEntry,
        `
export * from '@gestures/dom';
export * from '@gestures/recognizers';
`,
      );
      const fullBuild = await esbuild({
        entryPoints: [fullEntry],
        bundle: true,
        write: false,
        format: 'esm',
        target: 'es2022',
        minify: true,
        treeShaking: true,
        absWorkingDir: consumerDir,
      });
      const fullCode = fullBuild.outputFiles[0]?.text ?? '';

      // Case 1: Consumer imports ONLY attach + pointerSensor + pan
      const panEntry = path.join(consumerDir, 'entry-pan.mjs');
      writeFileSync(
        panEntry,
        `
import { attach, pointerSensor } from '@gestures/dom';
import { pan } from '@gestures/recognizers';
export function mount(el) {
  return attach(el, {
    sensors: [pointerSensor()],
    gestures: [pan({ axis: 'x', onMove: (e) => { el.dataset.x = String(e.totalX); } })],
  });
}
`,
      );

      const panBuild = await esbuild({
        entryPoints: [panEntry],
        bundle: true,
        write: false,
        format: 'esm',
        target: 'es2022',
        minify: true,
        treeShaking: true,
        absWorkingDir: consumerDir,
      });

      const panCode = panBuild.outputFiles[0]?.text ?? '';
      expect(panCode.length).toBeGreaterThan(200);
      // Tree-shaking eliminates >45% of combined dom + recognizers code
      expect(panCode.length).toBeLessThan(fullCode.length * 0.55);
      // Unused recognizers & sensors must be dead-code eliminated
      for (const excludedMarker of [
        'quick-scale',
        'webkit-gesture',
        'force-touch',
        'pointer-lock',
        'planar-homography',
        'PalmGuard',
        'OneEuroFilter2D',
        'delegatedInk',
        'selectionchange',
        'visualViewport',
        'contentRect',
      ]) {
        expect(panCode, `unused symbol "${excludedMarker}" leaked into pan-only bundle`).not.toContain(excludedMarker);
      }

      // Case 2: Pure headless consumer importing ONLY GestureSession + tap
      const tapEntry = path.join(consumerDir, 'entry-tap.mjs');
      writeFileSync(
        tapEntry,
        `
import { GestureSession } from '@gestures/core';
import { tap } from '@gestures/recognizers';
export function makeTapSession(cb) {
  return new GestureSession({ gestures: [tap({ onRecognize: cb })] });
}
`,
      );

      const tapBuild = await esbuild({
        entryPoints: [tapEntry],
        bundle: true,
        write: false,
        format: 'esm',
        target: 'es2022',
        minify: true,
        treeShaking: true,
        absWorkingDir: consumerDir,
      });

      const tapCode = tapBuild.outputFiles[0]?.text ?? '';
      expect(tapCode.length).toBeGreaterThan(200);
      expect(tapCode.length).toBeLessThan(panCode.length * 0.5);
      for (const excludedMarker of ['quick-scale', 'MultiTouchGeometry', 'VelocityEngine', 'PalmGuard']) {
        expect(tapCode, `unused symbol "${excludedMarker}" leaked into tap-only bundle`).not.toContain(excludedMarker);
      }
    });
  });

  it('compiles external TypeScript consumers under NodeNext, Bundler, and pure ES2022 zero-DOM modes, and rejects invalid types', async () => {
    await withExternalConsumer((consumerDir) => {
      // 1. Valid full-stack consumer exercising all 5 core/browser packages + combinators + Round 2 modules
      writeFileSync(
        path.join(consumerDir, 'valid-full.ts'),
        `
import {
  GestureSession,
  exclusive,
  race,
  sequence,
  simultaneous,
  type DirectContact,
  type InputFrame,
} from '@gestures/core';
import {
  MultiTouchGeometry,
  projectLogicalAxes,
  sphericalToTilt,
  tiltToSpherical,
} from '@gestures/core/geometry';
import { createManualClock } from '@gestures/core/testing';
import { VelocityEngine } from '@gestures/core/velocity';
import {
  OneEuroFilter2D,
  Spring,
  applyFocalTransform,
  projectDecay,
  rubberBand,
} from '@gestures/physics';
import {
  PalmGuard,
  asyncRecognizer,
  edge,
  hold,
  pan,
  pinch,
  quickScale,
  rotate,
  swipe,
  tap,
  transform,
  type HoldPayload,
  type PanPayload,
} from '@gestures/recognizers';
import {
  attach,
  bindDismiss,
  contentRectProjector,
  createDelegatedInkBridge,
  getDocumentCoordinator,
  hoverSensor,
  normalizeStylusTelemetry,
  observeDevicePixelRatio,
  pointerSensor,
  rafSchedulePlugin,
  selectionArbiterPlugin,
  standardPlugins,
  standardSensors,
  viewportStabilizerPlugin,
} from '@gestures/dom';
import {
  DomTraceRecorder,
  auditSurface,
  parseTrace,
  replayTrace,
  serializeTrace,
} from '@gestures/devtools';

export function wireConsumer(el: HTMLElement): () => void {
  const coordinator = getDocumentCoordinator(el.ownerDocument);
  const filter = new OneEuroFilter2D({ minCutoff: 1.0, beta: 0.05 });
  const spring = new Spring({ from: 0, to: 100, duration: 0.4, bounce: 0.1 });
  const guard = new PalmGuard();
  const geometry = new MultiTouchGeometry();
  const velocity = new VelocityEngine();
  const sph = tiltToSpherical(15, -10);
  void sphericalToTilt(sph.altitudeAngle, sph.azimuthAngle);
  void projectLogicalAxes(10, 5, 'vertical-rl', 'ltr');
  const ac = new AbortController();
  const projector = contentRectProjector(el);
  const ink = createDelegatedInkBridge(el);
  const stopDpr = observeDevicePixelRatio(el.ownerDocument.defaultView, () => {});
  const stopDismiss = bindDismiss(el.ownerDocument.defaultView, () => {}, ac.signal);
  const normStylus: (c: DirectContact) => DirectContact = normalizeStylusTelemetry;
  void normStylus;
  const handle = attach(el, {
    signal: ac.signal,
    projector,
    sensors: [...standardSensors(), pointerSensor(), hoverSensor()],
    plugins: [
      ...standardPlugins(),
      rafSchedulePlugin(),
      selectionArbiterPlugin({ allowTouchSwipeOnText: true }),
      viewportStabilizerPlugin(),
    ],
    gestures: [
      simultaneous(
        pan({
          axis: 'both',
          onMove: (p: PanPayload) => {
            const pt = filter.filter(p.x, p.y, p.timeStamp);
            void rubberBand(pt.x, 200);
            void projectDecay(pt.x, p.vx);
            void spring.evaluate(0.1);
          },
        }),
        pinch({
          onMove: (p) => {
            void applyFocalTransform(
              { x: 0, y: 0, scale: 1, rotationRad: 0 },
              {
                prevFocalX: p.focalX,
                prevFocalY: p.focalY,
                focalX: p.focalX,
                focalY: p.focalY,
                deltaScale: p.deltaScale,
                deltaRotationRad: 0,
              },
              { minScale: 0.5, maxScale: 4 },
            );
          },
        }),
        rotate(),
      ),
      exclusive(tap({ taps: 2 }), tap({ taps: 1 })),
      sequence(
        hold({ delayMs: 300, onStart: (h: HoldPayload) => void h.durationMs }),
        pan({ axis: 'y' }),
      ),
      race(swipe(), transform(), quickScale(), edge({ edge: 'left' })),
      asyncRecognizer({
        id: 'custom-async',
        classify: async (pts) => (pts.length > 0 ? 'stroke' : null),
        onResult: (result) => void result.length,
      }),
    ],
  });

  const clock = createManualClock(0);
  const session = new GestureSession({ clock, gestures: [tap()] });
  const frames: readonly InputFrame[] = parseTrace(serializeTrace([]));
  replayTrace(frames, session, clock);
  void coordinator;
  void guard;
  void geometry;
  void velocity;
  const recorder = new DomTraceRecorder();
  recorder.start(el);
  void auditSurface(el);
  handle.adopt();
  return () => {
    recorder.stop();
    ink.dispose();
    stopDpr();
    stopDismiss();
    session.dispose();
    ac.abort();
    handle.dispose();
  };
}
`,
      );

      // 2. Valid pure zero-DOM consumer (no DOM lib, no @types/node!)
      writeFileSync(
        path.join(consumerDir, 'valid-pure.ts'),
        `
import { GestureSession, sequence } from '@gestures/core';
import { MultiTouchGeometry, projectLogicalAxes } from '@gestures/core/geometry';
import { createManualClock } from '@gestures/core/testing';
import { VelocityEngine } from '@gestures/core/velocity';
import { OneEuroFilter2D, projectDecay } from '@gestures/physics';
import { hold, pan, pinch, tap } from '@gestures/recognizers';

export function runPure(): number {
  const clock = createManualClock(0);
  const s = new GestureSession({
    clock,
    gestures: [sequence(hold({ delayMs: 250 }), pan({ axis: 'both' })), pinch(), tap()],
  });
  const f = new OneEuroFilter2D();
  const pt = f.filter(10, 20, 16);
  void new MultiTouchGeometry();
  void new VelocityEngine();
  void projectLogicalAxes(pt.x, pt.y, 'horizontal-tb', 'ltr');
  s.dispose();
  return projectDecay(pt.x, 250);
}
`,
      );

      const runTsc = (tsconfigFile: string) =>
        spawnSync(tscBin, ['--project', tsconfigFile, '--noEmit'], {
          cwd: consumerDir,
          encoding: 'utf8',
        });

      // Mode A: NodeNext
      const nodeNextCfg = path.join(consumerDir, 'tsconfig.nodenext.json');
      writeFileSync(
        nodeNextCfg,
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            lib: ['ES2022', 'DOM'],
            strict: true,
            exactOptionalPropertyTypes: true,
            skipLibCheck: false,
          },
          files: ['valid-full.ts'],
        }),
      );
      const resNodeNext = runTsc(nodeNextCfg);
      expect(resNodeNext.status, `NodeNext tsc failed:\n${resNodeNext.stdout}\n${resNodeNext.stderr}`).toBe(0);

      // Mode B: Bundler
      const bundlerCfg = path.join(consumerDir, 'tsconfig.bundler.json');
      writeFileSync(
        bundlerCfg,
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            lib: ['ES2022', 'DOM'],
            strict: true,
            exactOptionalPropertyTypes: true,
            skipLibCheck: false,
          },
          files: ['valid-full.ts'],
        }),
      );
      const resBundler = runTsc(bundlerCfg);
      expect(resBundler.status, `Bundler tsc failed:\n${resBundler.stdout}\n${resBundler.stderr}`).toBe(0);

      // Mode C: Pure ES2022 zero-DOM consumer for @gestures/{core,physics,recognizers}
      const pureCfg = path.join(consumerDir, 'tsconfig.pure.json');
      writeFileSync(
        pureCfg,
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            lib: ['ES2022'],
            types: [],
            strict: true,
            exactOptionalPropertyTypes: true,
            skipLibCheck: false,
          },
          files: ['valid-pure.ts'],
        }),
      );
      const resPure = runTsc(pureCfg);
      expect(resPure.status, `Pure ES2022 zero-DOM consumer tsc failed:\n${resPure.stdout}\n${resPure.stderr}`).toBe(0);

      // 3. Valid external consumer exercising published .d.ts of ALL 6 framework adapters
      writeFileSync(
        path.join(consumerDir, 'valid-adapters.ts'),
        `
import type { RefObject } from 'react';
import type { Ref as VueRef } from 'vue';
import type { ElementRef } from '@angular/core';
import { useGestures as useReactGestures, useGestureRef, type AttachOptions } from '@gestures/react';
import { useGestures as useVueGestures, vGesture, type VueGestureReturn } from '@gestures/vue';
import { gestures as svelteGestures, createGestureAttachment } from '@gestures/svelte';
import { createGestures, gestureDirective } from '@gestures/solid';
import { injectGestures, type AngularGestureRef } from '@gestures/angular';
import { GestureController, type GestureLitHost, type LitSemanticAction } from '@gestures/lit';
import { tap } from '@gestures/recognizers';

export function checkAdapters(
  reactRef: RefObject<HTMLDivElement | null>,
  vueRef: VueRef<Element | null>,
  el: HTMLElement,
  ngRef: ElementRef<Element>,
  litHost: GestureLitHost,
): void {
  const opts: AttachOptions = { gestures: [tap()] };
  void useReactGestures(reactRef, opts);
  void useGestureRef(opts);
  const v: VueGestureReturn = useVueGestures(vueRef, () => opts);
  void v;
  void vGesture;
  void svelteGestures(el, opts);
  void createGestureAttachment(() => opts);
  void createGestures(() => el, () => opts);
  gestureDirective(el, () => opts);
  const ng: AngularGestureRef = injectGestures(ngRef, opts);
  void ng;
  const ctrl = new GestureController(litHost, opts);
  const act: LitSemanticAction = { kind: 'semantic', action: 'tap', timeStamp: 0, isTrusted: true };
  ctrl.trigger(act);
}
`,
      );
      const adaptersCfg = path.join(consumerDir, 'tsconfig.adapters.json');
      writeFileSync(
        adaptersCfg,
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            lib: ['ES2022', 'DOM'],
            strict: true,
            exactOptionalPropertyTypes: true,
            skipLibCheck: true,
          },
          files: ['valid-adapters.ts'],
        }),
      );
      const resAdapters = runTsc(adaptersCfg);
      expect(resAdapters.status, `Adapters .d.ts tsc failed:\n${resAdapters.stdout}\n${resAdapters.stderr}`).toBe(0);

      // Negative type checks (verify published .d.ts catches all 4 invalid consumer patterns in one tsc run)
      const negativeCases: ReadonlyArray<{ name: string; code: string; expectedCode: string }> = [
        {
          name: 'invalid-option.ts',
          code: `import { pan } from '@gestures/recognizers';\npan({ nonExistentOption: 42 });\n`,
          expectedCode: 'TS2353',
        },
        {
          name: 'invalid-payload.ts',
          code: `import { pan } from '@gestures/recognizers';\npan({ onMove: (e) => { const n: number = e.modality; void n; } });\n`,
          expectedCode: 'TS2322',
        },
        {
          name: 'invalid-readonly.ts',
          code: `import { pan } from '@gestures/recognizers';\npan({ onMove: (e) => { e.deltaX = 5; } });\n`,
          expectedCode: 'TS2540',
        },
        {
          name: 'invalid-combinator.ts',
          code: `import { sequence } from '@gestures/core';\nimport { hold } from '@gestures/recognizers';\nsequence(hold(), 'not-a-recognizer');\n`,
          expectedCode: 'TS2345',
        },
      ];

      for (const neg of negativeCases) {
        writeFileSync(path.join(consumerDir, neg.name), neg.code);
      }
      const negCfg = path.join(consumerDir, 'tsconfig.negative.json');
      writeFileSync(
        negCfg,
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            lib: ['ES2022', 'DOM'],
            strict: true,
            exactOptionalPropertyTypes: true,
          },
          files: negativeCases.map((n) => n.name),
        }),
      );
      const negRes = runTsc(negCfg);
      const negOutput = `${negRes.stdout}\n${negRes.stderr}`;
      expect(negRes.status, 'Expected negative type tests to fail tsc').not.toBe(0);
      for (const neg of negativeCases) {
        expect(negOutput, `Expected ${neg.name} to trigger ${neg.expectedCode}`).toMatch(
          new RegExp(`${neg.name.replace('.', '\\.')}.*${neg.expectedCode}`),
        );
      }
    });
  }, 60_000);

  it('packs clean npm tarballs for all 11 packages with LICENSE, README, provenance metadata, and resolved workspace deps', () => {
    const packDir = mkdtempSync(path.join(os.tmpdir(), 'gestures-pack-check-'));
    try {
      for (const pkg of WORKSPACE_PACKAGES) {
        const pkgDir = path.join(rootDir, pkg.dir);
        const manifest = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as {
          version: string;
          description?: string;
          license?: string;
          main?: string;
          types?: string;
          publishConfig?: { access?: string };
          repository?: { url?: string; directory?: string };
        };
        expect(manifest.publishConfig?.access, `${pkg.name} public access`).toBe('public');
        expect(manifest.license, `${pkg.name} license`).toBe('MIT');
        expect(manifest.description?.length ?? 0, `${pkg.name} description`).toBeGreaterThan(10);
        expect(manifest.main, `${pkg.name} main`).toBe('./dist/index.mjs');
        expect(manifest.types, `${pkg.name} types`).toBe('./dist/index.d.ts');
        expect(manifest.repository?.url, `${pkg.name} repository.url`).toBe('git+https://github.com/jtangelder/gestures.git');
        expect(manifest.repository?.directory, `${pkg.name} repository.directory`).toBe(pkg.dir);

        const out = execFileSync(
          'pnpm',
          ['pack', '--pack-destination', packDir, '--json'],
          { cwd: pkgDir, encoding: 'utf8' },
        );
        const packed = JSON.parse(out) as { filename: string; files: ReadonlyArray<{ path: string }> };
        const filePaths = packed.files.map((f) => f.path);
        expect(filePaths, `${pkg.name} tarball LICENSE`).toContain('LICENSE');
        expect(filePaths, `${pkg.name} tarball README.md`).toContain('README.md');
        expect(filePaths, `${pkg.name} tarball dist/index.mjs`).toContain('dist/index.mjs');
        expect(filePaths, `${pkg.name} tarball dist/index.d.ts`).toContain('dist/index.d.ts');
        expect(filePaths.some((p) => p.endsWith('.d.ts.map')), `${pkg.name} no dangling .d.ts.map`).toBe(false);
        expect(filePaths.some((p) => p.startsWith('src/') || p.startsWith('test/')), `${pkg.name} no src/test leaks`).toBe(false);

        const packedManifestRaw = execFileSync(
          'tar',
          ['-xOf', packed.filename, 'package/package.json'],
          { encoding: 'utf8' },
        );
        expect(packedManifestRaw, `${pkg.name} zero workspace:* leaks`).not.toContain('workspace:');
        const packedManifest = JSON.parse(packedManifestRaw) as {
          version: string;
          dependencies?: Record<string, string>;
        };
        for (const [dep, ver] of Object.entries(packedManifest.dependencies ?? {})) {
          expect(dep.startsWith('@gestures/'), `${pkg.name} internal dep ${dep}`).toBe(true);
          expect(ver, `${pkg.name} resolved dep version for ${dep}`).toBe(manifest.version);
        }
      }
    } finally {
      rmSync(packDir, { recursive: true, force: true });
    }
  }, 60_000);
});
