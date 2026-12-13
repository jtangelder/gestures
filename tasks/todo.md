# Tasks: @gestures V1

## Phase 1: Foundation & Pure Core
- [x] Task 1: Scaffold pnpm monorepo, strict TS (`pure` vs `dom`), ESLint, depcruise, size-limit, floor-guard, Vitest
- [x] Task 2: Implement `@gestures/core` canonical `InputFrame` contracts, `Clock`/`Scheduler`, and `VelocityEngine`
- [x] Task 3: Implement `@gestures/core` `MultiTouchGeometry` (Anchor Rebase, RMS span, $O(N)$ 2D Procrustes, unwrap)
- [x] Task 4: Implement `@gestures/core` `Algebra` (`simultaneous`, `exclusive`, `sequence`, `race` + DFS cycle check) & `GestureSession`

### Checkpoint 1: Pure Core Verified
- [x] `core` compiles under `ES2022` (zero DOM), passes unit tests (98.4% line coverage), kernel 2.63 KB brotli

## Phase 2: Pure Built-In Recognizers
- [x] Task 5: Implement `tap` (multi-tap, SC 2.5.2 abort, touch/mouse ITI) & `hold` (two-stage highlight + hold)
- [x] Task 6: Implement `pan` (smoothstep catch-up, sticky-rail, Tick-#1 wheel, logical axes, boundary yield) & `swipe` (4-gate + reversal abort)
- [x] Task 7: Implement `pinch`, `rotate`, `transform`, & `quickScale` (direct + indirect + semantic)
- [x] Task 8: Implement `edge`, `PalmGuard`, & `AsyncRecognizerAdapter`

## Phase 3: Pure Math Physics Companion
- [x] Task 9: Implement analytical iOS decay, Android spline, clamped hyperbolic rubber-band + inverse, & focal camera clamp
- [x] Task 10: Implement analytical WWDC23 `(duration, bounce)` `Spring` & vector-coupled 2D 1€ filter

### Checkpoint 2: Pure Packages Complete
- [x] `core`, `recognizers`, `physics` pass pure ES2022 checks, unit tests, coverage ≥ 90%, and bundle budgets

## Phase 4: DOM Dispatcher, Coordinator, Policy & Sensors
- [x] Task 11: Implement per-`Document` lazy `DocumentDispatcher` & `BrowserPointerSensor`
- [x] Task 12: Implement transferable per-`Document` `Coordinator` (barriers, claims, `yieldBoundary`, `1F→2F` escalation)
- [x] Task 13: Implement ref-counted `SurfacePolicy` stack (`touch-action`, selection/callout/DnD/IME guards)
- [x] Task 14: Implement `TrackpadWheelSensor`, `WebKitGestureSensor`, `ForceTouchSensor`, & `PointerLockSensor`
- [x] Task 15: Implement `attach()`, `GestureHandle` (`update`/`trigger`/`dispose`), `rAF` flush, `prefers-reduced-motion`, & WAAPI helper

### Checkpoint 3: DOM Engine Operational
- [x] Unit tests (84/84) + `check:fast` green (bundle size optimization deferred to post-Phase-6 review; physics 1.35 KB PASS)

## Phase 5: Projectors, WCAG 2.2 A11y & DevTools
- [x] Task 16: Implement `ViewportProjector`, `PlanarHomographyProjector` (3×3 adjugate + `currentCSSZoom`), & non-reflecting `WritingModeProjector`
- [x] Task 17: Implement `A11ySensor` (AT click dedup + keyboard nudge/zoom/rotate wiring)
- [x] Task 18: Implement `@gestures/devtools` (`TraceLog` JSONL replay + passive `DomTraceRecorder` + 10 anomaly detectors + dev warnings)

### Checkpoint 4: Cross-Browser & INP E2E
- [x] Playwright + CDP multi-touch, Shadow DOM, OOPIF, popover, and LoAF zero-reflow tests green

## Phase 6: Framework Adapters, Fuzzing & Release Hardening
- [x] Task 19: Implement `@gestures/react`, `@gestures/vue`, & `@gestures/svelte` adapters
- [x] Task 20: Implement `@gestures/solid`, `@gestures/angular`, & `@gestures/lit` adapters
- [x] Task 21: Implement 10,000-run `fast-check` fuzzer (`T41`), CI workflow, `README.md`, & `docs/real-device-matrix.md`

### Checkpoint 5: Release Candidate Gate
- [x] `check:fast`, `check:deps`, `test:coverage` (97/97, 89.0% lines, `core` 90.7% branch, `physics` 100%), `test:fuzz` (10,000/10,000), `build` (11/11), and `test:e2e` (4/4 Chromium CDP + LoAF) all pass with zero errors and zero suppressions
- [ ] Bundle size budget decision (`check:size`): `@gestures/physics` passes (1.35 / 1.60 KB); full hardened `core` (4.91 KB), `dom` (5.17 / 6.33 KB), and minimal app (11.65 KB) awaiting user decision on `CONSTRAINTS.md` budget update vs. lite split
