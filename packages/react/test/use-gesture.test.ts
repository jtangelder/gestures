// @vitest-environment happy-dom
import { act, createElement, useRef, useState } from 'react';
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
import { makePointer, makeWheel, mountReact } from './react-test-helpers.js';

afterEach(() => {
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

    // Re-render with updated args — must NOT reset accumulated offset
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

    const tree = mountReact(createElement(HoverBox));
    const el = tree.container.querySelector('[data-testid="hover-box"]') as HTMLDivElement;

    // Touch pointerenter is ignored by default
    el.dispatchEvent(makePointer('pointerenter', { pointerType: 'touch', clientX: 10, clientY: 10, timeStamp: 5 }));
    expect(states).toHaveLength(0);

    // Mouse enter -> hovering: true
    el.dispatchEvent(makePointer('pointerenter', { pointerType: 'mouse', clientX: 12, clientY: 18, timeStamp: 10 }));
    expect(states).toHaveLength(1);
    expect(states[0]?.hovering).toBe(true);
    expect(states[0]?.active).toBe(true);
    expect(states[0]?.first).toBe(true);
    expect(states[0]?.xy).toEqual([12, 18]);

    // Mouse leave -> hovering: false
    el.dispatchEvent(makePointer('pointerleave', { pointerType: 'mouse', clientX: 12, clientY: 18, timeStamp: 50 }));
    expect(states).toHaveLength(2);
    expect(states[1]?.hovering).toBe(false);
    expect(states[1]?.active).toBe(false);
    expect(states[1]?.last).toBe(true);

    tree.unmount();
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

    const tree = mountReact(createElement(ScrollBox));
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

    vi.advanceTimersByTime(250);
    expect(states[states.length - 1]?.last).toBe(true);
    expect(states[states.length - 1]?.scrolling).toBe(false);

    tree.unmount();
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

  it('useGesture keeps drag and pinch simultaneous after mount effect (C1)', () => {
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

  it('useWheel and useMove survive React setState re-renders without cancelling active gestures (C2, R2)', () => {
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
    // Second wheel event must continue the same gesture (total movement 50, first: false, not restarted!)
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

  it('useGesture disposes old bindings on target toggle, preserves keyed list offsets on reorder, reconciles dynamic handlers, and emits cancel from onDragStart (C3, R2)', () => {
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

    const toggleTree = mountReact(createElement(ToggleTarget, { useExternal: false }));
    const refEl = toggleTree.container.querySelector('[data-testid="ref-el"]') as HTMLDivElement;

    // Switch to external target -> refEl binding must be disposed!
    toggleTree.rerender(createElement(ToggleTarget, { useExternal: true }));
    calls.length = 0;
    refEl.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 10 }));
    refEl.dispatchEvent(makePointer('pointermove', { clientX: 30, clientY: 0, timeStamp: 20 }));
    refEl.dispatchEvent(makePointer('pointerup', { clientX: 30, clientY: 0, timeStamp: 30 }));
    expect(calls).toEqual([]);

    // Switch back to ref mode -> extEl binding must be disposed!
    toggleTree.rerender(createElement(ToggleTarget, { useExternal: false }));
    calls.length = 0;
    extEl.dispatchEvent(makePointer('pointerdown', { clientX: 0, clientY: 0, timeStamp: 50 }));
    extEl.dispatchEvent(makePointer('pointermove', { clientX: 30, clientY: 0, timeStamp: 60 }));
    extEl.dispatchEvent(makePointer('pointerup', { clientX: 30, clientY: 0, timeStamp: 70 }));
    expect(calls).toEqual([]);
    toggleTree.unmount();
    extEl.remove();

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

    // Remove 'a' -> 'b' shifts to index 0, must keep accumulated offset!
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
      const bind = useGesture({ onDrag: () => {} }, { drag: dragCfg as Parameters<typeof useDrag>[1] });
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

    // 2. Structurally equal plain nested config + same DOM element reference must NOT trigger surface rebuild
    const boxA = document.createElement('div');
    const boxB = document.createElement('div');
    buildReads = 0;
    const tree = mountReact(createElement(DragBox, { dragCfg: makeDragCfg(boxA) }));
    const afterMountReads = buildReads;
    expect(afterMountReads).toBeGreaterThan(0);

    tree.rerender(createElement(DragBox, { dragCfg: makeDragCfg(boxA) }));
    expect(buildReads).toBe(afterMountReads);

    // 3. Switching to a distinct DOM element (0 own enumerable keys) must NOT be treated as equal -> triggers rebuild
    tree.rerender(createElement(DragBox, { dragCfg: makeDragCfg(boxB) }));
    expect(buildReads).toBeGreaterThan(afterMountReads);

    tree.unmount();
  });
});
