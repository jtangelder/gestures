# Implementation Plan: @gestures V1

Source spec: `SPEC.md` · Capability map: `spec/capability-map.md` · Constraints: `CONSTRAINTS.md`

## Overview

Implement all 6 V1 package groups (`core`, `recognizers`, `physics`, `dom`, `devtools`, `adapters`) in vertical, TDD-verified slices on the clean orphan branch `greenfield-v1` (keeping `main` untouched).

## Phases & Checkpoints

- **Phase 1 (Tasks 1–4):** Monorepo scaffold, pure `core` contracts, `VelocityEngine`, `MultiTouchGeometry`, `Algebra` & `GestureSession` → **Checkpoint 1** (`core` pure ES2022, ≥ 90% branch coverage, ≤ 2.8 KB brotli).
- **Phase 2 (Tasks 5–8):** Pure `recognizers` (`tap`, `hold`, `pan`, `swipe`, `pinch`, `rotate`, `transform`, `quickScale`, `edge`, `PalmGuard`, `AsyncRecognizerAdapter`).
- **Phase 3 (Tasks 9–10):** Pure `physics` (iOS decay, Android spline, clamped hyperbolic rubber-band, focal camera, WWDC23 spring, 2D 1€ filter) → **Checkpoint 2** (all pure packages verified + headless fuzzing).
- **Phase 4 (Tasks 11–15):** `dom` per-Document `DocumentDispatcher`, `BrowserPointerSensor`, transferable `Coordinator`, ref-counted `SurfacePolicy`, `TrackpadWheelSensor`/`WebKitGestureSensor`/`ForceTouchSensor`/`PointerLockSensor`, `attach()`/`GestureHandle`/motion → **Checkpoint 3** (DOM engine + bundle budgets green).
- **Phase 5 (Tasks 16–18):** Projectors (`viewport`, 3×3 `planarHomography`, non-reflecting `writingMode`), `A11ySensor`, `@gestures/devtools` (`TraceLog` + passive `DomTraceRecorder` + dev warnings) → **Checkpoint 4** (Playwright + CDP + LoAF E2E green).
- **Phase 6 (Tasks 19–21):** Thin adapters (`react`, `vue`, `svelte`, `solid`, `angular`, `lit`), 10k `fast-check` fuzzing, CI workflow, Tier-4 real-device matrix → **Checkpoint 5** (full `check:full` green, Definition of Done met).

Tasks are tracked in `tasks/todo.md`.
