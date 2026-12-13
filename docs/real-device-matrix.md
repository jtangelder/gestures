# Tier-4 Real-Device Verification Matrix

Automated Vitest, fast-check fuzzing, and Chromium CDP suites verify Phases 1–6 deterministically. Before tagging a public `1.0.0` release, execute this manual verification matrix on physical hardware to validate OS compositor and hardware-specific behavior that cannot be simulated in headless browsers.

| Device / OS | Browser | Verification Scenarios | Pass Criteria |
| --- | --- | --- | --- |
| iPhone (iOS 17/18) | Safari & WKWebView | Horizontal `pan` (`touch-action: pan-y`) inside vertical page; `hold` 100ms highlight + 400ms hold; `edge` left swipe with safe-area notch; `pinch` + `rotate` 2F staggered landing (`T25`) | Diagonal drags lock to compositor vertical scroll (`W21`); zero iOS Look Up / callout popups; zero edge-back conflict; smooth 120Hz ProMotion tracking |
| iPad + Apple Pencil + Magic Keyboard | Safari | `PalmGuard` writing + palm resting simultaneously; trackpad `GestureEvent` pinch + rotate (`W45`); `quickScale` tap-and-a-half | Zero palm strokes; zero Safari double-zoom; zero dropped rapid Pencil taps (`minIntervalMs = 0`) |
| MacBook Pro (Force Touch trackpad) | Safari, Chrome, Firefox | Two-finger scroll + native momentum; smooth pinch zoom; `forceTouchSensor()` deep press (`W55`); `ctrl+wheel` vs trackpad pinch | Zero browser page zoom when intercepted on Tick #1; zero Look Up popup; `MouseForceUp` zero-spike filtered cleanly |
| Android Phone (120Hz OLED) | Chrome & Android WebView | Fast `swipe` + velocity-displacement reversal abort (`T26`); `pan` smoothstep catch-up; finger-walking `1→2→lift 1→add 3` (`T02`); TalkBack tap | Zero threshold snap jump; reversal aborts swipe; TalkBack synthetic click fires single `tap` without double-fire |
| Windows Laptop (Precision Touchpad + Touchscreen + Pen) | Edge & Firefox | Firefox `deltaMode` line scrolling (`W48`); Firefox `pointerId === 0`; pen eraser (`buttons & 32`); Pointer Lock `unadjustedMovement` (`W93`) | Identical scroll velocity across Chrome/Firefox; eraser detected; zero Pointer Lock warp spike |
| Desktop + Screen Reader | NVDA / VoiceOver / Keyboard-only | `a11ySensor()` arrow nudges (`Shift` 4×), `+`/`-` zoom, `[`/`]` rotate, `Enter`/`Space` tap, `prefers-reduced-motion: reduce` | Full WCAG 2.2 AA operability (SC 2.5.1, 2.5.2, 2.5.7, 2.5.8); reduced-motion snaps springs immediately |
