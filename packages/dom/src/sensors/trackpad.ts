import type {
  AbortSignalLike,
  IndirectPinchFrame,
  IndirectScrollFrame,
  InputFrame,
  Sensor,
} from '@gestures/core';
import {
  CTRL_BIT,
  SHIFT_BIT,
  acquireKeyModifiers,
  bindLazyPolicy,
  bindPageVisibilityCancel,
  claimedIndirectOwner,
  docNow,
  getDocumentSafariGestureCount,
  getElementState,
  getLastDocumentSafariGestureEndTime,
  getSessionProjector,
  matchesSurfacePolicy,
  readModifiers,
  refreshSessionProjector,
} from '../sensor-state.js';

export interface TrackpadSensorOptions {
  readonly pixelsPerLine?: number;
  readonly idleTimeoutMs?: number;
  readonly discreteZoomFactor?: number;
}

type NativeMomentumWheelEvent = WheelEvent & {
  readonly momentum?: boolean | 'none' | 'start' | 'update' | 'end';
};

const MOMENTUM_WINDOW = 4;
const MOMENTUM_MASK = MOMENTUM_WINDOW - 1;
const SAFARI_GESTURE_SUPPRESS_MS = 200;
const DISCRETE_CTRL_WHEEL_PX = 40;
const MAX_SMOOTH_PINCH_DELTA_PX = 50;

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
      let doc = target.ownerDocument;
      const elState = getElementState(target);
      const ownerSession = elState.connectingSession ?? null;

      let activeAc: AbortController | null = null;
      let keyMods: ReturnType<typeof acquireKeyModifiers> | null = null;
      let isBound = (): boolean => false;

      // Two-tier momentum classifier: prefer truthy native WheelEvent.momentum (guarded against Chromium Linux false), else 4-sample ring
      let sawNativeMomentum = false;
      const history = [0, 0, 0, 0];
      let historyLen = 0;
      let historyPos = 0;
      let lethargyMomentum = false;
      let momentumMin = Infinity;
      let prevDx = 0;
      let prevDy = 0;

      let activeMode: 'scroll' | 'pinch' | null = null;
      let streamIntercepted: boolean | null = null;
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

      const isGated = (): boolean =>
        Boolean(elState.shouldInterceptWheel) || Boolean(ownerSession) || Boolean(elState.sessions?.size);

      const wantsWheel = (): boolean =>
        Boolean(elState.shouldInterceptWheel) ||
        matchesSurfacePolicy(elState, ownerSession, (p) => Boolean(p.requireTick1Wheel || p.requireSafariGesture));

      const shouldIntercept = (frame: IndirectPinchFrame | IndirectScrollFrame): boolean => {
        if (elState.shouldInterceptWheel?.(frame) === 'intercept') return true;
        if (ownerSession) {
          return ownerSession.shouldInterceptWheel(frame) === 'intercept';
        }
        if (elState.sessions) {
          for (const s of elState.sessions) {
            if (s.shouldInterceptWheel(frame) === 'intercept') return true;
          }
        }
        return false;
      };

      const dispatchIndirect = (frame: IndirectPinchFrame | IndirectScrollFrame, nativeEvent: WheelEvent) => {
        const gated = isGated();
        if (frame.modality === 'scroll' || gated) {
          // Latch Tick-#1 passthrough so we never hijack an ongoing native compositor scroll/pinch mid-stream
          streamIntercepted ??= shouldIntercept(frame);
          if (!streamIntercepted) return;
        }
        // Once a stream is intercepted on Tick #1, keep preventDefault() and claimedIndirectOwner latched across all
        // subsequent ticks (including slow ticks and momentum tails) so native scroll / Safari back-swipe never leaks.
        if (streamIntercepted || shouldIntercept(frame)) {
          claimedIndirectOwner.set(nativeEvent, target);
          if (nativeEvent.cancelable) nativeEvent.preventDefault();
        }
        sink(frame);
      };

      const finishSession = (phase: 'end' | 'cancel', timeStamp: number) => {
        clearIdle();
        activeAc?.abort();
        activeAc = null;
        const mode = activeMode;
        if (!mode) return;
        const wasPassthrough = (mode === 'scroll' || isGated()) && !streamIntercepted;
        activeMode = null;
        streamIntercepted = null;
        historyLen = prevDx = prevDy = 0;
        lethargyMomentum = false;
        momentumMin = Infinity;
        if (!wasPassthrough) {
          const base = {
            kind: 'indirect' as const,
            phase,
            timeStamp,
            x: lastX,
            y: lastY,
            isDiscrete: false,
            isTrusted: sessionTrusted,
            modifiers: 0,
          };
          sink(
            mode === 'pinch'
              ? { ...base, modality: 'pinch', deltaScale: 1, scale: cumulativeScale }
              : { ...base, modality: 'scroll', deltaX: 0, deltaY: 0, isMomentum: false },
          );
        }
      };

      const classifyMomentum = (event: NativeMomentumWheelEvent, dx: number, dy: number): boolean => {
        const native = event.momentum;
        // Only latch sawNativeMomentum on truthy non-'none' values: Chromium Linux/Windows reports `momentum === false`
        // on every wheel tick even during trackpad inertia because only macOS NSEvent populates momentumPhase.
        if (native && native !== 'none') return (sawNativeMomentum = true);
        if (sawNativeMomentum) return false;

        // Direction flip or orthogonal axis switch signals fresh user input -> reset deceleration buffer
        if ((prevDx !== 0 || prevDy !== 0) && prevDx * dx + prevDy * dy <= 0) {
          historyLen = 0;
          lethargyMomentum = false;
          momentumMin = Infinity;
        }
        prevDx = dx;
        prevDy = dy;

        const magnitude = Math.hypot(dx, dy);
        if (lethargyMomentum) {
          if (magnitude > momentumMin * 1.25 && magnitude > 4) {
            lethargyMomentum = false;
            momentumMin = Infinity;
            historyLen = 0;
          } else if (magnitude > 0 && magnitude < momentumMin) {
            momentumMin = magnitude;
          }
        } else if (historyLen >= 3) {
          const prev1 = history[(historyPos - 1) & MOMENTUM_MASK] as number;
          const prev2 = history[(historyPos - 2) & MOMENTUM_MASK] as number;
          const prev3 = history[(historyPos - 3) & MOMENTUM_MASK] as number;
          if (
            // Allow +1.5px adjacent jitter and compare 2-sample smoothed pair against prior pair so OS-quantized integer tails still classify
            magnitude > 0 &&
            magnitude <= prev1 + 1.5 &&
            prev1 <= prev2 + 1.5 &&
            magnitude + prev1 < (prev2 + prev3) * 0.85
          ) {
            lethargyMomentum = true;
            momentumMin = magnitude;
          }
        }
        history[historyPos] = magnitude;
        historyPos = (historyPos + 1) & MOMENTUM_MASK;
        if (historyLen < MOMENTUM_WINDOW) historyLen++;
        return lethargyMomentum;
      };

      const resolveScaleUnit = (deltaMode: number): number => {
        if (deltaMode === 1) return pxPerLine;
        if (deltaMode === 2) {
          const curWin = doc.defaultView;
          return elState.cachedPageHeight ?? (curWin && curWin.innerHeight > 0 ? curWin.innerHeight : 800);
        }
        return 1;
      };

      const dispatchPinchWheel = (
        base: {
          readonly kind: 'indirect';
          readonly phase: 'start' | 'move';
          readonly timeStamp: number;
          readonly x: number;
          readonly y: number;
          readonly isTrusted: boolean;
          readonly modifiers: number;
          readonly nativeEvent: WheelEvent;
        },
        event: NativeMomentumWheelEvent,
        deltaMode: number,
        trackedMask: number,
        deltaY: number,
      ) => {
        // Physical Ctrl key (tracked via keydown, unlike OS-synthesized trackpad pinch ctrlKey) + >=40px notch = discrete mouse wheel zoom
        const isDiscrete = deltaMode !== 0 || ((trackedMask & CTRL_BIT) !== 0 && Math.abs(deltaY) >= DISCRETE_CTRL_WHEEL_PX);
        let deltaScale: number;
        if (isDiscrete) {
          deltaScale = deltaY < 0 ? discreteFactor : 1 / discreteFactor;
        } else {
          const clamped = Math.max(-MAX_SMOOTH_PINCH_DELTA_PX, Math.min(MAX_SMOOTH_PINCH_DELTA_PX, deltaY));
          deltaScale = Math.exp(-clamped / 100);
        }
        cumulativeScale *= deltaScale;
        dispatchIndirect({ ...base, modality: 'pinch', deltaScale, scale: cumulativeScale, isDiscrete }, event);
      };

      const dispatchScrollWheel = (
        base: {
          readonly kind: 'indirect';
          readonly phase: 'start' | 'move';
          readonly timeStamp: number;
          readonly x: number;
          readonly y: number;
          readonly isTrusted: boolean;
          readonly modifiers: number;
          readonly nativeEvent: WheelEvent;
        },
        event: NativeMomentumWheelEvent,
        deltaMode: number,
        clientX: number,
        clientY: number,
        dx: number,
        dy: number,
      ) => {
        let deltaX = dx;
        let deltaY = dy;
        // Normalize desktop & iPadOS Magic Keyboard Shift+Wheel vertical ticks to horizontal scroll before projection
        if ((base.modifiers & SHIFT_BIT) !== 0 && deltaX === 0 && deltaY !== 0) {
          deltaX = deltaY;
          deltaY = 0;
        }
        const isDiscrete = deltaMode !== 0;
        // Classify trackpad momentum in CSS px BEFORE projector.projectDelta rescales into world/media coordinates
        const isMomentum = isDiscrete ? false : classifyMomentum(event, deltaX, deltaY);
        const projector = getSessionProjector(elState, ownerSession);
        if (projector) {
          ({ dx: deltaX, dy: deltaY } = projector.projectDelta(clientX, clientY, clientX + deltaX, clientY + deltaY));
        }
        dispatchIndirect({ ...base, modality: 'scroll', deltaX, deltaY, isMomentum, isDiscrete }, event);
      };

      const onWheel = (raw: Event) => {
        const event = raw as NativeMomentumWheelEvent;
        const projector = getSessionProjector(elState, ownerSession);
        if (target.ownerDocument && target.ownerDocument !== doc) {
          finishSession('cancel', docNow(doc));
          if (signal.aborted || !isBound()) return;
          keyMods?.[1]();
          doc = target.ownerDocument;
          keyMods = acquireKeyModifiers(doc);
          projector?.invalidate?.();
        }
        // Read `deltaMode` before `deltaX`/`deltaY`/`deltaZ`: Firefox `WheelEvent::DeltaX()`
        // (`dom/events/WheelEvent.cpp`) lazily converts `mDeltaMode` to `DOM_DELTA_PIXEL` if `deltaX` is read first.
        const deltaMode = event.deltaMode;
        const rawX = event.deltaX;
        const rawY = event.deltaY;
        if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) return;
        // Enforce isTrusted lock-in during active trusted wheel/pinch sessions and skip events claimed by a descendant
        const claimedOwner = claimedIndirectOwner.get(event);
        if ((claimedOwner && claimedOwner !== target) || (activeMode !== null && sessionTrusted && !event.isTrusted)) return;

        const trackedMask = keyMods?.[0]() ?? 0;
        const modifiers = readModifiers(event) | trackedMask;
        const isCtrl = (modifiers & CTRL_BIT) !== 0;
        // Suppress Safari 15+ paired `wheel(ctrlKey: true)` double-zoom during & 200ms after native GestureEvent
        const lastSafariEnd = Math.max(
          elState.lastSafariGestureEndTime ?? -Infinity,
          getLastDocumentSafariGestureEndTime(doc),
        );
        const dtSafari = event.timeStamp - lastSafariEnd;
        if (
          isCtrl &&
          (elState.safariGestureActive ||
            (elState.safariGestureCount ?? 0) > 0 ||
            getDocumentSafariGestureCount(doc) > 0 ||
            (dtSafari >= 0 && dtSafari < SAFARI_GESTURE_SUPPRESS_MS))
        ) {
          if (activeMode !== null) finishSession('end', event.timeStamp);
          claimedIndirectOwner.set(event, target);
          if (event.cancelable) event.preventDefault();
          return;
        }

        const scaleUnit = resolveScaleUnit(deltaMode);
        const deltaX = rawX * scaleUnit;
        const deltaY = rawY * scaleUnit;
        // Ignore zero-delta wheel pings (macOS smartMagnify / Chromium pinch-end / Tick-#0 phase-began pings) and Ctrl+horizontal wheel
        if (isCtrl ? deltaY === 0 : deltaX === 0 && deltaY === 0) return;

        const clientX = event.clientX || 0;
        const clientY = event.clientY || 0;
        const projected = projector?.projectPoint(clientX, clientY);
        if (projected === null && activeMode === null) return;
        if (projected) ({ x: lastX, y: lastY } = projected);
        else if (!projector) {
          lastX = clientX;
          lastY = clientY;
        }

        const nextMode: 'scroll' | 'pinch' = isCtrl ? 'pinch' : 'scroll';
        if (activeMode !== null && activeMode !== nextMode) {
          finishSession('end', event.timeStamp);
          if (signal.aborted || !isBound()) return;
        }
        const isFirst = activeMode === null;
        if (isFirst) {
          sessionTrusted = event.isTrusted;
          streamIntercepted = null;
          cumulativeScale = 1;
          // Arm blur/pagehide/visibility cancel lazily only while a wheel/pinch stream is active
          activeAc = new AbortController();
          bindPageVisibilityCancel(doc, (ev) => finishSession('cancel', ev.timeStamp), activeAc.signal);
          // End any pending synthetic wheel/pinch idle tail before a direct pointerdown starts
          // so immediate post-wheel clicks/drags are never swallowed by a stale idle debounce.
          doc.addEventListener(
            'pointerdown',
            (ev) => {
              if (sessionTrusted && !ev.isTrusted) return;
              finishSession('end', ev.timeStamp);
            },
            { capture: true, passive: true, signal: activeAc.signal },
          );
          const curWin = doc.defaultView;
          if (curWin && 'GestureEvent' in curWin) {
            doc.addEventListener(
              'gesturestart',
              (ev) => {
                if (sessionTrusted && !ev.isTrusted) return;
                finishSession('end', ev.timeStamp);
              },
              { capture: true, passive: true, signal: activeAc.signal },
            );
          }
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

        try {
          if (isCtrl) {
            dispatchPinchWheel(base, event, deltaMode, trackedMask, deltaY);
          } else {
            dispatchScrollWheel(base, event, deltaMode, clientX, clientY, deltaX, deltaY);
          }
        } finally {
          if (!signal.aborted && isBound() && activeMode !== null) {
            clearIdle();
            idleTimer = setTimeout(() => finishSession('end', event.timeStamp + idleMs), idleMs);
          }
        }
      };

      // Only bind element-scoped { passive: false } wheel listener when a session needs Tick-#1 wheel or Safari pinch
      // suppression; avoids registering non-fast scrollable regions on tap/hold/swipe-only surfaces.
      isBound = bindLazyPolicy(
        elState,
        signal,
        wantsWheel,
        (listenerSignal) => {
          keyMods = acquireKeyModifiers(doc);
          // Element-scoped ONLY — never attach passive: false on window or document
          target.addEventListener('wheel', onWheel, { passive: false, signal: listenerSignal });
          // Cold-boundary projector refresh on cursor entry so wheel never forces a layout reflow
          target.addEventListener(
            'pointerenter',
            (raw) => {
              if (
                activeMode === null &&
                !(raw as PointerEvent).buttons &&
                !elState.activeTouchCount &&
                !elState.activePenCount &&
                !elState.safariGestureActive &&
                !ownerSession?.isActive
              ) {
                refreshSessionProjector(elState, ownerSession);
              }
            },
            { passive: true, signal: listenerSignal },
          );
          return () => {
            clearIdle();
            activeAc?.abort();
            activeAc = null;
            keyMods?.[1]();
            keyMods = null;
          };
        },
        () => finishSession('cancel', docNow(doc)),
      );
    },
  };
}
