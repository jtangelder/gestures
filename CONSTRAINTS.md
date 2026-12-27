# Constraints

Last reviewed: 2026-12-27

## Floor (always enforced)

- No suppression comments: `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `eslint-disable`, `v8`/`c8`/`istanbul ignore`
- No unimplemented stubs: `throw new Error("Not implemented")`, empty `catch {}` without explicit guard comment
- No skipped or focused tests (`.skip`, `.only`, `.todo`, `.fixme`, `.skipIf`, `.runIf`) or deleted tests without an explicit reason in the commit message
- Preserve code clarity: never strip inline explanatory comments, inline named constants into magic numbers, or abbreviate descriptive identifiers under the guise of bundle-size optimization (minification strips comments and mangles local identifiers at build time)
- No secrets in source
- This file does not get weakened to make a change pass

## Enforced with Numbers

| Dimension | Rule | Checked by | Runs at |
| :--- | :--- | :--- | :--- |
| Floor | Zero suppressions, stubs, skipped tests, or secrets | `node scripts/floor-guard.mjs` | every edit, CI |
| Types | Zero TypeScript errors (incl. strict ES2022 zero-DOM pure check) | `pnpm run typecheck` | every edit, CI |
| Lint | Zero ESLint errors or warnings | `pnpm run lint` | every edit, CI |
| Architecture | Strictly acyclic capability graph; zero DOM imports in `core`/`recognizers`/`physics` | `pnpm run depcruise` | every edit, CI |
| Browser Support | Chrome/Edge ≥ 90, Firefox ≥ 90, Safari/iOS ≥ 15.0 (2021), Android ≥ 5.0 (2014), Node ≥ 18 (published packages) / Node ≥ 22 (monorepo dev); Pointer Events L2 baseline with progressive L3/L4 & newer API detection | `pnpm run check:compat` (src) & `pnpm run test:package` (dist) | every edit, CI |
| Coverage | Lines ≥ 85%; `core` & `physics` branch coverage ≥ 90% | `pnpm run test:coverage` | task end, CI |
| Bundle Size *(guideline)* | Soft targets / indicators to keep packages small (not hard limits — never trade correctness, clarity, or real perf wins for bytes): `core ≤ 5.80 KB`, `physics ≤ 1.80 KB`, `physics (motion) ≤ 6.10 KB`, `dom (base+pointer, external core) ≤ 4.90 KB`, `dom (+trackpad+webkit, external core) ≤ 7.50 KB`, minimal app (`core+pointer+pan+tap`) `≤ 15.20 KB` brotli | `pnpm run check:size` | task end, CI |
| Performance / INP | Zero forced reflows in LoAF (`forcedStyleAndLayoutDuration === 0`); hot-path `< 0.2 ms/move` mean | `pnpm run test:e2e` | CI |
| Property Fuzz | 15,850+ randomized interleaved input/cancel/blur/dispose streams with zero invariant violations | `pnpm run test:fuzz` | CI |
| Dependencies | Zero external runtime dependencies across all packages; zero high/critical dev vulnerabilities | `node scripts/check-deps.mjs` | CI |

## Exceptions

| ID | Rule | Path | Reason | Owner | Expires |
| :--- | :--- | :--- | :--- | :--- | :--- |
| *(none)* | — | — | — | — | — |
