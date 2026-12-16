import type { AbortSignalLike, InputFrame, SemanticActionFrame, Sensor } from '@gestures/core';
import { getElementState, isEditableElement } from '../sensor-state.js';

export interface A11ySensorOptions {
  readonly enableKeyboard?: boolean;
  readonly stepPx?: number;
  readonly shiftMultiplier?: number;
  readonly zoomFactor?: number;
  readonly rotateStepDeg?: number;
  readonly pointerClickWindowMs?: number;
}

const DEG_TO_RAD = Math.PI / 180;
const IME_POST_MS = 100;

function isNativeActivatable(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object' || !('tagName' in target)) return false;
  const el = target as Element;
  const tag = el.tagName;
  return tag === 'BUTTON' || tag === 'SUMMARY' || tag === 'INPUT' || (tag === 'A' && el.hasAttribute('href'));
}

/** WCAG 2.2 AA accessibility sensor: deduplicates AT synthetic clicks and maps keyboard shortcuts to SemanticActionFrame. */
export function a11ySensor(options: A11ySensorOptions = {}): Sensor<Element> {
  const enableKb = options.enableKeyboard !== false;
  const stepPx = options.stepPx ?? 24;
  const shiftMult = options.shiftMultiplier ?? 4;
  const zoomFactor = options.zoomFactor ?? 1.2;
  const rotStep = (options.rotateStepDeg ?? 15) * DEG_TO_RAD;
  const clickWindowMs = options.pointerClickWindowMs ?? 600;

  return {
    id: 'a11y',
    connect(target: Element, sink: (frame: InputFrame) => void, signal: AbortSignalLike): void {
      if (signal.aborted) return;
      const elState = getElementState(target);
      const ac = new AbortController();
      let composing = false;
      let lastCompEnd = -Infinity;

      // Route AT / keyboard synthetic clicks (detail === 0, pointerId === -1, or no recent pointerdown/up) -> semantic tap
      target.addEventListener(
        'click',
        (raw) => {
          const ev = raw as MouseEvent & { readonly pointerId?: number };
          const origin = (ev.composedPath?.()[0] ?? ev.target) as EventTarget | null;
          // Do not hijack clicks on nested native links/buttons inside a gesture container
          if (origin && origin !== target && isNativeActivatable(origin)) return;
          const lastPtr = Math.max(elState.lastPointerDownTime ?? -Infinity, elState.lastPointerUpTime ?? -Infinity);
          const isSynthetic =
            ev.detail === 0 ||
            ev.pointerId === -1 ||
            ev.timeStamp - lastPtr > clickWindowMs;
          if (!isSynthetic) return;
          const frame: SemanticActionFrame = {
            kind: 'semantic',
            action: 'tap',
            timeStamp: ev.timeStamp,
            isTrusted: ev.isTrusted,
          };
          sink(frame);
        },
        { passive: true, signal: ac.signal },
      );

      if (enableKb) {
        target.addEventListener('compositionstart', () => { composing = true; }, { passive: true, signal: ac.signal });
        target.addEventListener(
          'compositionend',
          (ev) => {
            composing = false;
            lastCompEnd = ev.timeStamp;
          },
          { passive: true, signal: ac.signal },
        );

        target.addEventListener(
          'keydown',
          (raw) => {
            const ev = raw as KeyboardEvent;
            // Never intercept IME composition or browser/OS modifier shortcuts (Ctrl/Cmd +/- zoom, Alt+Arrow back/fwd)
            if (
              ev.isComposing ||
              ev.keyCode === 229 ||
              composing ||
              ev.timeStamp - lastCompEnd < IME_POST_MS ||
              ev.ctrlKey ||
              ev.metaKey ||
              ev.altKey
            ) {
              return;
            }
            const origin = ev.composedPath?.()[0] ?? ev.target;
            if (isEditableElement(origin)) return;

            const step = ev.shiftKey ? stepPx * shiftMult : stepPx;
            let frame: SemanticActionFrame | null = null;
            let shouldPrevent = true;

            switch (ev.key) {
              case 'ArrowLeft':
                frame = { kind: 'semantic', action: 'nudge', deltaX: -step, deltaY: 0, timeStamp: ev.timeStamp, isTrusted: ev.isTrusted };
                break;
              case 'ArrowRight':
                frame = { kind: 'semantic', action: 'nudge', deltaX: step, deltaY: 0, timeStamp: ev.timeStamp, isTrusted: ev.isTrusted };
                break;
              case 'ArrowUp':
                frame = { kind: 'semantic', action: 'nudge', deltaX: 0, deltaY: -step, timeStamp: ev.timeStamp, isTrusted: ev.isTrusted };
                break;
              case 'ArrowDown':
                frame = { kind: 'semantic', action: 'nudge', deltaX: 0, deltaY: step, timeStamp: ev.timeStamp, isTrusted: ev.isTrusted };
                break;
              case '+':
              case '=':
                frame = { kind: 'semantic', action: 'zoom', scaleFactor: zoomFactor, timeStamp: ev.timeStamp, isTrusted: ev.isTrusted };
                break;
              case '-':
              case '_':
                frame = { kind: 'semantic', action: 'zoom', scaleFactor: 1 / zoomFactor, timeStamp: ev.timeStamp, isTrusted: ev.isTrusted };
                break;
              case '[':
                frame = { kind: 'semantic', action: 'rotate', deltaRotationRad: -rotStep, timeStamp: ev.timeStamp, isTrusted: ev.isTrusted };
                break;
              case ']':
                frame = { kind: 'semantic', action: 'rotate', deltaRotationRad: rotStep, timeStamp: ev.timeStamp, isTrusted: ev.isTrusted };
                break;
              case 'Enter':
              case ' ':
                // Native buttons/links fire synthetic click on Enter/Space; only handle non-native focusable elements
                if (!isNativeActivatable(origin)) {
                  frame = { kind: 'semantic', action: 'tap', timeStamp: ev.timeStamp, isTrusted: ev.isTrusted };
                }
                break;
              case 'Escape': {
                frame = { kind: 'semantic', action: 'cancel', timeStamp: ev.timeStamp, isTrusted: ev.isTrusted };
                // Only prevent Escape default when a gesture is actively running so dialogs/popovers still close
                let anyActive = false;
                if (elState.sessions) {
                  for (const s of elState.sessions) {
                    if (s.isActive) {
                      anyActive = true;
                      break;
                    }
                  }
                }
                shouldPrevent = anyActive;
                break;
              }
            }

            if (frame) {
              if (shouldPrevent && ev.cancelable) ev.preventDefault();
              sink(frame);
            }
          },
          { passive: false, signal: ac.signal },
        );
      }

      signal.addEventListener('abort', () => ac.abort(), { once: true });
    },
  };
}
