# @gestures/physics

Pure ES2022, zero-DOM closed-form gesture physics and kinematics with millisecond-standardized time units (`*Ms`): iOS exponential decay, Android `OverScroller` spline, hyperbolic rubber-band clamping, WWDC23 `(durationMs, bounce)` analytical `Spring`, vector-coupled 2D 1€ filter (`OneEuroFilter2D`), and pre-clamped focal camera transforms.

## Install

```bash
pnpm add @gestures/physics
```

## Example

```ts
import { OneEuroFilter2D, Spring, projectDecay, rubberBand } from '@gestures/physics';

const spring = new Spring({ from: 120, to: 0, velocity: 420, durationMs: 360, bounce: 0.14 });
const sample = spring.evaluate(16); // tMs in milliseconds
const target = projectDecay(0, 900);
const clamped = rubberBand(140, 100);
const filter = new OneEuroFilter2D();
const smoothed = filter.filter({ x: 120, y: 80, timeStamp: 16 });
```

## Links

- Live Demo & Docs: https://jorik.dev/gestures/
- Interactive Playground: https://jorik.dev/gestures/playground.html
- Repository: https://github.com/jtangelder/gestures

## License

MIT
