# `@gestures`

Stop fighting broken Safari trackpad pinch, hijacked mobile scrolling, stolen button clicks inside draggable cards, `pointermove` layout thrashing, and impossible-to-reproduce iPad bugs. `@gestures` unifies touchscreens, trackpads, active styluses, mice, Pointer Lock, and WCAG 2.2 AA keyboard/screen-reader inputs around one pure ES2022 zero-DOM engine — with zero runtime dependencies and zero `stopPropagation()`.

## When to use `@gestures` vs. alternatives

| Tool | Best fit | Where it falls short vs. `@gestures` |
| --- | --- | --- |
| **Native CSS (`scroll-snap`, Overflow 5)** | Simple 1D carousels & paged lists | No 2D pan/pinch/rotate, no `hold -> drag` handoff, no custom physics or multi-recognizer state machines. **Prefer CSS when 1D native scroll is enough.** |
| **Hammer.js** | Legacy apps already on Hammer | Built around old Touch/Mouse heuristics; unmaintained; no trackpad pinch/rotate, stylus palm guard, `touch-action` lattice, or WCAG 2.2 parity. See [migration guide](docs/guides/migrating-from-hammer.md). |
| **`@use-gesture`** | Quick React hook bindings | Hook-centric rather than framework-agnostic; limited cross-tree arbitration, no `sequence(hold, pan)` contact handoff, no deterministic JSONL replay. **`@gestures/react` includes compatible hooks** (`useDrag`, `usePinch`, `useWheel`, `useMove`, `useHover`, `useScroll`, `useGesture`). See [migration guide](docs/guides/migrating-from-use-gesture.md). |
| **`interact.js`** | Classic DOM drag/drop & resize boxes | Heavier DOM-first model; not designed around composable multi-touch physics, Safari `GestureEvent`, or zero-DOM headless testing. |
| **Motion / Framer Motion** | Full React animation & layout suites | Great if you already ship Motion for layout/exit transitions; `@gestures` stays lighter, framework-agnostic, and focused on input correctness. |
| **`@gestures`** | Canvases, maps, bottom sheets, carousels, editors, timelines, audio mixers, stylus/trackpad apps | Currently `0.1.0` (pre-`1.0.0` manual hardware matrix pending in [real-device-matrix.md](docs/real-device-matrix.md)). |

## Guides, Deep Dives & Demos

