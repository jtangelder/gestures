# Agent Instructions

Read `CONSTRAINTS.md`, `SPEC.md`, and `docs/GLOSSARY.md` before writing code. Do not weaken `CONSTRAINTS.md` to make a change pass.

## Standing Rules

- **Zero-DOM purity:** `@gestures/core`, `@gestures/recognizers`, and `@gestures/physics` must compile cleanly under `tsconfig.pure.json` (`lib: ["ES2022"]`, no DOM globals) and have zero runtime dependencies.
- **No `stopPropagation()`:** Cross-tree arbitration flows through `Coordinator`, never `event.stopPropagation()`.
- **No hot-path reflows:** Never call `getBoundingClientRect()`, `getComputedStyle()`, or layout getters inside `pointermove` or `wheel`.
- **Browser support baseline:** Chrome/Edge ≥ 114, Firefox ≥ 114, Safari/iOS ≥ 16.4, with progressive feature detection for newer APIs (`scrollend`, `currentCSSZoom`, `hasUAVisualTransition`, `WheelEvent.momentum`).
- **TDD & atomic commits:** Write failing tests before implementing behavior; verify `pnpm run check:fast` and focused tests before each commit.
