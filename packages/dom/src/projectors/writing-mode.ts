import type {
  CoordinateProjector,
  LogicalDeltas,
  ProjectedDelta,
  ProjectedPoint,
  TextDirection,
  WritingMode,
} from '@gestures/core';
import { projectLogicalAxes } from '@gestures/core/geometry';
import { normalizeWritingMode } from '../sensor-state.js';

export interface WritingModeProjector extends CoordinateProjector {
  readonly writingMode: WritingMode;
  readonly direction: TextDirection;
  projectLogical(dx: number, dy: number): LogicalDeltas;
}

/**
 * Cached writing-mode & direction projector.
 * Preserves right-handed physical (x, y) coordinates (never reflects x/y!) while exposing logical axes.
 */
export function writingModeProjector(el: Element): WritingModeProjector {
  let writingMode: WritingMode = 'horizontal-tb';
  let direction: TextDirection = 'ltr';

  const invalidate = () => {
    const win = el.ownerDocument.defaultView;
    if (!win || typeof win.getComputedStyle !== 'function') return;
    const cs = win.getComputedStyle(el);
    writingMode = normalizeWritingMode(cs.writingMode);
    direction = cs.direction === 'rtl' ? 'rtl' : 'ltr';
  };

  invalidate();

  return {
    id: 'writing-mode',
    get writingMode() {
      return writingMode;
    },
    get direction() {
      return direction;
    },
    invalidate,
    projectPoint(clientX: number, clientY: number): ProjectedPoint {
      return { x: clientX, y: clientY };
    },
    projectDelta(prevClientX: number, prevClientY: number, currClientX: number, currClientY: number): ProjectedDelta {
      return { dx: currClientX - prevClientX, dy: currClientY - prevClientY };
    },
    projectLogical(dx: number, dy: number): LogicalDeltas {
      return projectLogicalAxes(dx, dy, writingMode, direction);
    },
  };
}
