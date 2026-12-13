# Capability Map: @gestures V1

| Module id | Package | Responsibility | Depends on |
| :--- | :--- | :--- | :--- |
| `core` | `@gestures/core` | Pure ES2022 zero-DOM kernel: `InputFrame`, `VelocityEngine`, `MultiTouchGeometry`, `Recognizer`, `Algebra`, `GestureSession` | — |
| `physics` | `@gestures/physics` | Pure ES2022 zero-DOM math: analytical decay, Android spline, clamped hyperbolic rubber-band, WWDC23 spring, 2D 1€ filter, focal camera clamp | — |
| `recognizers` | `@gestures/recognizers` | Pure ES2022 zero-DOM recognizers: `tap`, `hold`, `pan`, `swipe`, `pinch`, `rotate`, `transform`, `quickScale`, `edge`, `PalmGuard`, `AsyncRecognizerAdapter` | `core` |
| `dom` | `@gestures/dom` | Browser ingestion & policy: per-Document `DocumentDispatcher`, `Coordinator`, ref-counted `SurfacePolicy`, Sensors, Projectors, `attach()`, `GestureHandle`, WAAPI & reduced-motion helpers | `core` |
| `devtools` | `@gestures/devtools` | Pure JSONL `TraceLog` + passive `{ passive: true, capture: true }` `DomTraceRecorder` with 10 anomaly detectors & dev warnings | `core` (optional `dom`) |
| `adapters` | `@gestures/{react,vue,svelte,solid,angular,lit}` | Thin framework lifecycle bindings (StrictMode, Zoneless, SSR, non-delegated, `moveBefore()` safe) | `dom` |

Build order: `core` → `physics`, `recognizers`, `dom` → `devtools`, `adapters`
