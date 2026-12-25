import type { AbortSignalLike, InputFrame, SemanticActionFrame, Sensor } from '@gestures/core';
import {
  bindPageVisibilityCancel,
  claimedIndirectOwner,
  eventOrigin,
  flatParent,
  getElementState,
  isAssistiveClick,
  isEditableElement,
  readTextDirection,
  resolveElement,
} from '../sensor-state.js';

export interface A11ySensorOptions {
  readonly enableKeyboard?: boolean;
  readonly stepPx?: number;
  readonly shiftMultiplier?: number;
  readonly zoomFactor?: number;
  readonly rotateStepDeg?: number;
  readonly pointerClickWindowMs?: number;
}

type ClickEventLike = MouseEvent & {
  readonly pointerId?: number;
  readonly pointerType?: string;
  readonly mozInputSource?: number;
};

interface CloseWatcherLike extends EventTarget {
  destroy?: () => void;
}

const DEG_TO_RAD = Math.PI / 180;
const IME_POST_MS = 100;

function isActivatableElement(el: Element): boolean {
  const tag = el.tagName;
  return (
    tag === 'BUTTON' ||
    tag === 'SUMMARY' ||
    tag === 'INPUT' ||
    tag === 'SELECT' ||
    tag === 'TEXTAREA' ||
    (tag === 'A' && el.hasAttribute('href'))
  );
}

/** Walks the flat tree from `origin` up to (excluding) `stopAt` so clicks on icons inside nested buttons are not hijacked. */
function hasNativeActivatableAncestor(origin: EventTarget | null, stopAt: Element): boolean {
  let cur = resolveElement(origin);
  while (cur && cur !== stopAt) {
    if (isActivatableElement(cur)) return true;
    cur = flatParent(cur);
  }
  return false;
}

/**
 * Progressive dismiss bridge using CloseWatcher (Chrome 126+, Firefox 149+, Safari 27.3+) for
 * Android TalkBack L-gesture Back + iOS VoiceOver Z-scrub, with Escape keydown fallback.
 */
export function bindDismiss(
  win: Window | null | undefined,
  onDismiss: () => void,
  options: { readonly signal?: AbortSignalLike } = {},
): () => void {
  const signal = options.signal;
  if (!win || signal?.aborted) return () => {};
  const ac = new AbortController();
  const CW = (win as Window & { CloseWatcher?: new (opts?: { signal?: AbortSignal }) => CloseWatcherLike }).CloseWatcher;
  let watcher: CloseWatcherLike | null = null;

  if (typeof CW === 'function') {
    try {
      watcher = new CW({ signal: ac.signal });
      watcher.addEventListener('close', () => onDismiss(), { signal: ac.signal });
    } catch {
      watcher = null;
    }
  }
  if (!watcher && typeof win.addEventListener === 'function') {
    win.addEventListener(
      'keydown',
      (raw) => {
        const ev = raw as KeyboardEvent;
        if (!ev.defaultPrevented && ev.key === 'Escape') onDismiss();
      },
      { passive: true, signal: ac.signal },
    );
  }

  let disposed = false;
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    signal?.removeEventListener('abort', cleanup);
    watcher?.destroy?.();
    watcher = null;
    ac.abort();
  };
  signal?.addEventListener('abort', cleanup, { once: true });
  return cleanup;
}

const positiveFinite = (v: number | undefined, fallback: number): number =>
  v !== undefined && Number.isFinite(v) && v > 0 ? v : fallback;

