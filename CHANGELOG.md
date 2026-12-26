# Changelog

All notable changes to `@gestures` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- `@gestures/react`: Split `use-gesture.ts` into focused internal modules (`react-recognizers.ts`, `config-equal.ts`, `gesture-binding.ts`, `stream-emitters.ts`, `dom-bindings.ts`) and grouped per-gesture state on `ElementGestureBinding`.
- `@gestures/recognizers` & `@gestures/dom`: Simplified recognizer `onFrame` handlers, policy synchronization, and coordinator boundary handoffs into smaller internal helpers.

### Performance

- `@gestures/core`: Reduced hot-path allocations in `GestureSession` dispatch and arbitration, refactored `VelocityEngine` to class `#private` fields with centered LSQ conditioning, and moved `sequence()` gating lookups to O(1) tables.
- `@gestures/physics`: Hoisted time-invariant spring ODE constants, cached dynamic `bounds()` resolution across axes in `MotionController.move()`, and lazily instantiated owned `MotionController` instances inside `withPhysics()`.
- `@gestures/dom`: Added ref-counted shared per-Document/per-Window hubs for `viewportMetricsPlugin`, `observeReducedMotion`, `observeDevicePixelRatio`, and `ResizeObserver`; made capture click suppression and page-visibility cancel listeners lazy; deduped trailing `lease.update()` calls in `surfacePolicyPlugin`; and avoided mid-drag layout reflows when `handle.update()` is called with an unchanged `projector`.
- `@gestures/recognizers`: Added a zero-allocation fast path in `PalmGuard.filterFrame()` when no palms are present and cached wrapper config/handler objects in `withPalmGuard` and `hold`.
- `@gestures/devtools`: Fast-pathed clean JSONL trace lines past `JSON.parse`'s prototype-pollution reviver while keeping strict key stripping for `__proto__`, `constructor`, `prototype`, and Unicode escapes.
- Tooling: Added a reproducible benchmark and brotli size harness (`pnpm run bench`), pruned orphaned `dist/` files in `scripts/build.mjs`, and strengthened `scripts/floor-guard.mjs`.

### Fixed

- `@gestures/core`: Deferred `requestCapture()` until post-`onEmit` arbitration approval (preventing denied or deferred surfaces from stealing native pointer capture), kept queued `exclusive()` slots deferred on semantic `'changed'` frames, fixed `GestureSession.dispatch({ kind: 'semantic', action: 'cancel' })` so idle `Escape` does not block native `<dialog>`/`[popover]` dismissal, kept out-of-band `ctx.emit()` calls (during live direct/indirect gestures, re-entrant dispatches, locked steps, or competing `race()`/`exclusive()` peers, including `'possible'` `exclusive()` blockers) from mutating slot FSM state or unlocking successors, tracked pending step unlocks per component in `#pendingUnlockSlots` so unrelated `sequence()` components still commit on the same frame, and hardened re-entrant `updateOptions()`/`dispose()` (including `#bindPlan` generation guards after `onDispose`) and `sequence()` relocking.
- `@gestures/recognizers`: Seeded multi-touch `pan({ pointers: >= 2 })` from `'idle'` on direct `move` for 1F→2F subtree escalation, fixed `withPalmGuard` deferral and pen preemption edge cases, applied residual indirect `end` deltas in `transform`, and aligned `suppressMiddleClickAutoscroll` across button-accepting recognizers.
- `@gestures/physics`: Fixed focal clamping and per-axis `rubberBand` (including hard-clamping `scale`/`rotationRad` for `rubberBand: 0`, negative, or non-finite bare values), handled mid-drag external `MotionController` swaps and `reducedMotion` syncing in `withPhysics()` via a `WeakMap` bridge, reconciled bounds per axis on `updateOptions()`, and fixed open-ended scale bounds and custom ticker clock rebasing.
- `@gestures/dom`: Extracted shared per-realm `trackDirectActivity()` across `coordinatorPlugin`, `surfacePolicyPlugin`, and `selectionArbiterPlugin`; gated `a11ySensor` keydown prevention on actual semantic commitment; fixed Windows AltGr stuck `CTRL_BIT`; added atomic `canClaim()` pre-checks for multi-epoch claims; ref-counted Safari `GestureEvent` state and session-scoped `captureCallbacks` across sibling handles; scoped right-drag `contextmenu` suppression cleanup to mouse/unspecified pointers; keyed `viewportStabilizerPlugin` shifts per session via `WeakMap` and avoided double-shifting global cancel frames while applying shifts before projection and clamping inside `pointerSensor` (keeping post-projection fallback only for synthetic non-DOM frames); guarded synthetic touch-guard and Safari wheel delta-time checks against negative timestamps; forwarded native `Event` to `onScrollEnd`; removed `signal` from public `ViewportStabilizerOptions`; and removed synchronous `projector.sync()` reflows during `wheel` events.
- `@gestures/react`: Preserved simultaneous combinator trees and active offsets across `useGesture()`/`useSurface()` re-renders, supported React 19 callback ref cleanups on `<GestureSurface>` (plus SVG tags), narrowed `surfaceConfigEqual` and `useSurfaceCore` updates, added signal-swap re-attach and abort detach, added missing `on*Cancel` handlers and per-gesture `enabled` forwarding, gated `wheel.idleMs` on active wheel handlers, fell back empty hover `pointerType` to `'unknown'`, forwarded native `scrollend` timestamps, and aligned wheel idle timeout with `trackpadSensor`.
- `@gestures/devtools`: Stripped prototype-pollution keys (including Unicode escapes) during JSONL parsing, restricted `parseDomTrace()` header detection to before the first parsed entry, tightened `isValidDirectContact()` validation, and replaced `DYNAMIC_VP_RE` with a linear-time regex.
- Site, playground, demos, harnesses & packaging: Fixed API search dialog contrast and WCAG landmark/group semantics, hardened demo lifecycle/cancel/a11y handling, switched W3C multi-finger compilation to lockstep tick columns with finger-ID reuse, validated `HarnessServer` request headers/payloads/timeouts, fixed CDP button bitmasks for mouse/pen, cleaned package exports and depcruise rules, and added `tsconfig.tests.json`.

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

[Unreleased]: https://github.com/jtangelder/gestures/compare/v0.0.1...HEAD
[0.0.1]: https://github.com/jtangelder/gestures/releases/tag/v0.0.1
