# @gestures/recognizers

Pure ES2022, zero-DOM built-in gesture recognizers for `@gestures/core`: `tap`, `hold`, `pan`, `swipe`, `pinch`, `rotate`, `transform`, `quickScale`, `edge`, `withPalmGuard`, and `asyncRecognizer`.

## Install

```bash
pnpm add @gestures/core @gestures/recognizers
```

## Example

```ts
import { simultaneous } from '@gestures/core';
import { attach, standardPlugins, standardSensors } from '@gestures/dom';
import { pan, pinch, swipe } from '@gestures/recognizers';

attach(el, {
  sensors: standardSensors(),
  plugins: standardPlugins(),
  gestures: [
    simultaneous(
      pan({ axis: 'both', onMove: (e) => console.log(e.deltaX, e.deltaY) }),
      swipe({ maxDurationMs: Infinity, requireDisplacementAlignment: false, onRecognize: (e) => console.log(e.direction) }),
      pinch({ onMove: (e) => console.log(e.scale) }),
    ),
  ],
});
```

## Links

- Live Demo & Docs: https://jorik.dev/gestures/
- Interactive Playground: https://jorik.dev/gestures/playground.html
- Repository: https://github.com/jtangelder/gestures

## License

MIT
