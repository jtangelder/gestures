# Ref-Counted SurfacePolicy and Deferred Post-Slop Pointer Capture

Blanket `touch-action: none` converts INP-exempt native scrolls into INP-measured drags (`W66`), stalls Android `TouchTimeoutHandler`, and disables Android stylus handwriting (`W29`), while calling `setPointerCapture()` on `pointerdown` breaks interactive child `<button>`/`<a>` clicks and `popover="auto"` light-dismiss (`W72`). `SurfacePolicy` uses a ref-counted `WeakMap<HTMLElement, PolicyStack>` restoring exact prior inline styles + `!important` idempotently (safe for multi-handle and React StrictMode), defaults horizontal `pan` to strict `pan-y` (preserving WebKit Layer 2 `== PanY` `W21` with opt-in `preservePinchZoom: true`), never emits unguarded `pan-left/right/up/down` (`W20`) or standalone `pinch-zoom` (`W23`), and defers `setPointerCapture()` until a continuous recognizer transitions to `began`.

## Considered Options
- Calling `setPointerCapture()` on `pointerdown`
- Single save/restore inline style patch per handle (corrupted by out-of-order multi-handle dispose)
- Defaulting horizontal pan to `pan-y pinch-zoom` (skips WebKit Layer 2 diagonal isolation)

## Consequences
- Interactive controls and popovers inside gesture containers work natively without workarounds.
- Strict CSP deployments can set `touchActionMode: 'manual'` for zero inline style writes.