/** WCAG 2.2 AA accessibility sensor: deduplicates AT synthetic clicks and maps keyboard/slider shortcuts to SemanticActionFrame. */
export function a11ySensor(options: A11ySensorOptions = {}): Sensor<Element> {
  const enableKb = options.enableKeyboard !== false;
  const stepPx = positiveFinite(options.stepPx, 24);
  const shiftMult = positiveFinite(options.shiftMultiplier, 4);
  const zoomFactor = positiveFinite(options.zoomFactor, 1.2);
  const rotDeg = options.rotateStepDeg !== undefined && Number.isFinite(options.rotateStepDeg) ? options.rotateStepDeg : 15;
  const rotStep = rotDeg * DEG_TO_RAD;
  const clickWindowMs =
    options.pointerClickWindowMs !== undefined && Number.isFinite(options.pointerClickWindowMs) && options.pointerClickWindowMs >= 0
      ? options.pointerClickWindowMs
      : 600;

  return {
    id: 'a11y',
    connect(target: Element, sink: (frame: InputFrame) => void, signal: AbortSignalLike): void {
      if (signal.aborted) return;
      const elState = getElementState(target);
      const ownerSession = elState.connectingSession ?? null;
      const ac = new AbortController();
      let composing = false;
      let composingTarget: Node | null = null;
      let lastCompEnd = -Infinity;
      let pendingClickTime: number | undefined;
      let lastConsumedUpTime = -Infinity;
      let pendingWasVirtual = false;

      // Real physical mouse pointerup always reports pressure===0 and detail===0; only check pressure===0 on pointerdown
      const isVirtualPtr = (ev: PointerEvent & { readonly mozInputSource?: number }, isDown: boolean): boolean =>
        ev.isTrusted &&
        (ev.pointerType === '' ||
          ev.pointerId === -1 ||
          ev.mozInputSource === 0 ||
          (ev.width === 0 && ev.height === 0) ||
          (isDown && ev.pointerType === 'mouse' && ev.width === 1 && ev.height === 1 && ev.pressure === 0 && ev.detail === 0));

      // Self-contained pairing: capture-phase passive tracking works even without pointerSensor
      target.addEventListener(
        'pointerdown',
        (raw) => {
          pendingClickTime = undefined;
          if (hasNativeActivatableAncestor(eventOrigin(raw), target)) {
            pendingWasVirtual = false;
            return;
          }
          pendingWasVirtual = isVirtualPtr(raw as PointerEvent, true);
        },
        { capture: true, passive: true, signal: ac.signal },
      );
      target.addEventListener(
        'pointerup',
        (raw) => {
          const ev = raw as PointerEvent;
          if (hasNativeActivatableAncestor(eventOrigin(ev), target)) {
            pendingClickTime = undefined;
            pendingWasVirtual = false;
            return;
          }
          pendingClickTime = ev.timeStamp;
          pendingWasVirtual = pendingWasVirtual || isVirtualPtr(ev, false);
        },
        { capture: true, passive: true, signal: ac.signal },
      );
      target.addEventListener(
        'pointercancel',
        () => {
          pendingClickTime = undefined;
          pendingWasVirtual = false;
        },
        { capture: true, passive: true, signal: ac.signal },
      );

      // Route orphan AT/keyboard clicks to semantic tap while strictly deduplicating paired pointerup -> click
      target.addEventListener(
        'click',
        (raw) => {
          const ev = raw as ClickEventLike;
          const origin = eventOrigin(ev);
          // Do not hijack clicks on nested native links/buttons (or icons inside them) or clicks already claimed
          // by a descendant a11ySensor, but consume any pending pointerup token so subsequent AT clicks aren't dropped.
          const claimedBy = claimedIndirectOwner.get(ev);
          if ((claimedBy !== undefined && claimedBy !== target) || hasNativeActivatableAncestor(origin, target)) {
            pendingClickTime = undefined;
            pendingWasVirtual = false;
            if (elState.lastPointerUpTime !== undefined) lastConsumedUpTime = elState.lastPointerUpTime;
            return;
          }

          const isATClick = isAssistiveClick(ev);
          const sharedUp = elState.lastPointerUpTime;
          const upTime =
            pendingClickTime ?? (sharedUp !== undefined && sharedUp !== lastConsumedUpTime ? sharedUp : undefined);
          const dt = upTime !== undefined ? ev.timeStamp - upTime : Infinity;
          // Consume one-shot pairing token: paired physical or virtual pointerup -> click skips duplicate semantic tap
          const isPairedWithPointer =
            upTime !== undefined && dt >= 0 && dt <= clickWindowMs && (!isATClick || pendingWasVirtual);
          pendingClickTime = undefined;
          pendingWasVirtual = false;
          if (sharedUp !== undefined) lastConsumedUpTime = sharedUp;
          if (isPairedWithPointer) return;

          const frame: SemanticActionFrame = {
            kind: 'semantic',
            action: 'tap',
            timeStamp: ev.timeStamp,
            isTrusted: ev.isTrusted,
          };
          elState.lastFrameCommitted = false;
          sink(frame);
          if (!elState.sessions?.size || elState.lastFrameCommitted) {
            claimedIndirectOwner.set(ev, target);
          }
        },
        { passive: true, signal: ac.signal },
      );

      const sessionClaims = (check: (policy: {
        readonly claimPanX?: boolean;
        readonly claimPanY?: boolean;
        readonly claimPinchZoom?: boolean;
        readonly requireSafariGesture?: boolean;
      }) => boolean): boolean => {
        if (ownerSession) return check(ownerSession.policy);
        if (!elState.sessions?.size) return true;
        for (const s of elState.sessions) {
          if (check(s.policy)) return true;
        }
        return false;
      };

      if (enableKb) {
        let compAc: AbortController | null = null;
        const resetComposing = () => {
          composing = false;
          composingTarget = null;
          lastCompEnd = -Infinity;
          compAc?.abort();
          compAc = null;
        };
        ac.signal.addEventListener('abort', () => {
          compAc?.abort();
          compAc = null;
        }, { once: true });
        target.addEventListener(
          'compositionstart',
          (ev) => {
            composing = true;
            composingTarget = eventOrigin(ev) as Node | null;
            if (!compAc) {
              compAc = new AbortController();
              bindPageVisibilityCancel(target.ownerDocument, resetComposing, compAc.signal);
            }
          },
          { passive: true, signal: ac.signal },
        );
        target.addEventListener(
          'compositionend',
          (ev) => {
            composing = false;
            composingTarget = null;
            lastCompEnd = ev.timeStamp;
          },
          { passive: true, signal: ac.signal },
        );

        const hasActiveSession = (): boolean => {
          if (ownerSession) return ownerSession.isActive;
          if (!elState.sessions) return false;
          for (const s of elState.sessions) {
            if (s.isActive) return true;
          }
          return false;
        };

        const mapKeydown = (
          ev: KeyboardEvent,
          origin: EventTarget | null,
        ): { frame: SemanticActionFrame; shouldPrevent: boolean } | null => {
          const isSlider = target.getAttribute('role') === 'slider';
          const isVerticalSlider = isSlider && target.getAttribute('aria-orientation') === 'vertical';
          const isHorizSlider = isSlider && !isVerticalSlider;
          // In RTL horizontal sliders, max is on the physical left (-X): semantic increase (ArrowUp / PageUp) moves -X,
          // while physical ArrowLeft (-X = increase) and ArrowRight (+X = decrease) keep physical screen sign so projectLogicalAxes projects them once.
          const increaseSign = isHorizSlider && readTextDirection(target) === 'rtl' ? -1 : 1;
          const pageStep = stepPx * shiftMult;
          const step = ev.shiftKey ? pageStep : stepPx;
          const nudge = (deltaX: number, deltaY: number, boundary?: 'min' | 'max'): SemanticActionFrame => ({
            kind: 'semantic',
            action: 'nudge',
            deltaX,
            deltaY,
            ...(boundary ? { boundary } : {}),
            timeStamp: ev.timeStamp,
            isTrusted: ev.isTrusted,
          });
          const zoom = (scaleFactor: number): SemanticActionFrame => ({
            kind: 'semantic',
            action: 'zoom',
            scaleFactor,
            timeStamp: ev.timeStamp,
            isTrusted: ev.isTrusted,
          });
          const rotate = (deltaRotationRad: number): SemanticActionFrame => ({
            kind: 'semantic',
            action: 'rotate',
            deltaRotationRad,
            timeStamp: ev.timeStamp,
            isTrusted: ev.isTrusted,
          });
          const pageNudge = (dir: 1 | -1): { frame: SemanticActionFrame; shouldPrevent: boolean } | null => {
            if (!isSlider) return null;
            const dx = isVerticalSlider ? 0 : dir * pageStep * increaseSign;
            const dy = isVerticalSlider ? -dir * pageStep : 0;
            return { frame: nudge(dx, dy), shouldPrevent: true };
          };

          switch (ev.key) {
            case 'ArrowLeft':
              return {
                frame: isVerticalSlider ? nudge(0, step) : nudge(-step, 0),
                shouldPrevent: isSlider || sessionClaims((p) => Boolean(p.claimPanX)),
              };
            case 'ArrowRight':
              return {
                frame: isVerticalSlider ? nudge(0, -step) : nudge(step, 0),
                shouldPrevent: isSlider || sessionClaims((p) => Boolean(p.claimPanX)),
              };
            case 'ArrowUp':
              // WAI-ARIA Slider APG + iOS VoiceOver / Android TalkBack "adjustable" rotor swipes synthesize
              // ArrowUp/ArrowDown even on horizontal sliders (`pan({ axis: 'x' })`), so route them along X.
              return {
                frame: isHorizSlider ? nudge(step * increaseSign, 0) : nudge(0, -step),
                shouldPrevent: isSlider || sessionClaims((p) => Boolean(p.claimPanY)),
              };
            case 'ArrowDown':
              return {
                frame: isHorizSlider ? nudge(-step * increaseSign, 0) : nudge(0, step),
                shouldPrevent: isSlider || sessionClaims((p) => Boolean(p.claimPanY)),
              };
            case 'PageUp':
              return pageNudge(1);
            case 'PageDown':
              return pageNudge(-1);
            case 'Home':
              return isSlider ? { frame: nudge(0, 0, 'min'), shouldPrevent: true } : null;
            case 'End':
              return isSlider ? { frame: nudge(0, 0, 'max'), shouldPrevent: true } : null;
            case '+':
            case '=':
              return { frame: zoom(zoomFactor), shouldPrevent: sessionClaims((p) => Boolean(p.claimPinchZoom)) };
            case '-':
            case '_':
              return { frame: zoom(1 / zoomFactor), shouldPrevent: sessionClaims((p) => Boolean(p.claimPinchZoom)) };
            case '[':
              return { frame: rotate(-rotStep), shouldPrevent: sessionClaims((p) => Boolean(p.requireSafariGesture || p.claimPinchZoom)) };
            case ']':
              return { frame: rotate(rotStep), shouldPrevent: sessionClaims((p) => Boolean(p.requireSafariGesture || p.claimPinchZoom)) };
            case 'Enter':
            case ' ': {
              if (ev.repeat) return null;
              // Native buttons/links fire synthetic click on Enter/Space; only handle non-native focusable elements
              const originEl = origin && typeof origin === 'object' && 'tagName' in origin ? (origin as Element) : null;
              const nativeTarget = (originEl && isActivatableElement(originEl)) || hasNativeActivatableAncestor(origin, target);
              if (nativeTarget) return null;
              return {
                frame: { kind: 'semantic', action: 'tap', timeStamp: ev.timeStamp, isTrusted: ev.isTrusted },
                shouldPrevent: !elState.sessions?.size,
              };
            }
            case 'Escape':
              // Only prevent Escape default when a gesture is actively running so dialogs/popovers still close
              return {
                frame: { kind: 'semantic', action: 'cancel', timeStamp: ev.timeStamp, isTrusted: ev.isTrusted },
                shouldPrevent: hasActiveSession(),
              };
            default:
              return null;
          }
        };

        target.addEventListener(
          'keydown',
          (raw) => {
            const ev = raw as KeyboardEvent;
            const claimedBy = claimedIndirectOwner.get(ev);
            if (claimedBy !== undefined && claimedBy !== target) return;
            if (composing && composingTarget && !composingTarget.isConnected) resetComposing();
            const postImeDt = ev.timeStamp - lastCompEnd;
            // Respect prior external handlers, IME composition, and browser/OS modifier shortcuts
            if (
              (ev.defaultPrevented && claimedBy !== target) ||
              ev.isComposing ||
              ev.keyCode === 229 ||
              composing ||
              (postImeDt >= 0 && postImeDt < IME_POST_MS) ||
              ev.ctrlKey ||
              ev.metaKey ||
              ev.altKey
            ) {
              return;
            }
            const origin = eventOrigin(ev);
            if (isEditableElement(origin)) return;

            const mapped = mapKeydown(ev, origin);
            if (mapped) {
              elState.lastFrameCommitted = false;
              sink(mapped.frame);
              const shouldPrevent = mapped.shouldPrevent || elState.lastFrameCommitted;
              if (shouldPrevent && ev.cancelable) ev.preventDefault();
              if (shouldPrevent || !elState.sessions?.size) {
                claimedIndirectOwner.set(ev, target);
              }
            }
          },
          { passive: false, signal: ac.signal },
        );
      }

      signal.addEventListener('abort', () => ac.abort(), { once: true });
    },
  };
}
