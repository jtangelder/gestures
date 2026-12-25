# @gestures/core

Pure ES2022, zero-DOM gesture microkernel: canonical `InputFrame` types, deterministic `GestureSession` FSM, declarative DAG combinators (`simultaneous`, `exclusive`, `sequence`, `race`), zero-allocation `VelocityEngine`, Procrustes `MultiTouchGeometry`, and `createManualClock` testing utilities.

## Install

```bash
pnpm add @gestures/core
```

## Subpaths

- `@gestures/core`: `GestureSession`, `GestureSnapshot`, `simultaneous`, `exclusive`, `sequence`, `race`, canonical `InputFrame` types
- `@gestures/core/algebra`: `isCombinatorNode`, `mapGestureTree`, `compileGestureTree`, combinator constructors & errors
- `@gestures/core/velocity`: `VelocityEngine`, `lsq2Restricted`, `impulse`, `wlsq2Central`
- `@gestures/core/geometry`: `MultiTouchGeometry`, `projectLogicalAxes`, `shortestAngleDelta`, `tiltToSpherical`, `sphericalToTilt`, `normalizeStylusContact`
- `@gestures/core/testing`: `createManualClock`, `createDirectContact`, `compileGestureTree`

## Links

- Live Demo & Docs: https://jorik.dev/gestures/
- API Reference: https://jorik.dev/gestures/api/
- Interactive Playground: https://jorik.dev/gestures/playground.html
- Repository: https://github.com/jtangelder/gestures

## License

MIT