- **Migration & workflow guides:** [Migrating from Hammer.js](docs/guides/migrating-from-hammer.md) · [Migrating from `@use-gesture`](docs/guides/migrating-from-use-gesture.md) · [Recording & replaying device bugs (`@gestures/devtools`)](docs/guides/debugging-and-replay.md)
- **Engineering deep dives:** [Deferred pointer capture](docs/notes/deferred-pointer-capture.md) · [Tick-1 wheel interception & `deltaMode`](docs/notes/tick1-wheel-and-deltamode.md) · [CSS `zoom`, `perspective()`, & 3×3 homography](docs/notes/css-zoom-and-3d-homography.md)
- **Live demos & source:** [Interactive Playground](https://jorik.dev/gestures/playground.html) · [10 Real-Life Demos](https://jorik.dev/gestures/demos/index.html) ([source](tests/demos/)): photo lightbox, swipeable card deck, kanban board, stylus inking canvas, bottom sheet + edge drawer, inbox list, 3D CAD viewport, infinite whiteboard, video timeline, and multi-touch audio mixer.

## Packages

| Package | Runtime | Description |
| --- | --- | --- |
| [`@gestures/core`](packages/core) | Pure ES2022 (zero DOM) | Canonical 4-variant `InputFrame`, DAG composition algebra (`simultaneous`, `exclusive`, `sequence`, `race`), `GestureSession` (`GestureSnapshot`), plus tree-shakeable subpaths `@gestures/core/algebra` (`isCombinatorNode`, `mapGestureTree`, `compileGestureTree`), `@gestures/core/velocity` (`VelocityEngine`, `lsq2Restricted`, `impulse`, `wlsq2Central`), `@gestures/core/geometry` (`MultiTouchGeometry`, `projectLogicalAxes`, `normalizeStylusContact`), and `@gestures/core/testing` (`createManualClock`, `createDirectContact`, `compileGestureTree`) |
| [`@gestures/recognizers`](packages/recognizers) | Pure ES2022 (zero DOM) | Built-in `tap`, `hold`, `pan`, `swipe` (`mode: 'strict' \| 'fling'`), `pinch`, `rotate`, `transform`, `quickScale`, `edge`, `PalmGuard` / `withPalmGuard`, and `asyncRecognizer` |
| [`@gestures/physics`](packages/physics) | Pure ES2022 (zero DOM) | Millisecond-standardized analytical iOS exponential decay & boundary collision, Android `OverScroller` spline, clamped hyperbolic `rubberBand`/`rubberBandInverse`, pre-clamped focal camera `applyFocalTransform`, WWDC23 `(durationMs, bounce)` `Spring`, 1D & vector-coupled 2D 1€ filters (`OneEuroFilter`, `OneEuroFilter2D`), plus `@gestures/physics/motion` (`withPhysics`, `createMotion` with dynamic `bounds` & `zoomTo()`) |
| [`@gestures/dom`](packages/dom) | Browser DOM | Single per-`Document` lazy `DocumentDispatcher`, lean `attach()` (defaults to `[pointerSensor()]`) & batteries-included `attachSurface()`, re-exported combinators, `computeTouchAction` / `TouchActionMode`, opt-in `AttachPlugin`s (`standardPlugins()`, `coordinatorPlugin()`, `surfacePolicyPlugin()`, `rafSchedulePlugin()`, `reducedMotionPlugin()`, `viewportMetricsPlugin()`, `inputGuardsPlugin()`, `selectionArbiterPlugin()`, `viewportStabilizerPlugin()`), hardened sensors, plus `@gestures/dom/projectors` (`viewportProjector`, `elementProjector`, `planarHomographyProjector`, `contentRectProjector`) and `@gestures/dom/helpers` (`createDelegatedInkBridge`, WAAPI/dismiss/keyboard helpers) |
| [`@gestures/react`](packages/react) | React ≥ 18 | Optional React 18/19 adapter providing `useSurface()`, declarative `<GestureSurface>`, and `@use-gesture`-compatible hooks (`useDrag`, `usePinch`, `useWheel`, `useMove`, `useHover`, `useScroll`, `useGesture`) |
| [`@gestures/devtools`](packages/devtools) | Browser / Node | Passive `DomTraceRecorder`, 20-check WCAG 2.2 / `touch-action` / viewport / selection / stylus `auditSurface()`, and pure-Node `@gestures/devtools/trace` for zero-PII JSONL `TraceLog` replay and 13-rule DOM anomaly analysis (`parseDomTrace`, `analyzeAnomalies`) |

## Quick Start

Install two packages for browser apps (`@gestures/dom` re-exports the combinators):

```bash
pnpm add @gestures/dom @gestures/recognizers
```

`attachSurface()` wires `standardSensors()` and `standardPlugins()` automatically and returns a tiny handle (`update()`, `adopt()`, `trigger()`, `dispose()`) that plugs directly into Vanilla TypeScript, Vue, Svelte, or any UI framework lifecycle with no adapter required. Using React 18/19? Install [`@gestures/react`](packages/react) for `useSurface()`, `<GestureSurface>`, and `@use-gesture`-compatible hooks (`useDrag`, `usePinch`, `useWheel`, `useMove`, `useHover`, `useScroll`, `useGesture`). For ultra-minimal pointer-only bundles, call `attach()` directly (defaults to `[pointerSensor()]`).

```ts
import { attachSurface, exclusive, rafSchedulePlugin, simultaneous } from '@gestures/dom';
import { pan, pinch, tap } from '@gestures/recognizers';

const ac = new AbortController();

const handle = attachSurface(canvasEl, {
  plugins: [rafSchedulePlugin()], // coalesces continuous onChange to same-frame rAF; keeps start/end/tap/semantic sync
  signal: ac.signal,
  gestures: [
    simultaneous(
      pan({ axis: 'both', onChange: (e) => camera.pan(e.deltaX, e.deltaY) }),
      pinch({ onChange: (e) => camera.zoomAt(e.deltaScale, e.focalX, e.focalY) }),
    ),
    exclusive(
      tap({ taps: 2, onRecognize: () => camera.reset() }),
      tap({ taps: 1, onRecognize: (e) => camera.selectAt(e.x, e.y) }),
    ),
  ],
});

// Update callbacks/options in place mid-drag without tearing down active state:
handle.update({ gestures: nextGestures });

// Programmatic WCAG 2.2 semantic control (timeStamp & isTrusted default automatically):
handle.trigger({ action: 'zoom', scaleFactor: 1.25 });
```

### Sequencing Gestures (`sequence`)

Use `sequence(...)` to chain gestures seamlessly within a single contact — for example, **long-press-to-drag**, where holding lifts a card and immediately hands the active finger over to `pan()` without lifting it (preventing accidental drags from quick taps or brushes; use `axis: 'x'` or `touchActionMode: 'manual'` if the card also needs native vertical touch scrolling):

```ts
import { attachSurface, sequence } from '@gestures/dom';
import { hold, pan } from '@gestures/recognizers';

const clearState = () => cardEl.classList.remove('pressing', 'lifted');

attachSurface(cardEl, {
  gestures: [
    sequence(
      hold({
        delayMs: 300,
        onHighlight: () => cardEl.classList.add('pressing'),
        onStart: () => cardEl.classList.add('lifted'),
        onEnd: clearState,
        onCancel: clearState,
      }),
      pan({
        axis: 'both',
        onChange: (e) => cardEl.style.setProperty('--drag', `${e.totalX}px, ${e.totalY}px`),
        onEnd: clearState,
        onCancel: clearState,
      }),
    ),
  ],
});
```

When `hold` activates at 300 ms, `sequence()` unlocks `pan` and seeds it with the already-down contact (bypassing drag slop), so movement begins immediately on the next frame. `onChange` fires on both initial activation (`'began'`) and every subsequent update (`'changed'`), so you don't need to duplicate transform code across `onStart` and a move handler.

### Adding Physics (`withPhysics`)

Import `withPhysics` and `createMotion` from `@gestures/physics/motion` to wrap any recognizer or combinator tree with rubber-band overscroll, iOS/Android fling decay, analytical wall bounce, snap detents, and WWDC23 springs — without writing manual `requestAnimationFrame` loops:

```ts
import { attachSurface, simultaneous } from '@gestures/dom';
import { createMotion, withPhysics } from '@gestures/physics/motion';
import { pan, pinch } from '@gestures/recognizers';

const motion = createMotion({
  bounds: { x: [-200, 200], scale: [0.5, 3] },
  onUpdate: ({ x, y, scale }) => {
    cardEl.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${scale})`;
  },
});

