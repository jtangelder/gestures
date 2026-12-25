# @gestures/recognizers

Pure ES2022, zero-DOM built-in gesture recognizers for `@gestures/core`: `tap`, `hold`, `pan`, `swipe`, `pinch`, `rotate`, `transform` (with direct-pointer slop & velocity), `quickScale`, `edge`, `withPalmGuard` (default `maxTouchDiameterPx: 90`), and `asyncRecognizer`. Built-in recognizers accept `enabled?: boolean` for toggling in place via `handle.update()`.

## Install

```bash
pnpm add @gestures/dom @gestures/recognizers
```

## Example

```ts
import { attachSurface, simultaneous } from '@gestures/dom';
import { pan, pinch, swipe } from '@gestures/recognizers';

attachSurface(el, {
  gestures: [
    simultaneous(
      pan({ axis: 'both', onChange: (e) => console.log(e.deltaX, e.deltaY) }),
      swipe({ mode: 'fling', onRecognize: (e) => console.log(e.direction) }),
      pinch({ onChange: (e) => console.log(e.scale) }),
    ),
  ],
});
```

## Links

- Live Demo & Docs: https://jorik.dev/gestures/
- API Reference: https://jorik.dev/gestures/api/
- Interactive Playground: https://jorik.dev/gestures/playground.html
- Repository: https://github.com/jtangelder/gestures

## License

MIT
