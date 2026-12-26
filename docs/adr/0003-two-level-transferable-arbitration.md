# Two-Level Arbitration: Static Algebra and Transferable Cross-Tree Coordinator

Pairwise cross-component `recognizeWith`/`requireFailure` delegates become $O(N^2)$ spaghetti, `stopPropagation()` breaks ancestor leak recovery and multi-touch escalation, and strictly monotonic ownership blocks boundary handoff and `1F→2F` escalation. We split arbitration into static intra-surface combinators (`simultaneous`, `exclusive`, `sequence`, `race`) compiled into a DFS-cycle-checked DAG evaluated in topological order, plus a per-document cross-tree `Coordinator` using Transferable Ownership (`observing → claimed → yielded | preempted`, with `denied` per round only).

## Considered Options
- Pure Flutter Arena (cannot natively compose simultaneous `pan + pinch + rotate`)
- UIKit pairwise delegates ($O(N^2)$ coupling across independent components)
- Strictly monotonic GTK state lattice (incompatible with voluntary boundary yield and 2F subtree escalation)

## Consequences
- Zero `stopPropagation()` anywhere in the library.
- Clean `carousel → bottom sheet → pinch canvas` nesting. Internal `DocumentCoordinator` (`packages/dom/src/coordinator.ts`, not exported from `@gestures/dom`) also exposes low-level `registerBarrier()` / `releaseBarrier()` (`'waiting-barrier'`, auto-released on surface disposal), which `coordinatorPlugin()` treats as a cancel rather than queueing and does not wire by default.
