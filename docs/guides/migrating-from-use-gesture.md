# Migrating from `@use-gesture`

[`@gestures/react`](../../packages/react) gives you a drop-in-style migration path with familiar `const bind = useDrag(...)` / `<div {...bind()} />` hooks — plus `useSurface()` and `<GestureSurface>` when you want full `@gestures` composition, `sequence(hold(), pan())`, or `withPhysics()`.

## Install

```bash
pnpm add @gestures/react @gestures/dom @gestures/recognizers
```

## Fast path: `@use-gesture`-compatible hooks

`@gestures/react` exports `useDrag`, `usePinch`, `useWheel`, `useMove`, `useHover`, `useScroll`, and `useGesture`, backed by `@gestures/dom`'s multi-device sensors, `SurfacePolicy`, and `Coordinator`.

```tsx
import { useDrag, useGesture } from '@gestures/react';

export function DraggableCard() {
  const bind = useDrag(
    ({ offset: [x, y], active }) => {
      // offset accumulates across drags; active is true while dragging
      console.log({ x, y, active });
    },
    { bounds: { left: -200, right: 200 }, threshold: 6 },
  );

  return <div {...bind()} className="card" />;
}

export function InteractiveCanvas() {
  const bind = useGesture(
    {
      onDrag: ({ offset: [x, y] }) => setPos(x, y),
      onPinch: ({ offset: [scale] }) => setScale(scale),
      onHover: ({ hovering }) => setHovered(hovering),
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

## Concept mapping

| `@use-gesture` | `@gestures/react` / `@gestures` |
| --- | --- |
| `useDrag` / `usePinch` / `useWheel` / `useMove` / `useHover` / `useScroll` / `useGesture` | Same hook names from `@gestures/react` |
| `bounds` / `scaleBounds` (clamping) | Supported on `@gestures/react` hooks (`bounds`, `scaleBounds`) |
| `rubberband` + springs/fling decay | Wrap recognizers with `withPhysics()` from `@gestures/physics/motion` via `useSurface()` or `<GestureSurface>` |
| `threshold` | Supported as an alias for `slopPx` on `useDrag` (default per-device slop: `4 px` mouse, `6 px` pen, `10 px` touch) |
| `enabled: boolean` | Supported directly on all hooks, `useSurface()`, and `<GestureSurface>` |
| `onRotate`, `onTap`, `onHold`, `onSwipe`, `onTransform`, `onQuickScale`, `onEdge` | Built right into `useGesture()` handlers |
| `event.stopPropagation()` | Not used — cross-tree arbitration flows through `Coordinator` |

## Full `@gestures` API (`useSurface` & `<GestureSurface>`)

Use `useSurface()` or `<GestureSurface>` when you want `simultaneous`, `exclusive`, `sequence(hold(), pan())`, `race`, or `withPhysics()`. Both update gestures and callbacks **in place** across re-renders without tearing down live drags or DOM listeners:

```tsx
import { useSurface, GestureSurface } from '@gestures/react';
import { simultaneous } from '@gestures/dom';
import { withPhysics } from '@gestures/physics/motion';
import { pan, pinch } from '@gestures/recognizers';

export function PhysicsTrack() {
  const { ref, handleRef } = useSurface<HTMLDivElement>({
    gestures: withPhysics(pan({ axis: 'x' }), {
      bounds: { x: [-180, 180] },
      onUpdate: ({ x }) => {
        const el = handleRef.current?.element as HTMLElement | undefined;
        if (el) el.style.transform = `translate3d(${x}px, 0, 0)`;
      },
    }),
  });

  return <div ref={ref} tabIndex={0} className="track" />;
}

export function Canvas({ onPan, onZoom }: { onPan: (dx: number, dy: number) => void; onZoom: (ds: number, fx: number, fy: number) => void }) {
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
