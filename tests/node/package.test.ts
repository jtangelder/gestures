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
import { checkCodeCompatibility, checkPackagesCompatibility } from '../../scripts/check-compat.mjs';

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
  { name: '@gestures/react', dir: 'packages/react', pureZeroDom: false },
  { name: '@gestures/devtools', dir: 'packages/devtools', pureZeroDom: false },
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
  const typesScopeDir = path.join(consumerDir, 'node_modules', '@types');
  mkdirSync(scopeDir, { recursive: true });
  mkdirSync(typesScopeDir, { recursive: true });
  writeFileSync(path.join(consumerDir, 'package.json'), JSON.stringify({ name: 'consumer-app', private: true, type: 'module' }));

  for (const pkg of WORKSPACE_PACKAGES) {
    const shortName = pkg.name.replace('@gestures/', '');
    symlinkSync(path.join(rootDir, pkg.dir), path.join(scopeDir, shortName), 'dir');
  }
  // Expose peer dependency `react` and `@types/react` for `@gestures/react` consumer verification
  symlinkSync(path.join(rootDir, 'node_modules', 'react'), path.join(consumerDir, 'node_modules', 'react'), 'dir');
  symlinkSync(path.join(rootDir, 'node_modules', '@types', 'react'), path.join(typesScopeDir, 'react'), 'dir');

  return Promise.resolve()
    .then(() => fn(consumerDir))
    .finally(() => {
      rmSync(consumerDir, { recursive: true, force: true });
    });
}

