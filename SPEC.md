# Spec: @gestures — Modern Web Gesture Engine — V1

Status: approved (2026-12-12, single-model adversarial review reconciled; cross-model review skipped by user)

## Objective

Build a greenfield, zero-legacy, modular TypeScript web gesture library providing unified, 120–240 Hz, compositor-friendly, WCAG 2.2 AA-ready gesture recognition across modern touchscreens, laptop/tablet trackpads, active styluses, mice, and assistive inputs — architected around a pure ES2022 zero-DOM microkernel (`@gestures/core`) with pluggable sensors, projectors, recognizers, analytical physics, and diagnostics.

## Tech Stack

- TypeScript 5.8+ (`strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, pure `ES2022` check for DOM-free packages)
- Pure ESM (`"type": "module"`, `"sideEffects": false`) in a pnpm workspace monorepo
- Zero runtime dependencies across all packages
- Build: `tsc -b` + `esbuild` via `scripts/build.mjs` (ESM + `.d.ts`)
- Testing: `Vitest` + `@vitest/coverage-v8` + `fast-check` + `happy-dom` + `Playwright` (Chromium + CDP multi-touch)
- Quality: ESLint flat config, `dependency-cruiser`, custom `scripts/check-size.mjs` (brotli budgets), `scripts/floor-guard.mjs`

## Commands

```bash
pnpm run check:fast      # floor-guard && typecheck && lint && depcruise
pnpm run test:unit       # vitest run
pnpm run test:coverage   # vitest run --coverage
pnpm run test:fuzz       # vitest run tests/fuzz
pnpm run build           # build all workspace packages
pnpm run check:size      # enforce per-package brotli budgets
pnpm run test:e2e        # playwright test (Chromium + CDP + LoAF)
pnpm run check:full      # check:fast && test:coverage && test:fuzz && build && check:size && test:e2e
```

## Project Structure

- `packages/core` — `@gestures/core` (pure ES2022, zero DOM; subpaths `/velocity`, `/geometry`, `/testing`)
- `packages/recognizers` — `@gestures/recognizers` (pure ES2022, zero DOM)
- `packages/physics` — `@gestures/physics` (pure ES2022, zero DOM; millisecond-standardized kinematics)
- `packages/dom` — `@gestures/dom` (browser ingestion, coordinator, policy, sensors, `attach`/`attachSurface`, plus `/projectors` and `/helpers`)
- `packages/devtools` — `@gestures/devtools` (passive `DomTraceRecorder`, `auditSurface`, plus pure-Node `/trace` JSONL replay & anomaly analysis)
- `tests/{fuzz,e2e,traces}` — property fuzzers, Playwright/CDP E2E, golden traces
- `docs/{GLOSSARY.md,adr/,real-device-matrix.md}` — domain language, ADRs, Tier-4 device protocol

## Confirmed V1 Design Decisions

- Horizontal `pan` defaults to strict `touch-action: pan-y` (preserving iOS WebKit Layer 2 `== PanY` diagonal isolation `W21`), with opt-in `preservePinchZoom: true` (`pan-y pinch-zoom`). Both `quickScale()` and `sequence()` (e.g. `sequence(hold(), pan())`, `sequence(tap(), pan())`) automatically keep native scrolling unlocked while idle (`quickScale()` holds `manipulation` until Tap #1 lifts; `sequence()` merges only unlocked steps into `session.policy` and pairs locked steps with an active-only element-scoped `touchmove` guard for same-touch handoffs across `W25`). Opt-in `touchActionMode: 'pan-y'` (or `'pan-x'`) keeps the page's scroll axis unlocked even on `pinch()`/`rotate()` surfaces by pairing `touch-action: pan-y` with an element-scoped conditional touch guard (`preventDefault()` only on 2+ fingers, active continuous gestures, or Tap #2 moves).
- All 5 V1 packages (`core`, `recognizers`, `physics`, `dom`, `devtools`) are framework-agnostic; `attach()` (defaulting to `[pointerSensor()]`) and batteries-included `attachSurface()` plug directly into any UI framework lifecycle without wrapper packages.
- Continuous recognizers expose `onStart`, `onChange` (fires on both `'began'` right after `onStart` and `'changed'`), `onEnd`, and `onCancel`; discrete recognizers expose `onRecognize` and `onCancel`.
- Canonical units: CSS px, monotonic ms (`DOMHighResTimeStamp`, including `@gestures/physics` `*Ms` durations/times), velocity in `px/s`, angles in CW radians from `+X`.

## Boundaries

- **Always:** Enforce zero DOM imports in `core`/`recognizers`/`physics`; run `check:fast` + tests before committing; restore exact prior inline styles + `!important` on `dispose()`; propagate `isTrusted`.
- **Ask first:** Adding any runtime dependency; breaking public `core` contracts; relaxing `CONSTRAINTS.md` budgets.
- **Never:** Suppress checks (`@ts-ignore`, `eslint-disable`), call `stopPropagation()`, attach global `{ passive: false }` listeners, emit unguarded `pan-left/right/up/down` or standalone `pinch-zoom`, or force layout inside `pointermove`/`wheel`.

## Success Criteria

1. `core`, `recognizers`, and `physics` pass `tsconfig.pure.json` (`lib: ["ES2022"]`, zero DOM globals) and have zero runtime dependencies.
2. Bundle budgets pass: `core ≤ 3.6 KB`, `physics ≤ 1.6 KB`, `dom (base+pointer) ≤ 3.9 KB`, `dom (+trackpad+webkit) ≤ 5.8 KB`, minimal app (`core + pointer + pan + tap`) `≤ 11.2 KB` brotli.
3. 1,000-move hot-path benchmark `< 0.2 ms/move` mean and LoAF `forcedStyleAndLayoutDuration === 0`.
4. All Tier-1 unit + replay + 10,000-run `fast-check` property fuzz tests + Tier-2 Playwright/CDP E2E tests pass with zero skipped tests.
5. Same built-in recognizers work across direct touch/stylus/mouse, trackpad wheel/Safari GestureEvent, and WCAG 2.2 `A11ySensor` / `handle.trigger()`.

## Out of Scope (Deferred to V2)

- `@gestures/template` (`$Q`/Protractor), `@gestures/ml` (quantized Int8 MLP + Worker bridge), `@gestures/xr`, `@gestures/tuio`, native Kotlin/Swift WebView SDKs, `<gesture-surface>` Custom Element.
