# @gestures/dom

Browser ingestion, lean `attach()` (defaults to `[pointerSensor()]`), batteries-included `attachSurface()`, re-exported DAG combinators (`simultaneous`, `exclusive`, `sequence`, `race`), opt-in `AttachPlugin` middleware (`standardPlugins`, `coordinatorPlugin`, `surfacePolicyPlugin`, `reducedMotionPlugin`, `viewportMetricsPlugin`, `inputGuardsPlugin`, `selectionArbiterPlugin`, `viewportStabilizerPlugin`, `rafSchedulePlugin`), unified sensors (`standardSensors`, `pointerSensor`, `trackpadSensor`, `webkitGestureSensor`, `forceTouchSensor`, `hoverSensor`, `pointerLockSensor`, `a11ySensor`), plus tree-shakeable subpaths `@gestures/dom/projectors` and `@gestures/dom/helpers`.

## Install

```bash
pnpm add @gestures/dom @gestures/recognizers
```

## Subpaths

- `@gestures/dom` — `attach`, `attachSurface`, `standardSensors`, `standardPlugins`, re-exported combinators, sensors, and plugins
- `@gestures/dom/projectors` — `viewportProjector`, `elementProjector`, `planarHomographyProjector`, `contentRectProjector`, `computeContentRect`
- `@gestures/dom/helpers` — `observeReducedMotion`, `observeDevicePixelRatio`, `onScrollEnd`, `scrubAnimation`, `releaseAnimation`, `regrabAnimation`, `bindDismiss`, `requestSmartPointerLock`, `focusInputSynchronously`, `dismissKeyboardWithoutJump`, `createDelegatedInkBridge`, `isPointInOrNearActiveSelection`

## Example

```ts
import { attachSurface, rafSchedulePlugin } from '@gestures/dom';
import { pan, tap } from '@gestures/recognizers';

const handle = attachSurface(el, {
  plugins: [rafSchedulePlugin()],
  gestures: [
    pan({ axis: 'x', onChange: (e) => console.log(e.deltaX) }),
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
