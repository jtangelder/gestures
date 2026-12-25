# @gestures/react

React 18/19 adapter for [`@gestures`](https://jorik.dev/gestures/), offering two ergonomic layers on top of `@gestures/dom` and `@gestures/recognizers`:

1. **Direct `@gestures` wrappers**: `useSurface()` and `<GestureSurface>` — batteries-included lifecycle management with in-place gesture updates across re-renders (never tears down live drags or DOM listeners).
2. **`@use-gesture`-compatible hooks**: `useDrag()`, `usePinch()`, `useWheel()`, `useMove()`, `useHover()`, `useScroll()`, and `useGesture()` — familiar `const bind = useDrag(...)` / `<div {...bind()} />` ergonomics backed by `@gestures/dom`'s multi-device sensors, `SurfacePolicy`, and `Coordinator`.

## Install

```bash
pnpm add @gestures/react @gestures/dom @gestures/recognizers
```

## Simple Wrapper (`useSurface` & `<GestureSurface>`)

```tsx
import { useSurface } from '@gestures/react';
import { simultaneous } from '@gestures/dom';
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

Or declaratively with `<GestureSurface>`:

```tsx
import { useState } from 'react';
import { GestureSurface } from '@gestures/react';
import { pan } from '@gestures/recognizers';

export function SwipeCard() {
  const [x, setX] = useState(0);

  return (
    <GestureSurface
      as="section"
      className="card"
      style={{ transform: `translate3d(${x}px, 0, 0)` }}
      gestures={[pan({ axis: 'x', onChange: (e) => setX(e.totalX) })]}
    >
      Swipe me
    </GestureSurface>
  );
}
```

## `@use-gesture`-Style Hooks

```tsx
import { useDrag, useGesture } from '@gestures/react';

export function DraggableCard() {
  const bind = useDrag(({ offset: [x, y], active }) => {
    // offset accumulates across drags; active is true while dragging
    console.log({ x, y, active });
  });

  return <div {...bind()} className="card" />;
}

export function InteractiveCanvas() {
  const bind = useGesture(
    {
      onDrag: ({ offset: [x, y] }) => console.log('drag', x, y),
      onPinch: ({ offset: [scale] }) => console.log('pinch', scale),
      onHover: ({ hovering }) => console.log('hover', hovering),
      onTap: ({ taps }) => console.log('tapped', taps),
    },
    {
      drag: { bounds: { left: -200, right: 200 } },
      pinch: { scaleBounds: { min: 0.5, max: 3 } },
    },
  );

  return <div {...bind()} className="canvas" />;
}
```

## Links

- [Documentation & live playground](https://jorik.dev/gestures/)
- [API Reference](https://jorik.dev/gestures/api/)
- [GitHub repository](https://github.com/jtangelder/gestures)

## License

MIT
