import {
  readModifiers,
  type AbortSignalLike,
  type IndirectPinchFrame,
  type IndirectScrollFrame,
  type InputFrame,
  type Sensor,
} from '@gestures/core';
import { claimedIndirect, getElementState } from '../sensor-state.js';

export interface TrackpadSensorOptions {
  readonly pixelsPerLine?: number;
  readonly idleTimeoutMs?: number;
  readonly discreteZoomFactor?: number;
}

type NativeMomentumWheelEvent = WheelEvent & {
  readonly momentum?: boolean | 'none' | 'start' | 'update' | 'end';
};

interface DocCtrlTracker {
  down: boolean;
  refs: number;
  ac: AbortController;
}

const CTRL_TRACKERS = new WeakMap<Document, DocCtrlTracker>();

function acquireCtrlTracker(doc: Document): { readonly isDown: () => boolean; release: () => void } {
  let tracker = CTRL_TRACKERS.get(doc);
  if (!tracker) {
    const ac = new AbortController();
    const t: DocCtrlTracker = { down: false, refs: 0, ac };
    // W119: never fall back to opener globalThis on detached documents
    const win = doc.defaultView;
    const onKey = (ev: Event) => {
      if ((ev as KeyboardEvent).key === 'Control') t.down = ev.type === 'keydown';
    };
    const clear = () => {
      t.down = false;
    };
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('keydown', onKey, { capture: true, passive: true, signal: ac.signal });
      win.addEventListener('keyup', onKey, { capture: true, passive: true, signal: ac.signal });
      win.addEventListener('blur', clear, { passive: true, signal: ac.signal });
      win.addEventListener('pagehide', clear, { passive: true, signal: ac.signal });
    }
    doc.addEventListener(
      'visibilitychange',
      () => {
        if (doc.visibilityState === 'hidden') clear();
      },
      { passive: true, signal: ac.signal },
    );
    CTRL_TRACKERS.set(doc, (tracker = t));
  }
  tracker.refs++;
  let released = false;
  return {
    isDown: () => tracker.down,
    release() {
      if (released) return;
      released = true;
      if (--tracker.refs <= 0) {
        tracker.ac.abort();
        CTRL_TRACKERS.delete(doc);
      }
    },
  };
}

