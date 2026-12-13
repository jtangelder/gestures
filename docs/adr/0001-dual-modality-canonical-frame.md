# Dual-Modality Canonical InputFrame

Touchscreens and styluses expose absolute multi-contact geometry (`PointerEvent`), whereas trackpads expose OS-synthesized differential streams (`WheelEvent`, `wheel + ctrlKey`, Safari `GestureEvent`, Force Touch) with no raw finger positions. We model `InputFrame` as a 4-variant discriminated union (`direct`, modality-narrowed `indirect`, `semantic`, and open `custom`) so recognizers consume direct, indirect, assistive, and future hardware sensors natively while keeping `@gestures/core` strictly ES2022 and zero-DOM.

## Considered Options
- Pointer-Events-only (leaves trackpads broken across desktop and tablet keyboards)
- Synthesizing fake touches from `WheelEvent` (corrupts multi-touch geometry, momentum, and Safari trackpad rotation)
- Separate unrelated trackpad library (fragments arbitration and forces duplicate app wiring)

## Consequences
- `IndirectManipulationFrame` narrows strictly by physical modality (`'scroll' | 'pinch' | 'rotate' | 'force' | 'delta'`), eliminating invalid cross-channel fields.
- `CustomSensorFrame` and optional `DirectContact.z` allow WebXR, TUIO, and Gamepad plugins without breaking core types.
