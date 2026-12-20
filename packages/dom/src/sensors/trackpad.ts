import type {
  AbortSignalLike,
  IndirectPinchFrame,
  IndirectScrollFrame,
  InputFrame,
  Sensor,
} from '@gestures/core';
import {
  acquireKeyModifiers,
  bindPageVisibilityCancel,
  claimedIndirect,
  getElementState,
  readModifiers,
} from '../sensor-state.js';

export interface TrackpadSensorOptions {
  readonly pixelsPerLine?: number;
  readonly idleTimeoutMs?: number;
  readonly discreteZoomFactor?: number;
}

type NativeMomentumWheelEvent = WheelEvent & {
  readonly momentum?: boolean | 'none' | 'start' | 'update' | 'end';
};

const numOr = (v: number | undefined, fallback: number, allowZero?: boolean): number =>
  v !== undefined && Number.isFinite(v) && (allowZero ? v >= 0 : v > 0) ? v : fallback;

/**
 * Hardened trackpad & mouse wheel sensor with deltaMode-first read, Shift+Wheel horizontal
 * mapping (incl. iPadOS key tracker), Tick-#1 synchronous wheel interception + momentum preventDefault latch,
 * smoothed quantized momentum classification, blur/pagehide/visibility cancel, and null-projection rejection.
 */
