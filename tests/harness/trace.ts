import {
  asContactEpoch,
  MOD_CTRL,
  type DirectContact,
  type GestureSession,
  type InputFrame,
  type SemanticActionFrame,
} from '@gestures/core';
import type { ManualClock } from '@gestures/core/testing';
import type { FuzzPointerKind, TraceAction } from './trace-ir.js';

export * from './trace-ir.js';

export interface ActiveCorePointer {
  id: number;
  epoch: number;
  x: number;
  y: number;
  pointerType: FuzzPointerKind;
  isPrimary: boolean;
  buttons: number;
  pressure: number;
}

export interface SharedWheelState {
  open: 'scroll' | 'pinch' | null;
  pinchScale: number;
  lastX: number;
  lastY: number;
}

export interface CoreRunOptions {
  /** Initial offset added to timestamps (for metamorphic time-shift testing). */
  readonly timeOffsetMs?: number;
  /** Coordinate shift applied to every pointer (for metamorphic translation testing). */
  readonly offsetX?: number;
  readonly offsetY?: number;
  /** Uniform radial scale around `(scaleOriginX, scaleOriginY)` (for metamorphic scaling tests). */
  readonly scaleFactor?: number;
  readonly scaleOriginX?: number;
  readonly scaleOriginY?: number;
  /** Allow malformed protocol-violating actions (stale primary reuse, unknown moves, time jumps). */
  readonly allowMalformed?: boolean;
  /** Auto-release any dangling pointers and advance timers at the end. */
  readonly autoFinish?: boolean;
  /** Extra clock settle time after all pointers release (default 450 ms). */
  readonly settleMs?: number;
  /** Optional shared active-pointer table for stateful multi-step tests. */
  readonly active?: Map<number, ActiveCorePointer>;
  /** Shared epoch counter across multi-step runs. */
  readonly epochCounter?: { value: number };
  /** Shared indirect wheel state across multi-step runs. */
  readonly wheelState?: SharedWheelState;
}

function transformPoint(x: number, y: number, opts?: CoreRunOptions): { x: number; y: number } {
  let tx = x;
  let ty = y;
  if (opts?.scaleFactor !== undefined && opts.scaleFactor !== 1) {
    const ox = opts.scaleOriginX ?? 0;
    const oy = opts.scaleOriginY ?? 0;
    tx = ox + (tx - ox) * opts.scaleFactor;
    ty = oy + (ty - oy) * opts.scaleFactor;
  }
  if (opts?.offsetX) tx += opts.offsetX;
  if (opts?.offsetY) ty += opts.offsetY;
  return { x: tx, y: ty };
}

function toDirectContact(
  p: ActiveCorePointer,
  timeStamp: number,
  button: number,
  x = p.x,
  y = p.y,
): DirectContact {
  return {
    epoch: asContactEpoch(p.epoch),
    pointerId: p.id,
    deviceKind: p.pointerType,
    isPrimary: p.isPrimary,
    x,
    y,
    width: p.pointerType === 'touch' ? 12 : 1,
    height: p.pointerType === 'touch' ? 12 : 1,
    pressure: p.pressure,
    hasPressure: p.pointerType === 'pen',
    altitudeAngle: Math.PI / 2,
    azimuthAngle: 0,
    tiltX: 0,
    tiltY: 0,
    twist: 0,
    tangentialPressure: 0,
    button,
    buttons: p.buttons,
    isEraser: false,
    timeStamp,
    isTrusted: true,
  };
}

/**
 * Tier-1 executor: deterministically compiles `TraceAction[]` directly into `@gestures/core`
 * `InputFrame`s synchronized with `ManualClock`.
 */
