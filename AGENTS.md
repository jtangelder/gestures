# Agent Instructions

Read `CONSTRAINTS.md` and `docs/GLOSSARY.md` before writing code. Do not weaken `CONSTRAINTS.md` to make a change pass.

## Standing Rules

- **Zero-DOM purity:** `@gestures/core`, `@gestures/recognizers`, and `@gestures/physics` must compile cleanly under `tsconfig.pure.json` (`lib: ["ES2022"]`, no DOM globals) and have zero runtime dependencies.
- **No `stopPropagation()`:** Cross-tree arbitration flows through `Coordinator`, never `event.stopPropagation()`.
- **No hot-path reflows:** Never call `getBoundingClientRect()`, `getComputedStyle()`, or layout getters inside `pointermove` or `wheel`.
- **Browser support baseline:** Chrome/Edge ≥ 90, Firefox ≥ 90, Safari/iOS ≥ 15.0, with progressive feature detection for newer APIs (`scrollend`, `currentCSSZoom`, `hasUAVisualTransition`, `WheelEvent.momentum`).
- **TDD & atomic commits:** Write failing tests before implementing behavior; verify `pnpm run check:fast` and focused tests before each commit.
- **Preserve comments & constants:** Never remove explanatory inline comments, inline named constants into magic numbers, or obfuscate identifier names to save bundle bytes (`esbuild` strips comments and minifies local identifiers automatically). Describe browser, OS, and device quirks directly in plain terms without opaque external catalog codes.
- **Bundle size budgets are guidelines:** The brotli targets in `CONSTRAINTS.md` and `scripts/check-size.mjs` are a strong wish and indicator to keep bundles small, not a hard limit. Prefer keeping bundles lean, but never sacrifice correctness, readability, or meaningful performance wins to stay under a few bytes—adjust the target explicitly when a justified change crosses it.

## Engineering Philosophy

- **Trust TypeScript and developers:** Do not add defensive guards for impossible states or cases that never happen in real life (such as passing `NaN`/wrong types to typed internal APIs or mutating `readonly` outputs).
- **Elegance over complexity:** Prefer minimal, root-cause fixes, shared helpers, and simple state machines over layering extra flags, branching, or defensive sprawl. Keep hot paths lean and readable.
- **Real-world rigor:** Focus on genuine browser, OS, device, DOM, React, physics, and FSM failure modes backed by non-vacuous tests.

## Architecture & Package Map

- **`@gestures/core`** (`packages/core/src/`) — Pure ES2022 `GestureSession` FSM (`session.ts`, `session-arbitration.ts`), combinator algebra (`algebra.ts`: `simultaneous`, `exclusive`, `sequence`, `race`), canonical 4-variant `InputFrame` (`types.ts`), Procrustes `MultiTouchGeometry` (`geometry.ts`), and `VelocityEngine` (`velocity.ts`).
- **`@gestures/physics`** (`packages/physics/src/`) — Pure ES2022 analytical math (`spring.ts`, `decay.ts`, `rubber-band.ts`, `one-euro.ts`, `camera.ts`) and `@gestures/physics/motion` (`motion-controller.ts`, `with-physics.ts`).
- **`@gestures/recognizers`** (`packages/recognizers/src/`) — Pure ES2022 recognizers (`pan`, `pinch`, `rotate`, `transform`, `tap`, `hold`, `swipe`, `quick-scale`, `edge`), `PalmGuard`/`withPalmGuard` (`palm-guard.ts`), and `asyncRecognizer` (`async-adapter.ts`).
- **`@gestures/dom`** (`packages/dom/src/`) — `attach()`, `attachSurface()`, `DocumentCoordinator`, `DocumentDispatcher`, ref-counted `SurfacePolicy` (`policy*.ts`, `touch-action.ts`), sensors (`sensors/`: `pointer`, `trackpad`, `webkit-gesture`, `force-touch`, `hover`, `pointer-lock`, `a11y`), plugins (`plugins/`: `coordinator-plugin`, `surface-policy`, `viewport-metrics`, `input-guards`, `raf-schedule`), and projectors (`projectors/`).
- **`@gestures/react`** (`packages/react/src/`) — `useSurface()`, polymorphic `<GestureSurface>`, and high-level `useGesture()`/`useDrag()`/`usePinch()`/`useWheel()`/`useMove()`/`useHover()`/`useScroll()` (`use-gesture.ts`, `gesture-binding.ts`, `react-recognizers.ts`, `config-equal.ts`).
- **`@gestures/devtools`** (`packages/devtools/src/`) — Zero-PII JSONL trace serialization/replay (`trace-log.ts`), passive `DomTraceRecorder` (`dom-recorder.ts`), anomaly analyzer (`analysis.ts`), and `auditSurface` (`warnings.ts`).

## Reference & Research Pointers

- **Domain vocabulary:** `docs/GLOSSARY.md`
- **Real-device verification matrix:** `docs/real-device-matrix.md`
- **Research handbook (`docs/research/README.md`):**
  - Math, Procrustes, velocity & physics → `docs/research/part_1_foundations/02_math_algorithms_signal_processing.md`
  - CSS transforms, homography, `currentCSSZoom`, Pointer Lock → `docs/research/part_1_foundations/29_css_transforms_coordinate_geometry_and_pointer_lock.md`
  - HCI, WCAG 2.2 & Assistive Tech → `docs/research/part_1_foundations/03_gesture_taxonomy_hci_ergonomics_wcag.md`, `33_assistive_technology_and_screen_reader_touch_internals.md`
  - OS stacks, web standards, browser engines & quirks → `docs/research/part_2_os_and_native_stacks/` through `part_5_browser_quirks_and_trackpads/`
  - Frameworks, testing & diagnostics → `docs/research/part_6_toolkits_and_domains/`, `part_7_testing_security_and_cookbook/`

