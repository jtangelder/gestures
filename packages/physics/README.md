# @gestures/physics

Pure ES2022, zero-DOM closed-form gesture physics and kinematics with millisecond-standardized time units (`*Ms`): iOS exponential decay, hyperbolic rubber-band clamping, WWDC23 `(durationMs, bounce)` analytical `Spring`, pre-clamped focal camera transforms, plus composable `createMotion()` and `withPhysics()`.

## Install

```bash
pnpm add @gestures/physics
```

## Composable Motion

Wrap any recognizer or combinator tree with static or dynamic rubber-band bounds, exponential fling decay, wall bounce, snap detents, focal `zoomTo()`, and springs (including optional `precision` / `velocityPrecision` tuning via `MotionSpringConfig`):

```ts
import { attachSurface } from '@gestures/dom';
import { createMotion, withPhysics } from '@gestures/physics';
import { pan } from '@gestures/recognizers';

const motion = createMotion({
  bounds: { x: [-140, 140] }, // or ({ scale }) => ({ x: [-140 * scale, 140 * scale] })
  onUpdate: ({ x }) => {
    puckEl.style.transform = `translate3d(${x.toFixed(1)}px, 0, 0)`;
  },
});

attachSurface(trackEl, {
  gestures: withPhysics(pan({ axis: 'x' }), motion),
});
```

## Low-Level Math Primitives

```ts
import { Spring, projectDecay, rubberBand } from '@gestures/physics';

const spring = new Spring({ from: 120, to: 0, velocity: 420, durationMs: 360, bounce: 0.14 });
const sample = spring.evaluate(16); // tMs in milliseconds
const target = projectDecay(0, 900);
const clamped = rubberBand(140, 100);
```

## Links

- Live Demo & Docs: https://jorik.dev/gestures/
- API Reference: https://jorik.dev/gestures/api/
- Interactive Playground: https://jorik.dev/gestures/playground.html
- Repository: https://github.com/jtangelder/gestures

## License

MIT
