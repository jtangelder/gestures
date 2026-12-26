// @vitest-environment happy-dom
import { act, createElement, StrictMode, useMemo, useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  useDrag,
  useGesture,
  useHover,
  useMove,
  usePinch,
  useScroll,
  useWheel,
  type DragState,
  type HoverState,
  type MoveState,
  type PinchState,
  type ScrollState,
  type WheelState,
} from '@gestures/react';
import { cleanupMountedTrees, makePointer, makeWheel, mountReact } from './react-test-helpers.js';

afterEach(() => {
  cleanupMountedTrees();
  vi.useRealTimers();
});

describe('@gestures/react — @use-gesture compatible hooks', () => {
  it('useDrag supports bind(), offset accumulation, bounds, memo, args, modifiers, and cancel()', () => {
    const states: DragState[] = [];

    function Draggable({ itemId }: { readonly itemId: string }) {
      const bind = useDrag(
        (state) => {
          states.push(state);
          return state.first ? 'started-memo' : state.memo;
        },
        {
          slopPx: 4,
          bounds: { left: -50, right: 50, top: -50, bottom: 50 },
        },
      );
      return createElement('div', { ...bind(itemId), 'data-testid': 'drag-box' });
    }

    const tree = mountReact(createElement(Draggable, { itemId: 'card-1' }));
    const el = tree.container.querySelector('[data-testid="drag-box"]') as HTMLDivElement;

    // First drag: 0 -> 30px right with shiftKey
    el.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, shiftKey: true, timeStamp: 10 }));
    el.dispatchEvent(makePointer('pointermove', { clientX: 30, clientY: 0, shiftKey: true, timeStamp: 20 }));
    el.dispatchEvent(makePointer('pointerup', { clientX: 30, clientY: 0, shiftKey: true, timeStamp: 30 }));

    expect(states.length).toBeGreaterThanOrEqual(2);
    const firstState = states[0];
    const lastState = states[states.length - 1];
    expect(firstState?.first).toBe(true);
    expect(firstState?.active).toBe(true);
    expect(firstState?.down).toBe(true);
    expect(firstState?.shiftKey).toBe(true);
    expect(firstState?.args).toEqual(['card-1']);
    expect(lastState?.last).toBe(true);
    expect(lastState?.active).toBe(false);
    expect(lastState?.memo).toBe('started-memo');
    expect(lastState?.offset[0]).toBeCloseTo(30, 0);

    // Re-render with updated args — must not reset accumulated offset
    tree.rerender(createElement(Draggable, { itemId: 'card-2' }));

    // Second drag: +40px right -> accumulated offset clamps to bounds.right = 50
    states.length = 0;
    el.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 100 }));
    el.dispatchEvent(makePointer('pointermove', { clientX: 40, clientY: 0, timeStamp: 110 }));
    el.dispatchEvent(makePointer('pointerup', { clientX: 40, clientY: 0, timeStamp: 120 }));

    const clampedEnd = states[states.length - 1];
    expect(clampedEnd?.args).toEqual(['card-2']);
    expect(clampedEnd?.offset[0]).toBe(50);

    // Imperative cancel() during drag
    states.length = 0;
    el.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 200 }));
    el.dispatchEvent(makePointer('pointermove', { clientX: 20, clientY: 0, timeStamp: 210 }));
    expect(states[0]?.active).toBe(true);
    states[0]?.cancel();
    expect(states[states.length - 1]?.canceled).toBe(true);
    expect(states[states.length - 1]?.last).toBe(true);

    tree.unmount();
  });

  it('useDrag supports binding multiple list elements via bind(arg)', () => {
    const seen = new Map<string, number>();

    function List() {
      const bind = useDrag(
        ({ args: [id], movement: [mx] }) => {
          seen.set(String(id), mx);
        },
        { slopPx: 4 },
      );
      return createElement(
        'div',
        null,
        createElement('div', { ...bind('a'), 'data-testid': 'item-a' }),
        createElement('div', { ...bind('b'), 'data-testid': 'item-b' }),
      );
    }

    const tree = mountReact(createElement(List));
    const elA = tree.container.querySelector('[data-testid="item-a"]') as HTMLDivElement;
    const elB = tree.container.querySelector('[data-testid="item-b"]') as HTMLDivElement;

    elA.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 10 }));
    elA.dispatchEvent(makePointer('pointermove', { clientX: 25, clientY: 0, timeStamp: 20 }));
    elA.dispatchEvent(makePointer('pointerup', { clientX: 25, clientY: 0, timeStamp: 30 }));

    elB.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 40 }));
    elB.dispatchEvent(makePointer('pointermove', { clientX: -30, clientY: 0, timeStamp: 50 }));
    elB.dispatchEvent(makePointer('pointerup', { clientX: -30, clientY: 0, timeStamp: 60 }));

    expect(seen.get('a')).toBeGreaterThan(10);
    expect(seen.get('b')).toBeLessThan(-10);

    tree.unmount();
  });

  it('usePinch tracks trackpad ctrl+wheel pinch and scaleBounds', () => {
    const states: PinchState[] = [];

    function PinchBox() {
      const bind = usePinch(
        (state) => {
          states.push(state);
        },
        { scaleSlop: 0.01, scaleBounds: { min: 0.5, max: 2 } },
      );
      return createElement('div', { ...bind(), 'data-testid': 'pinch-box' });
    }

    const tree = mountReact(createElement(PinchBox));
    const el = tree.container.querySelector('[data-testid="pinch-box"]') as HTMLDivElement;

    // Trackpad pinch is emitted as ctrlKey + wheel event
    el.dispatchEvent(makeWheel({ ctrlKey: true, deltaY: -40, clientX: 100, clientY: 80, timeStamp: 10 }));
    el.dispatchEvent(makeWheel({ ctrlKey: true, deltaY: -40, clientX: 100, clientY: 80, timeStamp: 20 }));

    expect(states.length).toBeGreaterThan(0);
    const latest = states[states.length - 1];
    expect(latest?.pinching).toBe(true);
    expect(latest?.scale).toBeGreaterThan(1);
    expect(latest?.offset[0]).toBeGreaterThan(1);
    expect(latest?.offset[0]).toBeLessThanOrEqual(2);
    expect(latest?.origin).toEqual([100, 80]);

    tree.unmount();
  });

  it('useWheel tracks wheel/trackpad scroll deltas and offset', () => {
    vi.useFakeTimers();
    const states: WheelState[] = [];

    function WheelBox() {
      const bind = useWheel((state) => {
        states.push(state);
      });
      return createElement('div', { ...bind(), 'data-testid': 'wheel-box' });
    }

    const tree = mountReact(createElement(WheelBox));
    const el = tree.container.querySelector('[data-testid="wheel-box"]') as HTMLDivElement;

    el.dispatchEvent(makeWheel({ deltaX: 10, deltaY: 25, timeStamp: 10 }));
    el.dispatchEvent(makeWheel({ deltaX: 5, deltaY: 15, timeStamp: 20 }));

    expect(states.length).toBeGreaterThanOrEqual(2);
    expect(states[0]?.first).toBe(true);
    expect(states[0]?.wheeling).toBe(true);
    const activeState = states[states.length - 1];
    expect(activeState?.offset).toEqual([15, 40]);

    vi.advanceTimersByTime(250);
    expect(states[states.length - 1]?.last).toBe(true);
    expect(states[states.length - 1]?.wheeling).toBe(false);

    tree.unmount();
  });

  it('useMove tracks non-pressed pointer hover movement via hoverSensor', () => {
    vi.useFakeTimers();
    const states: MoveState[] = [];

    function MoveBox() {
      const bind = useMove((state) => {
        states.push(state);
      });
      return createElement('div', { ...bind(), 'data-testid': 'move-box' });
    }

    const tree = mountReact(createElement(MoveBox));
    const el = tree.container.querySelector('[data-testid="move-box"]') as HTMLDivElement;

    el.dispatchEvent(makePointer('pointermove', { clientX: 10, clientY: 20, buttons: 0, timeStamp: 10 }));
    el.dispatchEvent(makePointer('pointermove', { clientX: 25, clientY: 30, buttons: 0, timeStamp: 26 }));

    expect(states.length).toBeGreaterThanOrEqual(2);
    expect(states[0]?.first).toBe(true);
    expect(states[0]?.moving).toBe(true);
    expect(states[1]?.xy).toEqual([25, 30]);
    expect(states[1]?.delta).toEqual([15, 10]);

    vi.advanceTimersByTime(250);
    expect(states[states.length - 1]?.last).toBe(true);
    expect(states[states.length - 1]?.moving).toBe(false);

    tree.unmount();
  });

  it('useHover tracks mouse pointerenter / pointerleave and ignores touch by default', () => {
    const states: HoverState[] = [];

    function HoverBox() {
      const bind = useHover((state) => {
        states.push(state);
      });
      return createElement('div', { ...bind(), 'data-testid': 'hover-box' });
    }

    let tree: ReturnType<typeof mountReact> | undefined;
    const sibling = document.createElement('button');
    try {
      tree = mountReact(createElement(HoverBox));
      const el = tree.container.querySelector('[data-testid="hover-box"]') as HTMLDivElement;

      // Touch pointerenter is ignored by default (and suppresses synthetic mouse hover within 500ms)
      el.dispatchEvent(makePointer('pointerenter', { pointerType: 'touch', clientX: 10, clientY: 10, timeStamp: 5 }));
      el.dispatchEvent(makePointer('pointerenter', { pointerType: 'mouse', clientX: 10, clientY: 10, timeStamp: 10 }));
      expect(states).toHaveLength(0);

      // Real mouse enter after the 500ms post-touch window -> hovering: true
      el.dispatchEvent(makePointer('pointerenter', { pointerType: 'mouse', clientX: 12, clientY: 18, timeStamp: 600 }));
      expect(states).toHaveLength(1);
      expect(states[0]?.hovering).toBe(true);
      expect(states[0]?.active).toBe(true);
      expect(states[0]?.first).toBe(true);
      expect(states[0]?.xy).toEqual([12, 18]);

      // Mouse leave -> hovering: false
      el.dispatchEvent(makePointer('pointerleave', { pointerType: 'mouse', clientX: 12, clientY: 18, timeStamp: 650 }));
      expect(states).toHaveLength(2);
      expect(states[1]?.hovering).toBe(false);
      expect(states[1]?.active).toBe(false);
      expect(states[1]?.last).toBe(true);

      // Touch on an unrelated sibling element suppresses synthetic mouse hover on el for 500ms,
      // and an older out-of-order touch timestamp does not shorten that suppression window.
      document.body.appendChild(sibling);
      sibling.dispatchEvent(makePointer('pointerup', { pointerType: 'touch', clientX: 0, clientY: 0, timeStamp: 1000 }));
      sibling.dispatchEvent(makePointer('pointerdown', { pointerType: 'touch', clientX: 0, clientY: 0, timeStamp: 700 }));
      el.dispatchEvent(makePointer('pointerenter', { pointerType: 'mouse', clientX: 12, clientY: 18, timeStamp: 1400 }));
      expect(states).toHaveLength(2);
      el.dispatchEvent(makePointer('pointerenter', { pointerType: 'mouse', clientX: 12, clientY: 18, timeStamp: 1550 }));
      expect(states).toHaveLength(3);
    } finally {
      sibling.remove();
      tree?.unmount();
    }
  });

  it('useScroll tracks scroll position, deltas, and end state', () => {
    vi.useFakeTimers();
    const states: ScrollState[] = [];

    function ScrollBox() {
      const ref = useRef<HTMLDivElement | null>(null);
      useScroll(
        (state) => {
          states.push(state);
        },
        { target: ref },
      );
      return createElement('div', { ref, 'data-testid': 'scroll-box' });
    }

    let tree: ReturnType<typeof mountReact> | undefined;
    try {
      tree = mountReact(createElement(ScrollBox));
      const el = tree.container.querySelector('[data-testid="scroll-box"]') as HTMLDivElement;

      Object.defineProperty(el, 'scrollLeft', { value: 0, writable: true, configurable: true });
      Object.defineProperty(el, 'scrollTop', { value: 40, writable: true, configurable: true });
      el.dispatchEvent(new Event('scroll'));

      el.scrollTop = 100;
      el.dispatchEvent(new Event('scroll'));

      expect(states.length).toBeGreaterThanOrEqual(2);
      expect(states[0]?.first).toBe(true);
      expect(states[0]?.scrolling).toBe(true);
      expect(states[1]?.xy).toEqual([0, 100]);
      expect(states[1]?.delta).toEqual([0, 60]);

      // happy-dom exposes window.onscrollend, so native scrollend drives end state (no premature timer)
      vi.advanceTimersByTime(250);
      expect(states[states.length - 1]?.scrolling).toBe(true);
      el.dispatchEvent(new Event('scrollend'));
      expect(states[states.length - 1]?.last).toBe(true);
      expect(states[states.length - 1]?.scrolling).toBe(false);
    } finally {
      tree?.unmount();
    }

    // Without window.onscrollend, onScrollEnd() falls back to the debounced idle timer
    const origDesc = Object.getOwnPropertyDescriptor(window, 'onscrollend');
    let fallbackTree: ReturnType<typeof mountReact> | undefined;
    try {
      delete (window as unknown as Record<string, unknown>)['onscrollend'];
      states.length = 0;
      fallbackTree = mountReact(createElement(ScrollBox));
      const fbEl = fallbackTree.container.querySelector('[data-testid="scroll-box"]') as HTMLDivElement;
      Object.defineProperty(fbEl, 'scrollLeft', { value: 0, writable: true, configurable: true });
      Object.defineProperty(fbEl, 'scrollTop', { value: 25, writable: true, configurable: true });
      fbEl.dispatchEvent(new Event('scroll'));
      expect(states[states.length - 1]?.scrolling).toBe(true);
      vi.advanceTimersByTime(200);
      expect(states[states.length - 1]?.last).toBe(true);
      expect(states[states.length - 1]?.scrolling).toBe(false);
    } finally {
      fallbackTree?.unmount();
      if (origDesc) Object.defineProperty(window, 'onscrollend', origDesc);
    }
  });

  it('useGesture combines onDrag, onPinch, onHover, and @gestures onTap on a single surface', () => {
    const events: string[] = [];

    function MultiBox() {
      const bind = useGesture(
        {
          onDragStart: () => events.push('drag:start'),
          onDrag: ({ last }) => {
            if (last) events.push('drag:last');
          },
          onDragEnd: () => events.push('drag:end'),
          onPinch: ({ pinching }) => {
            if (pinching) events.push('pinch');
          },
          onHover: ({ hovering }) => events.push(hovering ? 'hover:in' : 'hover:out'),
          onTap: ({ taps }) => events.push(`tap:${taps}`),
        },
        {
          drag: { slopPx: 4 },
          pinch: { scaleSlop: 0.01 },
        },
      );
      return createElement('div', { ...bind(), 'data-testid': 'multi-box' });
    }

    const tree = mountReact(createElement(MultiBox));
    const el = tree.container.querySelector('[data-testid="multi-box"]') as HTMLDivElement;

    // Hover
    el.dispatchEvent(makePointer('pointerenter', { pointerType: 'mouse', clientX: 5, clientY: 5, timeStamp: 1 }));
    el.dispatchEvent(makePointer('pointerleave', { pointerType: 'mouse', clientX: 5, clientY: 5, timeStamp: 2 }));

    // Tap
    el.dispatchEvent(makePointer('pointerdown', { clientX: 10, clientY: 10, timeStamp: 10 }));
    el.dispatchEvent(makePointer('pointerup', { clientX: 10, clientY: 10, timeStamp: 30 }));

    // Drag
    el.dispatchEvent(makePointer('pointerdown', { clientX: 10, clientY: 10, timeStamp: 100 }));
    el.dispatchEvent(makePointer('pointermove', { clientX: 40, clientY: 10, timeStamp: 120 }));
    el.dispatchEvent(makePointer('pointerup', { clientX: 40, clientY: 10, timeStamp: 140 }));

    // Trackpad pinch
    el.dispatchEvent(makeWheel({ ctrlKey: true, deltaY: -40, clientX: 50, clientY: 50, timeStamp: 200 }));

    expect(events).toContain('hover:in');
    expect(events).toContain('hover:out');
    expect(events).toContain('tap:1');
    expect(events).toContain('drag:start');
    expect(events).toContain('drag:last');
    expect(events).toContain('drag:end');
    expect(events).toContain('pinch');

    tree.unmount();
  });

  it('useGesture keeps drag and pinch simultaneous after mount effect', () => {
    const events: string[] = [];

    function Canvas() {
      const bind = useGesture(
        {
          onDrag: ({ active }) => {
            if (active) events.push('drag');
          },
          onPinch: ({ pinching }) => {
            if (pinching) events.push('pinch');
          },
        },
        {
          drag: { slopPx: 4, maxPointers: 2 },
          pinch: { scaleSlop: 0.02 },
        },
      );
      return createElement('div', { ...bind(), 'data-testid': 'canvas' });
    }

    const tree = mountReact(createElement(Canvas));
    const el = tree.container.querySelector('[data-testid="canvas"]') as HTMLDivElement;

    // Two-finger simultaneous pan + pinch-out
    el.dispatchEvent(makePointer('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 100, clientY: 100, timeStamp: 10 }));
    el.dispatchEvent(makePointer('pointerdown', { pointerId: 2, pointerType: 'touch', isPrimary: false, clientX: 200, clientY: 100, timeStamp: 12 }));
    el.dispatchEvent(makePointer('pointermove', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 120, clientY: 140, timeStamp: 24 }));
    el.dispatchEvent(makePointer('pointermove', { pointerId: 2, pointerType: 'touch', isPrimary: false, clientX: 280, clientY: 140, timeStamp: 24 }));

    expect(events).toContain('drag');
    expect(events).toContain('pinch');

    tree.unmount();
  });

  it('useWheel and useMove survive React setState re-renders without cancelling active gestures', () => {
    vi.useFakeTimers();
    const wheelStates: WheelState[] = [];
    const moveStates: MoveState[] = [];

    function ReactiveBox() {
      const [, setCount] = useState(0);
      const bind = useGesture({
        onWheel: (s) => {
          wheelStates.push(s);
          if (s.active) setCount((c) => c + 1);
        },
        onMove: (s) => {
          moveStates.push(s);
          if (s.active) setCount((c) => c + 1);
        },
      });
      return createElement('div', { ...bind(), 'data-testid': 'reactive-box' });
    }

    const tree = mountReact(createElement(ReactiveBox));
    const el = tree.container.querySelector('[data-testid="reactive-box"]') as HTMLDivElement;

    act(() => {
      el.dispatchEvent(makeWheel({ deltaX: 0, deltaY: 20, timeStamp: 1000 }));
    });
    act(() => {
      el.dispatchEvent(makeWheel({ deltaX: 0, deltaY: 30, timeStamp: 1016 }));
    });
    // Second wheel event must continue the same gesture (total movement 50, first: false, not restarted)
    expect(wheelStates.length).toBeGreaterThanOrEqual(2);
    expect(wheelStates[0]?.first).toBe(true);
    expect(wheelStates[1]?.first).toBe(false);
    expect(wheelStates[1]?.movement).toEqual([0, 50]);

    // Imperative cancel() on active wheel emits canceled: true, wheeling: false
    act(() => {
      wheelStates[1]?.cancel();
    });
    expect(wheelStates[wheelStates.length - 1]?.canceled).toBe(true);
    expect(wheelStates[wheelStates.length - 1]?.wheeling).toBe(false);

    act(() => {
      el.dispatchEvent(makePointer('pointermove', { clientX: 10, clientY: 10, buttons: 0, timeStamp: 2000 }));
    });
    act(() => {
      el.dispatchEvent(makePointer('pointermove', { clientX: 30, clientY: 20, buttons: 0, timeStamp: 2016 }));
    });
    expect(moveStates.length).toBeGreaterThanOrEqual(2);
    expect(moveStates[0]?.first).toBe(true);
    expect(moveStates[1]?.first).toBe(false);
    expect(moveStates[1]?.movement).toEqual([20, 10]);

    // Imperative cancel() on active move emits canceled: true, moving: false
    act(() => {
      moveStates[1]?.cancel();
    });
    expect(moveStates[moveStates.length - 1]?.canceled).toBe(true);
    expect(moveStates[moveStates.length - 1]?.moving).toBe(false);

    tree.unmount();
  });

  it('useGesture disposes old bindings on target toggle, preserves keyed list offsets on reorder, reconciles dynamic handlers, and emits cancel from onDragStart', () => {
    // 1. Target toggle disposes inactive mode bindings (no listener leak)
    const calls: string[] = [];
    const extEl = document.createElement('div');
    document.body.appendChild(extEl);

    function ToggleTarget({ useExternal }: { readonly useExternal: boolean }) {
      const bind = useDrag(
        ({ active, movement: [mx] }) => {
          if (active) calls.push(`${useExternal ? 'ext' : 'ref'}:${Math.round(mx)}`);
        },
        { slopPx: 4, ...(useExternal ? { target: extEl } : {}) },
      );
      return createElement('div', { ...bind(), 'data-testid': 'ref-el' });
    }

    let toggleTree: ReturnType<typeof mountReact> | undefined;
    try {
      toggleTree = mountReact(createElement(ToggleTarget, { useExternal: false }));
      const refEl = toggleTree.container.querySelector('[data-testid="ref-el"]') as HTMLDivElement;

      // Switch to external target -> refEl binding must be disposed
      toggleTree.rerender(createElement(ToggleTarget, { useExternal: true }));
      calls.length = 0;
      refEl.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 10 }));
      refEl.dispatchEvent(makePointer('pointermove', { clientX: 30, clientY: 0, timeStamp: 20 }));
      refEl.dispatchEvent(makePointer('pointerup', { clientX: 30, clientY: 0, timeStamp: 30 }));
      expect(calls).toEqual([]);

      // Switch back to ref mode -> extEl binding must be disposed
      toggleTree.rerender(createElement(ToggleTarget, { useExternal: false }));
      calls.length = 0;
      extEl.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 50 }));
      extEl.dispatchEvent(makePointer('pointermove', { clientX: 30, clientY: 0, timeStamp: 60 }));
      extEl.dispatchEvent(makePointer('pointerup', { clientX: 30, clientY: 0, timeStamp: 70 }));
      expect(calls).toEqual([]);
    } finally {
      toggleTree?.unmount();
      extEl.remove();
    }

    // 2. Keyed list removal preserves surviving item's accumulated offset
    const offsets = new Map<string, number>();
    function KeyedList({ items }: { readonly items: readonly string[] }) {
      const bind = useDrag(
        ({ args: [id], offset: [ox] }) => {
          offsets.set(String(id), ox);
        },
        { slopPx: 4 },
      );
      return createElement(
        'div',
        null,
        ...items.map((id) => createElement('div', { key: id, ...bind(id), 'data-testid': `item-${id}` })),
      );
    }

    const listTree = mountReact(createElement(KeyedList, { items: ['a', 'b'] }));
    const elB = listTree.container.querySelector('[data-testid="item-b"]') as HTMLDivElement;
    elB.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 10 }));
    elB.dispatchEvent(makePointer('pointermove', { clientX: 40, clientY: 0, timeStamp: 20 }));
    elB.dispatchEvent(makePointer('pointerup', { clientX: 40, clientY: 0, timeStamp: 30 }));
    const firstOffset = offsets.get('b') ?? 0;
    expect(firstOffset).toBeGreaterThan(35);

    // Remove 'a' -> 'b' shifts to index 0, must keep accumulated offset
    listTree.rerender(createElement(KeyedList, { items: ['b'] }));
    elB.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 100 }));
    elB.dispatchEvent(makePointer('pointermove', { clientX: 30, clientY: 0, timeStamp: 110 }));
    elB.dispatchEvent(makePointer('pointerup', { clientX: 30, clientY: 0, timeStamp: 120 }));
    expect(offsets.get('b') ?? 0).toBeGreaterThan(firstOffset + 25);
    listTree.unmount();

    // 3. Dynamically adding onDrag / onHover after mount + cancelling inside onDragStart
    const dynLog: string[] = [];
    function DynamicSurface({ withDrag, cancelOnStart }: { readonly withDrag: boolean; readonly cancelOnStart?: boolean }) {
      const bind = useGesture(
        {
          onHover: ({ hovering }) => dynLog.push(hovering ? 'hover:in' : 'hover:out'),
          ...(withDrag
            ? {
                onDragStart: (s) => {
                  dynLog.push('drag:start');
                  if (cancelOnStart) s.cancel();
                },
                onDrag: (s) => {
                  if (s.canceled) dynLog.push('drag:canceled');
                },
                onDragEnd: (s) => dynLog.push(`drag:end:${s.canceled}`),
              }
            : {}),
        },
        { drag: { slopPx: 4 } },
      );
      return createElement('div', { ...bind(), 'data-testid': 'dyn-el' });
    }

    const dynTree = mountReact(createElement(DynamicSurface, { withDrag: false }));
    const dynEl = dynTree.container.querySelector('[data-testid="dyn-el"]') as HTMLDivElement;

    // Now dynamically add onDrag with cancelOnStart
    dynTree.rerender(createElement(DynamicSurface, { withDrag: true, cancelOnStart: true }));
    dynEl.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 10 }));
    dynEl.dispatchEvent(makePointer('pointermove', { clientX: 20, clientY: 0, timeStamp: 20 }));
    expect(dynLog).toContain('drag:start');
    expect(dynLog).toContain('drag:canceled');
    expect(dynLog).toContain('drag:end:true');
    dynTree.unmount();
  });

  it('guards config comparison against cyclic plain objects and distinct DOM element instances', () => {
    let buildReads = 0;
    function makeDragCfg(targetHint: HTMLElement): Record<string, unknown> {
      const cfg: Record<string, unknown> = { bounds: { left: -50, right: 50 }, targetHint };
      Object.defineProperty(cfg, 'slopPx', {
        enumerable: false,
        get() {
          buildReads++;
          return 4;
        },
      });
      return cfg;
    }

    function DragBox({ dragCfg }: { readonly dragCfg: Record<string, unknown> }) {
      const bind = useGesture({ onDrag: () => {} }, { drag: dragCfg as NonNullable<Parameters<typeof useDrag>[1]> });
      return createElement('div', { ...bind(), 'data-testid': 'bounded-el' });
    }

    // 1. Cyclic plain object in config must not stack-overflow shallowEqual on re-render
    const cyclicA: Record<string, unknown> = { slopPx: 4 };
    cyclicA['self'] = cyclicA;
    const cyclicB: Record<string, unknown> = { slopPx: 4 };
    cyclicB['self'] = cyclicB;

    const cyclicTree = mountReact(createElement(DragBox, { dragCfg: cyclicA }));
    expect(() => cyclicTree.rerender(createElement(DragBox, { dragCfg: cyclicB }))).not.toThrow();
    cyclicTree.unmount();

    // 2. Structurally equal plain nested config + same DOM element reference must not trigger surface rebuild
    const boxA = document.createElement('div');
    const boxB = document.createElement('div');
    buildReads = 0;
    const tree = mountReact(createElement(DragBox, { dragCfg: makeDragCfg(boxA) }));
    const afterMountReads = buildReads;
    expect(afterMountReads).toBeGreaterThan(0);

    tree.rerender(createElement(DragBox, { dragCfg: makeDragCfg(boxA) }));
    expect(buildReads).toBe(afterMountReads);

    // 3. Switching to a distinct DOM element (0 own enumerable keys) must not be treated as equal -> triggers rebuild
    tree.rerender(createElement(DragBox, { dragCfg: makeDragCfg(boxB) }));
    expect(buildReads).toBeGreaterThan(afterMountReads);

    tree.unmount();
  });

  it('disposes ElementGestureBinding via microtask when a child unmounts without re-rendering the parent hook', async () => {
    let toggleChild!: (open: boolean) => void;
    let dragEvents = 0;

    function ToggleChild({ bindProps }: { readonly bindProps: ReturnType<ReturnType<typeof useDrag>> }) {
      const [open, setOpen] = useState(true);
      toggleChild = setOpen;
      return open ? createElement('div', { ...bindProps, 'data-testid': 'child-drag' }) : null;
    }

    function Parent() {
      const bind = useDrag(() => {
        dragEvents++;
      }, { slopPx: 2 });
      return createElement(ToggleChild, { bindProps: bind() });
    }

    const tree = mountReact(createElement(Parent));
    const el = tree.container.querySelector('[data-testid="child-drag"]') as HTMLElement;
    expect(el).not.toBeNull();
    expect(el.style.getPropertyValue('touch-action')).toBe('none');

    // Child unmounts independently without causing Parent to re-render
    act(() => {
      toggleChild(false);
    });
    await Promise.resolve();
    // Disposed SurfacePolicy must have restored touch-action on the detached element and stopped reacting to events
    expect(el.style.getPropertyValue('touch-action')).toBe('');
    el.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 0 }));
    document.dispatchEvent(makePointer('pointermove', { clientX: 30, clientY: 0, timeStamp: 16 }));
    expect(dragEvents).toBe(0);
    tree.unmount();
  });

  it('advances offset incrementally on WCAG 2.2 semantic keyboard nudge/zoom without warping or sticking active', () => {
    const dragStates: DragState[] = [];
    const pinchStates: PinchState[] = [];

    function KeyboardBox() {
      const bind = useGesture({
        onDrag: (s) => dragStates.push(s),
        onPinch: (s) => pinchStates.push(s),
      }, { drag: { slopPx: 2 } });
      return createElement('div', { ...bind(), tabIndex: 0, 'data-testid': 'kb-box' });
    }

    const tree = mountReact(createElement(KeyboardBox));
    const el = tree.container.querySelector('[data-testid="kb-box"]') as HTMLElement;

    // 1. Two ArrowRight presses advance offset monotonically (never stuck at [24, 0]) and emit discrete inactive state
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    expect(dragStates).toHaveLength(2);
    expect(dragStates[0]?.offset[0]).toBeGreaterThan(0);
    expect(dragStates[1]?.offset[0]).toBeGreaterThan(dragStates[0]?.offset[0] ?? 0);
    expect(dragStates[1]?.active).toBe(false);
    expect(dragStates[1]?.down).toBe(false);
    expect(dragStates[1]?.first).toBe(true);
    expect(dragStates[1]?.last).toBe(true);

    // 2. Pointer drag to +100 followed by ArrowRight must advance beyond 100 (not warp backward)
    el.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 0 }));
    document.dispatchEvent(makePointer('pointermove', { clientX: 100, clientY: 0, timeStamp: 16 }));
    document.dispatchEvent(makePointer('pointerup', { clientX: 100, clientY: 0, timeStamp: 32 }));
    const afterDragX = dragStates[dragStates.length - 1]?.offset[0] ?? 0;
    expect(afterDragX).toBeGreaterThan(100);
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    const afterNudgeX = dragStates[dragStates.length - 1]?.offset[0] ?? 0;
    expect(afterNudgeX).toBeGreaterThan(afterDragX);

    // 3. Two '+' zoom presses advance pinch offset[0] monotonically and stay discrete (pinching: false)
    el.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true }));
    expect(pinchStates).toHaveLength(2);
    expect(pinchStates[0]?.offset[0]).toBeGreaterThan(1);
    expect(pinchStates[1]?.offset[0]).toBeGreaterThan(pinchStates[0]?.offset[0] ?? 1);
    expect(pinchStates[1]?.active).toBe(false);
    expect(pinchStates[1]?.pinching).toBe(false);
    tree.unmount();
  });

  it('reports canceled: true on wheel window blur, resets touchActionMode on clear, and ignores inline from() in surfaceConfigEqual', () => {
    const wheelStates: WheelState[] = [];
    let slopReads = 0;

    function Box({ mode, tick }: { readonly mode: 'manual' | undefined; readonly tick: number }) {
      const dragCfg: Record<string, unknown> = {
        from: () => [tick, 0] as [number, number],
      };
      Object.defineProperty(dragCfg, 'slopPx', {
        enumerable: false,
        get() {
          slopReads++;
          return 4;
        },
      });
      const bind = useGesture(
        {
          onDrag: () => {},
          onWheel: (s) => wheelStates.push(s),
        },
        {
          drag: dragCfg as NonNullable<Parameters<typeof useDrag>[1]>,
          ...(mode !== undefined ? { touchActionMode: mode } : {}),
        },
      );
      return createElement('div', { ...bind(), 'data-testid': 'wheel-box' });
    }

    const tree = mountReact(createElement(Box, { mode: 'manual', tick: 1 }));
    const el = tree.container.querySelector('[data-testid="wheel-box"]') as HTMLElement;
    expect(el.style.getPropertyValue('touch-action')).toBe(''); // touchActionMode: 'manual' leaves inline touch-action untouched

    // Inline from() function identity change alone must not rebuild gesture tree
    const readsAfterMount = slopReads;
    tree.rerender(createElement(Box, { mode: 'manual', tick: 2 }));
    expect(slopReads).toBe(readsAfterMount);

    // Clearing touchActionMode ('manual' -> undefined) must revert to 'auto' and apply touch-action: none for 2D pan
    tree.rerender(createElement(Box, { mode: undefined, tick: 3 }));
    expect(el.style.getPropertyValue('touch-action')).toBe('none');

    // Wheel start followed by window blur must emit canceled: true
    el.dispatchEvent(makeWheel({ deltaX: 0, deltaY: 30, timeStamp: 10 }));
    window.dispatchEvent(new Event('blur'));
    const lastWheel = wheelStates[wheelStates.length - 1];
    expect(lastWheel?.canceled).toBe(true);
    expect(lastWheel?.last).toBe(true);

    tree.unmount();
  });

  it('preserves active bindings and bind() args under React StrictMode, memoized bind() slots, and custom useWheel({ idleMs })', () => {
    vi.useFakeTimers();

    // 1. StrictMode double-effect mount must keep ref-mode binding active and preserve bind() args
    const strictArgs: (readonly unknown[])[] = [];
    function StrictCard() {
      const bind = useDrag((s) => {
        strictArgs.push(s.args);
      });
      return createElement('div', { ...bind('card-42'), 'data-testid': 'strict-card' });
    }
    const strictTree = mountReact(createElement(StrictMode, null, createElement(StrictCard)));
    const strictEl = strictTree.container.querySelector('[data-testid="strict-card"]') as HTMLElement;
    strictEl.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 10 }));
    document.dispatchEvent(makePointer('pointermove', { clientX: 25, clientY: 0, timeStamp: 26 }));
    document.dispatchEvent(makePointer('pointerup', { clientX: 25, clientY: 0, timeStamp: 42 }));
    expect(strictArgs.length).toBeGreaterThan(0);
    expect(strictArgs[0]).toEqual(['card-42']);
    strictTree.unmount();

    // 2. Parent re-render must not wipe args of a live memoized bind() slot
    const memoArgs: (readonly unknown[])[] = [];
    function MemoHost({ tick }: { readonly tick: number }) {
      const bind = useDrag((s) => {
        memoArgs.push(s.args);
      });
      const memoBind = useMemo(() => bind('card-99'), [bind]);
      return createElement('div', { ...memoBind, 'data-testid': 'memo-card', 'data-tick': tick });
    }
    const memoTree = mountReact(createElement(MemoHost, { tick: 1 }));
    memoTree.rerender(createElement(MemoHost, { tick: 2 }));
    const memoEl = memoTree.container.querySelector('[data-testid="memo-card"]') as HTMLElement;
    memoEl.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 10 }));
    document.dispatchEvent(makePointer('pointermove', { clientX: 25, clientY: 0, timeStamp: 26 }));
    document.dispatchEvent(makePointer('pointerup', { clientX: 25, clientY: 0, timeStamp: 42 }));
    expect(memoArgs.length).toBeGreaterThan(0);
    expect(memoArgs[0]).toEqual(['card-99']);
    memoTree.unmount();

    // 3. useWheel({ idleMs }) forwards idleTimeoutMs on mount and dynamically on rerender
    const wheelEvents: WheelState[] = [];
    function WheelIdleBox({ idleMs }: { readonly idleMs: number }) {
      const bind = useWheel(
        (s) => {
          wheelEvents.push(s);
        },
        { idleMs },
      );
      return createElement('div', { ...bind(), 'data-testid': 'wheel-idle' });
    }
    const wheelTree = mountReact(createElement(WheelIdleBox, { idleMs: 300 }));
    const wheelEl = wheelTree.container.querySelector('[data-testid="wheel-idle"]') as HTMLElement;
    wheelEl.dispatchEvent(makeWheel({ deltaX: 0, deltaY: 20, timeStamp: 10 }));
    vi.advanceTimersByTime(200);
    expect(wheelEvents[wheelEvents.length - 1]?.last).toBe(false);
    vi.advanceTimersByTime(150);
    expect(wheelEvents[wheelEvents.length - 1]?.last).toBe(true);

    // Rerender with shorter idleMs: 80 -> subsequent wheel stream must end after 80ms (< default 150ms)
    wheelEvents.length = 0;
    wheelTree.rerender(createElement(WheelIdleBox, { idleMs: 80 }));
    wheelEl.dispatchEvent(makeWheel({ deltaX: 0, deltaY: 20, timeStamp: 500 }));
    vi.advanceTimersByTime(100);
    expect(wheelEvents[wheelEvents.length - 1]?.last).toBe(true);
    wheelTree.unmount();
  });

  it('preserves per-slot args across memoized and unmemoized bind calls and remounting children', async () => {
    const multiArgs: (readonly unknown[])[] = [];
    function MultiSlotHost({ labelB, showA }: { readonly labelB: string; readonly showA: boolean }) {
      const bind = useDrag((s) => {
        multiArgs.push(s.args);
      });
      const memoA = useMemo(() => bind('A'), [bind]);
      const bindB = bind(labelB);
      return createElement(
        'div',
        null,
        showA ? createElement('div', { ...memoA, 'data-testid': 'slot-a' }) : null,
        createElement('div', { ...bindB, 'data-testid': 'slot-b' }),
      );
    }
    const multiTree = mountReact(createElement(MultiSlotHost, { labelB: 'B1', showA: true }));
    multiTree.rerender(createElement(MultiSlotHost, { labelB: 'B2', showA: true }));
    const slotA = multiTree.container.querySelector('[data-testid="slot-a"]') as HTMLElement;
    const slotB = multiTree.container.querySelector('[data-testid="slot-b"]') as HTMLElement;
    slotA.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 10 }));
    document.dispatchEvent(makePointer('pointermove', { clientX: 25, clientY: 0, timeStamp: 26 }));
    document.dispatchEvent(makePointer('pointerup', { clientX: 25, clientY: 0, timeStamp: 42 }));
    expect(multiArgs[0]).toEqual(['A']);
    multiArgs.length = 0;
    slotB.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 50 }));
    document.dispatchEvent(makePointer('pointermove', { clientX: 25, clientY: 0, timeStamp: 66 }));
    document.dispatchEvent(makePointer('pointerup', { clientX: 25, clientY: 0, timeStamp: 82 }));
    expect(multiArgs[0]).toEqual(['B2']);

    // Unmount memoized child A -> parent re-renders -> remount memoized child A preserves args ['A']
    multiTree.rerender(createElement(MultiSlotHost, { labelB: 'B3', showA: false }));
    await Promise.resolve();
    multiTree.rerender(createElement(MultiSlotHost, { labelB: 'B4', showA: true }));
    multiArgs.length = 0;
    const slotA2 = multiTree.container.querySelector('[data-testid="slot-a"]') as HTMLElement;
    slotA2.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 100 }));
    document.dispatchEvent(makePointer('pointermove', { clientX: 25, clientY: 0, timeStamp: 116 }));
    document.dispatchEvent(makePointer('pointerup', { clientX: 25, clientY: 0, timeStamp: 132 }));
    expect(multiArgs[0]).toEqual(['A']);
    multiTree.unmount();
  });

  it('ignores momentum wheel ticks when acceptMomentum is false and cancels cleanly on blur', () => {
    const momWheels: WheelState[] = [];
    function NoMomWheel() {
      const bind = useWheel((s) => momWheels.push(s), { acceptMomentum: false });
      return createElement('div', { ...bind(), 'data-testid': 'no-mom' });
    }
    const noMomTree = mountReact(createElement(NoMomWheel));
    const noMomEl = noMomTree.container.querySelector('[data-testid="no-mom"]') as HTMLElement;
    noMomEl.dispatchEvent(makeWheel({ deltaX: 0, deltaY: 30, timeStamp: 10 }));
    const countBeforeMom = momWheels.length;
    const momEv = makeWheel({ deltaX: 0, deltaY: 10, timeStamp: 26 });
    Object.defineProperty(momEv, 'momentum', { value: true });
    noMomEl.dispatchEvent(momEv);
    expect(momWheels.length).toBe(countBeforeMom);
    window.dispatchEvent(new Event('blur'));
    expect(momWheels[momWheels.length - 1]?.canceled).toBe(true);
    noMomTree.unmount();
  });

  it('isolates drag and wheel, keeps repeated drags alive alongside hover moves, and avoids double-counting mid-drag keyboard nudges', () => {
    const drags: DragState[] = [];
    const wheels: WheelState[] = [];
    function CombinedBox() {
      const bind = useGesture({
        onDrag: (s) => drags.push(s),
        onWheel: (s) => wheels.push(s),
        onMove: () => {},
      });
      return createElement('div', { ...bind(), tabIndex: 0, 'data-testid': 'combo' });
    }
    const comboTree = mountReact(createElement(CombinedBox));
    const comboEl = comboTree.container.querySelector('[data-testid="combo"]') as HTMLElement;

    // wheel fires ONLY onWheel, not onDrag
    comboEl.dispatchEvent(makeWheel({ deltaX: 0, deltaY: 40, timeStamp: 5 }));
    expect(wheels.length).toBeGreaterThan(0);
    expect(drags.length).toBe(0);

    // hover moves keep onMove live while Drag #1 AND Drag #2 both succeed
    comboEl.dispatchEvent(makePointer('pointermove', { pointerType: 'mouse', buttons: 0, clientX: 5, clientY: 5, timeStamp: 10 }));
    comboEl.dispatchEvent(makePointer('pointerdown', { pointerType: 'mouse', buttons: 1, clientX: 0, clientY: 0, timeStamp: 20 }));
    document.dispatchEvent(makePointer('pointermove', { pointerType: 'mouse', buttons: 1, clientX: 30, clientY: 0, timeStamp: 36 }));
    document.dispatchEvent(makePointer('pointerup', { pointerType: 'mouse', buttons: 0, clientX: 30, clientY: 0, timeStamp: 50 }));
    const dragsAfterFirst = drags.length;
    expect(dragsAfterFirst).toBeGreaterThan(0);

    // Slight mouse hover move resets move's idle timer -> Drag #2 must not be starved
    comboEl.dispatchEvent(makePointer('pointermove', { pointerType: 'mouse', buttons: 0, clientX: 32, clientY: 5, timeStamp: 60 }));
    comboEl.dispatchEvent(makePointer('pointerdown', { pointerType: 'mouse', buttons: 1, clientX: 0, clientY: 0, timeStamp: 70 }));
    document.dispatchEvent(makePointer('pointermove', { pointerType: 'mouse', buttons: 1, clientX: 50, clientY: 0, timeStamp: 86 }));
    expect(drags.length).toBeGreaterThan(dragsAfterFirst);
    const offsetBeforeNudge = drags[drags.length - 1]?.offset[0] ?? 0;

    // mid-drag ArrowRight (+24px) + 1px pointermove must not double-count offset, and blur cancel must still emit canceled: true
    comboEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    document.dispatchEvent(makePointer('pointermove', { pointerType: 'mouse', buttons: 1, clientX: 51, clientY: 0, timeStamp: 102 }));
    const offsetAfterMove = drags[drags.length - 1]?.offset[0] ?? 0;
    expect(offsetAfterMove).toBeCloseTo(offsetBeforeNudge + 25, 0);
    window.dispatchEvent(new Event('blur'));
    expect(drags[drags.length - 1]?.canceled).toBe(true);
    comboTree.unmount();
  });

  it('wires passthrough cancel handlers, honors per-gesture enabled: false, and defaults idleMs to 150', async () => {
    const { DEFAULT_IDLE_MS } = await import('../src/react-recognizers.js');
    expect(DEFAULT_IDLE_MS).toBe(150);

    const el = document.createElement('div');
    el.setAttribute('data-testid', 'cancel-box');
    el.getBoundingClientRect = () =>
      ({ x: 0, y: 0, left: 0, top: 0, right: 300, bottom: 200, width: 300, height: 200, toJSON() {} }) as DOMRect;
    document.body.appendChild(el);

    const cancels: string[] = [];
    const drags: DragState[] = [];
    function Host({ dragEnabled }: { readonly dragEnabled: boolean }) {
      useGesture(
        {
          onDrag: (s) => drags.push(s),
          onRotateCancel: () => cancels.push('rotate'),
          onHoldCancel: () => cancels.push('hold'),
          onEdgeCancel: () => cancels.push('edge'),
        },
        { target: el, drag: { enabled: dragEnabled }, hold: { delayMs: 200 }, edge: { edge: 'left', edgeWidthPx: 30 } },
      );
      return null;
    }

    let tree: ReturnType<typeof mountReact> | undefined;
    try {
      tree = mountReact(createElement(Host, { dragEnabled: false }));
      // Disabled drag must ignore pointer pan even while hold/edge remain active on the same surface
      el.dispatchEvent(makePointer('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 5, clientY: 50, timeStamp: 10 }));
      document.dispatchEvent(makePointer('pointermove', { pointerId: 1, pointerType: 'touch', clientX: 60, clientY: 50, timeStamp: 26 }));
      expect(drags).toHaveLength(0);

      // Trigger blur cancellation while edge is active
      window.dispatchEvent(new Event('blur'));
      expect(cancels).toContain('edge');

      tree.rerender(createElement(Host, { dragEnabled: true }));
      el.dispatchEvent(makePointer('pointerdown', { pointerId: 2, pointerType: 'mouse', buttons: 1, clientX: 0, clientY: 0, timeStamp: 100 }));
      document.dispatchEvent(makePointer('pointermove', { pointerId: 2, pointerType: 'mouse', buttons: 1, clientX: 40, clientY: 0, timeStamp: 116 }));
      expect(drags.length).toBeGreaterThan(0);
      document.dispatchEvent(makePointer('pointerup', { pointerId: 2, pointerType: 'mouse', buttons: 0, clientX: 40, clientY: 0, timeStamp: 132 }));
    } finally {
      tree?.unmount();
      el.remove();
    }
  });

  it('uses gesture-scoped cancel() on HoverState and ScrollState and waits for native scrollend without premature timer', () => {
    vi.useFakeTimers();
    const hoverStates: HoverState[] = [];
    const scrollStates: ScrollState[] = [];
    const dragStates: DragState[] = [];

    function Host() {
      const bind = useGesture({
        onDrag: (s) => dragStates.push(s),
        onHover: (s) => hoverStates.push(s),
        onScroll: (s) => scrollStates.push(s),
      });
      return createElement('div', { ...bind(), 'data-testid': 'hs-box' });
    }

    let tree: ReturnType<typeof mountReact> | undefined;
    try {
      tree = mountReact(createElement(Host));
      const el = tree.container.querySelector('[data-testid="hs-box"]') as HTMLDivElement;
      el.dispatchEvent(makePointer('pointerenter', { pointerType: 'mouse', clientX: 4, clientY: 4, timeStamp: 1 }));
      hoverStates[0]?.cancel();
      expect(hoverStates.at(-1)?.canceled).toBe(true);
      expect(hoverStates.at(-1)?.hovering).toBe(false);
    } finally {
      tree?.unmount();
    }

    // Dedicated native scrollend check on an element exposing onscrollend before mount
    const scrollEl = document.createElement('div');
    Object.defineProperty(scrollEl, 'scrollLeft', { value: 0, writable: true, configurable: true });
    Object.defineProperty(scrollEl, 'scrollTop', { value: 30, writable: true, configurable: true });
    Object.defineProperty(scrollEl, 'onscrollend', { value: null, writable: true, configurable: true });
    document.body.appendChild(scrollEl);
    const nativeStates: ScrollState[] = [];
    const nativeDrags: DragState[] = [];
    function NativeScrollHost() {
      useGesture(
        { onDrag: (s) => nativeDrags.push(s), onScroll: (s) => nativeStates.push(s) },
        { target: scrollEl },
      );
      return null;
    }
    let nativeTree: ReturnType<typeof mountReact> | undefined;
    try {
      nativeTree = mountReact(createElement(NativeScrollHost));
      scrollEl.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(500);
      // Native scrollend has not fired yet, so scroll must still be active
      expect(nativeStates.at(-1)?.scrolling).toBe(true);

      // Gesture-scoped cancel() cancels only scroll, not an active drag on the same surface
      scrollEl.dispatchEvent(makePointer('pointerdown', { pointerType: 'mouse', buttons: 1, clientX: 0, clientY: 0, timeStamp: 10 }));
      document.dispatchEvent(makePointer('pointermove', { pointerType: 'mouse', buttons: 1, clientX: 40, clientY: 0, timeStamp: 26 }));
      expect(nativeDrags.at(-1)?.active).toBe(true);
      nativeStates[0]?.cancel();
      expect(nativeStates.at(-1)?.canceled).toBe(true);
      expect(nativeStates.at(-1)?.scrolling).toBe(false);
      expect(nativeDrags.at(-1)?.canceled).toBe(false);
      document.dispatchEvent(makePointer('pointerup', { pointerType: 'mouse', buttons: 0, clientX: 40, clientY: 0, timeStamp: 40 }));

      // Real scrollend ends a subsequent scroll cleanly with the native event timestamp
      const scrollEv = new Event('scroll');
      Object.defineProperty(scrollEv, 'timeStamp', { value: 132 });
      scrollEl.dispatchEvent(scrollEv);
      expect(nativeStates.at(-1)?.scrolling).toBe(true);
      const endEv = new Event('scrollend');
      Object.defineProperty(endEv, 'timeStamp', { value: 500 });
      scrollEl.dispatchEvent(endEv);
      expect(nativeStates.at(-1)?.scrolling).toBe(false);
      expect(nativeStates.at(-1)?.last).toBe(true);
      expect(nativeStates.at(-1)?.timeStamp).toBe(500);
    } finally {
      nativeTree?.unmount();
      scrollEl.remove();
    }

    // wheel.idleMs change without a wheel handler must not recreate the surface handle
    const boxEl = document.createElement('div');
    document.body.appendChild(boxEl);
    const seenHoverKinds: string[] = [];
    const drags: DragState[] = [];
    function IdleNoWheel({ idleMs }: { readonly idleMs: number }) {
      useGesture(
        {
          onDrag: (s) => drags.push(s),
          onHover: (s) => seenHoverKinds.push(s.deviceKind),
        },
        { target: boxEl, wheel: { idleMs } },
      );
      return null;
    }
    let iwTree: ReturnType<typeof mountReact> | undefined;
    try {
      iwTree = mountReact(createElement(IdleNoWheel, { idleMs: 300 }));
      boxEl.dispatchEvent(makePointer('pointerdown', { pointerId: 1, pointerType: 'mouse', buttons: 1, clientX: 0, clientY: 0, timeStamp: 10 }));
      document.dispatchEvent(makePointer('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 1, clientX: 40, clientY: 0, timeStamp: 26 }));
      expect(drags.at(-1)?.active).toBe(true);
      iwTree.rerender(createElement(IdleNoWheel, { idleMs: 100 }));
      document.dispatchEvent(makePointer('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 1, clientX: 60, clientY: 0, timeStamp: 42 }));
      expect(drags.at(-1)?.active).toBe(true);
      expect(drags.at(-1)?.movement[0]).toBeGreaterThanOrEqual(40);
      document.dispatchEvent(makePointer('pointerup', { pointerId: 1, pointerType: 'mouse', buttons: 0, clientX: 60, clientY: 0, timeStamp: 58 }));

      // Empty pointerType on hover must preserve 'unknown', not mislabel as 'mouse'
      boxEl.dispatchEvent(makePointer('pointerenter', { pointerType: '', clientX: 4, clientY: 4, timeStamp: 70 }));
      expect(seenHoverKinds).toEqual(['unknown']);
    } finally {
      iwTree?.unmount();
      boxEl.remove();
    }
  });

  it('does not double-fire onDragEnd when onDrag calls state.cancel() on release', () => {
    const boxEl = document.createElement('div');
    document.body.appendChild(boxEl);
    const ends: boolean[] = [];
    function Host() {
      useGesture(
        {
          onDrag: (s) => {
            if (!s.active) s.cancel();
          },
          onDragEnd: (s) => {
            ends.push(s.canceled);
          },
        },
        { target: boxEl, drag: { slopPx: 2 } },
      );
      return null;
    }
    let tree: ReturnType<typeof mountReact> | undefined;
    try {
      tree = mountReact(createElement(Host));
      boxEl.dispatchEvent(makePointer('pointerdown', { pointerId: 1, pointerType: 'mouse', buttons: 1, clientX: 0, clientY: 0, timeStamp: 10 }));
      document.dispatchEvent(makePointer('pointermove', { pointerId: 1, pointerType: 'mouse', buttons: 1, clientX: 30, clientY: 0, timeStamp: 26 }));
      document.dispatchEvent(makePointer('pointerup', { pointerId: 1, pointerType: 'mouse', buttons: 0, clientX: 30, clientY: 0, timeStamp: 42 }));
      expect(ends).toHaveLength(1);
    } finally {
      tree?.unmount();
      boxEl.remove();
    }
  });
});
