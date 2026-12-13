import {
  readModifiers,
  type AbortSignalLike,
  type IndirectPinchFrame,
  type IndirectScrollFrame,
  type InputFrame,
  type Sensor,
} from '@gestures/core';
import { getElementState } from '../sensor-state.js';

export interface TrackpadSensorOptions {
  readonly pixelsPerLine?: number;
  readonly idleTimeoutMs?: number;
  readonly discreteZoomFactor?: number;
}

type NativeMomentumWheelEvent = WheelEvent & {
  readonly momentum?: boolean | 'none' | 'start' | 'update' | 'end';
};

/**
 * Hardened trackpad & mouse wheel sensor with W48 deltaMode-first read, Tick-#1 synchronous
 * wheel interception, physical-Ctrl disambiguation, and two-tier momentum classification.
 */
export function trackpadSensor(options: TrackpadSensorOptions = {}): Sensor<Element> {
  const pxPerLine = options.pixelsPerLine ?? 40;
  const idleMs = options.idleTimeoutMs ?? 150;
  const discreteFactor = options.discreteZoomFactor ?? 1.12;

  return {
    id: 'trackpad',
    connect(target: Element, sink: (frame: InputFrame) => void, signal: AbortSignalLike): void {
      if (signal.aborted) return;
      const doc = target.ownerDocument;
      const win = doc.defaultView ?? globalThis;
      const elState = getElementState(target);
      const controller = new AbortController();

      // Cache page height via ResizeObserver — never force layout reflow inside the wheel handler
      let cachedPageHeight = typeof win.innerHeight === 'number' && win.innerHeight > 0 ? win.innerHeight : 800;
      let resizeObserver: ResizeObserver | null = null;
      if (typeof ResizeObserver === 'function') {
        resizeObserver = new ResizeObserver((entries) => {
          const height = entries[0]?.contentRect.height;
          if (height && height > 0) cachedPageHeight = height;
        });
        resizeObserver.observe(target);
      }

      // Track physical Ctrl key state to separate physical Ctrl+wheel mouse zoom from synthetic trackpad pinch
      let physicalCtrlDown = false;
      const passiveOpts: AddEventListenerOptions = { passive: true, signal: controller.signal };
      const captureOpts: AddEventListenerOptions = { capture: true, passive: true, signal: controller.signal };
      const onKey = (event: Event) => {
        if ((event as KeyboardEvent).key === 'Control') physicalCtrlDown = event.type === 'keydown';
      };
      win.addEventListener('keydown', onKey, captureOpts);
      win.addEventListener('keyup', onKey, captureOpts);
      win.addEventListener('blur', () => {
        physicalCtrlDown = false;
      }, passiveOpts);
      doc.addEventListener('visibilitychange', () => {
        if (doc.visibilityState === 'hidden') physicalCtrlDown = false;
      }, passiveOpts);
      win.addEventListener('pointermove', (event) => {
        physicalCtrlDown = (event as PointerEvent).ctrlKey;
      }, passiveOpts);

      // Two-tier momentum classifier: prefer native WheelEvent.momentum, else 4-sample deceleration ring buffer
      const MOMENTUM_WINDOW = 4;
      const MOMENTUM_MASK = MOMENTUM_WINDOW - 1;
      let sawNativeMomentum = false;
      const history = new Float64Array(MOMENTUM_WINDOW);
      let historyLen = 0;
      let historyPos = 0;
      let lethargyMomentum = false;

      let activeMode: 'scroll' | 'pinch' | null = null;
      let cumulativeScale = 1;
      let lastX = 0;
      let lastY = 0;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;

      const clearIdle = () => {
        if (idleTimer !== null) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };

      const shouldIntercept = (frame: IndirectPinchFrame | IndirectScrollFrame): boolean => {
        if (elState.shouldInterceptWheel?.(frame) === 'intercept') return true;
        if (elState.sessions) {
          for (const session of elState.sessions) {
            if (session.shouldInterceptWheel(frame) === 'intercept') return true;
          }
        }
        return false;
      };

      const dispatchIndirect = (frame: IndirectPinchFrame | IndirectScrollFrame, nativeEvent?: WheelEvent) => {
        // Tick-#1 synchronous wheel interception decision before forwarding to the session
        if (nativeEvent && nativeEvent.cancelable && shouldIntercept(frame)) {
          nativeEvent.preventDefault();
        }
        sink(frame);
      };

      const endSession = (timeStamp: number) => {
        clearIdle();
        if (!activeMode) return;
        const mode = activeMode;
        activeMode = null;
        historyLen = 0;
        lethargyMomentum = false;
        const base = {
          kind: 'indirect' as const,
          phase: 'end' as const,
          timeStamp,
          x: lastX,
          y: lastY,
          isDiscrete: false,
          isTrusted: true,
          modifiers: 0,
        };
        if (mode === 'pinch') {
          const scale = cumulativeScale;
          cumulativeScale = 1;
          dispatchIndirect({ ...base, modality: 'pinch', deltaScale: 1, scale });
        } else {
          dispatchIndirect({ ...base, modality: 'scroll', deltaX: 0, deltaY: 0, isMomentum: false });
        }
      };

      const classifyMomentum = (event: NativeMomentumWheelEvent, magnitude: number): boolean => {
        // Support both boolean (Chromium) and string-enum ('none' | 'start' | 'update' | 'end') native momentum fields
        const native = event.momentum;
        if (native !== undefined) {
          sawNativeMomentum = true;
          return Boolean(native) && native !== 'none';
        }
        if (sawNativeMomentum) return false;

        if (historyLen >= 3) {
          const prev1 = history[(historyPos - 1) & MOMENTUM_MASK] as number;
          const prev2 = history[(historyPos - 2) & MOMENTUM_MASK] as number;
          if (magnitude > prev1 * 1.25 && magnitude > 4) {
            // Sharp re-acceleration signals user fingers returned to the trackpad
            lethargyMomentum = false;
          } else if (magnitude > 0 && magnitude <= prev1 && prev1 <= prev2 && magnitude < prev2 * 0.85) {
            lethargyMomentum = true;
          }
        }
        history[historyPos] = magnitude;
        historyPos = (historyPos + 1) & MOMENTUM_MASK;
        if (historyLen < MOMENTUM_WINDOW) historyLen++;
        return lethargyMomentum;
      };

      const onWheel = (raw: Event) => {
        const event = raw as NativeMomentumWheelEvent;
        // CRITICAL W48: Line 1 MUST read deltaMode BEFORE deltaX / deltaY / deltaZ (Firefox unit lock-in)
        const deltaMode = event.deltaMode;
        const rawX = event.deltaX;
        const rawY = event.deltaY;

        // Suppress Safari 15+ paired wheel(ctrlKey) double-zoom while native GestureEvent owns the pinch
        if (event.ctrlKey && elState.safariGestureActive) return;

        const scaleUnit = deltaMode === 1 ? pxPerLine : deltaMode === 2 ? cachedPageHeight : 1;
        const deltaX = rawX * scaleUnit;
        const deltaY = rawY * scaleUnit;
        const projected = elState.projector?.projectPoint(event.clientX, event.clientY);
        const x = projected?.x ?? event.clientX;
        const y = projected?.y ?? event.clientY;
        lastX = x;
        lastY = y;

        const nextMode: 'scroll' | 'pinch' = event.ctrlKey ? 'pinch' : 'scroll';
        if (activeMode !== null && activeMode !== nextMode) endSession(event.timeStamp);
        const isFirst = activeMode === null;
        activeMode = nextMode;

        const base = {
          kind: 'indirect' as const,
          phase: (isFirst ? 'start' : 'move') as 'start' | 'move',
          timeStamp: event.timeStamp,
          x,
          y,
          isTrusted: event.isTrusted,
          modifiers: readModifiers(event),
          nativeEvent: event,
        };

        if (event.ctrlKey) {
          const isDiscrete = deltaMode !== 0 || (physicalCtrlDown && Math.abs(deltaY) >= 80 && Number.isInteger(deltaY));
          const deltaScale = isDiscrete
            ? deltaY < 0
              ? discreteFactor
              : deltaY > 0
                ? 1 / discreteFactor
                : 1
            : Math.exp(-Math.max(-50, Math.min(50, deltaY)) / 100);
          if (isFirst) cumulativeScale = 1;
          cumulativeScale *= deltaScale;
          dispatchIndirect({ ...base, modality: 'pinch', deltaScale, scale: cumulativeScale, isDiscrete }, event);
        } else {
          const isDiscrete = deltaMode !== 0;
          const isMomentum = isDiscrete ? false : classifyMomentum(event, Math.hypot(deltaX, deltaY));
          dispatchIndirect({ ...base, modality: 'scroll', deltaX, deltaY, isMomentum, isDiscrete }, event);
        }

        clearIdle();
        idleTimer = setTimeout(() => endSession(event.timeStamp + idleMs), idleMs);
      };

      // Element-scoped ONLY — never attach passive: false on window or document
      target.addEventListener('wheel', onWheel, { passive: false, signal: controller.signal });

      signal.addEventListener(
        'abort',
        () => {
          clearIdle();
          controller.abort();
          resizeObserver?.disconnect();
          resizeObserver = null;
        },
        { once: true },
      );
    },
  };
}
