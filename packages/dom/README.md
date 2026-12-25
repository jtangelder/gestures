# @gestures/dom

Browser ingestion, lean `attach()` (defaults to `[pointerSensor()]`), batteries-included `attachSurface()`, re-exported DAG combinators (`simultaneous`, `exclusive`, `sequence`, `race`), opt-in `AttachPlugin` middleware (`standardPlugins`, `coordinatorPlugin`, `surfacePolicyPlugin`, `reducedMotionPlugin`, `viewportMetricsPlugin`, `inputGuardsPlugin`, `selectionArbiterPlugin`, `viewportStabilizerPlugin`, `rafSchedulePlugin`), unified sensors (`standardSensors`, `pointerSensor`, `trackpadSensor`, `webkitGestureSensor`, `forceTouchSensor`, `hoverSensor`, `pointerLockSensor`, `a11ySensor`), plus tree-shakeable subpaths `@gestures/dom/projectors` and `@gestures/dom/helpers`.

## Install

```bash
pnpm add @gestures/dom @gestures/recognizers
```

## Subpaths

- `@gestures/dom`: `attach`, `attachSurface`, `standardSensors`, `standardPlugins`, `computeTouchAction`, `TouchActionMode`, re-exported combinators, sensors (with lazy element-scoped `{ passive: false }` binding on `trackpadSensor` & `webkitGestureSensor`), and plugins
- `@gestures/dom/projectors`: `viewportProjector`, `elementProjector`, `planarHomographyProjector`, `contentRectProjector`, `computeContentRect`
- `@gestures/dom/helpers`: `observeReducedMotion`, `observeDevicePixelRatio`, `onScrollEnd`, `scrubAnimation`, `releaseAnimation`, `regrabAnimation`, `bindDismiss`, `requestSmartPointerLock`, `focusInputSynchronously`, `dismissKeyboardWithoutJump`, `createDelegatedInkBridge`, `isPointInOrNearActiveSelection`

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

## Mobile Scroll Preservation

Pass `touchActionMode: 'pan-y'` (or `'pan-x'` for horizontal scrollers) to `attachSurface()` or `surfacePolicyPlugin()` to avoid locking vertical page scrolling on multi-touch (`pinch`, `rotate`, 2-finger `pan`) or gated vertical gestures (`sequence(hold(), pan())`, `quickScale`):

```ts
attachSurface(el, {
  touchActionMode: 'pan-y',
  gestures: [pinch({ onChange: onPinchChange }), sequence(hold({ delayMs: 250 }), pan({ axis: 'both', onChange: onPanChange }))],
});
```

1-finger vertical swipes scroll the page natively; element-scoped `touchstart`/`touchmove` prevention engages only when 2+ fingers land, a gesture becomes active, or a rapid Tap #2 drags vertically.

`quickScale()` and `sequence()` also preserve scrolling automatically even under default `touchActionMode: 'auto'`:
- `quickScale()` emits `touch-action: manipulation` while idle, narrows to `none` right after Tap #1 lifts for the `maxIntervalMs` (default `300 ms` on touch; `400 ms` pen / `500 ms` mouse) Tap #2 window, and relaxes immediately on timeout or Tap #2 release.
- `sequence()` (such as `sequence(hold(), pan())` or `sequence(tap(), pan())`) merges only unlocked steps into `touch-action`, keeping scrolling unlocked until the preceding step activates and keeping `touchmove` prevention active-only for deferred `sequence()` steps (`surfacePolicyPlugin()` also registers element-scoped `touchstart`/`touchend`/`touchcancel` for touch-guard tracking) so same-touch `hold -> pan` handoffs never lose the touch to scrolling.

## Links

- Live Demo & Docs: https://jorik.dev/gestures/
- API Reference: https://jorik.dev/gestures/api/
- Interactive Playground: https://jorik.dev/gestures/playground.html
- Repository: https://github.com/jtangelder/gestures

## License

MIT