export function trackpadSensor(options: TrackpadSensorOptions = {}): Sensor<Element> {
  const pxPerLine = numOr(options.pixelsPerLine, 40);
  const idleMs = numOr(options.idleTimeoutMs, 150, true);
  const discreteFactor = numOr(options.discreteZoomFactor, 1.12);

  return {
    id: 'trackpad',
    connect(target: Element, sink: (frame: InputFrame) => void, signal: AbortSignalLike): void {
      if (signal.aborted) return;
      const doc = target.ownerDocument;
      const win = doc.defaultView;
      const elState = getElementState(target);
      const controller = new AbortController();
      const [readKeyMask, releaseKeyMods] = acquireKeyModifiers(doc);

      // Cache page height via ResizeObserver — never force layout reflow inside the wheel handler
      let cachedPageHeight = win && win.innerHeight > 0 ? win.innerHeight : 800;
      const RO = (win as (Window & { ResizeObserver?: typeof ResizeObserver }) | null)?.ResizeObserver ?? globalThis.ResizeObserver;
      const resizeObserver =
        typeof RO === 'function'
          ? new RO((e) => {
              const h = e[0]?.contentRect.height;
              if (h && h > 0) cachedPageHeight = h;
            })
          : null;
      resizeObserver?.observe(target);

      // Two-tier momentum classifier: prefer truthy native WheelEvent.momentum (Chrome Linux guard), else 4-sample ring
      let sawNativeMomentum = false;
      const history = [0, 0, 0, 0];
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

      const shouldIntercept = (frame: IndirectPinchFrame | IndirectScrollFrame): boolean =>
        elState.shouldInterceptWheel?.(frame) === 'intercept' ||
        !!(elState.sessions && [...elState.sessions].some((s) => s.shouldInterceptWheel(frame) === 'intercept'));

      const dispatchIndirect = (frame: IndirectPinchFrame | IndirectScrollFrame, nativeEvent: WheelEvent) => {
        if (frame.modality === 'scroll') {
          scrollIntercepted ??= shouldIntercept(frame);
          if (!scrollIntercepted) return;
        }
        if ((frame.modality === 'scroll' && frame.isMomentum) || shouldIntercept(frame)) {
          claimedIndirect.add(nativeEvent);
          if (nativeEvent.cancelable) nativeEvent.preventDefault();
        }
        sink(frame);
      };

      const finishSession = (phase: 'end' | 'cancel', timeStamp: number) => {
        clearIdle();
        const mode = activeMode;
        if (!mode) return;
        const wasPassthrough = mode === 'scroll' && !scrollIntercepted;
        const isTrusted = sessionTrusted;
        const scale = cumulativeScale;
        activeMode = scrollIntercepted = null;
        historyLen = prevDx = prevDy = 0;
        lethargyMomentum = false;
        sessionTrusted = true;
        cumulativeScale = 1;
        if (!wasPassthrough) {
          const base = { kind: 'indirect' as const, phase, timeStamp, x: lastX, y: lastY, isDiscrete: false, isTrusted, modifiers: 0 };
          sink(
            mode === 'pinch'
              ? { ...base, modality: 'pinch', deltaScale: 1, scale }
              : { ...base, modality: 'scroll', deltaX: 0, deltaY: 0, isMomentum: false },
          );
        }
      };

      const classifyMomentum = (event: NativeMomentumWheelEvent, dx: number, dy: number): boolean => {
        const native = event.momentum;
        if (native && native !== 'none') return (sawNativeMomentum = true);
        if (sawNativeMomentum) return false;

        if (prevDx * dx + prevDy * dy < 0) {
          historyLen = 0;
          lethargyMomentum = false;
        }
        prevDx = dx;
        prevDy = dy;

        const mag = Math.hypot(dx, dy);
        if (historyLen >= 3) {
          const p1 = history[(historyPos - 1) & 3] as number;
          const p2 = history[(historyPos - 2) & 3] as number;
          const p3 = history[(historyPos - 3) & 3] as number;
          if (mag > p1 * 1.25 && mag > 4) lethargyMomentum = false;
          else if (mag > 0 && mag <= p1 + 1.5 && p1 <= p2 + 1.5 && mag + p1 < (p2 + p3) * 0.85) lethargyMomentum = true;
        }
        history[historyPos] = mag;
        historyPos = (historyPos + 1) & 3;
        if (historyLen < 4) historyLen++;
        return lethargyMomentum;
      };

      const onWheel = (raw: Event) => {
        const event = raw as NativeMomentumWheelEvent;
        // CRITICAL: Line 1 MUST read deltaMode BEFORE deltaX / deltaY / deltaZ (Firefox unit lock-in)
        const deltaMode = event.deltaMode;
        const rawX = event.deltaX;
        const rawY = event.deltaY;
        if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) return;
        if (claimedIndirect.has(event) || (activeMode !== null && sessionTrusted && !event.isTrusted)) return;

        const trackedMask = readKeyMask();
        const modifiers = readModifiers(event) | trackedMask;
        const isCtrl = (modifiers & 2) !== 0;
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
        if (isCtrl && deltaX === 0 && deltaY === 0) return;

        if (activeMode === null) elState.projector?.sync?.();
        const clientX = Number.isFinite(event.clientX) ? event.clientX : 0;
        const clientY = Number.isFinite(event.clientY) ? event.clientY : 0;
        const projected = elState.projector?.projectPoint(clientX, clientY, activeMode !== null);
        if (projected === null && activeMode === null) return;
        if (projected) ({ x: lastX, y: lastY } = projected);
        else if (!elState.projector) {
          lastX = clientX;
          lastY = clientY;
        }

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
          x: lastX,
          y: lastY,
          isTrusted: sessionTrusted,
          modifiers,
          nativeEvent: event,
        };

        if (isCtrl) {
          const isDiscrete = deltaMode !== 0 || ((trackedMask & 2) !== 0 && Math.abs(deltaY) >= 50);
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
          if ((modifiers & 1) !== 0 && deltaX === 0 && deltaY !== 0) {
            deltaX = deltaY;
            deltaY = 0;
          }
          if (elState.projector) {
            const pd = elState.projector.projectDelta(clientX, clientY, clientX + deltaX, clientY + deltaY);
            deltaX = pd.dx;
            deltaY = pd.dy;
          }
          const isDiscrete = deltaMode !== 0;
          dispatchIndirect(
            { ...base, modality: 'scroll', deltaX, deltaY, isMomentum: isDiscrete ? false : classifyMomentum(event, deltaX, deltaY), isDiscrete },
            event,
          );
        }

        clearIdle();
        idleTimer = setTimeout(() => finishSession('end', event.timeStamp + idleMs), idleMs);
      };

      // Element-scoped ONLY — never attach passive: false on window or document
      target.addEventListener('wheel', onWheel, { passive: false, signal: controller.signal });

      // Cancel active wheel/pinch session immediately on blur, pagehide, or tab hide
      bindPageVisibilityCancel(doc, (ev) => finishSession('cancel', ev.timeStamp), controller.signal);

      signal.addEventListener(
        'abort',
        () => {
          clearIdle();
          controller.abort();
          releaseKeyMods();
          resizeObserver?.disconnect();
        },
        { once: true },
      );
    },
  };
}