describe('Published Package Contract, SSR Safety, Tree-Shaking & External .d.ts', () => {
  it('verifies manifest contract, ESM dist artifacts, source maps, and .mjs freshness for all 6 packages', () => {
    for (const pkg of WORKSPACE_PACKAGES) {
      const pkgDir = path.join(rootDir, pkg.dir);
      const manifest = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as {
        name: string;
        type: string;
        sideEffects: boolean;
        exports: Record<string, { types: string; import: string; default: string }>;
        files: string[];
      };

      expect(manifest.name, `${pkg.dir} name`).toBe(pkg.name);
      expect(manifest.type, `${pkg.name} ESM type`).toBe('module');
      expect(manifest.sideEffects, `${pkg.name} sideEffects`).toBe(false);
      expect(manifest.exports['.']?.import, `${pkg.name} import export`).toBe('./dist/index.mjs');
      expect(manifest.exports['.']?.default, `${pkg.name} default export`).toBe('./dist/index.mjs');
      expect(manifest.exports['.']?.types, `${pkg.name} types export`).toBe('./dist/index.d.ts');
      expect(manifest.files, `${pkg.name} published files`).toContain('dist');

      // Validate every declared export subpath (including @gestures/core/{testing,geometry,velocity})
      for (const [subpath, target] of Object.entries(manifest.exports)) {
        const keys = Object.keys(target);
        expect(keys.indexOf('types'), `${pkg.name} (${subpath}) types before import`).toBeLessThan(keys.indexOf('import'));
        expect(keys.indexOf('default'), `${pkg.name} (${subpath}) default last`).toBe(keys.length - 1);
        expect(target.default, `${pkg.name} (${subpath}) default export`).toBe(target.import);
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

  it('keeps all published dist bundles within the Chrome 90 / Firefox 90 / Safari 15.0 runtime and syntax floor', async () => {
    // End-to-end CLI check on built dist/ bundles (mirrors CONSTRAINTS.md Browser Support gate)
    const cli = spawnSync(process.execPath, [path.join(rootDir, 'scripts', 'check-compat.mjs'), '--dist'], {
      cwd: rootDir,
      encoding: 'utf8',
    });
    expect(cli.status, `check-compat --dist failed:\n${cli.stdout}\n${cli.stderr}`).toBe(0);

    const distResult = await checkPackagesCompatibility({ rootDir, mode: 'dist' });
    expect(distResult.fileCount).toBeGreaterThan(0);
    expect(distResult.violations).toEqual([]);

    // Negative controls: verify deliberate floor violations are actually caught
    const deliberateViolations: ReadonlyArray<readonly [label: string, sample: string]> = [
      ['Array.prototype.at()', 'export const last = (a) => a.at(-1);'],
      ['Object.hasOwn()', 'export const has = (o, k) => Object.hasOwn(o, k);'],
      ['AbortSignal.any()', 'export const merge = (a, b) => AbortSignal.any([a, b]);'],
      ['static block', 'export class C { static { globalThis.x = 1; } }'],
      ['Chrome 90 delete optional chain', 'export const del = (a) => delete a?.b;'],
    ];
    for (const [label, sample] of deliberateViolations) {
      const found = await checkCodeCompatibility(sample, `fixture:${label}`, 'js');
      expect(found.length, `Expected checkCodeCompatibility to reject ${label}`).toBeGreaterThan(0);
    }
  });

  it('imports all 6 built ESM packages cleanly in plain Node 22+ SSR without DOM globals or global pollution', async () => {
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
const coreAlgebra = await import('@gestures/core/algebra');
const coreTesting = await import('@gestures/core/testing');
const coreGeometry = await import('@gestures/core/geometry');
const coreVelocity = await import('@gestures/core/velocity');
const physics = await import('@gestures/physics');
const physicsMotion = await import('@gestures/physics/motion');
const recognizers = await import('@gestures/recognizers');
const dom = await import('@gestures/dom');
const domProjectors = await import('@gestures/dom/projectors');
const domHelpers = await import('@gestures/dom/helpers');
const reactAdapter = await import('@gestures/react');
const devtools = await import('@gestures/devtools');
const devtoolsTrace = await import('@gestures/devtools/trace');

const globalsAfter = Object.keys(globalThis).filter((k) => !globalsBefore.has(k));
if (globalsAfter.length > 0) {
  throw new Error('Unexpected global pollution on import: ' + globalsAfter.join(', '));
}

// Verify curated exports exist across all 6 packages and subpaths
const checks = [
  ['core.GestureSession', typeof core.GestureSession === 'function'],
  ['core.simultaneous', typeof core.simultaneous === 'function'],
  ['core.exclusive', typeof core.exclusive === 'function'],
  ['core.sequence', typeof core.sequence === 'function'],
  ['core.race', typeof core.race === 'function'],
  ['core/algebra.isCombinatorNode', typeof coreAlgebra.isCombinatorNode === 'function'],
  ['core/algebra.mapGestureTree', typeof coreAlgebra.mapGestureTree === 'function'],
  ['core/testing.createManualClock', typeof coreTesting.createManualClock === 'function'],
  ['core/testing.createDirectContact', typeof coreTesting.createDirectContact === 'function'],
  ['core/geometry.MultiTouchGeometry', typeof coreGeometry.MultiTouchGeometry === 'function'],
  ['core/geometry.projectLogicalAxes', typeof coreGeometry.projectLogicalAxes === 'function'],
  ['core/geometry.tiltToSpherical', typeof coreGeometry.tiltToSpherical === 'function'],
  ['core/geometry.sphericalToTilt', typeof coreGeometry.sphericalToTilt === 'function'],
  ['core/geometry.normalizeStylusContact', typeof coreGeometry.normalizeStylusContact === 'function'],
  ['core/velocity.VelocityEngine', typeof coreVelocity.VelocityEngine === 'function'],
  ['physics.projectDecay', typeof physics.projectDecay === 'function'],
  ['physics.rubberBand', typeof physics.rubberBand === 'function'],
  ['physics.Spring', typeof physics.Spring === 'function'],
  ['physics.OneEuroFilter2D', typeof physics.OneEuroFilter2D === 'function'],
  ['physics/motion.createMotion', typeof physicsMotion.createMotion === 'function'],
  ['physics/motion.formatPose', typeof physicsMotion.formatPose === 'function'],
  ['physics/motion.withPhysics', typeof physicsMotion.withPhysics === 'function'],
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
  ['dom.attachSurface', typeof dom.attachSurface === 'function'],
  ['dom.simultaneous', typeof dom.simultaneous === 'function'],
  ['dom.exclusive', typeof dom.exclusive === 'function'],
  ['dom.sequence', typeof dom.sequence === 'function'],
  ['dom.race', typeof dom.race === 'function'],
  ['dom.standardSensors', typeof dom.standardSensors === 'function'],
  ['dom.standardPlugins', typeof dom.standardPlugins === 'function'],
  ['dom.rafSchedulePlugin', typeof dom.rafSchedulePlugin === 'function'],
  ['dom.hoverSensor', typeof dom.hoverSensor === 'function'],
  ['dom.pointerSensor', typeof dom.pointerSensor === 'function'],
  ['dom.selectionArbiterPlugin', typeof dom.selectionArbiterPlugin === 'function'],
  ['dom.viewportStabilizerPlugin', typeof dom.viewportStabilizerPlugin === 'function'],
  ['dom/projectors.elementProjector', typeof domProjectors.elementProjector === 'function'],
  ['dom/projectors.contentRectProjector', typeof domProjectors.contentRectProjector === 'function'],
  ['dom/projectors.planarHomographyProjector', typeof domProjectors.planarHomographyProjector === 'function'],
  ['dom/helpers.applyTransform', typeof domHelpers.applyTransform === 'function'],
  ['dom/helpers.bindTransform', typeof domHelpers.bindTransform === 'function'],
  ['dom/helpers.createDelegatedInkBridge', typeof domHelpers.createDelegatedInkBridge === 'function'],
  ['dom/helpers.bindDismiss', typeof domHelpers.bindDismiss === 'function'],
  ['dom/helpers.formatTransform', typeof domHelpers.formatTransform === 'function'],
  ['dom/helpers.observeDevicePixelRatio', typeof domHelpers.observeDevicePixelRatio === 'function'],
  ['react.useSurface', typeof reactAdapter.useSurface === 'function'],
  ['react.useMotion', typeof reactAdapter.useMotion === 'function'],
  ['react.GestureSurface', typeof reactAdapter.GestureSurface === 'object'],
  ['react.useGesture', typeof reactAdapter.useGesture === 'function'],
  ['react.useDrag', typeof reactAdapter.useDrag === 'function'],
  ['react.usePinch', typeof reactAdapter.usePinch === 'function'],
  ['react.useWheel', typeof reactAdapter.useWheel === 'function'],
  ['react.useMove', typeof reactAdapter.useMove === 'function'],
  ['react.useHover', typeof reactAdapter.useHover === 'function'],
  ['react.useScroll', typeof reactAdapter.useScroll === 'function'],
  ['devtools.serializeTrace', typeof devtools.serializeTrace === 'function'],
  ['devtools.DomTraceRecorder', typeof devtools.DomTraceRecorder === 'function'],
  ['devtools.auditSurface', typeof devtools.auditSurface === 'function'],
  ['devtools/trace.parseTrace', typeof devtoolsTrace.parseTrace === 'function'],
  ['devtools/trace.analyzeAnomalies', typeof devtoolsTrace.analyzeAnomalies === 'function'],
];
const missing = checks.filter(([, ok]) => !ok).map(([name]) => name);
if (missing.length > 0) {
  throw new Error('Missing expected exports: ' + missing.join(', '));
}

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
const contact = (x, y, t) => coreTesting.createDirectContact({ x, y, timeStamp: t });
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
if (Symbol.dispose) {
  session[Symbol.dispose]();
  const motion = physicsMotion.createMotion();
  motion[Symbol.dispose]();
} else {
  session.dispose();
}
if (!session.isDisposed) {
  throw new Error('Expected GestureSession to be disposed via Symbol.dispose/dispose()');
}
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
      const buildOpts = (entry: string, minify: boolean) => ({
        entryPoints: [entry],
        bundle: true,
        write: false as const,
        format: 'esm' as const,
        target: 'es2022' as const,
        minify,
        treeShaking: true,
        absWorkingDir: consumerDir,
      });
      const fullBuild = await esbuild(buildOpts(fullEntry, true));
      const fullCode = fullBuild.outputFiles[0]?.text ?? '';
      const fullUnminBuild = await esbuild(buildOpts(fullEntry, false));
      const fullUnmin = fullUnminBuild.outputFiles[0]?.text ?? '';

      // Case 1: Consumer imports ONLY attach + pan (attach defaults to pointerSensor)
      const panEntry = path.join(consumerDir, 'entry-pan.mjs');
      writeFileSync(
        panEntry,
        `
import { attach } from '@gestures/dom';
import { pan } from '@gestures/recognizers';
export function mount(el) {
  return attach(el, {
    gestures: [pan({ axis: 'x', onChange: (e) => { el.dataset.x = String(e.totalX); } })],
  });
}
`,
      );

      const panBuild = await esbuild(buildOpts(panEntry, true));
      const panCode = panBuild.outputFiles[0]?.text ?? '';
      const panUnminBuild = await esbuild(buildOpts(panEntry, false));
      const panUnmin = panUnminBuild.outputFiles[0]?.text ?? '';
      expect(panCode.length).toBeGreaterThan(200);
      // Tree-shaking eliminates >45% of combined dom + recognizers code
      expect(panCode.length).toBeLessThan(fullCode.length * 0.55);
      // Unused recognizers & sensors must be dead-code eliminated (checked against unminified output so minification cannot mask leaks)
      for (const excludedMarker of [
        'quick-scale',
        'webkit-gesture',
        'force-touch',
        'pointer-lock',
        'PalmGuard',
        'selectionchange',
        'visualViewport',
        'contentRect',
        'MultiTouchGeometry',
        'a11ySensor',
        'trackpadSensor',
      ]) {
        expect(fullUnmin, `expected baseline marker "${excludedMarker}" in unminified full bundle`).toContain(excludedMarker);
        expect(panUnmin, `unused symbol "${excludedMarker}" leaked into pan-only bundle`).not.toContain(excludedMarker);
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

      const tapBuild = await esbuild(buildOpts(tapEntry, true));
      const tapCode = tapBuild.outputFiles[0]?.text ?? '';
      const tapUnminBuild = await esbuild(buildOpts(tapEntry, false));
      const tapUnmin = tapUnminBuild.outputFiles[0]?.text ?? '';
      expect(tapCode.length).toBeGreaterThan(200);
      expect(tapCode.length).toBeLessThan(panCode.length * 0.55);
      for (const excludedMarker of ['quick-scale', 'MultiTouchGeometry', 'VelocityEngine', 'PalmGuard']) {
        expect(fullUnmin, `expected baseline marker "${excludedMarker}" in unminified full bundle`).toContain(excludedMarker);
        expect(tapUnmin, `unused symbol "${excludedMarker}" leaked into tap-only bundle`).not.toContain(excludedMarker);
      }
    });
  });

  it('compiles external TypeScript consumers under NodeNext, Bundler, and pure ES2022 zero-DOM modes, and rejects invalid types', async () => {
    await withExternalConsumer((consumerDir) => {
      // 1. Valid full-stack consumer exercising all 6 core/browser packages + subpaths + combinators
      writeFileSync(
        path.join(consumerDir, 'valid-full.ts'),
        `
import {
  GestureSession,
  type DirectContact,
  type GestureSnapshot,
  type InputFrame,
} from '@gestures/core';
import { isCombinatorNode, mapGestureTree } from '@gestures/core/algebra';
import {
  MultiTouchGeometry,
  normalizeStylusContact,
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
  createMotion,
  formatPose,
  withPhysics,
  type MotionState,
} from '@gestures/physics/motion';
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
  attachSurface,
  exclusive,
  hoverSensor,
  race,
  rafSchedulePlugin,
  selectionArbiterPlugin,
  sequence,
  simultaneous,
  viewportStabilizerPlugin,
} from '@gestures/dom';
import {
  contentRectProjector,
  elementProjector,
  planarHomographyProjector,
} from '@gestures/dom/projectors';
import {
  applyTransform,
  bindDismiss,
  bindTransform,
  createDelegatedInkBridge,
  formatTransform,
  observeDevicePixelRatio,
} from '@gestures/dom/helpers';
import {
  GestureSurface,
  useDrag,
  useGesture,
  useHover,
  useMotion,
  useMove,
  usePinch,
  useScroll,
  useSurface,
  useWheel,
  type DragState,
} from '@gestures/react';
import {
  DomTraceRecorder,
  auditSurface,
  parseTrace,
  replayTrace,
  serializeTrace,
} from '@gestures/devtools';
import { analyzeAnomalies, parseDomTrace } from '@gestures/devtools/trace';

export function wireReactTypes(): void {
  void GestureSurface;
  void useSurface(pan((p) => void p.totalX));
  void useSurface(pan(() => {}), { enabled: true });
  void useMotion({ bounds: { x: [-50, 50] } });
  void useGesture;
  void usePinch;
  void useWheel;
  void useMove;
  void useHover;
  void useScroll;
  const bind = useDrag((s: DragState) => void s.offset[0], { axis: 'x', bounds: { left: -100, right: 100 } });
  void bind('item');
}

export function wireConsumer(el: HTMLElement): () => void {
  const filter = new OneEuroFilter2D({ minCutoff: 1.0, beta: 0.05 });
  const spring = new Spring({ from: 0, to: 100, durationMs: 400, bounce: 0.1 });
  const guard = new PalmGuard();
  const geometry = new MultiTouchGeometry();
  const velocity = new VelocityEngine();
  const sph = tiltToSpherical(15, -10);
  void sphericalToTilt(sph.altitudeAngle, sph.azimuthAngle);
  void projectLogicalAxes(10, 5, 'vertical-rl', 'ltr');
  const ac = new AbortController();
  const projector = contentRectProjector(el);
  void elementProjector(el);
  void planarHomographyProjector(el);
  const ink = createDelegatedInkBridge(el);
  const stopDpr = observeDevicePixelRatio(el.ownerDocument.defaultView, () => {});
  const stopDismiss = bindDismiss(el.ownerDocument.defaultView, () => {}, { signal: ac.signal });
  const normStylus: (c: DirectContact) => DirectContact = normalizeStylusContact;
  void normStylus;
  const motion = createMotion({
    bounds: { x: [-120, 120], scale: [0.5, 3] },
    snap: { x: [-120, 0, 120] },
    signal: ac.signal,
    onUpdate: (s: MotionState) => {
      void formatPose(s);
      void formatTransform(s);
      applyTransform(el, s);
      bindTransform(el)(s);
    },
  });
  const shortA = attach(el, pan(() => {}));
  const shortB = attach(el, tap(() => {}), { signal: ac.signal });
  const shortC = attachSurface(el, [pan((p) => void p.totalX), tap(() => {})]);
  shortA.update(pan(() => {}));
  shortB.update([pan(() => {}), tap(() => {})], { touchActionMode: 'manual' });
  shortA.dispose();
  shortB.dispose();
  shortC.dispose();
  const handle = attachSurface(el, {
    signal: ac.signal,
    projector,
    sensors: [hoverSensor()],
    plugins: [
      rafSchedulePlugin(),
      selectionArbiterPlugin({ allowTouchSwipeOnText: true }),
      viewportStabilizerPlugin(),
    ],
    onEmit: (snap: GestureSnapshot) => {
      if (snap.state === 'cancelled') void snap.payload.reason;
    },
    gestures: [
      withPhysics(
        simultaneous(
          pan({
            axis: 'both',
            onChange: (p: PanPayload) => {
              const pt = filter.filter(p);
              void rubberBand(pt.x, 200);
              void projectDecay(pt.x, p.vx);
              void spring.evaluate(100);
            },
          }),
          pinch({
            scaleSlop: 0.04,
            onChange: (p) => {
              void applyFocalTransform(
                { x: 0, y: 0, scale: 1, rotationRad: 0 },
                p,
                { minScale: 0.5, maxScale: 4 },
              );
            },
          }),
          rotate(),
        ),
        motion,
      ),
      withPhysics(pan({ axis: 'x' }), {
        bounds: { x: [-100, 100] },
        decay: 'ios',
        spring: 'snappy',
        onUpdate: (s) => void s.overscrollX,
      }),
      exclusive(tap({ taps: 2 }), tap({ taps: 1 })),
      sequence(
        hold({ delayMs: { touch: 300, mouse: 200 }, onStart: (h: HoldPayload) => void h.durationMs }),
        pan({ axis: 'y' }),
      ),
      race(
        swipe({ mode: 'fling' }),
        transform(),
        quickScale(),
        edge({ edge: 'left', edgeWidthPx: 24 }),
        edge('right', (e) => void e.progress),
      ),
      asyncRecognizer({
        id: 'custom-async',
        classify: async (pts) => (pts.length > 0 ? 'stroke' : null),
        onRecognize: (result) => void result.length,
      }),
    ],
  });

  handle.trigger({ action: 'nudge', deltaX: 10 });
  motion.fling({ vx: 900 });
  motion.animateTo({ x: 0, scale: 1 });
  motion.jumpTo({ x: 0 });

  const clock = createManualClock(0);
  const session = new GestureSession({ clock, gestures: [tap()] });
  const frames: readonly InputFrame[] = parseTrace(serializeTrace([]));
  replayTrace(frames, session, clock, { flushMs: 50 });
  void guard;
  void geometry;
  void velocity;
  const recorder = new DomTraceRecorder({ maxEntries: 128 });
  const stopRec = recorder.start(el, { signal: ac.signal });
  void auditSurface(el);
  void isCombinatorNode(mapGestureTree(sequence(hold(), pan()), (r) => r));
  void analyzeAnomalies(parseDomTrace('').entries);
  handle.adopt();
  return () => {
    stopRec();
    ink.dispose();
    stopDpr();
    stopDismiss();
    motion.dispose();
    session.dispose();
    ac.abort();
    handle.dispose();
  };
}
`,
      );

      // 2. Valid pure zero-DOM consumer (no DOM lib, no @types/node!) including @gestures/devtools/trace
      writeFileSync(
        path.join(consumerDir, 'valid-pure.ts'),
        `
import { GestureSession, sequence } from '@gestures/core';
import { isCombinatorNode, mapGestureTree } from '@gestures/core/algebra';
import { MultiTouchGeometry, normalizeStylusContact, projectLogicalAxes } from '@gestures/core/geometry';
import { createDirectContact, createManualClock } from '@gestures/core/testing';
import { VelocityEngine } from '@gestures/core/velocity';
import { analyzeAnomalies, parseDomTrace, parseTrace, replayTrace, serializeTrace } from '@gestures/devtools/trace';
import { OneEuroFilter2D, projectDecay } from '@gestures/physics';
import { createMotion, formatPose, withPhysics } from '@gestures/physics/motion';
import { edge, hold, pan, pinch, tap } from '@gestures/recognizers';

export function runPure(): number {
  const clock = createManualClock(0);
  const motion = createMotion({ bounds: { x: [-120, 120] }, decay: 'ios' });
  void formatPose(motion.state);
  const seq = mapGestureTree(sequence(hold({ delayMs: 250 }), pan((p) => void p.totalX)), (r) => r);
  void isCombinatorNode(seq);
  const s = new GestureSession({
    clock,
    gestures: [withPhysics(seq, motion), pinch(), tap(), edge('left', (e) => void e.progress)],
  });
  const f = new OneEuroFilter2D();
  const pt = f.filter({ x: 10, y: 20, timeStamp: 16 });
  void normalizeStylusContact(createDirectContact({ x: pt.x, y: pt.y, timeStamp: 16 }));
  void new MultiTouchGeometry();
  void new VelocityEngine();
  void projectLogicalAxes(pt.x, pt.y, 'horizontal-tb', 'ltr');
  const frames = parseTrace(serializeTrace([]));
  replayTrace(frames, s, clock, { flushMs: 20 });
  void analyzeAnomalies(parseDomTrace('').entries);
  motion.dispose();
  s.dispose();
  return projectDecay(pt.x, 250);
}
`,
      );

      // 3. Valid ESNext.Disposable consumer using explicit resource management (`using`)
      writeFileSync(
        path.join(consumerDir, 'valid-disposable.ts'),
        `
import { GestureSession } from '@gestures/core';
import { attachSurface } from '@gestures/dom';
import { createMotion } from '@gestures/physics/motion';
import { pan, tap } from '@gestures/recognizers';

export function runDisposable(el: HTMLElement): void {
  using s = new GestureSession({ gestures: [tap()] });
  using m = createMotion();
  using h = attachSurface(el, pan(() => {}));
  void s.isDisposed;
  void m.state;
  void h.isDisposed;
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

      // Mode C: Pure ES2022 zero-DOM consumer for @gestures/{core,physics,recognizers} and @gestures/devtools/trace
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

      // Mode D: ESNext.Disposable consumer verifying `using` declarations on GestureSession, MotionController, and GestureHandle
      const disposableCfg = path.join(consumerDir, 'tsconfig.disposable.json');
      writeFileSync(
        disposableCfg,
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            lib: ['ES2022', 'DOM', 'ESNext.Disposable'],
            strict: true,
            exactOptionalPropertyTypes: true,
            skipLibCheck: false,
          },
          files: ['valid-disposable.ts'],
        }),
      );
      const resDisposable = runTsc(disposableCfg);
      expect(resDisposable.status, `ESNext.Disposable consumer tsc failed:\n${resDisposable.stdout}\n${resDisposable.stderr}`).toBe(0);

      // Negative type checks (verify published .d.ts catches all 6 invalid consumer patterns in one tsc run)
      const negativeCases: ReadonlyArray<{ name: string; code: string; expectedCode: string }> = [
        {
          name: 'invalid-option.ts',
          code: `import { pan } from '@gestures/recognizers';\npan({ nonExistentOption: 42 });\n`,
          expectedCode: 'TS2353',
        },
        {
          name: 'invalid-payload.ts',
          code: `import { pan } from '@gestures/recognizers';\npan({ onChange: (e) => { const n: number = e.modality; void n; } });\n`,
          expectedCode: 'TS2322',
        },
        {
          name: 'invalid-readonly.ts',
          code: `import { pan } from '@gestures/recognizers';\npan({ onChange: (e) => { e.deltaX = 5; } });\n`,
          expectedCode: 'TS2540',
        },
        {
          name: 'invalid-combinator.ts',
          code: `import { sequence } from '@gestures/core';\nimport { hold } from '@gestures/recognizers';\nsequence(hold(), 'not-a-recognizer');\n`,
          expectedCode: 'TS2345',
        },
        {
          name: 'invalid-device-typo.ts',
          code: `import { hold } from '@gestures/recognizers';\nhold({ delayMs: { tuch: 400 } });\n`,
          expectedCode: 'TS2561',
        },
        {
          name: 'invalid-physics-motion.ts',
          code: `import { createMotion } from '@gestures/physics/motion';\ncreateMotion({ nonExistentPhysicsOption: 1 });\n`,
          expectedCode: 'TS2353',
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

  it('packs clean npm tarballs for all 6 packages with LICENSE, README, provenance metadata, and resolved workspace deps', () => {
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
          exports?: Record<string, { types: string; import: string; default: string }>;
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

        const pnpmBin = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
        const out = execFileSync(
          pnpmBin,
          ['pack', '--pack-destination', packDir, '--json'],
          { cwd: pkgDir, encoding: 'utf8', shell: process.platform === 'win32' },
        );
        const packed = JSON.parse(out) as { filename: string; files: ReadonlyArray<{ path: string }> };
        const filePaths = packed.files.map((f) => f.path);
        expect(filePaths, `${pkg.name} tarball LICENSE`).toContain('LICENSE');
        expect(filePaths, `${pkg.name} tarball README.md`).toContain('README.md');
        for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
          expect(target.default, `${pkg.name} (${subpath}) default export`).toBe(target.import);
          expect(filePaths, `${pkg.name} (${subpath}) tarball import`).toContain(target.import.replace(/^\.\//, ''));
          expect(filePaths, `${pkg.name} (${subpath}) tarball types`).toContain(target.types.replace(/^\.\//, ''));
        }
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
          peerDependencies?: Record<string, string>;
        };
        for (const [dep, ver] of Object.entries(packedManifest.dependencies ?? {})) {
          expect(dep.startsWith('@gestures/'), `${pkg.name} internal dep ${dep}`).toBe(true);
          expect(ver, `${pkg.name} resolved dep version for ${dep}`).toBe(manifest.version);
        }
        for (const [dep, ver] of Object.entries(packedManifest.peerDependencies ?? {})) {
          if (dep.startsWith('@gestures/')) {
            expect(ver, `${pkg.name} resolved peerDep version for ${dep}`).toBe(`^${manifest.version}`);
          } else {
            expect(pkg.name === '@gestures/react' && dep === 'react', `${pkg.name} allowed peerDep ${dep}`).toBe(true);
          }
        }
      }
    } finally {
      rmSync(packDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('supports Node 22 native require(esm) for CJS consumers via default export condition', async () => {
    await withExternalConsumer((consumerDir) => {
      const probePath = path.join(consumerDir, 'probe.cjs');
      writeFileSync(
        probePath,
        [
          "const checks = [",
          "  typeof require('@gestures/core').GestureSession,",
          "  typeof require('@gestures/physics').Spring,",
          "  typeof require('@gestures/recognizers').pan,",
          "  typeof require('@gestures/dom').attachSurface,",
          "  typeof require('@gestures/react').useSurface,",
          "  typeof require('@gestures/devtools').DomTraceRecorder,",
          "];",
          "console.log(JSON.stringify(checks));",
        ].join('\n'),
      );
      const out = execFileSync(process.execPath, [probePath], { cwd: consumerDir, encoding: 'utf8' });
      expect(JSON.parse(out)).toEqual(['function', 'function', 'function', 'function', 'function', 'function']);
    });
  });

  it('flags RegExp /v unicodeSets syntax across literals, parens, templates, comments, and RegExp() while ignoring strings', async () => {
    const cases = [
      'export const f = () => { return /[a&&b]/v; };',
      'export const r = /(foo|bar)/v;',
      'export const r = /([a-z]&&[a-f])/v;',
      'export const r = new RegExp("(foo|bar)", "v");',
      'export const r = RegExp("a", "gv");',
      'export const r = new RegExp(`a`, `v`);',
      'export const r = new RegExp(/(a,b)/, "v");',
      'export const r = new RegExp("a", /* flag */ "v");',
      'export const r = new globalThis.RegExp("a", "v");',
      'export const r = globalThis?.RegExp("a", "v");',
      'export const r = window?.RegExp("a", "v");',
      'export const r = self?.RegExp("a", "v");',
      'export const r = new globalThis["RegExp"]("a", "v");',
      'export const r = window?.["RegExp"]("a", "v");',
      'export const r = globalThis?.RegExp?.("a", "v");',
    ];
    for (const sample of cases) {
      const violations = await checkCodeCompatibility(sample, 'neg-v.ts', 'ts');
      expect(violations.some((v) => v.includes('unicodeSets')), sample).toBe(true);
    }
    const safe = await checkCodeCompatibility(
      'export const msg = "Object.hasOwn(a, b) /[a&&b]/v RegExp(\'a\', \'v\')"; export const d = (o: Record<string, unknown>, k?: { x: string }) => delete o[k?.x ?? ""]; export const q = /[\'"]/; export const c = (a: number) => a /* Object.hasOwn\n note */ + 1;',
      'safe-str.ts',
      'ts',
    );
    expect(safe).toEqual([]);
    const safeDeleteCases = [
      'export const f = (o: { x?: number }, a?: { b?: number }) => delete o.x && a?.b;',
      'export const f = (o: { x?: number }, a?: { b?: number }) => delete o.x || a?.b;',
      'export const f = (c: boolean, o: { x?: number }, a?: { b?: number }) => (c ? delete o.x : a?.b);',
      'export const f = (o: { x?: number }, a?: { b?: number }) => ({ k: delete o.x } && a?.b);',
      'export const f = (o: { delete?: unknown }, a?: { b?: number }) => o.delete instanceof Function && a?.b;',
    ];
    for (const sample of safeDeleteCases) {
      const violations = await checkCodeCompatibility(sample, 'safe-del.ts', 'ts');
      expect(violations, sample).toEqual([]);
    }
    const safeTplTail = await checkCodeCompatibility(
      'export const s = (x: string) => `${x} RegExp("a", "v")`;',
      'safe-tpl-tail.ts',
      'ts',
    );
    expect(safeTplTail).toEqual([]);
    const tplViolations = await checkCodeCompatibility(
      'export const s = (a: object, b: string) => `${Object.hasOwn(a, b)}`;',
      'neg-tpl.ts',
      'ts',
    );
    expect(tplViolations.some((v) => v.includes('Object.hasOwn'))).toBe(true);
    const commentQuoteViolations = await checkCodeCompatibility(
      'export const f = (a: object) => (/* don\'t\n skip */ 1) + Number(Object.hasOwn(a, "x"));',
      'neg-cmt.ts',
      'ts',
    );
    expect(commentQuoteViolations.some((v) => v.includes('Object.hasOwn'))).toBe(true);
    const kwPropDivViolations = await checkCodeCompatibility(
      'export const x = (a: { in: number }, o: object, k: string) => a.in / Number(Object.hasOwn(o, k)) / 2;',
      'neg-kw-div.ts',
      'ts',
    );
    expect(kwPropDivViolations.some((v) => v.includes('Object.hasOwn'))).toBe(true);
    const postfixAndBlockRegexCases = [
      'export const x = (a: number, b: number, c: number, o: object, k: string) => a++ / b + Number(Object.hasOwn(o, k)) / c;',
      'export const x = (a: number, b: number, c: number, o: object, k: string) => a-- / b + Number(Object.hasOwn(o, k)) / c;',
      'export const x = (x: boolean, a: () => void, s: string, o: object) => { if (x) { a(); } /\x27/.test(s); return Object.hasOwn(o, "k"); };',
      'export const x = (x: boolean, s: string, o: object) => { if (x) /\x27/.test(s); return Object.hasOwn(o, "k"); };',
    ];
    for (const sample of postfixAndBlockRegexCases) {
      const violations = await checkCodeCompatibility(sample, 'neg-lex.ts', 'ts');
      expect(violations.some((v) => v.includes('Object.hasOwn')), sample).toBe(true);
    }
    const delBracketCases = [
      'export const f = (a: Array<{ b?: number }>) => delete a[0]?.b;',
      'export const f = (o: Record<number, { b?: number } | undefined>) => delete o[0, 1]?.b;',
      'export const f = (foo: (a: number, b: number) => { b?: number } | undefined) => delete foo(1, 2)?.b;',
      'export const f = (a: { x?: number } | undefined, b: { x?: number } | undefined) => delete (a || b)?.x;',
      'export const f = (a: number) => delete ({ a } as { a?: number })?.a;',
      'export const f = (a: { x?: number } | undefined) => delete ([a])[0]?.x;',
      'export const f = () => delete ("foo" as unknown as { bar?: number })?.bar;',
    ];
    for (const sample of delBracketCases) {
      const violations = await checkCodeCompatibility(sample, 'neg-del.ts', 'ts');
      expect(violations.some((v) => v.includes('delete optional-chaining')), sample).toBe(true);
    }
    const astLexCases = [
      'export async function f(xs: AsyncIterable<unknown>, s: string, o: object) { for await (const _x of xs) /\x27/.test(s); return Object.hasOwn(o, "k"); }',
      'export const f = (o: object) => { label: { if (o) break label; } /\x27/.test("a"); return Object.hasOwn(o, "x"); };',
      'export const f = (o: object) => Number(function(){}) / 2 + Number(Object.hasOwn(o, "k")) / 2;',
      'export const f = (o: object) => Number(class{}) / 2 + Number(Object.hasOwn(o, "k")) / 2;',
    ];
    for (const sample of astLexCases) {
      const violations = await checkCodeCompatibility(sample, 'neg-ast.ts', 'ts');
      expect(violations.some((v) => v.includes('Object.hasOwn')), sample).toBe(true);
    }
    const newApiCases: ReadonlyArray<readonly [string, string]> = [
      ['export const f = (s: AbortSignal) => s.throwIfAborted();', 'throwIfAborted'],
      ['export const f = () => Array.fromAsync([]);', 'Array.fromAsync'],
      ['export const f = (a: number[]) => (a as unknown as { with: (i: number, v: number) => number[] }).with(0, 1);', 'with()'],
      ['export const f = (s: string) => (s as unknown as { isWellFormed: () => boolean }).isWellFormed();', 'isWellFormed'],
      ['export const f = (s: string) => (s as unknown as { toWellFormed: () => string }).toWellFormed();', 'toWellFormed'],
      ['export const f = () => (URL as unknown as { parse: (u: string) => URL | null }).parse("https://example.com");', 'URL.parse'],
      ['export const f = () => (URL as unknown as { canParse: (u: string) => boolean }).canParse("https://example.com");', 'canParse'],
    ];
    for (const [sample, expected] of newApiCases) {
      const violations = await checkCodeCompatibility(sample, 'neg-api.ts', 'ts');
      expect(violations.some((v) => v.includes(expected)), sample).toBe(true);
    }
  });
});
