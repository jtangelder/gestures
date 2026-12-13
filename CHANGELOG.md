# Changelog

All notable changes to `@gestures` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-13

### Added

- **Pure Zero-DOM Engine (`@gestures/core`)**: Canonical 4-variant `InputFrame`, deterministic `GestureSession` FSM, declarative DAG combinators (`simultaneous`, `exclusive`, `sequence`, `race`) with cycle detection and contact seeding, zero-alloc `VelocityEngine` (`lsq2Restricted`, `impulse`, `wlsq2Central`), Procrustes `MultiTouchGeometry`, and deterministic `createManualClock` test helpers.
- **Built-In Recognizers (`@gestures/recognizers`)**: `tap` (multi-tap, multi-finger, SC 2.5.2 abort), `hold` (two-stage highlight + hold), `pan` (smoothstep slop catch-up, sticky-rail axis lock + breakout, wheel/semantic parity, boundary yield), `swipe` (4-gate + T26 reversal abort + opt-in release-velocity mode + `sequence()` activation), `pinch`, `rotate`, `transform` (pre-clamped focal 2D camera), `quickScale`, `edge` (safe-area-aware), `withPalmGuard`, and `asyncRecognizer`.
- **Analytical Physics (`@gestures/physics`)**: Closed-form iOS exponential decay, Android `OverScroller` spline, hyperbolic rubber-band clamping, WWDC23 `(duration, bounce)` springs, vector-coupled 2D 1€ filter, and pre-clamped focal camera transforms.
- **DOM & Browser Layer (`@gestures/dom`)**: Lean `attach()` host with opt-in `AttachPlugin`s (`coordinatorPlugin`, `surfacePolicyPlugin`, `reducedMotionPlugin`, `viewportMetricsPlugin`, `globalGuardsPlugin`, `rafSchedulePlugin`), unified sensors (`pointerSensor`, `trackpadSensor`, `webkitGestureSensor`, `forceTouchSensor`, `hoverSensor`, `pointerLockSensor`, `a11ySensor`), `DocumentCoordinator` (zero `stopPropagation()`), ref-counted `SurfacePolicy` (`touch-action`), and CSS transform/zoom/writing-mode projectors.
- **Diagnostics & Replay (`@gestures/devtools`)**: JSONL `TraceLog` serialization/replay, passive `DomTraceRecorder`, and WCAG/policy `auditSurface()` warnings.
- **Framework Adapters**: Thin, SSR-safe lifecycle wrappers for React (`@gestures/react`), Vue (`@gestures/vue`), Svelte (`@gestures/svelte`), Solid (`@gestures/solid`), Angular (`@gestures/angular`), and Lit (`@gestures/lit`).
- **Interactive Demos & Verification**: Landing page hero demo, standalone manual testing playground, 10,000+ `fast-check` fuzz runs, and real-Chromium CDP + LoAF E2E test suite.
