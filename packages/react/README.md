# @gestures/react

React 18/19 adapter for [`@gestures`](https://jorik.dev/gestures/), exposing three focused primitives on top of `@gestures/dom` and `@gestures/physics`:

- **`useSurface()`** — hook wrapper around `attachSurface()` with in-place gesture updates across re-renders (never tears down live drags or DOM listeners).
- **`<GestureSurface>`** — polymorphic declarative component rendering any DOM element tag (`as="div"`, `"section"`, `"canvas"`, etc.).
- **`useMotion()`** — creates and keeps a stable `MotionController` across re-renders for `withPhysics()`.
- Re-exports the DAG combinators (`simultaneous`, `exclusive`, `sequence`, `race`) from `@gestures/dom`.

## Install

```bash
pnpm add @gestures/react @gestures/dom @gestures/recognizers @gestures/physics
```

## Hook (`useSurface`)

```tsx
import { simultaneous, useSurface } from '@gestures/react';
import { pan, pinch } from '@gestures/recognizers';

interface CanvasProps {
  onPan: (dx: number, dy: number) => void;
  onZoom: (deltaScale: number, focalX: number, focalY: number) => void;
}

export function Canvas({ onPan, onZoom }: CanvasProps) {
  const { ref, trigger } = useSurface<HTMLDivElement>({
    gestures: simultaneous(
      pan({ axis: 'both', onChange: (e) => onPan(e.deltaX, e.deltaY) }),
      pinch({ onChange: (e) => onZoom(e.deltaScale, e.focalX, e.focalY) }),
    ),
  });

  return (
    <>
      <div ref={ref} tabIndex={0} className="canvas" />
      <button type="button" onClick={() => trigger({ action: 'zoom', scaleFactor: 1.25 })}>
        Zoom in
      </button>
    </>
  );
}
```

## Component (`<GestureSurface>`) & Motion (`useMotion`)

```tsx
import { useRef } from 'react';
import { GestureSurface, useMotion } from '@gestures/react';
import { withPhysics } from '@gestures/physics';
import { pan } from '@gestures/recognizers';

export function SwipeCard() {
  const cardRef = useRef<HTMLElement>(null);
  const motion = useMotion({
    bounds: { x: [-120, 120] },
    onUpdate: ({ x }) => {
      if (cardRef.current) cardRef.current.style.transform = `translate3d(${x}px, 0, 0)`;
    },
  });

  return (
    <GestureSurface
      ref={cardRef}
      as="section"
      className="card"
      gestures={withPhysics(pan({ axis: 'x' }), motion)}
    >
      Swipe me
    </GestureSurface>
  );
}
```

## Links

- [Documentation & live playground](https://jorik.dev/gestures/)
- [API Reference](https://jorik.dev/gestures/api/)
- [GitHub repository](https://github.com/jtangelder/gestures)

## License

MIT
