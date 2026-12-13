import type { AbortSignalLike, IndirectForceFrame, InputFrame, Sensor } from '@gestures/core';
import { getElementState } from '../sensor-state.js';

interface WebKitForceEvent extends MouseEvent {
  readonly webkitForce?: number;
}

const FORCE_CLICK = 1.0;
const FORCE_DEEP = 2.0;
const BUTTONS_PRIMARY_MASK = 1;

/** Safari Force Touch sensor with sync Look Up suppression and W55 MouseForceUp zero-spike filter. */
export function forceTouchSensor(): Sensor<Element> {
  return {
    id: 'force-touch',
    connect(target: Element, sink: (frame: InputFrame) => void, signal: AbortSignalLike): void {
      if (signal.aborted) return;
      const elState = getElementState(target);
      const ac = new AbortController();
      let active = false;

      const emit = (phase: IndirectForceFrame['phase'], ev: WebKitForceEvent) => {
        const force = typeof ev.webkitForce === 'number' && Number.isFinite(ev.webkitForce) ? ev.webkitForce : 0;
        const stage: 0 | 1 | 2 = force >= FORCE_DEEP ? 2 : force >= FORCE_CLICK ? 1 : 0;
        const stageProgress =
          stage === 2
            ? Math.min(1, Math.max(0, force - FORCE_DEEP))
            : stage === 1
              ? Math.min(1, Math.max(0, force - FORCE_CLICK))
              : Math.min(1, Math.max(0, force));
        const pt = elState.projector?.projectPoint(ev.clientX ?? 0, ev.clientY ?? 0);
        const frame: IndirectForceFrame = {
          kind: 'indirect',
          modality: 'force',
          phase,
          timeStamp: ev.timeStamp,
          x: pt ? pt.x : (ev.clientX ?? 0),
          y: pt ? pt.y : (ev.clientY ?? 0),
          stage,
          stageProgress,
          isTrusted: ev.isTrusted,
          modifiers: 0,
          nativeEvent: ev,
        };
        sink(frame);
      };

      target.addEventListener(
        'webkitmouseforcewillbegin',
        (ev) => {
          if (ev.cancelable) ev.preventDefault();
        },
        { passive: false, signal: ac.signal },
      );

      target.addEventListener(
        'webkitmouseforcechanged',
        (raw) => {
          const ev = raw as WebKitForceEvent;
          const phase = active ? 'move' : 'start';
          active = true;
          emit(phase, ev);
        },
        { passive: true, signal: ac.signal },
      );

      target.addEventListener(
        'webkitmouseforcedown',
        (raw) => {
          active = true;
          emit('move', raw as WebKitForceEvent);
        },
        { passive: true, signal: ac.signal },
      );

      target.addEventListener(
        'webkitmouseforceup',
        (raw) => {
          const ev = raw as WebKitForceEvent;
          // W55: Ignore bogus webkitForce === 0 spike on MouseForceUp while primary button stays held!
          if ((ev.webkitForce ?? 0) === 0 && (ev.buttons & BUTTONS_PRIMARY_MASK) !== 0) return;
          if (!active) return;
          active = false;
          emit('end', ev);
        },
        { passive: true, signal: ac.signal },
      );

      signal.addEventListener('abort', () => ac.abort(), { once: true });
    },
  };
}
