import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

// Enable React act() environment flag for happy-dom unit tests
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

export interface MountedTree {
  readonly container: HTMLDivElement;
  rerender(node: ReactNode): void;
  unmount(): void;
}

const activeTrees = new Set<MountedTree>();

export function cleanupMountedTrees(): void {
  for (const tree of [...activeTrees]) {
    tree.unmount();
  }
  activeTrees.clear();
}

export function mountReact(node: ReactNode): MountedTree {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  act(() => {
    root.render(node);
  });
  let unmounted = false;
  const tree: MountedTree = {
    container,
    rerender(next: ReactNode) {
      act(() => {
        root.render(next);
      });
    },
    unmount() {
      if (unmounted) return;
      unmounted = true;
      activeTrees.delete(tree);
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
  activeTrees.add(tree);
  return tree;
}

export function makePointer(
  type: string,
  init: PointerEventInit & { timeStamp?: number; isTrusted?: boolean } = {},
): PointerEvent {
  const { timeStamp, isTrusted, ...rest } = init;
  const ev = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true,
    buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
    button: 0,
    ...rest,
  });
  if (timeStamp !== undefined) Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
  if (isTrusted !== undefined) Object.defineProperty(ev, 'isTrusted', { value: isTrusted, configurable: true });
  return ev;
}

export function makeWheel(init: WheelEventInit & { timeStamp?: number } = {}): WheelEvent {
  const { timeStamp, ...rest } = init;
  const ev = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...rest });
  if (init.ctrlKey !== undefined && ev.ctrlKey !== init.ctrlKey) {
    Object.defineProperty(ev, 'ctrlKey', { value: init.ctrlKey, configurable: true });
  }
  if (init.shiftKey !== undefined && ev.shiftKey !== init.shiftKey) {
    Object.defineProperty(ev, 'shiftKey', { value: init.shiftKey, configurable: true });
  }
  if (init.clientX !== undefined && ev.clientX !== init.clientX) {
    Object.defineProperty(ev, 'clientX', { value: init.clientX, configurable: true });
  }
  if (init.clientY !== undefined && ev.clientY !== init.clientY) {
    Object.defineProperty(ev, 'clientY', { value: init.clientY, configurable: true });
  }
  if (timeStamp !== undefined) Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
  return ev;
}