attachSurface(canvasEl, {
  gestures: withPhysics(simultaneous(pan(), pinch()), motion),
});

// Drive the same spring & decay loop imperatively:
resetBtn.onclick = () => motion.animateTo({ x: 0, y: 0, scale: 1 });
```

## Architecture Highlights

- **Zero-DOM Pure Kernel:** `@gestures/core`, `@gestures/physics`, and `@gestures/recognizers` compile under `lib: ["ES2022"], types: []` and have zero runtime dependencies.
- **Zero `stopPropagation()`:** Cross-surface arbitration runs through a per-`ownerDocument` transferable `DocumentCoordinator` supporting capture barriers, voluntary `yieldBoundary()` handoffs, and 1F→2F subtree escalation.
- **Compositor-First & Zero Hot-Path Reflows:** Lazy global listeners arm only while contacts `> 0`, deferred post-slop `setPointerCapture()` preserves child `<button>` clicks and `popover="auto"` light-dismiss, and horizontal `pan` defaults to strict `touch-action: pan-y` (with opt-in `preservePinchZoom: true` for WCAG 1.4.4).
- **Hardened Across 125+ Browser Quirks:** Covers desktop post-drag click suppression, Shift+Wheel, 8000 Hz coalesced bucketing, VoiceOver/TalkBack virtual click deduplication, text selection & touch-handle arbitration, virtual keyboard viewport stabilization, Apple Pencil USB-C / resting-palm deferral / `navigator.ink`, cross-realm `adopt()` / `moveBefore()`, and letterboxed streaming `contentRectProjector()`.

### Native CSS Overflow 5 vs. `@gestures`

For simple 1D snap carousels or paged lists that only need native inertial scrolling, prefer native CSS (`overflow-x: auto`, `scroll-snap-type`, and progressive CSS Overflow 5 `::scroll-button()` / `::scroll-marker` where supported) so the browser compositor handles scrolling with zero JS. Reach for `@gestures` when you need 2D pan/pinch/rotate canvases, focal zoom, cross-device trackpad/stylus/mouse unification, sequenced or exclusive multi-recognizer state machines (`sequence(hold, pan)`, `exclusive(dblTap, tap)`), spring physics, Pointer Lock, or programmatic WCAG 2.2 semantic triggers.

## Development & Verification

```bash
pnpm run check:fast      # floor-guard, check:compat, tsc -b, eslint, dependency-cruiser
pnpm run check:deps      # zero external runtime deps + pnpm audit (--audit-level=high)
pnpm run test:coverage   # Vitest unit, DOM, Node harness & 120 Hz perf suite with v8 coverage
pnpm run test:fuzz       # fast-check property fuzzing (multi-modal TraceAction IR + oracle)
pnpm run build           # build all 6 ESM + .d.ts packages
pnpm run check:size      # brotli bundle budget verification
pnpm run test:package    # published ESM/SSR, tree-shaking & external NodeNext/Bundler .d.ts suite
pnpm run test:e2e        # Playwright (Chromium, Firefox, WebKit) quirks, demos & Chromium CDP/LoAF suite
pnpm run test:fuzz:cdp   # Chromium CDP real-browser fuzz suite only
pnpm run test:ios        # Real iOS Safari / remote W3C WebDriver suite (requires Appium or IOS_WEBDRIVER_URL)
```
