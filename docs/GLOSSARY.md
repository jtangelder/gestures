# Gestures Domain

The vocabulary for multi-device web input ingestion, spatial projection, conflict arbitration, and continuous/discrete gesture recognition across touchscreens, trackpads, styluses, mice, and assistive or spatial devices.

## Language

### Input & Sensing

**Surface**:
A bounded interactive target (typically a DOM element, or an abstract coordinate plane in headless tests) to which one or more **Recognizers** are attached.
_Avoid_: Target element, widget, container, manager

**Sensor**:
A pluggable input adapter that translates a physical or platform event source (Pointer Events, trackpad Wheel, Safari GestureEvent, Force Touch, Pointer Lock, assistive Click/Keyboard, WebXR, TUIO) into canonical **Input Frames**.
_Avoid_: Input handler, listener, driver

**Contact**:
A single active direct-manipulation touchpoint (finger, stylus tip, pressed mouse button, or spatial ray) uniquely identified for its lifetime by a monotonic **Contact Epoch** and `(deviceKind, pointerId)`. Recognizer option bags expose user-facing pointer-count constraints as `pointers` and `maxPointers`, while engine internals and frames track **Contacts** (`DirectContact`).
_Avoid_: Touch, finger

**Contact Epoch**:
A strictly monotonic integer minted when a **Contact** begins, preventing stale timers, deferred frames, or **Coordinator** records from colliding when a platform recycles a `pointerId`.
_Avoid_: Session ID, touch index

**Input Frame**:
An immutable, timestamped, normalized unit of input emitted by a **Sensor** — discriminated into **Direct Contact**, **Indirect Manipulation** (narrowed by physical modality: scroll/wheel, pinch, rotate, force, delta), **Semantic Action**, or **Custom**.
_Avoid_: Raw event, gesture event, input packet

**Direct Contact**:
An **Input Frame** carrying one or more absolute-positioned **Contacts** (touchscreen, stylus, mouse drag, tabletop blob).
_Avoid_: Touch event, pointer event

**Indirect Manipulation**:
An **Input Frame** carrying relative or OS-synthesized manipulation deltas without raw finger positions (trackpad two-finger scroll/pinch/rotate, mouse wheel, Force Touch stage, Pointer Lock delta).
_Avoid_: Wheel hack

**Semantic Action**:
An **Input Frame** representing a non-path or single-pointer accessibility command (VoiceOver/TalkBack tap, keyboard nudge, zoom stepper) routed through the same **Recognizer** pipeline as physical input.
_Avoid_: Fallback handler, synthetic click

### Space, Time & Kinematics

**Projector**:
A pluggable spatial transform (`viewportProjector`, `elementProjector`, `planarHomographyProjector`, `contentRectProjector`) that maps raw viewport coordinates into a **Surface**'s working coordinate space (viewport, element-local, 2D/3D planar homography, or letterboxed content rect) without altering right-handed rotation polarity.
_Avoid_: Coordinate helper, transformer

**Logical Axes**:
An orthogonal directional mapping derived from a **Surface**'s `direction` and `writing-mode` (all 10 CSS combinations), projecting physical deltas into **Direct Handle** (`inlineHandle`, `blockHandle`) and **Content Advance** (`inlineAdvance`, `blockAdvance`) logical deltas while preserving physical coordinates for rotation and spatial media.
_Avoid_: RTL flag, `isRTL`

**Slop**:
The device-specific minimum spatial, angular, or multiplicative displacement (`slopPx`, `tapSlopPx`, `scaleSlop`, `arcSlopPx`, `minAngleDeg`) a **Contact** must exceed before leaving its initial rest zone, subtracted smoothly on activation so the **Surface** never jumps. (Spatial zone widths like `edgeWidthPx` use explicit geometric names rather than `threshold`.)
_Avoid_: Threshold, deadzone, tolerance

**Anchor Rebase**:
Freezing cumulative translation, scale, and rotation offsets and resetting the reference constellation whenever the active **Contact** set changes, guaranteeing zero jump on finger addition or lift-off.
_Avoid_: Reset, recenter

**Lift-Off Peel**:
The asymmetric capacitive centroid shift during the final 10–30 ms of finger detachment, filtered out of velocity estimation so ballistic flings never reverse or spike.
_Avoid_: Release jitter, touch noise

### Recognition & Arbitration

**Recognizer**:
A pure, composable state machine (with internal `RecognizerState`: `idle | possible | began | changed | ended | cancelled | failed`) that consumes **Input Frames** and **Scheduler** timers to emit discrete or continuous **Gesture Snapshots** (`GestureSnapshot` with `state: 'began' | 'changed' | 'ended' | 'cancelled'`). Continuous recognizers dispatch `onStart` on `'began'`, `onChange` on both `'began'` and `'changed'`, `onEnd` on `'ended'`, and `onCancel` on `'cancelled'`.
_Avoid_: Detector, gesture handler

**Algebra**:
Declarative intra-**Surface** composition combinators (`simultaneous`, `exclusive`, `sequence`, `race`) validated as an acyclic graph and evaluated in topological order.
_Avoid_: Rule list, recognizer array

**Coordinator**:
The per-document cross-tree arbitrator that resolves ownership across nested **Surfaces** without calling `stopPropagation()`, using **Transferable Ownership**, **Capture Barriers**, **Boundary Handoff**, and **Subtree Escalation**.
_Avoid_: Arena singleton, event bus

**Transferable Ownership**:
The **Coordinator**'s per-**Contact Epoch** ownership model in which a **Surface** transitions from observing to claiming, may voluntarily **Yield** unconsumed deltas to an ancestor at a scroll/carousel edge, or may be **Preempted** when a multi-touch **Subtree Escalation** occurs.
_Avoid_: Monotonic lock, exclusive grab

**Capture Barrier**:
A low-level claim barrier exposed internally via `DocumentCoordinator.registerBarrier()` / `releaseBarrier()` (`packages/dom/src/coordinator.ts`, not exported from `@gestures/dom`) that returns `'waiting-barrier'` for competing claims on the same epoch. Currently `coordinatorPlugin()` cancels blocked surfaces rather than queueing them, and capture barriers are not wired automatically by default.
_Avoid_: Intercept flag, `stopPropagation`

**Boundary Handoff**:
The voluntary transfer of an active **Contact** and its unconsumed delta from a child **Surface** at its travel limit to an observing ancestor **Surface** with zero coordinate jump.
_Avoid_: Scroll chaining, re-dispatch

**Subtree Escalation**:
The preemption of an active single-**Contact** child gesture by an ancestor multi-**Contact** **Recognizer** when an additional **Contact** lands within the ancestor's subtree, reseeding the ancestor from current positions.
_Avoid_: Pinch steal, touch hijack

### Compositor & Diagnostics

**Surface Policy**:
The minimal, ref-counted CSS and DOM behavior contract (`touch-action`, `user-select`, `-webkit-touch-callout`, `-webkit-user-drag`, native `dragstart`, and touch `contextmenu` guards) synthesized from all active **Recognizers** attached to a **Surface**.
_Avoid_: CSS reset, inline style patch

**Trace Log**:
A passive, zero-observer-effect, PII-free JSONL recording of canonical **Input Frames** and engine anomaly flags used for deterministic replay and regression testing.
_Avoid_: Telemetry, analytics log
