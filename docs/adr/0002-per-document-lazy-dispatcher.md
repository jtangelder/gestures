# Single Per-Document Lazy DocumentDispatcher

Attaching `window` move/up/cancel listeners per attached element dispatches callbacks in registration order rather than DOM order, multiplies `getCoalescedEvents()` cost by $N$ nested surfaces, breaks in same-origin iframes and Document PiP windows, and forces expensive `MutationObserver` detach hacks. `@gestures/dom` maintains one lazy `DocumentDispatcher` per `ownerDocument` (`WeakMap<Document, DocumentDispatcher>`) that activates document/window listeners only while total active contacts exceed zero and tears them down immediately via `AbortController` at zero.

## Considered Options
- Per-element lazy `window` listeners
- Single global `window` singleton
- Per-element `MutationObserver` detach tracking (triggers false cancels during atomic `moveBefore()`)

## Consequences
- Raw document-level `PointerEvent`s route once per event in capture phase (so child `stopPropagation()` cannot strand pointers), ordered deepest-first by transitive flat-tree depth while each active sensor normalizes into its own `InputFrame` and `Projector` space.
- Document-level `lostpointercapture` reaps all contacts on detached elements (solving WebKit `elementWasRemovedSlow()` while preserving `moveBefore()`).
