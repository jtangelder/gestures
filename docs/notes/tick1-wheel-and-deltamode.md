# Why trackpad `wheel` interception breaks after Tick 1 (and why `deltaMode` must be read first)

Trackpad pinch and two-finger scroll look deceptively simple until you test across macOS Safari, Linux/Windows Chrome, and Firefox.

## Three engine traps

### 1. Calling `preventDefault()` on tick 2 is already too late
Blink and WebKit flip `WheelEvent.cancelable` to `false` after Tick #1 if the browser has already started a native scroll or zoom gesture. Firefox APZ ignores late `preventDefault()` calls as well. If you wait to accumulate a threshold before deciding whether to intercept, the page zooms or scrolls out from under your canvas.

### 2. Reading `deltaX`/`deltaY` before `deltaMode` mutates `deltaMode` in Firefox
In Firefox's `WheelEvent::DeltaX()` (`dom/events/WheelEvent.cpp`), accessing `deltaX`/`deltaY`/`deltaZ` before `deltaMode` lazily converts `mDeltaMode` into `DOM_DELTA_PIXEL`. If your handler inspects `event.deltaY` first and checks `event.deltaMode === 1` afterwards, line-mode wheel events silently lose their unit.

### 3. `WheelEvent.momentum` and Safari `wheel(ctrlKey: true)` lie if trusted blindly
- On Chromium Linux and Windows, `WheelEvent.momentum` can report `false` on every tick even during trackpad inertia (only macOS `NSEvent` populates `momentumPhase`). Latching onto "native momentum supported" because `event.momentum === false` disables fallback momentum detection.
- On Safari 15+, a macOS/iPadOS trackpad pinch fires proprietary `GestureEvent` (`gesturestart`/`gesturechange`/`gestureend`) **alongside** paired `wheel` events with `ctrlKey: true`. Handling both produces double-zoom unless `trackpadSensor()` suppresses paired `wheel(ctrlKey: true)` during and briefly after an active `GestureEvent`.

## How `@gestures` handles it

In [`packages/dom/src/sensors/trackpad.ts`](../../packages/dom/src/sensors/trackpad.ts) and [`packages/dom/src/sensors/webkit-gesture.ts`](../../packages/dom/src/sensors/webkit-gesture.ts):

- Both sensors bind element-scoped `{ passive: false }` listeners **lazily** only when attached recognizers want wheel/Safari gesture input (never on `window` or `document`).
- `onWheel` reads `const deltaMode = event.deltaMode;` on its very first line before touching `rawX` or `rawY`.
- Tick #1 synchronously runs `shouldInterceptWheel(frame)` and latches `preventDefault()` for the entire gesture (including slow ticks and momentum tails) once claimed.
- `sawNativeMomentum` latches only on truthy non-`'none'` values, falling back to a smoothed 4-sample ring classifier otherwise.
- `webkitGestureSensor()` feature-detects `'GestureEvent' in win` (never `'ongesturestart' in win`, which is `false` on macOS Safari) and suppresses paired `wheel(ctrlKey: true)` double-zoom.

See also: [ADR 0005: Synchronous Tick-1 Wheel Interception and Two-Tier Momentum Classification](../adr/0005-tick1-wheel-and-momentum.md).
