# `@gestures`

A greenfield, zero-legacy, modular TypeScript gesture engine for modern web devices — unifying touchscreens, laptop/tablet trackpads, active styluses, mice, Pointer Lock, and WCAG 2.2 AA assistive inputs around a pure ES2022 zero-DOM microkernel.

## Packages

| Package | Runtime | Description |
| --- | --- | --- |
| [`@gestures/core`](packages/core) | Pure ES2022 (zero DOM) | Canonical 4-variant `InputFrame`, DAG composition algebra (`simultaneous`, `exclusive`, `sequence`, `race`), `GestureSession`, plus tree-shakeable subpaths `@gestures/core/velocity` (`VelocityEngine`, `lsq2Restricted`, `impulse`, `wlsq2Central`), `@gestures/core/geometry` (`MultiTouchGeometry`, `projectLogicalAxes`), and `@gestures/core/testing` (`createManualClock`) |
| [`@gestures/recognizers`](packages/recognizers) | Pure ES2022 (zero DOM) | Built-in `tap`, `hold`, `pan`, `swipe`, `pinch`, `rotate`, `transform`, `quickScale`, `edge`, `PalmGuard`, and `asyncRecognizer` |
| [`@gestures/physics`](packages/physics) | Pure ES2022 (zero DOM) | Analytical iOS exponential decay & boundary collision, Android `OverScroller` spline, clamped hyperbolic `rubberBand`/`rubberBandInverse`, pre-clamped focal camera `applyFocalTransform`, WWDC23 `(duration, bounce)` `Spring`, and vector-coupled 2D 1€ filter |
| [`@gestures/dom`](packages/dom) | Browser DOM | Single per-`Document` lazy `DocumentDispatcher`, lean `attach()` with cross-realm `adopt()` and opt-in middleware `AttachPlugin`s (`standardPlugins()`, `coordinatorPlugin()`, `surfacePolicyPlugin()`, `rafSchedulePlugin()`, `reducedMotionPlugin()`, `viewportMetricsPlugin()`, `inputGuardsPlugin()`, `selectionArbiterPlugin()`, `viewportStabilizerPlugin()`), hardened Pointer/Hover/Trackpad/WebKit-Gesture/Force-Touch/Pointer-Lock/A11y sensors, `planarHomographyProjector()` (`currentCSSZoom`), `contentRectProjector()` (letterboxed media), `createDelegatedInkBridge()`, and WAAPI/dismiss helpers |
| [`@gestures/devtools`](packages/devtools) | Browser / Node | Zero-PII JSONL `TraceLog` & deterministic replay, passive `DomTraceRecorder` with 13 cross-browser anomaly detectors & `exportJsonl()`, and 20-check WCAG 2.2 / `touch-action` / viewport / selection / stylus surface auditor |

## Quick Start

`attach()` returns a tiny handle (`update()`, `adopt()`, `trigger()`, `dispose()`) that plugs directly into Vanilla TypeScript, React `useEffect`, Vue `watchEffect`, Svelte actions, Solid `onMount`, Angular `afterNextRender`, or Web Component lifecycles with no framework adapter package required.

```ts
import { exclusive, simultaneous } from '@gestures/core';
import { attach, rafSchedulePlugin, standardPlugins, standardSensors } from '@gestures/dom';
import { pan, pinch, tap } from '@gestures/recognizers';

const ac = new AbortController();

const handle = attach(canvasEl, {
  sensors: standardSensors(),
  plugins: [
    ...standardPlugins(), // coordinator, full ref-counted surface policy, reduced motion, viewport/writing-mode, input guards
    rafSchedulePlugin(),  // coalesces continuous onMove to same-frame rAF; keeps start/end/tap sync
  ],
  signal: ac.signal,
  gestures: [
    simultaneous(
      pan({ axis: 'both', onMove: (e) => camera.pan(e.deltaX, e.deltaY) }),
      pinch({ onMove: (e) => camera.zoomAt(e.deltaScale, e.focalX, e.focalY) }),
    ),
    exclusive(
      tap({ taps: 2, onRecognize: () => camera.reset() }),
      tap({ taps: 1, onRecognize: (e) => camera.selectAt(e.x, e.y) }),
    ),
  ],
});

// Update callbacks/options in place mid-drag without tearing down active state:
handle.update({ gestures: nextGestures });

// Programmatic WCAG 2.2 semantic control:
handle.trigger({ kind: 'semantic', action: 'zoom', scaleFactor: 1.25, timeStamp: performance.now(), isTrusted: false });
```

