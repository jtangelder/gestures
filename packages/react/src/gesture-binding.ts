import type { GestureNode } from '@gestures/core';
import { attachSurface, simultaneous, type GestureHandle, type StandardSensorsOptions } from '@gestures/dom';
import {
  edge,
  hold,
  pan,
  pinch,
  quickScale,
  rotate,
  swipe,
  tap,
  transform,
  type PanOptions,
} from '@gestures/recognizers';
import {
  surfaceConfigEqual,
  surfaceHandlerMask,
  type BindingSnapshot,
} from './config-equal.js';
import {
  bindHoverListener,
  bindScrollListener,
  createHoverTracker,
  createScrollTracker,
  unbindHoverListener,
  unbindScrollListener,
} from './dom-bindings.js';
import {
  createMoveRecognizer,
  createWheelRecognizer,
  DEFAULT_IDLE_MS,
  type MoveRecognizerPayload,
  type WheelRecognizerPayload,
} from './react-recognizers.js';
import {
  createTracker,
  emitDrag,
  emitDragCancel,
  emitMove,
  emitMoveCancel,
  emitPinch,
  emitPinchCancel,
  emitWheel,
  emitWheelCancel,
  type EmitterContext,
} from './stream-emitters.js';
import type { UseGestureConfig } from './gesture-state.js';
import type { PanPayload, PinchPayload } from '@gestures/recognizers';

/** Per-element live gesture binding encapsulating attachSurface() + hover/scroll listeners and offset/memo state. */
export class ElementGestureBinding {
  readonly element: Element;
  args: readonly unknown[];
  #snapshot: BindingSnapshot;
  #handle: GestureHandle | null = null;
  #lastWheelIdleMs: number | undefined = undefined;
  #lastSurfaceMask = 0;
  #lastSurfaceConfig: UseGestureConfig;
  readonly #emitterCtx: EmitterContext;

  // Persistent per-gesture accumulators preserved across gesture sessions and React re-renders
  readonly #drag = createTracker<PanPayload>([0, 0]);
  readonly #pinch = createTracker<PinchPayload>([1, 0]);
  readonly #wheel = createTracker<WheelRecognizerPayload>([0, 0]);
  readonly #move = createTracker<MoveRecognizerPayload>([0, 0]);
  readonly #hover = createHoverTracker();
  readonly #scroll = createScrollTracker();

