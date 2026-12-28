import type { CoordinateProjector, ProjectedDelta, ProjectedPoint } from '@gestures/core';

/**
 * Zero-hot-path-reflow element-local CSS pixel projector (`clientX - rect.left`, `clientY - rect.top`).
 * Caches `getBoundingClientRect()` on creation, cold-boundary `sync()` calls, and before the first contact
 * of an idle session (never inside `pointermove`/`pointerup`/`wheel`).
 * Pair with `attachSurface()` or `viewportMetricsPlugin()` so the cached rect also auto-invalidates on scroll/resize.
 */
export function elementProjector(target: Element): CoordinateProjector {
  let dirty = true;
  let rectLeft = 0;
  let rectTop = 0;

  const sync = () => {
    if (!dirty) return;
    const rect = typeof target.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : null;
    if (rect) {
      rectLeft = rect.left;
      rectTop = rect.top;
      if (rect.width > 0 || rect.height > 0 || rect.left !== 0 || rect.top !== 0) dirty = false;
    }
  };

  sync();

  return {
    id: 'element',
    invalidate() {
      dirty = true;
    },
    sync,
    projectPoint(clientX: number, clientY: number): ProjectedPoint {
      return { x: clientX - rectLeft, y: clientY - rectTop };
    },
    projectDelta(prevClientX: number, prevClientY: number, currClientX: number, currClientY: number): ProjectedDelta {
      return { dx: currClientX - prevClientX, dy: currClientY - prevClientY };
    },
  };
}