### Sequencing Gestures (`sequence`)

Use `sequence(...)` to chain gestures seamlessly within a single contact — for example, **long-press-to-drag**, where holding lifts a card and immediately hands the active finger over to `pan()` without lifting it (preventing accidental drags from quick taps or brushes; use `axis: 'x'` or `touchActionMode: 'manual'` if the card also needs native vertical touch scrolling):

```ts
import { sequence } from '@gestures/core';
import { attach, standardPlugins, standardSensors } from '@gestures/dom';
import { hold, pan } from '@gestures/recognizers';

const clearState = () => cardEl.classList.remove('pressing', 'lifted');

attach(cardEl, {
  sensors: standardSensors(),
  plugins: standardPlugins(),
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
        onMove: (e) => cardEl.style.setProperty('--drag', `${e.totalX}px, ${e.totalY}px`),
        onEnd: clearState,
        onCancel: clearState,
      }),
    ),
  ],
});
```

When `hold` activates at 300 ms, `sequence()` unlocks `pan` and seeds it with the already-down contact (bypassing drag slop), so movement begins immediately on the next frame.

## Architecture Highlights

- **Zero-DOM Pure Kernel:** `@gestures/core`, `@gestures/physics`, and `@gestures/recognizers` compile under `lib: ["ES2022"], types: []` and have zero runtime dependencies.
- **Zero `stopPropagation()`:** Cross-surface arbitration runs through a per-`ownerDocument` transferable `DocumentCoordinator` supporting capture barriers, voluntary `yieldBoundary()` handoffs, and 1F→2F subtree escalation.
- **Compositor-First & Zero Hot-Path Reflows:** Lazy global listeners arm only while contacts `> 0`, deferred post-slop `setPointerCapture()` preserves child `<button>` clicks and `popover="auto"` light-dismiss, and horizontal `pan` defaults to strict `touch-action: pan-y` (with opt-in `preservePinchZoom: true` for WCAG 1.4.4).
- **Hardened Across 125+ Browser Quirks:** Covers desktop post-drag click suppression (`W96`), Shift+Wheel (`W98`), 8000 Hz coalesced bucketing (`W101`), VoiceOver/TalkBack virtual click deduplication (`W104`/`W105`), text selection & touch-handle arbitration (`W108`/`W110`), virtual keyboard viewport stabilization (`W111`–`W113`), Apple Pencil USB-C / resting-palm deferral / `navigator.ink` (`W114`–`W117`), cross-realm `adopt()` / `moveBefore()` (`W119`–`W121`), and letterboxed streaming `contentRectProjector()` (`T82`).

### Native CSS Overflow 5 vs. `@gestures`

For simple 1D snap carousels or paged lists that only need native inertial scrolling, prefer native CSS (`overflow-x: auto`, `scroll-snap-type`, and progressive CSS Overflow 5 `::scroll-button()` / `::scroll-marker` where supported) so the browser compositor handles scrolling with zero JS. Reach for `@gestures` when you need 2D pan/pinch/rotate canvases, focal zoom, cross-device trackpad/stylus/mouse unification, sequenced or exclusive multi-recognizer state machines (`sequence(hold, pan)`, `exclusive(dblTap, tap)`), spring physics, Pointer Lock, or programmatic WCAG 2.2 semantic triggers.

## Development & Verification

```bash
pnpm run check:fast      # floor-guard, tsc -b, eslint, dependency-cruiser
pnpm run check:deps      # zero external runtime dependencies check
pnpm run test:coverage   # Vitest unit, DOM, Node harness & 120 Hz perf suite with v8 coverage
pnpm run test:fuzz       # fast-check property fuzzing (multi-modal TraceAction IR + oracle)
pnpm run build           # build all 5 ESM + .d.ts packages
pnpm run check:size      # brotli bundle budget verification
pnpm run test:package    # published ESM/SSR, tree-shaking & external NodeNext/Bundler .d.ts suite
pnpm run test:e2e        # Playwright + Chromium CDP fuzz, browser quirks & LoAF zero-reflow suite
pnpm run test:fuzz:cdp   # Chromium CDP real-browser fuzz suite only
pnpm run test:ios        # Real iOS Safari / remote W3C WebDriver suite (requires Appium or IOS_WEBDRIVER_URL)
```
