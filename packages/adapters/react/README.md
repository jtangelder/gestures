# @gestures/react

Thin, React 18/19 StrictMode- and SSR-safe `useGestures()` hook for `@gestures/dom`. Updates callbacks in place via `handle.update()` without tearing down active drags.

## Install

```bash
pnpm add @gestures/react @gestures/core @gestures/dom @gestures/recognizers
```

## Example

```tsx
import { useRef } from 'react';
import { standardPlugins, standardSensors } from '@gestures/dom';
import { useGestures } from '@gestures/react';
import { pan } from '@gestures/recognizers';

export function Draggable() {
  const ref = useRef<HTMLDivElement>(null);
  useGestures(ref, {
    sensors: standardSensors(),
    plugins: standardPlugins(),
    gestures: [pan({ axis: 'both', onMove: (e) => console.log(e.deltaX, e.deltaY) })],
  });
  return <div ref={ref} />;
}
```

## Links

- Live Demo & Docs: https://jorik.dev/gestures/
- Interactive Playground: https://jorik.dev/gestures/playground.html
- Repository: https://github.com/jtangelder/gestures

## License

MIT
