import type { AbortSignalLike, IndirectForceFrame, InputFrame, Sensor } from '@gestures/core';
import { bindPageVisibilityCancel, claimedIndirectOwner, getElementState, readModifiers } from '../sensor-state.js';

interface WebKitForceEvent extends MouseEvent {
  readonly webkitForce?: number;
}

const FORCE_CLICK = 1.0;
const FORCE_DEEP = 2.0;
const BUTTONS_PRIMARY_MASK = 1;

/** Safari Force Touch sensor with sync Look Up suppression, zero-spike filter, and lazy release cleanup. */
export function forceTouchSensor(): Sensor<Element> {
  return {
    id: 'force-touch',
    connect(target: Element, sink: (frame: InputFrame) => void, signal: AbortSignalLike): void {
      if (signal.aborted) return;
      const doc = target.ownerDocument;
      const win = doc.defaultView;
      const elState = getElementState(target);
      const ac = new AbortController();
      let releaseAc: AbortController | null = null;
      let active = false;
      let lastX = 0;
      let lastY = 0;
      let sessionTrusted = true;

      const disarmRelease = () => {
        releaseAc?.abort();
        releaseAc = null;
      };

      const emit = (phase: IndirectForceFrame['phase'], ev: WebKitForceEvent | Event, forceOverride?: number) => {
        const me = ev as WebKitForceEvent;
        const rawForce = forceOverride ?? me.webkitForce;
        const force = typeof rawForce === 'number' && Number.isFinite(rawForce) ? rawForce : 0;
        const stage: 0 | 1 | 2 = force >= FORCE_DEEP ? 2 : force >= FORCE_CLICK ? 1 : 0;
        const stageProgress =
          stage === 2
            ? Math.min(1, Math.max(0, force - FORCE_DEEP))
            : stage === 1
              ? Math.min(1, Math.max(0, force - FORCE_CLICK))
              : Math.min(1, Math.max(0, force));
        if (phase !== 'cancel' && typeof me.clientX === 'number' && typeof me.clientY === 'number') {
          const pt = elState.projector?.projectPoint(me.clientX, me.clientY, phase !== 'start');
          if (pt === null && phase === 'start') return false;
          lastX = pt ? pt.x : pt === null ? lastX : me.clientX;
          lastY = pt ? pt.y : pt === null ? lastY : me.clientY;
        }
        sessionTrusted = sessionTrusted && ev.isTrusted;
        const frame: IndirectForceFrame = {
          kind: 'indirect',
          modality: 'force',
          phase,
          timeStamp: ev.timeStamp,
          x: lastX,
          y: lastY,
          stage,
          stageProgress,
          isTrusted: sessionTrusted,
          modifiers: readModifiers(me),
          nativeEvent: ev,
        };
        sink(frame);
        return true;
      };

      const finish = (phase: 'end' | 'cancel', ev: Event) => {
        if (!active) return;
        active = false;
        disarmRelease();
        emit(phase, ev, 0);
        sessionTrusted = true;
      };

      const armRelease = () => {
        if (releaseAc) return;
        releaseAc = new AbortController();
        const sig = releaseAc.signal;
        if (win && typeof win.addEventListener === 'function') {
          const isMousePointer = (ev: Event) => {
            const pt = (ev as PointerEvent).pointerType;
            return !pt || pt === 'mouse';
          };
          const onEnd = (ev: Event) => {
            if (!isMousePointer(ev)) return;
            const me = ev as MouseEvent;
            if (me.button !== 0 && (me.buttons & BUTTONS_PRIMARY_MASK) !== 0) return;
            if (!sessionTrusted || ev.isTrusted) finish('end', ev);
          };
          const onCancel = (ev: Event) => {
            if (!isMousePointer(ev)) return;
            if (!sessionTrusted || ev.isTrusted) finish('cancel', ev);
          };
          const capOpts: AddEventListenerOptions = { capture: true, passive: true, signal: sig };
          win.addEventListener('pointerup', onEnd, capOpts);
          win.addEventListener('mouseup', onEnd, capOpts);
          win.addEventListener('pointercancel', onCancel, capOpts);
        }
        bindPageVisibilityCancel(doc, (ev) => finish('cancel', ev), sig);
      };

      const isClaimedByOther = (ev: Event): boolean => {
        const owner = claimedIndirectOwner.get(ev);
        return owner !== undefined && owner !== target;
      };

      target.addEventListener(
        'webkitmouseforcewillbegin',
        (ev) => {
          if (isClaimedByOther(ev)) return;
          const me = ev as WebKitForceEvent;
          if (!active) elState.projector?.sync?.();
          if (
            typeof me.clientX === 'number' &&
            typeof me.clientY === 'number' &&
            elState.projector?.projectPoint(me.clientX, me.clientY, false) === null
          ) {
            return;
          }
          claimedIndirectOwner.set(ev, target);
          // Synchronous preventDefault() on webkitmouseforcewillbegin suppresses macOS Safari's native Look Up dictionary popover
          if (ev.cancelable) ev.preventDefault();
        },
        { passive: false, signal: ac.signal },
      );

      target.addEventListener(
        'webkitmouseforcechanged',
        (raw) => {
          const ev = raw as WebKitForceEvent;
          if (isClaimedByOther(ev) || (active && sessionTrusted && !ev.isTrusted)) return;
          const force = ev.webkitForce ?? 0;
          const primaryHeld = (ev.buttons & BUTTONS_PRIMARY_MASK) !== 0;
          // Ignore zero-force hover/release when idle and bogus zero-force spikes while primary button remains pressed
          if (force <= 0) {
            if (!active || primaryHeld) return;
            claimedIndirectOwner.set(ev, target);
            finish('end', ev);
            return;
          }
          const phase = active ? 'move' : 'start';
          if (!active) {
            elState.projector?.sync?.();
            sessionTrusted = ev.isTrusted;
          }
          if (!emit(phase, ev)) return;
          claimedIndirectOwner.set(ev, target);
          if (signal.aborted) return;
          if (!active) {
            active = true;
            armRelease();
          }
        },
        { passive: true, signal: ac.signal },
      );

      target.addEventListener(
        'webkitmouseforcedown',
        (raw) => {
          const ev = raw as WebKitForceEvent;
          if (isClaimedByOther(ev) || (active && sessionTrusted && !ev.isTrusted)) return;
          if (!active) {
            elState.projector?.sync?.();
            sessionTrusted = ev.isTrusted;
          }
          if (!emit(active ? 'move' : 'start', ev)) return;
          claimedIndirectOwner.set(ev, target);
          if (signal.aborted) return;
          if (!active) {
            active = true;
            armRelease();
          }
        },
        { passive: true, signal: ac.signal },
      );

      target.addEventListener(
        'webkitmouseforceup',
        (raw) => {
          const ev = raw as WebKitForceEvent;
          if (isClaimedByOther(ev) || (active && sessionTrusted && !ev.isTrusted)) return;
          const primaryHeld = (ev.buttons & BUTTONS_PRIMARY_MASK) !== 0;
          // WebKit WebEventConversion.cpp::forceForEvent() hardcodes webkitForce = 0 on MouseForceUp even while the
          // finger remains depressed in click stage 1 — wait for actual pointerup/mouseup before ending the session.
          if ((ev.webkitForce ?? 0) === 0 && primaryHeld) return;
          if (!active) return;
          claimedIndirectOwner.set(ev, target);
          if (primaryHeld) {
            // Stepping back from stage 2 -> stage 1 while button stays pressed is a continuous move, not end
            emit('move', ev);
            return;
          }
          finish('end', ev);
        },
        { passive: true, signal: ac.signal },
      );

      signal.addEventListener(
        'abort',
        () => {
          disarmRelease();
          ac.abort();
        },
        { once: true },
      );
    },
  };
}