/**
 * Hardened trackpad & mouse wheel sensor with W48 deltaMode-first read, W98 Shift+Wheel horizontal
 * mapping, Tick-#1 synchronous wheel interception + W89 passthrough latch, W50/W51 momentum classification,
 * W125 blur/pagehide/visibility cancel, and T82 null-projection rejection.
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
      const win = doc.defaultView;
      const elState = getElementState(target);
      const controller = new AbortController();
      const ctrlTracker = acquireCtrlTracker(doc);

      // Cache page height via ResizeObserver — never force layout reflow inside the wheel handler
      let cachedPageHeight = win && typeof win.innerHeight === 'number' && win.innerHeight > 0 ? win.innerHeight : 800;
      let resizeObserver: ResizeObserver | null = null;
      const RO = (win as (Window & { ResizeObserver?: typeof ResizeObserver }) | null)?.ResizeObserver ?? globalThis.ResizeObserver;
      if (typeof RO === 'function') {
        resizeObserver = new RO((entries) => {
          const height = entries[0]?.contentRect.height;
          if (height && height > 0) cachedPageHeight = height;
        });
        resizeObserver.observe(target);
      }

      // Two-tier momentum classifier: prefer truthy native WheelEvent.momentum (W51 Chrome Linux guard), else 4-sample ring
      const MOMENTUM_WINDOW = 4;
      const MOMENTUM_MASK = MOMENTUM_WINDOW - 1;
      let sawNativeMomentum = false;
      const history = new Float64Array(MOMENTUM_WINDOW);
      let historyLen = 0;
      let historyPos = 0;
      let lethargyMomentum = false;
      let prevDx = 0;
      let prevDy = 0;

      let activeMode: 'scroll' | 'pinch' | null = null;
      let scrollIntercepted: boolean | null = null;
      let cumulativeScale = 1;
      let lastX = 0;
      let lastY = 0;
      let sessionTrusted = true;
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
        if (nativeEvent) {
          let intercept: boolean;
          if (frame.modality === 'scroll') {
            // W89: Latch Tick-#1 passthrough so we never hijack an ongoing native scroll mid-stream
            if (scrollIntercepted === false) return;
            intercept = shouldIntercept(frame);
            if (scrollIntercepted === null) scrollIntercepted = intercept;
          } else {
            intercept = shouldIntercept(frame);
          }
          if (intercept) {
            claimedIndirect.add(nativeEvent);
            if (nativeEvent.cancelable) nativeEvent.preventDefault();
          }
        }
        sink(frame);
      };

      const finishSession = (phase: 'end' | 'cancel', timeStamp: number) => {
        clearIdle();
        if (!activeMode) return;
        const mode = activeMode;
        const wasPassthrough = mode === 'scroll' && scrollIntercepted === false;
        activeMode = null;
        scrollIntercepted = null;
        historyLen = 0;
        lethargyMomentum = false;
        prevDx = prevDy = 0;
        const trusted = sessionTrusted;
        sessionTrusted = true;
        if (wasPassthrough) return;
        const base = {
          kind: 'indirect' as const,
          phase,
          timeStamp,
          x: lastX,
          y: lastY,
          isDiscrete: false,
          isTrusted: trusted,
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

      const classifyMomentum = (event: NativeMomentumWheelEvent, dx: number, dy: number): boolean => {
        const native = event.momentum;
        // W51: Only latch sawNativeMomentum on truthy non-'none' values (Chrome Linux reports false on ALL ticks)
        if (native !== undefined && Boolean(native) && native !== 'none') {
          sawNativeMomentum = true;
          return true;
        }
        if (sawNativeMomentum) return false;

        // Direction flip signals fresh user input -> reset deceleration buffer
        if (prevDx * dx + prevDy * dy < 0) {
          historyLen = 0;
          lethargyMomentum = false;
        }
        prevDx = dx;
        prevDy = dy;

        const magnitude = Math.hypot(dx, dy);
        if (historyLen >= 3) {
          const prev1 = history[(historyPos - 1) & MOMENTUM_MASK] as number;
          const prev2 = history[(historyPos - 2) & MOMENTUM_MASK] as number;
          if (magnitude > prev1 * 1.25 && magnitude > 4) {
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
        if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) return;
        if (claimedIndirect.has(event)) return;

        // Suppress Safari 15+ paired wheel(ctrlKey) double-zoom during & 200ms after native GestureEvent
        const isCtrl = event.ctrlKey || ctrlTracker.isDown();
        if (
          isCtrl &&
          (elState.safariGestureActive || event.timeStamp - (elState.lastSafariGestureEndTime ?? -Infinity) < 200)
        ) {
          if (event.cancelable) event.preventDefault();
          return;
        }

        const scaleUnit = deltaMode === 1 ? pxPerLine : deltaMode === 2 ? cachedPageHeight : 1;
        let deltaX = rawX * scaleUnit;
        let deltaY = rawY * scaleUnit;

        // Ignore zero-delta ctrl+wheel pings (macOS smartMagnify / kGesturePinchEnd)
        if (isCtrl && deltaX === 0 && deltaY === 0) return;

        // T82: Reject out-of-content-rect wheel starts before preventDefault(); clamp/retain while active
        const clientX = Number.isFinite(event.clientX) ? event.clientX : 0;
        const clientY = Number.isFinite(event.clientY) ? event.clientY : 0;
        const projected = elState.projector?.projectPoint(clientX, clientY, activeMode !== null);
        if (projected === null && activeMode === null) return;
        const x = projected ? projected.x : projected === null ? lastX : clientX;
        const y = projected ? projected.y : projected === null ? lastY : clientY;
        lastX = x;
        lastY = y;

        const nextMode: 'scroll' | 'pinch' = isCtrl ? 'pinch' : 'scroll';
        if (activeMode !== null && activeMode !== nextMode) finishSession('end', event.timeStamp);
        const isFirst = activeMode === null;
        if (isFirst) {
          sessionTrusted = event.isTrusted;
          scrollIntercepted = null;
        } else {
          sessionTrusted = sessionTrusted && event.isTrusted;
        }
        activeMode = nextMode;

        const base = {
          kind: 'indirect' as const,
          phase: (isFirst ? 'start' : 'move') as 'start' | 'move',
          timeStamp: event.timeStamp,
          x,
          y,
          isTrusted: sessionTrusted,
          modifiers: readModifiers(event),
          nativeEvent: event,
        };

        if (isCtrl) {
          const isDiscrete = deltaMode !== 0 || (ctrlTracker.isDown() && Math.abs(deltaY) >= 50);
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
          // W98 / T64: Normalize desktop Shift+Wheel vertical ticks to horizontal scroll before projection
          if (event.shiftKey && deltaX === 0 && deltaY !== 0) {
            deltaX = deltaY;
            deltaY = 0;
          }
          if (elState.projector) {
            const pd = elState.projector.projectDelta(clientX, clientY, clientX + deltaX, clientY + deltaY);
            deltaX = pd.dx;
            deltaY = pd.dy;
          }
          const isDiscrete = deltaMode !== 0;
          const isMomentum = isDiscrete ? false : classifyMomentum(event, deltaX, deltaY);
          dispatchIndirect({ ...base, modality: 'scroll', deltaX, deltaY, isMomentum, isDiscrete }, event);
        }

        clearIdle();
        idleTimer = setTimeout(() => finishSession('end', event.timeStamp + idleMs), idleMs);
      };

      // Element-scoped ONLY — never attach passive: false on window or document
      target.addEventListener('wheel', onWheel, { passive: false, signal: controller.signal });

      // W125: Cancel active wheel/pinch session immediately on blur, pagehide, or tab hide
      const onDrop = (ev: Event) => finishSession('cancel', ev.timeStamp);
      if (win && typeof win.addEventListener === 'function') {
        win.addEventListener('blur', onDrop, { passive: true, signal: controller.signal });
        win.addEventListener('pagehide', onDrop, { passive: true, signal: controller.signal });
      }
      doc.addEventListener(
        'visibilitychange',
        (ev) => {
          if (doc.visibilityState === 'hidden') onDrop(ev);
        },
        { passive: true, signal: controller.signal },
      );

      signal.addEventListener(
        'abort',
        () => {
          clearIdle();
          controller.abort();
          ctrlTracker.release();
          resizeObserver?.disconnect();
          resizeObserver = null;
        },
        { once: true },
      );
    },
  };
}
