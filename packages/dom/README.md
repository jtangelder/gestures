# @gestures/dom

Browser ingestion, `attach()` host, opt-in `AttachPlugin` middleware (`coordinatorPlugin`, `surfacePolicyPlugin`, `reducedMotionPlugin`, `viewportMetricsPlugin`, `globalGuardsPlugin`, `rafSchedulePlugin`), unified sensors (`pointerSensor`, `trackpadSensor`, `webkitGestureSensor`, `forceTouchSensor`, `hoverSensor`, `pointerLockSensor`, `a11ySensor`), and CSS transform/zoom/writing-mode projectors.

## Install

```bash
pnpm add @gestures/core @gestures/dom @gestures/recognizers
```

## Example

```ts
import { attach, rafSchedulePlugin, standardPlugins, standardSensors } from '@gestures/dom';
import { pan, tap } from '@gestures/recognizers';

const handle = attach(el, {
  sensors: standardSensors(),
  plugins: [...standardPlugins(), rafSchedulePlugin()],
  gestures: [
    pan({ axis: 'x', onMove: (e) => console.log(e.deltaX) }),
    tap({ onRecognize: () => console.log('tap') }),
  ],
});
```

## Links

- Live Demo & Docs: https://jorik.dev/gestures/
- Interactive Playground: https://jorik.dev/gestures/playground.html
- Repository: https://github.com/jtangelder/gestures

## License

MIT
