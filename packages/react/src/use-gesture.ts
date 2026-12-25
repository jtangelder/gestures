import { useCallback, useEffect, useRef, type RefCallback } from 'react';
import type { BindingSnapshot } from './config-equal.js';
import { ElementGestureBinding } from './gesture-binding.js';
import type {
  BaseHookConfig,
  DragConfig,
  DragState,
  GestureHandler,
  HoverConfig,
  HoverState,
  MoveConfig,
  MoveState,
  PinchConfig,
  PinchState,
  ReactBindProps,
  ReactGestureBind,
  ScrollConfig,
  ScrollState,
  UseGestureConfig,
  UseGestureHandlers,
  WheelConfig,
  WheelState,
} from './gesture-state.js';
import type { SurfaceTarget } from './surface.js';

const EMPTY_ARGS: readonly unknown[] = [];

interface BindSlot {
  readonly ref: RefCallback<Element>;
  args: readonly unknown[];
  element: Element | null;
}

function resolveExternalTarget(target: SurfaceTarget<Element>): Element | null {
  if (!target) return null;
  if ('current' in target) return target.current;
  return target;
}

/**
 * Multi-gesture React hook matching `@use-gesture/react`'s `useGesture(handlers, config)` API,
 * powered by `@gestures/dom`'s `attachSurface()` and `@gestures/recognizers`.
 */
export function useGesture(handlers: UseGestureHandlers, config: UseGestureConfig = {}): ReactGestureBind {
  const snapshotRef = useRef<BindingSnapshot>({ handlers, config });
  snapshotRef.current = { handlers, config };

  const slotsRef = useRef<BindSlot[]>([]);
  const renderSlotIdxRef = useRef(0);
  renderSlotIdxRef.current = 0;

  // Key live bindings by DOM Element identity so keyed list reorders preserve offsets & active gestures
  const bindingsByElRef = useRef<Map<Element, ElementGestureBinding>>(new Map());
  const pendingDetachRef = useRef<Set<Element>>(new Set());
  const detachFlushScheduledRef = useRef(false);
  const targetBindingRef = useRef<ElementGestureBinding | null>(null);

  const flushPendingDetaches = useCallback(() => {
    detachFlushScheduledRef.current = false;
    if (pendingDetachRef.current.size === 0) return;
    for (const detachedEl of pendingDetachRef.current) {
      const binding = bindingsByElRef.current.get(detachedEl);
      if (binding) {
        binding.dispose();
        bindingsByElRef.current.delete(detachedEl);
      }
    }
    pendingDetachRef.current.clear();
  }, []);

  const scheduleDetachFlush = useCallback(() => {
    if (detachFlushScheduledRef.current) return;
    detachFlushScheduledRef.current = true;
    queueMicrotask(flushPendingDetaches);
  }, [flushPendingDetaches]);

  const attachElement = useCallback((el: Element, args: readonly unknown[]) => {
    pendingDetachRef.current.delete(el);
    const snap = snapshotRef.current;
    const existing = bindingsByElRef.current.get(el);
    if (snap.config.enabled === false) {
      if (existing) {
        existing.dispose();
        bindingsByElRef.current.delete(el);
      }
      return;
    }
    if (existing) {
      existing.update(snap, args);
      return;
    }
    bindingsByElRef.current.set(el, new ElementGestureBinding(el, snap, args));
  }, []);

  const disposeRefBindings = useCallback(() => {
    for (const binding of bindingsByElRef.current.values()) {
      binding.dispose();
    }
    bindingsByElRef.current.clear();
    pendingDetachRef.current.clear();
    detachFlushScheduledRef.current = false;
  }, []);

  const disposeAll = useCallback(() => {
    disposeRefBindings();
    if (targetBindingRef.current) {
      targetBindingRef.current.dispose();
      targetBindingRef.current = null;
    }
    for (const slot of slotsRef.current) {
      slot.element = null;
      slot.args = EMPTY_ARGS;
    }
  }, [disposeRefBindings]);

  // Sync updated handlers/config/args on every commit without detaching live listeners or losing offsets.
  useEffect(() => {
    const snap = snapshotRef.current;
    const activeSlotCount = renderSlotIdxRef.current;
    for (let i = activeSlotCount; i < slotsRef.current.length; i++) {
      const staleSlot = slotsRef.current[i];
      if (staleSlot) staleSlot.args = EMPTY_ARGS;
    }
    while (slotsRef.current.length > activeSlotCount && slotsRef.current[slotsRef.current.length - 1]?.element === null) {
      slotsRef.current.pop();
    }

    if (snap.config.target !== undefined) {
      // Entering target mode: dispose any ref-mode bindings so no stale listeners leak
      disposeRefBindings();
      const el = resolveExternalTarget(snap.config.target);
      if (!el || snap.config.enabled === false) {
        if (targetBindingRef.current) {
          targetBindingRef.current.dispose();
          targetBindingRef.current = null;
        }
      } else if (targetBindingRef.current && targetBindingRef.current.element === el) {
        targetBindingRef.current.update(snap, EMPTY_ARGS);
      } else {
        targetBindingRef.current?.dispose();
        targetBindingRef.current = new ElementGestureBinding(el, snap, EMPTY_ARGS);
      }
      return;
    }

    // Entering/staying in ref mode: dispose any external target binding
    if (targetBindingRef.current) {
      targetBindingRef.current.dispose();
      targetBindingRef.current = null;
    }

    // Dispose elements whose refs detached and did NOT re-attach to another slot during this commit
    flushPendingDetaches();

    for (const slot of slotsRef.current) {
      if (slot.element) attachElement(slot.element, slot.args);
    }
  });

  // Dispose all active surface bindings on unmount (StrictMode safe).
  useEffect(() => () => disposeAll(), [disposeAll]);

  const bind = useCallback<ReactGestureBind>(
    (...args: readonly unknown[]): ReactBindProps => {
      const idx = renderSlotIdxRef.current++;
      let slot = slotsRef.current[idx];
      if (!slot) {
        const created: BindSlot = {
          args,
          element: null,
          ref: (node: Element | null): void => {
            const prevEl = created.element;
            created.element = node;
            if (prevEl && prevEl !== node) {
              pendingDetachRef.current.add(prevEl);
              scheduleDetachFlush();
            }
            if (node && snapshotRef.current.config.target === undefined) {
              attachElement(node, created.args);
            }
          },
        };
        slotsRef.current[idx] = created;
        slot = created;
      } else {
        slot.args = args;
      }
      return { ref: slot.ref };
    },
    [attachElement, scheduleDetachFlush],
  );

  return bind;
}

