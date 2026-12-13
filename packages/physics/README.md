# @gestures/physics

Pure ES2022, zero-DOM closed-form gesture physics and kinematics: iOS exponential decay, Android `OverScroller` spline, hyperbolic rubber-band clamping, WWDC23 `(duration, bounce)` analytical `Spring`, vector-coupled 2D 1€ filter, and pre-clamped focal camera transforms.

## Install

```bash
pnpm add @gestures/physics
```

## Example

```ts
import { Spring, iosDecayProject, rubberBand } from '@gestures/physics';

const spring = new Spring({ from: 120, to: 0, velocity: 420, duration: 0.36, bounce: 0.14 });
const sample = spring.evaluate(0.016);
const target = iosDecayProject(0, 900);
const clamped = rubberBand(140, 100);
```

## Links

- Live Demo & Docs: https://jorik.dev/gestures/
- Interactive Playground: https://jorik.dev/gestures/playground.html
- Repository: https://github.com/jtangelder/gestures

## License

MIT
