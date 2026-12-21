# Changelog

All notable changes to `@gestures` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **`@gestures/core/algebra` subpath**: Exported `isCombinatorNode`, `mapGestureTree`, and `compileGestureTree` helpers, plus surface `originX`/`originY` metrics and `enabled`/modifier options across core and recognizers.
- **`@gestures/physics` & `@gestures/physics/motion`**: Added 1D `OneEuroFilter` (`OneEuroFilterOptions`), dynamic `bounds` callbacks, `MotionController.zoomTo()`, and `MotionSpringConfig` precision options (`precision`, `velocityPrecision`).
- **`@gestures/react` adapter**: Added React 18/19 package with `useSurface()`, declarative `<GestureSurface>`, and `@use-gesture`-compatible hooks (`useDrag`, `usePinch`, `useWheel`, `useMove`, `useHover`, `useScroll`, `useGesture`).
- **Demos & Cross-Browser Verification**: Added 10 standalone demo apps (`tests/demos/`), domain-organized quirk unit test suites, granular subsystem fuzzers (15,330+ default runs), and extended Playwright E2E + CI to run Chromium, Firefox, and WebKit.
- **Security & CI Gates**: Added secret-pattern checks to `scripts/floor-guard.mjs`, `pnpm audit --audit-level=high` to `scripts/check-deps.mjs`, and pinned CI tools.

### Changed

- **Documentation clarity**: Replaced opaque internal catalog codes with plain-language browser, OS, and device quirk descriptions, and removed obsolete `SPEC.md`, `spec/`, and `tasks/` files.
- **Palm rejection default**: Raised `PalmGuard` default `maxTouchDiameterPx` from `45` px to `90` px to avoid rejecting mobile finger and thumb contacts.

### Fixed

- **Sensors & DOM lifecycle**: Lazily bound element-scoped `{ passive: false }` listeners in `trackpadSensor()` and `webkitGestureSensor()`, guarded disposed/re-entrant `handle.update()` calls, eliminated Blink `isContentEditable` hot-path style recalc, hardened `viewportStabilizerPlugin()` and 3D homography, and cleared `selectionArbiterPlugin()` yielded state on `dragend` for WebKit text drags.
- **Recognizers & physics**: Added `transform()` direct-pointer slop and velocity support, hardened `withPalmGuard()` deferral state across indirect frames and staggered multi-touch, and made Android spline decay monotone with damped wall rebounds.

## [0.1.0] - 2026-12-13

### Added

- **Pure Zero-DOM Engine (`@gestures/core`)**: Canonical 4-variant `InputFrame`, deterministic `GestureSession` FSM, declarative DAG combinators (`simultaneous`, `exclusive`, `sequence`, `race`) with cycle detection and contact seeding, zero-alloc `VelocityEngine` (`lsq2Restricted`, `impulse`, `wlsq2Central`), Procrustes `MultiTouchGeometry`, and deterministic `createManualClock` test helpers.
- **Built-In Recognizers (`@gestures/recognizers`)**: `tap` (multi-tap, multi-finger, SC 2.5.2 abort), `hold` (two-stage highlight + hold), `pan` (smoothstep slop catch-up, sticky-rail axis lock + breakout, wheel/semantic parity, boundary yield), `swipe` (4-gate + velocity-displacement reversal abort + opt-in release-velocity mode + `sequence()` activation), `pinch`, `rotate`, `transform` (pre-clamped focal 2D camera), `quickScale`, `edge` (safe-area-aware), `withPalmGuard`, and `asyncRecognizer`.
- **Analytical Physics (`@gestures/physics`)**: Closed-form iOS exponential decay, Android `OverScroller` spline, hyperbolic rubber-band clamping, WWDC23 `(duration, bounce)` springs, vector-coupled 2D 1€ filter, and pre-clamped focal camera transforms.
- **DOM & Browser Layer (`@gestures/dom`)**: Lean `attach()` host with opt-in `AttachPlugin`s (`coordinatorPlugin`, `surfacePolicyPlugin`, `reducedMotionPlugin`, `viewportMetricsPlugin`, `inputGuardsPlugin`, `rafSchedulePlugin`), unified sensors (`pointerSensor`, `trackpadSensor`, `webkitGestureSensor`, `forceTouchSensor`, `hoverSensor`, `pointerLockSensor`, `a11ySensor`), `DocumentCoordinator` (zero `stopPropagation()`), ref-counted `SurfacePolicy` (`touch-action`), and CSS transform/zoom/writing-mode projectors.
- **Diagnostics & Replay (`@gestures/devtools`)**: JSONL `TraceLog` serialization/replay, passive `DomTraceRecorder`, and WCAG/policy `auditSurface()` warnings.
- **Interactive Demos & Verification**: Landing page hero demo, standalone manual testing playground, 10,000+ `fast-check` fuzz runs, and real-Chromium CDP + LoAF E2E test suite.
