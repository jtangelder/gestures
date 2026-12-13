# Synchronous Tick-1 Wheel Interception and Two-Tier Momentum Classification

Blink and WebKit flip `WheelEvent.cancelable` to `false` after Tick #1 if uncanceled, Gecko APZ silently ignores late `preventDefault()` (`W89`) and mutates `deltaMode` if `deltaY` is read first (`W48`), and browsers expose neither `wheelend` nor `NSEventPhaseMayBegin`. `TrackpadWheelSensor` reads `deltaMode` on line 1, evaluates synchronous `shouldInterceptWheel(tick1)` predicates on Tick #1, tracks physical `Control`/`Meta` across `keydown`/`keyup`/`blur`/`pointermove`, pairs `WheelEvent.momentum` (Chrome 151+, guarded by `sawNativeMomentum`) with a smoothed decay/re-acceleration fallback, and coordinates with element-scoped `WebKitGestureSensor` to eliminate Safari 15+ double-zoom while exposing native trackpad rotation.

## Considered Options
- Deferring `wheel.preventDefault()` past Tick #1 (broken across all three engines)
- Dropping Safari `GestureEvent` (loses native trackpad rotation and triggers Tab Overview)
- Gating behavior on an `isTrackpad()` boolean (provably broken across mice, flywheels, and browser zoom)
