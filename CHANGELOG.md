# Changelog

All notable changes to `@gestures` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
