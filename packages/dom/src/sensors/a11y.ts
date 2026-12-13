import type { AbortSignalLike, InputFrame, SemanticActionFrame, Sensor } from '@gestures/core';
import { getElementState } from '../sensor-state.js';

export interface A11ySensorOptions {
  readonly enableKeyboard?: boolean;
  readonly stepPx?: number;
  readonly shiftMultiplier?: number;
  readonly zoomFactor?: number;
  readonly rotateStepDeg?: number;
  readonly pointerClickWindowMs?: number;
}

const DEG_TO_RAD = Math.PI / 180;

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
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

      // Route AT / keyboard synthetic clicks (detail === 0, pointerId === -1, or no recent pointerdown) -> semantic tap
      target.addEventListener(
        'click',
        (raw) => {
          const ev = raw as MouseEvent & { readonly pointerId?: number };
          const isSynthetic =
            ev.detail === 0 ||
            ev.pointerId === -1 ||
            ev.timeStamp - (elState.lastPointerDownTime ?? -Infinity) > clickWindowMs;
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
        target.addEventListener(
          'keydown',
          (raw) => {
            const ev = raw as KeyboardEvent;
            if (isEditable(ev.target)) return;
            const step = ev.shiftKey ? stepPx * shiftMult : stepPx;
            let frame: SemanticActionFrame | null = null;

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
              case 'Escape':
                frame = { kind: 'semantic', action: 'cancel', timeStamp: ev.timeStamp, isTrusted: ev.isTrusted };
                break;
            }

            if (frame) {
              if (ev.cancelable) ev.preventDefault();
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
