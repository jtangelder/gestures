# Changelog

All notable changes to `@gestures` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Performance

- **`@gestures/devtools`**: Fast-pathed clean JSONL trace lines past `JSON.parse`'s prototype-pollution reviver (`-85%` `parseTrace` latency, `-75%` `parseDomTrace` latency) while preserving strict key stripping for `__proto__`, `constructor`, `prototype`, and Unicode escapes.
- **`@gestures/dom`**: Added ref-counted per-Document/per-Window shared hubs for `viewportMetricsPlugin`, `observeReducedMotion`, `observeDevicePixelRatio`, and `ResizeObserver`; merged `writingMode` + `direction` style reads and skipped typography re-reads on `scrollend`; made capture click suppression and page-visibility cancel listeners lazy; eliminated per-event `Set`/array allocations in `DocumentDispatcher.isBlocked()` and `coordinatorPlugin.pruneStaleEpochs()` (`-98.4%` global listeners, `-99.0%` `matchMedia` calls, `-99.5%` `ResizeObserver`s, `-66.7%` `scrollend` layout/style reads, `-19.6%` 100-surface mount+scrollend+dispose latency, `-1.85 MB` alloc, and `-49 B` brotli in `@gestures/dom` full).
- **`@gestures/physics`**: Cached dynamic `bounds()` resolution across axes in `MotionController.move()` (`4× → 1×` on pans, `4× → 2×` on scale changes; `-29%` dynamic-bounds move latency and `-23 B` brotli in `@gestures/physics/motion`).
- **`@gestures/core`**: Inlined the re-entrant dispatch guard via `#exitDispatch()` in `GestureSession.dispatch()` to eliminate per-frame closure allocations (`-17.4%` 1F pan move, `-35.8%` 20-layer DAG dispatch, `-194 B/op` heap alloc).
- **`@gestures/react`**: Bounded `shallowEqual` recursion depth (`MAX_SHALLOW_EQUAL_DEPTH = 4`) and rejected non-plain objects so DOM elements, class instances, and cyclic config objects never stack-overflow or falsely compare equal.
- **Tooling**: Added reproducible multi-trial benchmark, deterministic counter, and brotli size harness (`pnpm run bench`).

### Fixed

- **`@gestures/react`**: Preserved simultaneous combinator trees across `useGesture` option updates; exposed `.config`/`onCancel` on wheel and move recognizers; keyed multi-element `bind()` maps by DOM `Element` identity so keyed list reorders retain offsets and active drags; reconciled dynamic `target`, `hover`, and `scroll` bindings cleanly; eliminated `<GestureSurface>` `handleRef` re-render loops and inline-ref teardown churn while preserving React 19 ref cleanup functions.
- **`@gestures/core` & `@gestures/recognizers`**: Eliminated exponential `hasSequenceAncestor` DFS blowup on nested `simultaneous`/`sequence` DAGs; hardened `GestureSession` against non-finite frame timestamps, re-entrant `updateOptions()`/`dispose()` inside `onFrame`/`onCancel`, and unbounded deferred queues; guarded `VelocityEngine.addSample` against non-finite inputs; shared `withPalmGuard()` pen cooldown across wrapped leaves with bounded deferral queues; preserved `isTrusted` downgrade on partial multi-touch releases in `pan`; guarded `quickScale`, `transform`, and `edge` against overflow, non-finite deltas, and out-of-zone reset leaks.
- **`@gestures/physics`**: Hardened `Spring`, `applyFocalTransform`, `sampleDecay`, and `createMotion()` against non-finite inputs, zero-precision spin, open-ended `[-Infinity, max]` bounds, negative custom decay rates, bounds updates during active flings, and ticker epoch swaps; deduplicated multi-leaf `withPhysics()` option updates, disposed owned `MotionController` instances cleanly, and tracked timer timestamps in `onTimer`.
- **`@gestures/dom`**: Removed synchronous `projector.sync()` reflow from `trackpadSensor` `wheel` handling (syncing on cold `pointerenter` instead) and avoided duplicate `getComputedStyle()` refreshes inside `viewportMetricsPlugin` `ResizeObserver`; cleaned up partial `attach()` state on throwing plugins/sensors and updated `touchActionMode` before gestures; marked `coordinatorPlugin` yield nudges as non-direct dispatches; honored third-party barriers in `DocumentCoordinator.yieldBoundary()` and guarded `FinalizationRegistry` cleanup against superseded registrations; prevented synchronous `lostpointercapture` re-entrancy in `pointerSensor` and restored `emitDenied` in `try/finally` in `surfacePolicyPlugin`.
- **`@gestures/devtools`**: Stripped `__proto__`/`constructor`/`prototype` keys in JSONL trace parsing and hardened `parseTrace()` / `parseDomTrace()` validation for frame enums, direct contact elements, and optional DOM trace fields.