function splitBaseConfig<T extends BaseHookConfig>(config: T): {
  readonly base: BaseHookConfig;
  readonly rest: Omit<T, keyof BaseHookConfig>;
} {
  const { target, enabled, touchActionMode, projector, sensorOptions, pluginOptions, ...rest } = config;
  const base: BaseHookConfig = {
    ...(target !== undefined ? { target } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(touchActionMode !== undefined ? { touchActionMode } : {}),
    ...(projector !== undefined ? { projector } : {}),
    ...(sensorOptions !== undefined ? { sensorOptions } : {}),
    ...(pluginOptions !== undefined ? { pluginOptions } : {}),
  };
  return { base, rest };
}

/** Drag gesture hook matching `@use-gesture/react`'s `useDrag()`, backed by `@gestures/recognizers`' `pan()`. */
export function useDrag(handler: GestureHandler<DragState>, config: DragConfig = {}): ReactGestureBind {
  const { base, rest } = splitBaseConfig(config);
  return useGesture({ onDrag: handler }, { ...base, drag: rest });
}

/** Pinch gesture hook matching `@use-gesture/react`'s `usePinch()`, backed by `@gestures/recognizers`' `pinch()`. */
export function usePinch(handler: GestureHandler<PinchState>, config: PinchConfig = {}): ReactGestureBind {
  const { base, rest } = splitBaseConfig(config);
  return useGesture({ onPinch: handler }, { ...base, pinch: rest });
}

/** Wheel/trackpad scroll hook matching `@use-gesture/react`'s `useWheel()`, backed by `@gestures/dom`'s `trackpadSensor()`. */
export function useWheel(handler: GestureHandler<WheelState>, config: WheelConfig = {}): ReactGestureBind {
  const { base, rest } = splitBaseConfig(config);
  return useGesture({ onWheel: handler }, { ...base, wheel: rest });
}

/** Pointer move hook matching `@use-gesture/react`'s `useMove()`, backed by `@gestures/dom`'s `hoverSensor()`. */
export function useMove(handler: GestureHandler<MoveState>, config: MoveConfig = {}): ReactGestureBind {
  const { base, rest } = splitBaseConfig(config);
  return useGesture({ onMove: handler }, { ...base, move: rest });
}

/** Hover enter/leave hook matching `@use-gesture/react`'s `useHover()`. */
export function useHover(handler: GestureHandler<HoverState>, config: HoverConfig = {}): ReactGestureBind {
  const { base, rest } = splitBaseConfig(config);
  return useGesture({ onHover: handler }, { ...base, hover: rest });
}

/** Native scroll hook matching `@use-gesture/react`'s `useScroll()` with progressive `scrollend` support. */
export function useScroll(handler: GestureHandler<ScrollState>, config: ScrollConfig = {}): ReactGestureBind {
  const { base, rest } = splitBaseConfig(config);
  return useGesture({ onScroll: handler }, { ...base, scroll: rest });
}
