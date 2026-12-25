# Changelog

All notable changes to `@gestures` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- `@gestures/react`: Split `use-gesture.ts` into focused internal modules (`react-recognizers.ts`, `config-equal.ts`, `gesture-binding.ts`) and grouped per-gesture state on `ElementGestureBinding`.
- `@gestures/recognizers` & `@gestures/dom`: Simplified recognizer `onFrame` handlers, policy synchronization, and coordinator boundary handoffs into smaller internal helpers.

### Performance

- `@gestures/core`: Reduced hot-path allocations in `GestureSession` dispatch and arbitration, refactored `VelocityEngine` to class `#private` fields with centered LSQ conditioning, and hoisted time-invariant spring ODE constants in `@gestures/physics`.
- `@gestures/physics`: Cached dynamic `bounds()` resolution across axes in `MotionController.move()` and lazily instantiated owned `MotionController` instances inside `withPhysics()`.
- `@gestures/dom`: Added ref-counted shared per-Document/per-Window hubs for `viewportMetricsPlugin`, `observeReducedMotion`, `observeDevicePixelRatio`, and `ResizeObserver`; made capture click suppression and page-visibility cancel listeners lazy; and avoided mid-drag layout reflows when `handle.update()` is called with an unchanged `projector`.
- `@gestures/recognizers`: Added a zero-allocation fast path in `PalmGuard.filterFrame()` when no palms are present and cached wrapper config/handler objects in `withPalmGuard` and `hold`.
- `@gestures/devtools`: Fast-pathed clean JSONL trace lines past `JSON.parse`'s prototype-pollution reviver while keeping strict key stripping for `__proto__`, `constructor`, `prototype`, and Unicode escapes.
- Tooling: Added a reproducible benchmark and brotli size harness (`pnpm run bench`), pruned orphaned `dist/` files in `scripts/build.mjs`, and strengthened `scripts/floor-guard.mjs`.

### Fixed

- `@gestures/core`: Deferred `requestCapture()` until post-`onEmit` arbitration approval (preventing denied or deferred surfaces from stealing native pointer capture), kept queued `exclusive()` slots deferred on semantic `'changed'` frames, fixed `GestureSession.dispatch({ kind: 'semantic', action: 'cancel' })` so idle `Escape` does not block native `<dialog>`/`[popover]` dismissal, and hardened re-entrant `updateOptions()`/`dispose()` and `sequence()` relocking.
- `@gestures/recognizers`: Seeded multi-touch `pan({ pointers: >= 2 })` from `'idle'` on direct `move` for 1F→2F subtree escalation, fixed `withPalmGuard` deferral and pen preemption edge cases, applied residual indirect `end` deltas in `transform`, and aligned `suppressMiddleClickAutoscroll` across button-accepting recognizers.
- `@gestures/physics`: Handled mid-drag external `MotionController` swaps and `reducedMotion` syncing in `withPhysics()`, reconciled bounds per axis on `updateOptions()`, and fixed open-ended scale bounds and custom ticker clock rebasing.
- `@gestures/dom`: Extracted shared per-realm `trackDirectActivity()` across `coordinatorPlugin`, `surfacePolicyPlugin`, and `selectionArbiterPlugin`; gated `a11ySensor` keydown prevention on actual semantic commitment; fixed Windows AltGr stuck `CTRL_BIT`; added atomic `canClaim()` pre-checks for multi-epoch claims; ref-counted Safari `GestureEvent` state and session-scoped `captureCallbacks` across sibling handles; and removed synchronous `projector.sync()` reflows during `wheel` events.
- `@gestures/react`: Preserved simultaneous combinator trees and active offsets across `useGesture()`/`useSurface()` re-renders, supported React 19 callback ref cleanups on `<GestureSurface>` (plus SVG tags), and narrowed `surfaceConfigEqual` so inline plugin callbacks do not trigger redundant reconciles.
- `@gestures/devtools`: Stripped prototype-pollution keys (including Unicode escapes) during JSONL parsing, restricted `parseDomTrace()` header detection to line 0, and replaced `DYNAMIC_VP_RE` with a linear-time regex.