## [0.0.1] - 2026-12-23

Initial public release of the `@gestures/*` package suite.

### Added

- **Pure Zero-DOM Engine (`@gestures/core`)**: Canonical 4-variant `InputFrame`, deterministic `GestureSession` FSM, declarative DAG combinators (`simultaneous`, `exclusive`, `sequence`, `race`) with cycle detection and contact seeding, `@gestures/core/algebra` helpers (`isCombinatorNode`, `mapGestureTree`, `compileGestureTree`), zero-alloc `VelocityEngine` (`lsq2Restricted`, `impulse`, `wlsq2Central`), Procrustes `MultiTouchGeometry`, surface `originX`/`originY` metrics, `enabled`/modifier options, and deterministic `createManualClock` test helpers (`@gestures/core/testing`).
- **Built-In Recognizers (`@gestures/recognizers`)**: `tap` (multi-tap, multi-finger, SC 2.5.2 abort), `hold` (two-stage highlight + hold), `pan` (smoothstep slop catch-up, sticky-rail axis lock + breakout, wheel/semantic parity, boundary yield), `swipe` (4-gate + velocity-displacement reversal abort + opt-in release-velocity mode + `sequence()` activation), `pinch`, `rotate`, `transform` (pre-clamped focal 2D camera with direct-pointer slop and velocity), `quickScale`, `edge` (safe-area-aware), `withPalmGuard` (`PalmGuard` with `90` px default `maxTouchDiameterPx`), and `asyncRecognizer`.
- **Analytical Physics (`@gestures/physics` & `@gestures/physics/motion`)**: Closed-form iOS exponential decay, monotone Android `OverScroller` spline with damped wall rebounds, hyperbolic rubber-band clamping, WWDC23 `(duration, bounce)` springs with precision options, 1D `OneEuroFilter` & vector-coupled 2D `OneEuroFilter2D`, pre-clamped focal camera transforms, dynamic `bounds` callbacks, `createMotion()` / `MotionController.zoomTo()`, and `withPhysics()`.
- **DOM & Browser Layer (`@gestures/dom`)**: Lean `attach()` / `attachSurface()` host with opt-in `AttachPlugin`s (`coordinatorPlugin`, `surfacePolicyPlugin`, `reducedMotionPlugin`, `viewportMetricsPlugin`, `inputGuardsPlugin`, `rafSchedulePlugin`, `selectionArbiterPlugin`, `viewportStabilizerPlugin`), unified sensors (`pointerSensor`, `trackpadSensor`, `webkitGestureSensor`, `forceTouchSensor`, `hoverSensor`, `pointerLockSensor`, `a11ySensor`), `DocumentCoordinator` (zero `stopPropagation()`), ref-counted `SurfacePolicy` (`touch-action`), CSS transform/zoom/writing-mode/3D-homography projectors (`@gestures/dom/projectors`), and browser helpers (`@gestures/dom/helpers`).
- **React Adapter (`@gestures/react`)**: React 18/19 bindings with `useSurface()`, declarative `<GestureSurface>`, and `@use-gesture`-compatible hooks (`useDrag`, `usePinch`, `useWheel`, `useMove`, `useHover`, `useScroll`, `useGesture`).
- **Diagnostics & Replay (`@gestures/devtools`)**: JSONL `TraceLog` serialization/replay (`@gestures/devtools/trace`), passive `DomTraceRecorder`, and WCAG/policy `auditSurface()` warnings.
- **Verification & Demos**: 10 standalone demo apps, cross-browser Playwright E2E tests (Chromium, Firefox, WebKit), 15,330+ randomized `fast-check` fuzz runs, SSR/tree-shaking/external-TypeScript package contract tests, and automated OIDC npm release workflow.
