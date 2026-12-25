# Synchronous Tick-1 Wheel Interception and Two-Tier Momentum Classification

Blink and WebKit flip `WheelEvent.cancelable` to `false` after Tick #1 if uncanceled, Gecko APZ silently ignores late `preventDefault()` and mutates `deltaMode` if `deltaY` is read first, and browsers expose neither `wheelend` nor `NSEventPhaseMayBegin`. `trackpadSensor()` binds its element-scoped `{ passive: false }` `wheel` listener lazily when attached recognizers want wheel input, reads `deltaMode` on line 1, evaluates synchronous `shouldInterceptWheel(tick1)` predicates on Tick #1, tracks physical `Shift`/`Control`/`Alt`/`AltGraph`/`Meta` via `acquireKeyModifiers()` across `keydown`/`keyup` (clearing on unprevented `contextmenu`, `blur`, `pagehide`, and `visibilitychange` hidden), pairs `WheelEvent.momentum` (guarded against Chromium Linux/Windows always reporting `false`) with a smoothed decay/re-acceleration fallback, and coordinates with lazily bound element-scoped `webkitGestureSensor()` to eliminate Safari 15+ double-zoom while exposing native trackpad rotation.

## Considered Options
- Deferring `wheel.preventDefault()` past Tick #1 (broken across all three engines)
- Dropping Safari `GestureEvent` (loses native trackpad rotation and triggers Tab Overview)
- Gating behavior on an `isTrackpad()` boolean (provably broken across mice, flywheels, and browser zoom)
