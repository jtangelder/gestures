# Right-Handed Physical Space and Cached Projectors

Reflecting `x` for `dir="rtl"` produces a left-handed space that inverts rotation angles, and `offsetX/Y` is CSS-`zoom`-scaled. Base coordinates remain right-handed CSS px: `viewportProjector()` passes viewport coordinates through directly, `elementProjector()` caches `getBoundingClientRect()` on creation, cold-boundary `sync()` calls, and before the first contact of an idle session (zero reflows during `pointermove`/`pointerup`/`wheel`), and `viewportMetricsPlugin()` caches `direction` (`ltr` | `rtl`) and `ResizeObserver` bounds.

*Amended in v0.1.0:* `planarHomographyProjector()` and orthogonal vertical/sideways `projectLogicalAxes()` were removed to keep `@gestures/dom` focused on common 2D surfaces (see `CHANGELOG.md`).
