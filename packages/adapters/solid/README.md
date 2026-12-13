# @gestures/solid

Thin SolidJS `createGestures()` primitive for `@gestures/dom`.

## Install

```bash
pnpm add @gestures/solid @gestures/core @gestures/dom @gestures/recognizers
```

## Example

```tsx
import { standardPlugins, standardSensors } from '@gestures/dom';
import { pan } from '@gestures/recognizers';
import { createGestures } from '@gestures/solid';

export function Draggable() {
  let el: HTMLDivElement | undefined;
  createGestures(() => el, () => ({
    sensors: standardSensors(),
    plugins: standardPlugins(),
    gestures: [pan({ axis: 'both', onMove: (e) => console.log(e.totalX, e.totalY) })],
  }));
  return <div ref={el} />;
}
```

## Links

- Live Demo & Docs: https://jorik.dev/gestures/
- Interactive Playground: https://jorik.dev/gestures/playground.html
- Repository: https://github.com/jtangelder/gestures

## License

MIT
