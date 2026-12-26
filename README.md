# `@gestures`

A zero-dependency TypeScript gesture library for touch, trackpads, styluses, mice, Pointer Lock, and keyboard/screen-reader input. The core state machine is pure ES2022 with no DOM dependency, and cross-surface arbitration runs through a document coordinator without calling `stopPropagation()`.

## Guides, Deep Dives & Demos

- Migration & debugging: [API Reference](https://jorik.dev/gestures/api/) · [Migrating from Hammer.js](docs/guides/migrating-from-hammer.md) · [Migrating from `@use-gesture`](docs/guides/migrating-from-use-gesture.md) · [Recording & replaying device bugs (`@gestures/devtools`)](docs/guides/debugging-and-replay.md)
- Engineering notes: [Deferred pointer capture](docs/notes/deferred-pointer-capture.md) · [Tick-1 wheel interception & `deltaMode`](docs/notes/tick1-wheel-and-deltamode.md) · [CSS `zoom`, `perspective()`, & 3×3 homography](docs/notes/css-zoom-and-3d-homography.md)
- Live demos: [Interactive Playground](https://jorik.dev/gestures/playground.html) · [10 Real-Life Demos](https://jorik.dev/gestures/demos/index.html) ([source](tests/demos/)): photo lightbox, swipeable card deck, kanban board, stylus inking canvas, bottom sheet + edge drawer, inbox list, 3D CAD viewport, infinite whiteboard, video timeline, and multi-touch audio mixer.

## Packages

| Package | Runtime | Description |
| --- | --- | --- |
| [`@gestures/core`](packages/core) | Pure ES2022 (no DOM) | `InputFrame` types, `GestureSession` FSM, combinators (`simultaneous`, `exclusive`, `sequence`, `race`), plus subpaths `/algebra`, `/velocity`, `/geometry`, and `/testing` |
| [`@gestures/recognizers`](packages/recognizers) | Pure ES2022 (no DOM) | `tap`, `hold`, `pan`, `swipe`, `pinch`, `rotate`, `transform`, `quickScale`, `edge`, `PalmGuard` / `withPalmGuard`, and `asyncRecognizer` |
| [`@gestures/physics`](packages/physics) | Pure ES2022 (no DOM) | Analytical iOS decay, Android `OverScroller` spline, hyperbolic rubber-band clamping, focal camera math, `(durationMs, bounce)` `Spring`, 1D/2D `OneEuroFilter`, plus `/motion` (`createMotion`, `withPhysics`) |
| [`@gestures/dom`](packages/dom) | Browser DOM | `attach()`, `attachSurface()`, `coordinatorPlugin()`, `surfacePolicyPlugin()` (`touch-action`), sensors, opt-in plugins, plus `/projectors` and `/helpers` |
| [`@gestures/react`](packages/react) | React ≥ 18 | `useSurface()`, `<GestureSurface>`, and `@use-gesture`-compatible hooks (`useDrag`, `usePinch`, `useWheel`, `useMove`, `useHover`, `useScroll`, `useGesture`) |
| [`@gestures/devtools`](packages/devtools) | Browser / Node | `DomTraceRecorder`, `auditSurface()` warnings, and pure-Node `/trace` JSONL replay & anomaly analysis |

## Quick Start

Install two packages for browser apps (`@gestures/dom` re-exports the combinators):

```bash
pnpm add @gestures/dom @gestures/recognizers
```

`attachSurface()` wires `standardSensors()` and `standardPlugins()` by default and returns a handle (`update()`, `adopt()`, `trigger()`, `dispose()`) that works directly with vanilla TypeScript, Vue, Svelte, or any framework lifecycle. For React 18/19, [`@gestures/react`](packages/react) adds `useSurface()`, `<GestureSurface>`, and `@use-gesture`-compatible hooks. For minimal pointer-only bundles, call `attach()` directly (defaults to `[pointerSensor()]`).

```ts
import { attachSurface, exclusive, rafSchedulePlugin, simultaneous } from '@gestures/dom';
import { pan, pinch, tap } from '@gestures/recognizers';

const ac = new AbortController();

const handle = attachSurface(canvasEl, {
  plugins: [rafSchedulePlugin()], // coalesces continuous onChange to rAF; keeps start/end/tap/semantic sync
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

Use `sequence(...)` to chain gestures within a single contact. For example, long-press-to-drag lifts a card on `hold()` and hands the active finger straight over to `pan()` without lifting it (keeping native touch scrolling unlocked under default `touchActionMode: 'auto'`; pass `touchActionMode: 'pan-y'` if the card also combines other vertical or multi-touch recognizers):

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

When `hold` activates at 300 ms, `sequence()` unlocks `pan` and seeds it with the already-down contact (bypassing drag slop), so movement begins on the next frame. `onChange` fires on both initial activation (`'began'`) and every subsequent update (`'changed'`), so you don't need to duplicate transform code across `onStart` and a move handler.

### Adding Physics (`withPhysics`)

Import `withPhysics` and `createMotion` from `@gestures/physics/motion` to wrap any recognizer or combinator tree with rubber-band overscroll, iOS/Android fling decay, wall bounce, snap detents, and springs without writing manual `requestAnimationFrame` loops:

```ts
import { attachSurface, simultaneous } from '@gestures/dom';
import { createMotion, withPhysics } from '@gestures/physics/motion';
import { pan, pinch } from '@gestures/recognizers';

const motion = createMotion({
  bounds: { x: [-200, 200], scale: [0.5, 3] },
  onUpdate: ({ x, y, scale }) => {
    canvasEl.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${scale})`;
  },
});

attachSurface(canvasEl, {
  gestures: withPhysics(simultaneous(pan(), pinch()), motion),
});

// Drive the same spring & decay loop imperatively:
resetBtn.onclick = () => motion.animateTo({ x: 0, y: 0, scale: 1 });
```

## Architecture Highlights

- **Pure ES2022 core:** `@gestures/core`, `@gestures/physics`, and `@gestures/recognizers` compile under `lib: ["ES2022"], types: []` with zero runtime dependencies.
- **No `stopPropagation()`:** Cross-tree arbitration runs through `coordinatorPlugin()` (backed by an internal per-`ownerDocument` `DocumentCoordinator`), supporting voluntary `yieldBoundary()` handoffs, 1F→2F subtree escalation, and internal low-level capture barriers (`registerBarrier()` in `packages/dom/src/coordinator.ts`).
- **Compositor-friendly & no hot-path reflows:** Global listeners arm only while contacts `> 0`, deferred post-slop `setPointerCapture()` preserves child `<button>` clicks and `popover="auto"` light-dismiss, and horizontal `pan` defaults to `touch-action: pan-y` (with opt-in `preservePinchZoom: true` for WCAG 1.4.4).
- **Browser & device edge cases:** Handles desktop post-drag click suppression, Shift+Wheel, high-Hz coalesced samples, VoiceOver/TalkBack virtual click deduplication, text selection & touch-handle arbitration, virtual keyboard viewport stabilization, Apple Pencil USB-C / resting-palm deferral / `navigator.ink`, cross-realm `adopt()` / `moveBefore()`, and letterboxed `<video>` `contentRectProjector()`.

### Native CSS Overflow 5 vs. `@gestures`

For simple 1D snap carousels or paged lists that only need native inertial scrolling, prefer native CSS (`overflow-x: auto`, `scroll-snap-type`, and progressive CSS Overflow 5 `::scroll-button()` / `::scroll-marker` where supported) so the browser compositor handles scrolling with zero JS. Reach for `@gestures` when you need 2D pan/pinch/rotate canvases, focal zoom, cross-device trackpad/stylus/mouse unification, sequenced or exclusive multi-recognizer state machines (`sequence(hold, pan)`, `exclusive(dblTap, tap)`), spring physics, Pointer Lock, or programmatic WCAG 2.2 semantic triggers.

## Development & Verification

```bash
pnpm run check:fast      # floor-guard, check:compat, typecheck, eslint, dependency-cruiser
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
