# Migrating from `@use-gesture`

`@gestures` works in plain TypeScript, React, Vue, Svelte, Solid, and Web Components with one small handle (`update()`, `adopt()`, `trigger()`, `dispose()`). You do not need a framework adapter package to avoid stale closures or mid-drag teardown.

## Concept mapping

| `@use-gesture` | `@gestures` |
| --- | --- |
| `useDrag` / `createUseGesture` | `attachSurface(el, { gestures: pan(...) })` |
| `usePinch` / `useWheel` | `pinch(...)` / `pan({ acceptWheel: true })` (trackpad pinch + wheel are included by default in `attachSurface()`) |
| `movement: [mx, my]` / `delta: [dx, dy]` | `e.totalX` / `e.totalY` and `e.deltaX` / `e.deltaY` |
| `velocity: [vx, vy]` | `e.vx` / `e.vy` (px/s) |
| `bounds` + `rubberband` | `withPhysics(pan(...), { bounds: { x: [-200, 200] }, onUpdate })` from `@gestures/physics/motion` |
| `filterTaps: true` | Built-in per-device slop (`4 px` mouse, `6 px` pen, `10 px` touch) + `exclusive()` |
| `axis: 'lock'` | `pan({ axis: 'both', lockAngleDeg: ... })` (sticky-rail axis lock with breakout) |
| `enabled: boolean` | Pass `enabled` to recognizers and call `handle.update(...)` |
| `event.stopPropagation()` | Not used — cross-tree arbitration flows through `Coordinator` |

## React without stale closures or torn-down drags

Mount the handle once, then update callbacks and options in place with `handle.update()` whenever props or state change:

```tsx
import { useEffect, useRef } from 'react';
import { attachSurface, simultaneous } from '@gestures/dom';
import { pan, pinch } from '@gestures/recognizers';

export function Canvas({
  disabled,
  onPan,
  onZoom,
}: {
  disabled?: boolean;
  onPan: (dx: number, dy: number) => void;
  onZoom: (deltaScale: number, fx: number, fy: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const handleRef = useRef<ReturnType<typeof attachSurface> | null>(null);

  const buildGestures = () =>
    simultaneous(
      pan({ enabled: !disabled, onChange: (e) => onPan(e.deltaX, e.deltaY) }),
      pinch({ enabled: !disabled, onChange: (e) => onZoom(e.deltaScale, e.focalX, e.focalY) }),
    );

  useEffect(() => {
    if (!ref.current) return;
    const handle = attachSurface(ref.current, { gestures: buildGestures() });
    handleRef.current = handle;
    return () => {
      handle.dispose();
      handleRef.current = null;
    };
  }, []);

  // Re-wire latest callbacks/options in place without aborting an active drag
  useEffect(() => {
    handleRef.current?.update({ gestures: buildGestures() });
  }, [disabled, onPan, onZoom]);

  return <div ref={ref} tabIndex={0} className="canvas" />;
}
```

## Replacing `bounds` & `rubberband` with `@gestures/physics/motion`

Instead of manually combining `rubberband` math with `requestAnimationFrame` or a separate spring library, wrap the recognizer tree directly:

```ts
import { attachSurface } from '@gestures/dom';
import { createMotion, withPhysics } from '@gestures/physics/motion';
import { pan } from '@gestures/recognizers';

const motion = createMotion({
  bounds: { x: [-180, 180] },
  onUpdate: ({ x }) => {
    sheetEl.style.transform = `translate3d(${x}px, 0, 0)`;
  },
});

attachSurface(sheetEl, {
  gestures: withPhysics(pan({ axis: 'x' }), motion),
});
```

## What you gain by switching

- **Live contact handoff:** `sequence(hold(), pan())` transfers a pressed finger straight from hold into drag without lifting.
- **Native trackpad + Safari rotation:** `trackpadSensor()` and `webkitGestureSensor()` prevent paired `wheel(ctrlKey: true)` double-zoom on Safari while exposing native trackpad pinch and rotation.
- **Accessibility & programmatic control:** `a11ySensor()` + `handle.trigger({ action: 'zoom', scaleFactor: 1.25 })` cover keyboard and single-pointer WCAG 2.2 AA alternatives through the same recognizer pipeline.
- **Reproducible bug reports:** Record real-device input with `@gestures/devtools` and replay it deterministically in Node (see [debugging-and-replay.md](debugging-and-replay.md)).