  constructor(element: Element, snapshot: BindingSnapshot, args: readonly unknown[]) {
    this.element = element;
    this.#snapshot = snapshot;
    this.#lastSurfaceConfig = snapshot.config;
    this.args = args;
    this.#emitterCtx = {
      element,
      getArgs: () => this.args,
      getSnapshot: () => this.#snapshot,
      cancel: this.#cancel,
    };
    this.#reconcile(true);
  }

  update(snapshot: BindingSnapshot, args: readonly unknown[]): void {
    if (snapshot === this.#snapshot && args === this.args) return;
    this.#snapshot = snapshot;
    this.args = args;
    this.#reconcile(false);
  }

  dispose(): void {
    unbindScrollListener(this.#scroll);
    unbindHoverListener(this.#hover);
    if (this.#handle) {
      this.#handle.dispose();
      this.#handle = null;
    }
    this.#lastWheelIdleMs = undefined;
    this.#lastSurfaceMask = 0;
  }

  #cancel = (): void => {
    this.#handle?.trigger({ action: 'cancel' });
  };

  #buildGestureTree(): GestureNode | undefined {
    const gestures = [...this.#buildTrackedGestures(), ...this.#buildPassthroughGestures()];
    const firstNode = gestures[0];
    if (!firstNode) return undefined;
    const secondNode = gestures[1];
    return secondNode ? simultaneous(firstNode, secondNode, ...gestures.slice(2)) : firstNode;
  }

  #reconcile(initial: boolean): void {
    const { config, handlers } = this.#snapshot;
    const nextMask = surfaceHandlerMask(handlers);
    const userTrackpad = config.sensorOptions?.trackpad;
    const effectiveWheelIdleMs =
      (nextMask & (1 << 2)) !== 0 &&
      userTrackpad !== false &&
      !(typeof userTrackpad === 'object' && userTrackpad.idleTimeoutMs !== undefined)
        ? config.wheel?.idleMs
        : undefined;
    const wheelIdleChanged = this.#handle !== null && effectiveWheelIdleMs !== this.#lastWheelIdleMs;

    if (nextMask === 0) {
      if (this.#handle) {
        this.#handle.dispose();
        this.#handle = null;
        this.#lastWheelIdleMs = undefined;
      }
      this.#lastSurfaceMask = 0;
      this.#lastSurfaceConfig = config;
    } else if (!this.#handle || this.#handle.isDisposed || wheelIdleChanged) {
      if (this.#handle) {
        this.#handle.dispose();
        this.#handle = null;
      }
      const gestureTree = this.#buildGestureTree();
      if (gestureTree) {
        const mergedTrackpad =
          effectiveWheelIdleMs !== undefined
            ? { idleTimeoutMs: effectiveWheelIdleMs, ...(typeof userTrackpad === 'object' ? userTrackpad : {}) }
            : userTrackpad;
        const sensorOptions: StandardSensorsOptions = {
          ...config.sensorOptions,
          ...(mergedTrackpad !== undefined ? { trackpad: mergedTrackpad } : {}),
        };
        this.#lastWheelIdleMs = effectiveWheelIdleMs;
        this.#handle = attachSurface(this.element, {
          gestures: gestureTree,
          sensorOptions,
          ...(config.pluginOptions !== undefined ? { pluginOptions: config.pluginOptions } : {}),
          ...(config.projector !== undefined ? { projector: config.projector } : {}),
          ...(config.touchActionMode !== undefined ? { touchActionMode: config.touchActionMode } : {}),
        });
      }
      this.#lastSurfaceMask = nextMask;
      this.#lastSurfaceConfig = config;
    } else if (!initial && (nextMask !== this.#lastSurfaceMask || !surfaceConfigEqual(this.#lastSurfaceConfig, config))) {
      const gestureTree = this.#buildGestureTree();
      if (gestureTree) {
        const pluginTouchMode =
          typeof config.pluginOptions?.surfacePolicy === 'object' ? config.pluginOptions.surfacePolicy.touchActionMode : undefined;
        this.#handle.update({
          gestures: gestureTree,
          touchActionMode: pluginTouchMode ?? config.touchActionMode ?? 'auto',
          projector: config.projector,
        });
      }
      this.#lastSurfaceMask = nextMask;
      this.#lastSurfaceConfig = config;
    }

    const wantsHover = Boolean(handlers.onHover) && config.hover?.enabled !== false;
    if (wantsHover && !this.#hover.abort) bindHoverListener(this.#emitterCtx, this.#hover);
    else if (!wantsHover && this.#hover.abort) unbindHoverListener(this.#hover);

    const wantsScroll =
      Boolean(handlers.onScroll || handlers.onScrollStart || handlers.onScrollEnd) &&
      config.scroll?.enabled !== false;
    const desiredScrollIdle = config.scroll?.idleMs ?? DEFAULT_IDLE_MS;
    if (wantsScroll && (!this.#scroll.abort || this.#scroll.boundIdleMs !== desiredScrollIdle)) {
      if (this.#scroll.abort) unbindScrollListener(this.#scroll);
      bindScrollListener(this.#emitterCtx, this.#scroll);
    } else if (!wantsScroll && this.#scroll.abort) {
      unbindScrollListener(this.#scroll);
    }
  }

  #buildTrackedGestures(): GestureNode[] {
    const { handlers, config } = this.#snapshot;
    const nodes: GestureNode[] = [];

    if (handlers.onDrag || handlers.onDragStart || handlers.onDragEnd) {
      const dragCfg = config.drag ?? {};
      const slopPx = dragCfg.slopPx ?? dragCfg.threshold;
      const panOpts: PanOptions = {
        id: 'react-drag',
        ...(dragCfg.enabled !== undefined ? { enabled: dragCfg.enabled } : {}),
        ...(dragCfg.axis !== undefined ? { axis: dragCfg.axis } : {}),
        ...(slopPx !== undefined ? { slopPx } : {}),
        ...(dragCfg.pointers !== undefined ? { pointers: dragCfg.pointers } : {}),
        ...(dragCfg.maxPointers !== undefined ? { maxPointers: dragCfg.maxPointers } : {}),
        ...(dragCfg.buttons !== undefined ? { buttons: dragCfg.buttons } : {}),
        ...(dragCfg.allowCtrlPrimary !== undefined ? { allowCtrlPrimary: dragCfg.allowCtrlPrimary } : {}),
        acceptWheel: dragCfg.acceptWheel ?? false,
        ...(dragCfg.acceptMomentum !== undefined ? { acceptMomentum: dragCfg.acceptMomentum } : {}),
        ...(dragCfg.acceptDelta !== undefined ? { acceptDelta: dragCfg.acceptDelta } : {}),
        ...(dragCfg.acceptSemantic !== undefined ? { acceptSemantic: dragCfg.acceptSemantic } : {}),
        onStart: (p) => emitDrag(this.#emitterCtx, this.#drag, p, 'start'),
        onChange: (p) => emitDrag(this.#emitterCtx, this.#drag, p, 'change'),
        onEnd: (p) => emitDrag(this.#emitterCtx, this.#drag, p, 'end'),
        onCancel: () => emitDragCancel(this.#emitterCtx, this.#drag),
      };
      nodes.push(pan(panOpts));
    }

    if (handlers.onPinch || handlers.onPinchStart || handlers.onPinchEnd) {
      const pinchCfg = config.pinch ?? {};
      nodes.push(
        pinch({
          id: 'react-pinch',
          ...(pinchCfg.enabled !== undefined ? { enabled: pinchCfg.enabled } : {}),
          ...(pinchCfg.scaleSlop !== undefined ? { scaleSlop: pinchCfg.scaleSlop } : {}),
          ...(pinchCfg.minSpanPx !== undefined ? { minSpanPx: pinchCfg.minSpanPx } : {}),
          ...(pinchCfg.slopPx !== undefined ? { slopPx: pinchCfg.slopPx } : {}),
          ...(pinchCfg.acceptIndirect !== undefined ? { acceptIndirect: pinchCfg.acceptIndirect } : {}),
          ...(pinchCfg.acceptSemantic !== undefined ? { acceptSemantic: pinchCfg.acceptSemantic } : {}),
          onStart: (p) => emitPinch(this.#emitterCtx, this.#pinch, p, 'start'),
          onChange: (p) => emitPinch(this.#emitterCtx, this.#pinch, p, 'change'),
          onEnd: (p) => emitPinch(this.#emitterCtx, this.#pinch, p, 'end'),
          onCancel: () => emitPinchCancel(this.#emitterCtx, this.#pinch),
        }),
      );
    }

    if (handlers.onWheel || handlers.onWheelStart || handlers.onWheelEnd) {
      const wheelCfg = config.wheel ?? {};
      nodes.push(
        createWheelRecognizer({
          ...(wheelCfg.enabled !== undefined ? { enabled: wheelCfg.enabled } : {}),
          ...(wheelCfg.acceptMomentum !== undefined ? { acceptMomentum: wheelCfg.acceptMomentum } : {}),
          ...(wheelCfg.idleMs !== undefined ? { idleMs: wheelCfg.idleMs } : {}),
          onStart: (p) => emitWheel(this.#emitterCtx, this.#wheel, p, 'start'),
          onChange: (p) => emitWheel(this.#emitterCtx, this.#wheel, p, 'change'),
          onEnd: (p) => emitWheel(this.#emitterCtx, this.#wheel, p, 'end'),
          onCancel: () => emitWheelCancel(this.#emitterCtx, this.#wheel),
        }),
      );
    }

    if (handlers.onMove || handlers.onMoveStart || handlers.onMoveEnd) {
      const moveCfg = config.move ?? {};
      nodes.push(
        createMoveRecognizer({
          ...(moveCfg.enabled !== undefined ? { enabled: moveCfg.enabled } : {}),
          ...(moveCfg.idleMs !== undefined ? { idleMs: moveCfg.idleMs } : {}),
          onStart: (p) => emitMove(this.#emitterCtx, this.#move, p, 'start'),
          onChange: (p) => emitMove(this.#emitterCtx, this.#move, p, 'change'),
          onEnd: (p) => emitMove(this.#emitterCtx, this.#move, p, 'end'),
          onCancel: () => emitMoveCancel(this.#emitterCtx, this.#move),
        }),
      );
    }

    return nodes;
  }

  #buildPassthroughGestures(): GestureNode[] {
    const { handlers, config } = this.#snapshot;
    const nodes: GestureNode[] = [];

    if (handlers.onRotate || handlers.onRotateStart || handlers.onRotateEnd || handlers.onRotateCancel) {
      nodes.push(
        rotate({
          ...config.rotate,
          id: 'react-rotate',
          onStart: (p) => this.#snapshot.handlers.onRotateStart?.(p),
          onChange: (p) => this.#snapshot.handlers.onRotate?.(p),
          onEnd: (p) => this.#snapshot.handlers.onRotateEnd?.(p),
          onCancel: (p) => this.#snapshot.handlers.onRotateCancel?.(p),
        }),
      );
    }

    if (handlers.onTap) {
      nodes.push(
        tap({
          ...config.tap,
          id: 'react-tap',
          onRecognize: (p) => this.#snapshot.handlers.onTap?.(p),
        }),
      );
    }

    if (handlers.onHold || handlers.onHoldStart || handlers.onHoldEnd || handlers.onHoldCancel) {
      nodes.push(
        hold({
          ...config.hold,
          id: 'react-hold',
          onStart: (p) => this.#snapshot.handlers.onHoldStart?.(p),
          onChange: (p) => this.#snapshot.handlers.onHold?.(p),
          onEnd: (p) => this.#snapshot.handlers.onHoldEnd?.(p),
          onCancel: (p) => this.#snapshot.handlers.onHoldCancel?.(p),
        }),
      );
    }

    if (handlers.onSwipe) {
      nodes.push(
        swipe({
          ...config.swipe,
          id: 'react-swipe',
          onRecognize: (p) => this.#snapshot.handlers.onSwipe?.(p),
        }),
      );
    }

    if (handlers.onTransform || handlers.onTransformStart || handlers.onTransformEnd || handlers.onTransformCancel) {
      nodes.push(
        transform({
          ...config.transform,
          id: 'react-transform',
          onStart: (p) => this.#snapshot.handlers.onTransformStart?.(p),
          onChange: (p) => this.#snapshot.handlers.onTransform?.(p),
          onEnd: (p) => this.#snapshot.handlers.onTransformEnd?.(p),
          onCancel: (p) => this.#snapshot.handlers.onTransformCancel?.(p),
        }),
      );
    }

    if (handlers.onQuickScale || handlers.onQuickScaleStart || handlers.onQuickScaleEnd || handlers.onQuickScaleCancel) {
      nodes.push(
        quickScale({
          ...config.quickScale,
          id: 'react-quick-scale',
          onStart: (p) => this.#snapshot.handlers.onQuickScaleStart?.(p),
          onChange: (p) => this.#snapshot.handlers.onQuickScale?.(p),
          onEnd: (p) => this.#snapshot.handlers.onQuickScaleEnd?.(p),
          onCancel: (p) => this.#snapshot.handlers.onQuickScaleCancel?.(p),
        }),
      );
    }

    if (handlers.onEdge || handlers.onEdgeStart || handlers.onEdgeEnd || handlers.onEdgeCancel) {
      nodes.push(
        edge({
          ...config.edge,
          edge: config.edge?.edge ?? 'left',
          id: 'react-edge',
          onStart: (p) => this.#snapshot.handlers.onEdgeStart?.(p),
          onChange: (p) => this.#snapshot.handlers.onEdge?.(p),
          onEnd: (p) => this.#snapshot.handlers.onEdgeEnd?.(p),
          onCancel: (p) => this.#snapshot.handlers.onEdgeCancel?.(p),
        }),
      );
    }

    return nodes;
  }
}
