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
