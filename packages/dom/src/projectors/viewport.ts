import type { CoordinateProjector, ProjectedDelta, ProjectedPoint } from '@gestures/core';

/** Zero-reflow viewport CSS-px projector (recommended default for translate3d targets). */
export function viewportProjector(): CoordinateProjector {
  return {
    id: 'viewport',
    invalidate() {},
    projectPoint(clientX: number, clientY: number): ProjectedPoint {
      return { x: clientX, y: clientY };
    },
    projectDelta(prevClientX: number, prevClientY: number, currClientX: number, currClientY: number): ProjectedDelta {
      return { dx: currClientX - prevClientX, dy: currClientY - prevClientY };
    },
  };
}
