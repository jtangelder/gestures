# Ref-Counted SurfacePolicy and Deferred Post-Slop Pointer Capture

Blanket `touch-action: none` converts INP-exempt native scrolls into INP-measured drags, stalls Android `TouchTimeoutHandler`, and disables Android stylus handwriting, while calling `setPointerCapture()` on `pointerdown` breaks interactive child `<button>`/`<a>` clicks and `popover="auto"` light-dismiss. `SurfacePolicy` uses a ref-counted `WeakMap<StyleableElement, PolicyStack>` (`HTMLElement | SVGElement | MathMLElement`) restoring exact prior inline styles + `!important` idempotently (safe for multi-handle and React StrictMode), defaults horizontal `pan` to strict `pan-y` (preserving WebKit Layer 2 `== PanY` with opt-in `preservePinchZoom: true`), never emits unguarded `pan-left/right/up/down` or standalone `pinch-zoom`, and defers `setPointerCapture()` until a recognizer transitions to `began` (post-slop for continuous recognizers, or on timer expiry / `delayMs: 0` for `hold()`).

## Considered Options
- Calling `setPointerCapture()` on `pointerdown`
- Single save/restore inline style patch per handle (corrupted by out-of-order multi-handle dispose)
- Defaulting horizontal pan to `pan-y pinch-zoom` (skips WebKit Layer 2 diagonal isolation)

## Consequences
- Interactive controls and popovers inside gesture containers work natively without workarounds.
- `touchActionMode: 'manual'` leaves CSS `touch-action` to author stylesheets (while `surfacePolicyPlugin()` still manages `user-select`, `-webkit-touch-callout`, and `-webkit-user-drag`); strict CSP deployments needing zero inline style writes must set **both** `pluginOptions: { surfacePolicy: false }` **and** `touchActionMode: 'manual'` on `attachSurface()` (or use `attach()` directly with `touchActionMode: 'manual'`).
