# Migrating from `@use-gesture`

[`@gestures/react`](../../packages/react) provides lightweight React 18/19 lifecycle wrappers — `useSurface()`, `<GestureSurface>`, and `useMotion()` — on top of `@gestures/dom`, `@gestures/recognizers`, and `@gestures/physics`.

## Install

```bash
pnpm add @gestures/react @gestures/dom @gestures/recognizers
```

Add `@gestures/physics` if you want rubber-band bounds, fling decay, snap detents, and springs via `useMotion()` / `withPhysics()`.

## Concept mapping

| `@use-gesture` | `@gestures/react` / `@gestures` |
| --- | --- |
| `useDrag(fn, config)` | `useSurface({ gestures: pan({ ... }) })` or `<GestureSurface gestures={pan({ ... })} />` |
| `usePinch(fn, config)` | `pinch({ ... })` inside `useSurface` / `<GestureSurface>` |
| `useWheel(fn, config)` | `pan({ acceptWheel: true })` (backed by `trackpadSensor()`) |
| `useMove(fn)` / `useHover(fn)` | `hoverSensor()` + `onFrame` observing `frame.kind === 'direct' && frame.phase === 'hover'` |
| `useGesture({ onDrag, onPinch, ... })` | `simultaneous(...)` / `exclusive(...)` / `sequence(...)` / `race(...)` |
| `bounds` / `rubberband` / springs | `useMotion({ bounds, snap, decay, spring })` + `withPhysics(node, motion)` |
| `threshold` | `slopPx` (default per-device slop: `4 px` mouse, `6 px` pen, `10 px` touch) |
| `enabled: boolean` | Supported directly on recognizers, `useSurface()`, and `<GestureSurface>` |
| `event.stopPropagation()` | Not used — cross-tree arbitration flows through `Coordinator` |

## Example (`useSurface`, `<GestureSurface>`, and `useMotion`)

Both `useSurface()` and `<GestureSurface>` update gestures and callbacks **in place** across re-renders without tearing down live drags or DOM listeners:

```tsx
import { useRef } from 'react';
import { GestureSurface, useMotion, useSurface } from '@gestures/react';
import { simultaneous } from '@gestures/dom';
import { withPhysics } from '@gestures/physics/motion';
import { pan, pinch } from '@gestures/recognizers';

export function PhysicsTrack() {
  const trackEl = useRef<HTMLDivElement>(null);
  const motion = useMotion({
    bounds: { x: [-180, 180] },
    onUpdate: ({ x }) => {
      if (trackEl.current) trackEl.current.style.transform = `translate3d(${x}px, 0, 0)`;
    },
  });
  const { ref } = useSurface<HTMLDivElement>({
    gestures: withPhysics(pan({ axis: 'x' }), motion),
  });

  return (
    <div
      ref={(el) => {
        trackEl.current = el;
        ref(el);
      }}
      tabIndex={0}
      className="track"
    />
  );
}

export function Canvas({
  onPan,
  onZoom,
}: {
  onPan: (dx: number, dy: number) => void;
  onZoom: (ds: number, fx: number, fy: number) => void;
}) {
  return (
    <GestureSurface
      as="section"
      tabIndex={0}
      className="canvas"
      gestures={simultaneous(
        pan({ axis: 'both', onChange: (e) => onPan(e.deltaX, e.deltaY) }),
        pinch({ onChange: (e) => onZoom(e.deltaScale, e.focalX, e.focalY) }),
      )}
    />
  );
}
```

## What you gain by switching

- **Live contact handoff:** `sequence(hold(), pan())` transfers a pressed finger straight from hold into drag without lifting.
- **Native trackpad + Safari rotation:** `trackpadSensor()` and `webkitGestureSensor()` prevent paired `wheel(ctrlKey: true)` double-zoom on Safari while exposing native trackpad pinch and rotation.
- **Accessibility & programmatic control:** `a11ySensor()` + `trigger({ action: 'zoom', scaleFactor: 1.25 })` (returned by `useSurface()`) cover keyboard and single-pointer WCAG 2.2 AA alternatives through the same recognizer pipeline.
- **Reproducible bug reports:** Record real-device input with `@gestures/devtools` and replay it deterministically in Node (see [debugging-and-replay.md](debugging-and-replay.md)).