export function runCoreTrace(
  session: GestureSession,
  clock: ManualClock,
  actions: readonly TraceAction[],
  opts?: CoreRunOptions,
): void {
  const active = opts?.active ?? new Map<number, ActiveCorePointer>();
  const epochCounter = opts?.epochCounter ?? { value: 0 };
  const wheelState: SharedWheelState = opts?.wheelState ?? {
    open: null,
    pinchScale: 1,
    lastX: 0,
    lastY: 0,
  };
  const timeOffset = opts?.timeOffsetMs ?? 0;
  let timeDrift = 0;

  if (timeOffset > 0 && clock.now() < timeOffset) {
    clock.set(timeOffset);
  }
  const now = () => Math.max(1, clock.now() + 1 + timeDrift);

  const hasActiveOfType = (pointerType: FuzzPointerKind): boolean => {
    for (const p of active.values()) {
      if (p.pointerType === pointerType) return true;
    }
    return false;
  };

  const snapshotActive = (ts: number): DirectContact[] =>
    Array.from(active.values(), (p) => toDirectContact(p, ts, -1));

  const cancelAllPointers = (ts: number) => {
    if (active.size === 0) return;
    const changed = Array.from(active.values(), (p) => toDirectContact({ ...p, buttons: 0, pressure: 0 }, ts, 0));
    active.clear();
    session.dispatch({
      kind: 'direct',
      phase: 'cancel',
      timeStamp: ts,
      changed,
      active: [],
      coalesced: changed,
      predicted: [],
      isTrusted: true,
      modifiers: 0,
    });
  };

  for (const action of actions) {
    switch (action.kind) {
      case 'wait': {
        const ms = Math.max(0, action.ms);
        if (ms > 0) clock.advance(ms);
        break;
      }
      case 'time_jump': {
        if (opts?.allowMalformed) {
          timeDrift += action.deltaMs;
        }
        break;
      }
      case 'blur':
      case 'visibility_hidden': {
        const ts = now();
        cancelAllPointers(ts);
        if (wheelState.open) {
          session.dispatch(
            wheelState.open === 'pinch'
              ? {
                  kind: 'indirect',
                  modality: 'pinch',
                  phase: 'cancel',
                  timeStamp: ts,
                  x: wheelState.lastX,
                  y: wheelState.lastY,
                  deltaScale: 1,
                  scale: wheelState.pinchScale,
                  isDiscrete: false,
                  isTrusted: true,
                  modifiers: MOD_CTRL,
                }
              : {
                  kind: 'indirect',
                  modality: 'scroll',
                  phase: 'cancel',
                  timeStamp: ts,
                  x: wheelState.lastX,
                  y: wheelState.lastY,
                  deltaX: 0,
                  deltaY: 0,
                  isMomentum: false,
                  isDiscrete: false,
                  isTrusted: true,
                  modifiers: 0,
                },
          );
          wheelState.open = null;
          wheelState.pinchScale = 1;
        }
        break;
      }
      case 'down': {
        const isPrimary = action.isPrimary ?? !hasActiveOfType(action.pointerType);
        const existing = active.get(action.id);
        if (existing && !(opts?.allowMalformed && isPrimary && existing.pointerType === action.pointerType)) {
          break;
        }
        const pt = transformPoint(action.x, action.y, opts);
        const button = action.button ?? 0;
        const buttons = action.buttons ?? (button === 0 ? 1 : button === 2 ? 2 : 4);
        const pressure = action.pressure ?? 0.5;
        const startsTrack = button === 0 || action.pointerType === 'touch';
        const ts = now();

        if (isPrimary && opts?.allowMalformed && startsTrack) {
          for (const [aid, p] of active) {
            if (p.pointerType === action.pointerType) active.delete(aid);
          }
        }
        if (!startsTrack) break;

        const entry: ActiveCorePointer = {
          id: action.id,
          epoch: ++epochCounter.value,
          x: pt.x,
          y: pt.y,
          pointerType: action.pointerType,
          isPrimary,
          buttons,
          pressure,
        };
        active.set(action.id, entry);
        const changed = [toDirectContact(entry, ts, button)];
        session.dispatch({
          kind: 'direct',
          phase: 'down',
          timeStamp: ts,
          changed,
          active: snapshotActive(ts),
          coalesced: changed,
          predicted: [],
          isTrusted: true,
          modifiers: 0,
        });
        break;
      }
      case 'move': {
        const prev = active.get(action.id);
        if (!prev && !opts?.allowMalformed) break;
        const pt = transformPoint(action.x, action.y, opts);
        const ts = now();
        const entry: ActiveCorePointer = prev ?? {
          id: action.id,
          epoch: ++epochCounter.value,
          x: pt.x,
          y: pt.y,
          pointerType: action.pointerType ?? 'touch',
          isPrimary: true,
          buttons: action.buttons ?? 1,
          pressure: action.pressure ?? 0.5,
        };
        const nextButtons = action.buttons ?? entry.buttons;
        const nextPressure = action.pressure ?? entry.pressure;
        entry.x = pt.x;
        entry.y = pt.y;
        entry.buttons = nextButtons;
        entry.pressure = nextPressure;

        const coalescedContacts: DirectContact[] = [];
        if (action.coalesced?.length) {
          for (const c of action.coalesced) {
            const cpt = transformPoint(c.x, c.y, opts);
            coalescedContacts.push(toDirectContact(entry, Math.max(1, ts - c.leadMs), -1, cpt.x, cpt.y));
          }
        }
        const changedContact = toDirectContact(entry, ts, -1);
        if (coalescedContacts.length === 0) coalescedContacts.push(changedContact);

        // Non-touch button-0 release during move (e.g. stylus tip lifts while barrel button stays held)
        if (prev && entry.pointerType !== 'touch' && !(nextButtons & 1)) {
          active.delete(action.id);
          session.dispatch({
            kind: 'direct',
            phase: 'up',
            timeStamp: ts,
            changed: [toDirectContact({ ...entry, buttons: nextButtons, pressure: 0 }, ts, 0)],
            active: snapshotActive(ts),
            coalesced: [changedContact],
            predicted: [],
            isTrusted: true,
            modifiers: 0,
          });
          break;
        }

        session.dispatch({
          kind: 'direct',
          phase: 'move',
          timeStamp: ts,
          changed: [changedContact],
          active: snapshotActive(ts),
          coalesced: coalescedContacts,
          predicted: [],
          isTrusted: true,
          modifiers: 0,
        });
        break;
      }
      case 'up': {
        const prev = active.get(action.id);
        if (!prev && !opts?.allowMalformed) break;
        const ts = now();
        const pt =
          action.x !== undefined && action.y !== undefined
            ? transformPoint(action.x, action.y, opts)
            : { x: prev?.x ?? 0, y: prev?.y ?? 0 };
        const entry: ActiveCorePointer = prev
          ? { ...prev, x: pt.x, y: pt.y, buttons: action.buttons ?? 0, pressure: 0 }
          : {
              id: action.id,
              epoch: ++epochCounter.value,
              x: pt.x,
              y: pt.y,
              pointerType: action.pointerType ?? 'touch',
              isPrimary: true,
              buttons: action.buttons ?? 0,
              pressure: 0,
            };
        active.delete(action.id);
        const changed = [toDirectContact(entry, ts, action.button ?? 0)];
        session.dispatch({
          kind: 'direct',
          phase: 'up',
          timeStamp: ts,
          changed,
          active: snapshotActive(ts),
          coalesced: changed,
          predicted: [],
          isTrusted: true,
          modifiers: 0,
        });
        break;
      }
      case 'cancel': {
        const ts = now();
        if (action.id === undefined) {
          cancelAllPointers(ts);
        } else {
          const prev = active.get(action.id);
          if (!prev && !opts?.allowMalformed) break;
          active.delete(action.id);
          const entry: ActiveCorePointer = prev
            ? { ...prev, buttons: 0, pressure: 0 }
            : {
                id: action.id,
                epoch: ++epochCounter.value,
                x: 0,
                y: 0,
                pointerType: 'touch',
                isPrimary: true,
                buttons: 0,
                pressure: 0,
              };
          const changed = [toDirectContact(entry, ts, 0)];
          session.dispatch({
            kind: 'direct',
            phase: 'cancel',
            timeStamp: ts,
            changed,
            active: snapshotActive(ts),
            coalesced: changed,
            predicted: [],
            isTrusted: true,
            modifiers: 0,
          });
        }
        break;
      }
      case 'wheel': {
        const ts = now();
        const pt = transformPoint(action.x, action.y, opts);
        wheelState.lastX = pt.x;
        wheelState.lastY = pt.y;
        if (action.ctrlKey) {
          const deltaScale = Math.exp(-action.deltaY * 0.01);
          const phase = wheelState.open === 'pinch' ? 'move' : 'start';
          if (wheelState.open === 'scroll') {
            session.dispatch({
              kind: 'indirect',
              modality: 'scroll',
              phase: 'end',
              timeStamp: ts,
              x: pt.x,
              y: pt.y,
              deltaX: 0,
              deltaY: 0,
              isMomentum: false,
              isDiscrete: false,
              isTrusted: true,
              modifiers: 0,
            });
          }
          if (phase === 'start') wheelState.pinchScale = 1;
          wheelState.pinchScale *= deltaScale;
          wheelState.open = 'pinch';
          session.dispatch({
            kind: 'indirect',
            modality: 'pinch',
            phase,
            timeStamp: ts,
            x: pt.x,
            y: pt.y,
            deltaScale,
            scale: wheelState.pinchScale,
            isDiscrete: Boolean(action.isDiscrete),
            isTrusted: true,
            modifiers: MOD_CTRL,
          });
        } else {
          const phase = wheelState.open === 'scroll' ? 'move' : 'start';
          if (wheelState.open === 'pinch') {
            session.dispatch({
              kind: 'indirect',
              modality: 'pinch',
              phase: 'end',
              timeStamp: ts,
              x: pt.x,
              y: pt.y,
              deltaScale: 1,
              scale: wheelState.pinchScale,
              isDiscrete: false,
              isTrusted: true,
              modifiers: MOD_CTRL,
            });
            wheelState.pinchScale = 1;
          }
          wheelState.open = 'scroll';
          session.dispatch({
            kind: 'indirect',
            modality: 'scroll',
            phase,
            timeStamp: ts,
            x: pt.x,
            y: pt.y,
            deltaX: action.deltaX,
            deltaY: action.deltaY,
            isMomentum: Boolean(action.isMomentum),
            isDiscrete: Boolean(action.isDiscrete),
            isTrusted: true,
            modifiers: 0,
          });
        }
        break;
      }
      case 'wheel_end': {
        if (!wheelState.open) break;
        const ts = now();
        const pt =
          action.x !== undefined && action.y !== undefined
            ? transformPoint(action.x, action.y, opts)
            : { x: wheelState.lastX, y: wheelState.lastY };
        if (wheelState.open === 'pinch') {
          session.dispatch({
            kind: 'indirect',
            modality: 'pinch',
            phase: 'end',
            timeStamp: ts,
            x: pt.x,
            y: pt.y,
            deltaScale: 1,
            scale: wheelState.pinchScale,
            isDiscrete: false,
            isTrusted: true,
            modifiers: MOD_CTRL,
          });
          wheelState.pinchScale = 1;
        } else {
          session.dispatch({
            kind: 'indirect',
            modality: 'scroll',
            phase: 'end',
            timeStamp: ts,
            x: pt.x,
            y: pt.y,
            deltaX: 0,
            deltaY: 0,
            isMomentum: false,
            isDiscrete: false,
            isTrusted: true,
            modifiers: 0,
          });
        }
        wheelState.open = null;
        break;
      }
      case 'semantic': {
        const ts = now();
        let frame: SemanticActionFrame;
        if (action.action === 'tap') {
          frame = { kind: 'semantic', action: 'tap', timeStamp: ts, isTrusted: true };
        } else if (action.action === 'nudge') {
          frame = {
            kind: 'semantic',
            action: 'nudge',
            deltaX: action.deltaX ?? 10,
            deltaY: action.deltaY ?? 0,
            timeStamp: ts,
            isTrusted: true,
          };
        } else if (action.action === 'zoom') {
          frame = {
            kind: 'semantic',
            action: 'zoom',
            scaleFactor: action.scaleFactor ?? 1.2,
            timeStamp: ts,
            isTrusted: true,
          };
        } else if (action.action === 'rotate') {
          frame = {
            kind: 'semantic',
            action: 'rotate',
            deltaRotationRad: action.deltaRotationRad ?? Math.PI / 12,
            timeStamp: ts,
            isTrusted: true,
          };
        } else {
          frame = { kind: 'semantic', action: 'cancel', timeStamp: ts, isTrusted: true };
        }
        session.dispatch(frame);
        break;
      }
    }
  }

  if (opts?.autoFinish) {
    if (active.size > 0) {
      clock.advance(10);
      const ts = now();
      for (const [id, p] of Array.from(active.entries())) {
        active.delete(id);
        const changed = [toDirectContact({ ...p, buttons: 0, pressure: 0 }, ts, 0)];
        session.dispatch({
          kind: 'direct',
          phase: 'up',
          timeStamp: ts,
          changed,
          active: snapshotActive(ts),
          coalesced: changed,
          predicted: [],
          isTrusted: true,
          modifiers: 0,
        });
      }
    }
    if (wheelState.open) {
      clock.advance(10);
      const ts = now();
      const frame: InputFrame =
        wheelState.open === 'pinch'
          ? {
              kind: 'indirect',
              modality: 'pinch',
              phase: 'end',
              timeStamp: ts,
              x: wheelState.lastX,
              y: wheelState.lastY,
              deltaScale: 1,
              scale: wheelState.pinchScale,
              isDiscrete: false,
              isTrusted: true,
              modifiers: MOD_CTRL,
            }
          : {
              kind: 'indirect',
              modality: 'scroll',
              phase: 'end',
              timeStamp: ts,
              x: wheelState.lastX,
              y: wheelState.lastY,
              deltaX: 0,
              deltaY: 0,
              isMomentum: false,
              isDiscrete: false,
              isTrusted: true,
              modifiers: 0,
            };
      session.dispatch(frame);
      wheelState.open = null;
      wheelState.pinchScale = 1;
    }
    const settleMs = Math.max(opts.settleMs ?? 450, timeDrift > 0 ? Math.ceil(timeDrift) + 450 : 0);
    if (settleMs > 0) clock.advance(settleMs);
  }
}
