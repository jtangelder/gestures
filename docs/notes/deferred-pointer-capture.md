# Why calling `setPointerCapture()` on `pointerdown` breaks real interfaces

The most common Pointer Events tutorial pattern looks harmless:

```ts
el.addEventListener('pointerdown', (e) => {
  el.setPointerCapture(e.pointerId);
});
```

It solves losing drags outside the element — and immediately creates three subtle bugs inside real apps.

## What breaks

1. **Interactive child buttons and links stop receiving clicks.** When an ancestor captures the pointer on `pointerdown`, subsequent `pointerup` events retarget to the capturing ancestor instead of the `<button>` or `<a>` underneath. Browsers synthesize `click` on the common ancestor (or drop it from the child's hit target), making controls inside draggable cards or carousels feel dead.
2. **`popover="auto"` light-dismiss breaks.** Popover light-dismiss relies on observing pointer target paths. Capturing on `pointerdown` redirects pointer delivery before the user even intends to drag.
3. **Detached elements can leave orphaned contacts.** On WebKit, `PointerCaptureController::elementWasRemovedSlow()` returns after cleaning up the first matching pointer when an element is removed mid-gesture — leaving secondary contacts stuck unless the dispatcher reaps them on `lostpointercapture`.

## What `@gestures` does instead

In [`packages/dom/src/sensors/pointer.ts`](../../packages/dom/src/sensors/pointer.ts), `pointerSensor()` **never** calls `setPointerCapture()` on `pointerdown`:

- Active contacts are tracked by a single lazy per-`Document` `DocumentDispatcher` (`WeakMap<Document, DocumentDispatcher>`) that listens on the document/window only while active contacts exceed zero.
- Capture is **deferred until a recognizer transitions to `began`** (post-slop for continuous drags/pinches/rotates, or on timer expiry / `delayMs: 0` for `hold()`), held in `GestureSession` until post-`onEmit` arbitration approves the transition, and applied via `captureCallbacks` only if `target.isConnected && contact.buttons && contact.isTrusted`.
- Document-level `lostpointercapture` reaps contacts cleanly if a surface is removed mid-gesture, without interfering with atomic `Element.moveBefore()`.

## Result

- Quick taps on `<button>`, `<a>`, and inputs inside draggable containers hit their real target natively.
- `popover="auto"` light-dismiss continues to work on tap.
- Once a drag actually starts, pointer capture locks tracking cleanly outside the viewport.

See also: [ADR 0004: Ref-Counted SurfacePolicy and Deferred Post-Slop Pointer Capture](../adr/0004-ref-counted-policy-and-deferred-capture.md).
