# Migrating from Hammer.js

`@gestures` is a modern, TypeScript-first replacement built around Pointer Events, trackpad `WheelEvent`/Safari `GestureEvent`, active stylus palm rejection, WCAG 2.2 AA accessibility, and zero `stopPropagation()`.

## Concept mapping

| Hammer.js | `@gestures` |
| --- | --- |
| `new Hammer(el)` / `new Hammer.Manager(el)` | `attachSurface(el, { gestures: [...] })` (or lean `attach()` for pointer-only bundles) |
| `new Hammer.Tap()` / `doubletap` | `tap({ taps: 1 })` / `tap({ taps: 2 })` |
| `new Hammer.Press({ time: 400 })` | `hold({ delayMs: 400, onHighlight, onStart, onEnd, onCancel })` |
| `new Hammer.Pan({ direction: Hammer.DIRECTION_HORIZONTAL })` | `pan({ axis: 'x' })` (automatically emits `touch-action: pan-y`) |
| `new Hammer.Swipe()` | `swipe({ directions: ['left', 'right'] })` (or `mode: 'fling'` for release-velocity) |
| `new Hammer.Pinch()` / `new Hammer.Rotate()` | `pinch()` / `rotate()` (or combined focal `transform()`) |
| `a.recognizeWith(b)` | `simultaneous(a, b)` |
| `singleTap.requireFailure(doubleTap)` | `exclusive(doubleTap, singleTap)` |
| *(manual flag hacking for hold-then-drag)* | `sequence(hold(), pan())` (hands the live finger straight over without lifting) |
| `mc.destroy()` | `handle.dispose()` or pass `signal: abortController.signal` |
| `mc.set({ enable: false })` | Pass `enabled: false` to recognizers and call `handle.update(...)` |

## Before & after

### Hammer.js

```js
import Hammer from 'hammerjs';

const mc = new Hammer.Manager(el);
const pan = new Hammer.Pan({ direction: Hammer.DIRECTION_ALL });
const pinch = new Hammer.Pinch();
const doubleTap = new Hammer.Tap({ event: 'doubletap', taps: 2 });
const singleTap = new Hammer.Tap({ event: 'singletap' });

pinch.recognizeWith(pan);
singleTap.requireFailure(doubleTap);

mc.add([pan, pinch, doubleTap, singleTap]);
mc.on('panmove', (ev) => camera.pan(ev.deltaX, ev.deltaY));
mc.on('pinchmove', (ev) => camera.zoom(ev.scale));
mc.on('doubletap', () => camera.reset());
mc.on('singletap', (ev) => camera.selectAt(ev.center.x, ev.center.y));

// Teardown:
mc.destroy();
```

### `@gestures`

```ts
import { attachSurface, exclusive, simultaneous } from '@gestures/dom';
import { pan, pinch, tap } from '@gestures/recognizers';

const ac = new AbortController();

const handle = attachSurface(el, {
  signal: ac.signal,
  gestures: [
    simultaneous(
      pan({ axis: 'both', onChange: (e) => camera.pan(e.deltaX, e.deltaY) }),
      pinch({ onChange: (e) => camera.zoomAt(e.deltaScale, e.focalX, e.focalY) }),
    ),
    exclusive(
      tap({ taps: 2, onRecognize: () => camera.reset() }),
      tap({ taps: 1, onRecognize: (e) => camera.selectAt(e.x, e.y) }),
    ),
  ],
});

// Teardown (either works):
ac.abort();
handle.dispose();
```

## Key behavioral differences to know

1. **Incremental deltas vs. Hammer cumulative `deltaX`:** `pan()` gives you both `deltaX`/`deltaY` (per-frame step) and `totalX`/`totalY` (cumulative since activation).
2. **`onChange` fires on activation too:** Continuous recognizers invoke `onChange` on both `'began'` and `'changed'`, so you rarely need to duplicate rendering code inside `onStart`.
3. **Scroll safety by default:** `pan({ axis: 'x' })` sets strict `touch-action: pan-y` so vertical page scrolling stays on the compositor thread. Pass `touchActionMode: 'pan-y'` on multi-touch containers to keep 1-finger vertical scroll native.
4. **No `stopPropagation()`:** Nested surfaces coordinate through a shared per-document `Coordinator` instead of swallowing DOM events.
5. **Trackpad & keyboard work automatically:** `attachSurface()` includes `trackpadSensor()`, `webkitGestureSensor()`, and `a11ySensor()`, so Safari trackpad pinch/rotate, `ctrl+wheel`, arrow keys, `+`/`-`, and `[`/`]` work without extra listeners.
6. **Using React 18/19?** Swap `attachSurface()` for `useSurface()` or `<GestureSurface>` from [`@gestures/react`](../../packages/react) — callbacks and options update in place across re-renders without tearing down live drags.