## [0.0.1] - 2026-12-23

Initial public release of the `@gestures/*` package suite.

### Added

- **Pure Zero-DOM Engine (`@gestures/core`)**: Canonical 4-variant `InputFrame`, deterministic `GestureSession` FSM, declarative DAG combinators (`simultaneous`, `exclusive`, `sequence`, `race`) with cycle detection and contact seeding, `@gestures/core/algebra` helpers (`isCombinatorNode`, `mapGestureTree`, `compileGestureTree`), zero-alloc `VelocityEngine` (`lsq2Restricted`, `impulse`, `wlsq2Central`), Procrustes `MultiTouchGeometry`, surface `originX`/`originY` metrics, `enabled`/modifier options, and deterministic `createManualClock` test helpers (`@gestures/core/testing`).
- **Built-In Recognizers (`@gestures/recognizers`)**: `tap` (multi-tap, multi-finger, SC 2.5.2 abort), `hold` (two-stage highlight + hold), `pan` (smoothstep slop catch-up, sticky-rail axis lock + breakout, wheel/semantic parity, boundary yield), `swipe` (4-gate + velocity-displacement reversal abort + opt-in release-velocity mode + `sequence()` activation), `pinch`, `rotate`, `transform` (pre-clamped focal 2D camera with direct-pointer slop and velocity), `quickScale`, `edge` (safe-area-aware), `withPalmGuard` (`PalmGuard` with `90` px default `maxTouchDiameterPx`), and `asyncRecognizer`.
- **Analytical Physics (`@gestures/physics` & `@gestures/physics/motion`)**: Closed-form iOS exponential decay, monotone Android `OverScroller` spline with damped wall rebounds, hyperbolic rubber-band clamping, WWDC23 `(durationMs, bounce)` springs with precision options, 1D `OneEuroFilter` & vector-coupled 2D `OneEuroFilter2D`, pre-clamped focal camera transforms, dynamic `bounds` callbacks, `createMotion()` / `MotionController.zoomTo()`, and `withPhysics()`.
- **DOM & Browser Layer (`@gestures/dom`)**: Lean `attach()` / `attachSurface()` host with opt-in `AttachPlugin`s (`coordinatorPlugin`, `surfacePolicyPlugin`, `reducedMotionPlugin`, `viewportMetricsPlugin`, `inputGuardsPlugin`, `rafSchedulePlugin`, `selectionArbiterPlugin`, `viewportStabilizerPlugin`), unified sensors (`pointerSensor`, `trackpadSensor`, `webkitGestureSensor`, `forceTouchSensor`, `hoverSensor`, `pointerLockSensor`, `a11ySensor`), `DocumentCoordinator` (zero `stopPropagation()`), ref-counted `SurfacePolicy` (`touch-action`), CSS transform/zoom/writing-mode/3D-homography projectors (`@gestures/dom/projectors`), and browser helpers (`@gestures/dom/helpers`).
- **React Adapter (`@gestures/react`)**: React 18/19 bindings with `useSurface()`, declarative `<GestureSurface>`, and `@use-gesture`-compatible hooks (`useDrag`, `usePinch`, `useWheel`, `useMove`, `useHover`, `useScroll`, `useGesture`).
- **Diagnostics & Replay (`@gestures/devtools`)**: JSONL `TraceLog` serialization/replay (`@gestures/devtools/trace`), passive `DomTraceRecorder`, and WCAG/policy `auditSurface()` warnings.
- **Verification & Demos**: 10 standalone demo apps, cross-browser Playwright E2E tests (Chromium, Firefox, WebKit), 15,330+ randomized `fast-check` fuzz runs, SSR/tree-shaking/external-TypeScript package contract tests, and automated OIDC npm release workflow.
