import { describe, expect, it } from 'vitest';
import {
  asContactEpoch,
  asRecognizerId,
  exclusive,
  GestureGraphCycleError,
  GestureSession,
  race,
  sequence,
  simultaneous,
  type CancelReason,
  type DirectContactFrame,
  type InputFrame,
  type Recognizer,
  type RecognizerContext,
  type RecognizerResult,
  type TimerId,
} from '../src/index.js';
import { createManualClock } from '../src/testing.js';

function makeDownFrame(t: number, x = 10, y = 10, epoch = 1): DirectContactFrame {
  const c = {
    epoch: asContactEpoch(epoch),
    pointerId: epoch,
    deviceKind: 'touch' as const,
    isPrimary: epoch === 1,
    x,
    y,
    width: 10,
    height: 10,
    pressure: 0.5,
    hasPressure: false,
    altitudeAngle: Math.PI / 2,
    azimuthAngle: 0,
    tiltX: 0,
    tiltY: 0,
    twist: 0,
    tangentialPressure: 0,
    button: 0,
    buttons: 1,
    isEraser: false,
    timeStamp: t,
    isTrusted: true,
  };
  return {
    kind: 'direct',
    phase: 'down',
    timeStamp: t,
    changed: [c],
    active: [c],
    coalesced: [c],
    predicted: [],
    isTrusted: true,
    modifiers: 0,
  };
}

function makeStubRecognizer(
  id: string,
  behavior: {
    onFrame?: (f: InputFrame, ctx: RecognizerContext) => RecognizerResult<string>;
    onTimer?: (tid: TimerId, now: number, ctx: RecognizerContext) => RecognizerResult<string>;
    onActivate?: () => void;
    onCancel?: (reason: CancelReason) => void;
  } = {},
): Recognizer<string> {
  return {
    id: asRecognizerId(id),
    kind: 'stub',
    policy: {},
    onFrame: behavior.onFrame ?? (() => ({ state: 'possible' })),
    ...(behavior.onTimer ? { onTimer: behavior.onTimer } : {}),
    ...(behavior.onActivate ? { onActivate: behavior.onActivate } : {}),
    onCancel: behavior.onCancel ?? (() => {}),
    reset() {},
  };
}

describe('Algebra & GestureSession (T10, T22–T24)', () => {
  it('rejects cyclic / duplicate recognizer references in combinator trees', () => {
    const a = makeStubRecognizer('dup');
    expect(() => new GestureSession({ gestures: exclusive(a, a) })).toThrow(GestureGraphCycleError);
  });

  it('T22 & T24: exclusive(doubleTap, singleTap) defers dependent until blocker fails or cancels it on commit', () => {
    const clock = createManualClock(0);
    const emitted: string[] = [];
    let blockerTimer: TimerId | undefined;

    const blocker = makeStubRecognizer('double', {
      onFrame(f, ctx) {
        if (f.kind === 'direct' && f.phase === 'down') {
          blockerTimer = ctx.scheduleTimer(300);
          return { state: 'possible' };
        }
        return { state: 'possible' };
      },
      onTimer(tid) {
        if (tid === blockerTimer) return { state: 'failed' };
        return { state: 'possible' };
      },
    });

    const dependent = makeStubRecognizer('single', {
      onFrame() {
        return { state: 'ended', payload: 'single-fired' };
      },
    });

    const session = new GestureSession({
      clock,
      gestures: exclusive(blocker, dependent),
      onEmit: (ev) => emitted.push(`${ev.recognizerId}:${ev.state}:${String(ev.payload)}`),
    });

    session.dispatch(makeDownFrame(0));
    expect(emitted).toEqual([]); // deferred while blocker is possible

    clock.advance(300); // blocker fails on timer -> dependent flushes!
    expect(emitted).toEqual(['single:ended:single-fired']);
  });

  it('T23: simultaneous is strictly non-transitive (A<->B, B<->C does NOT allow A and C together)', () => {
    const events: string[] = [];
    const a = makeStubRecognizer('a', {
      onFrame: () => ({ state: 'began', payload: 'A' }),
    });
    const b = makeStubRecognizer('b', {
      onFrame: () => ({ state: 'began', payload: 'B' }),
    });
    const c = makeStubRecognizer('c', {
      onFrame: () => ({ state: 'began', payload: 'C' }),
    });

    const session = new GestureSession({
      gestures: race(simultaneous(a, b), c),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}`),
    });

    session.dispatch(makeDownFrame(0));
    expect(events).toEqual(['a:began', 'b:began']);
  });

  it('sequence(hold, pan) activates step 2 via onActivate only after step 1 begins/ends', () => {
    const clock = createManualClock(0);
    let holdTimer: TimerId | undefined;
    let panActivated = false;
    const emitted: string[] = [];

    const hold = makeStubRecognizer('hold', {
      onFrame(f, ctx) {
        if (f.kind === 'direct' && f.phase === 'down') {
          holdTimer = ctx.scheduleTimer(400);
          return { state: 'possible' };
        }
        return { state: 'possible' };
      },
      onTimer(tid) {
        if (tid === holdTimer) return { state: 'ended', payload: 'held' };
        return { state: 'possible' };
      },
    });

    const pan = makeStubRecognizer('pan', {
      onActivate() {
        panActivated = true;
      },
      onFrame(f) {
        if (f.kind === 'direct' && f.phase === 'move') return { state: 'changed', payload: 'dragging' };
        return { state: 'possible' };
      },
    });

    const session = new GestureSession({
      clock,
      gestures: sequence(hold, pan),
      onEmit: (ev) => emitted.push(`${ev.recognizerId}:${ev.state}`),
    });

    session.dispatch(makeDownFrame(0));
    expect(panActivated).toBe(false);

    clock.advance(400);
    expect(panActivated).toBe(true);
    expect(emitted).toEqual(['hold:ended']);

    const moveFrame: DirectContactFrame = { ...makeDownFrame(416, 30, 30), phase: 'move' };
    session.dispatch(moveFrame);
    expect(emitted).toEqual(['hold:ended', 'pan:changed']);
  });

  it('T10: calling dispose() inside onEmit does not throw or dispatch to remaining recognizers', () => {
    const seen: string[] = [];
    const a = makeStubRecognizer('a', {
      onFrame: () => ({ state: 'began', payload: 'A' }),
    });
    const b = makeStubRecognizer('b', {
      onFrame: () => ({ state: 'began', payload: 'B' }),
    });

    const session = new GestureSession({
      gestures: simultaneous(a, b),
      onEmit: (ev) => {
        seen.push(ev.recognizerId);
        if (ev.recognizerId === 'a') session.dispose();
      },
    });

    expect(() => session.dispatch(makeDownFrame(0))).not.toThrow();
    expect(seen).toEqual(['a']);
    // Subsequent dispatches after dispose are clean no-ops
    expect(() => session.dispatch(makeDownFrame(16))).not.toThrow();
    expect(seen).toEqual(['a']);
  });

  it('does not let a pending multi-tap ITI timer block immediate fresh drags or consecutive semantic actions', () => {
    const clock = createManualClock(0);
    const emitted: string[] = [];
    let itiTimer: TimerId | undefined;

    const dbl = makeStubRecognizer('dbl', {
      onFrame(f, ctx) {
        if (f.kind === 'direct' && f.phase === 'up') {
          itiTimer = ctx.scheduleTimer(300);
          return { state: 'possible' };
        }
        return { state: 'possible' };
      },
      onTimer(tid) {
        return tid === itiTimer ? { state: 'failed' } : { state: 'possible' };
      },
    });
    const nudgeRec = makeStubRecognizer('nudge', {
      onFrame(f) {
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'failed' };
        if (f.kind === 'semantic' && f.action === 'nudge') return { state: 'changed', payload: 'n' };
        return { state: 'idle' };
      },
    });
    const zoomRec = makeStubRecognizer('zoom', {
      onFrame(f) {
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'failed' };
        if (f.kind === 'semantic' && f.action === 'zoom') return { state: 'changed', payload: 'z' };
        return { state: 'idle' };
      },
    });

    const session = new GestureSession({
      clock,
      gestures: race(dbl, nudgeRec, zoomRec),
      onEmit: (ev) => emitted.push(`${ev.recognizerId}:${ev.state}`),
    });

    // Tap 1 leaves dbl ITI timer active and nudgeRec/zoomRec in 'failed'
    session.dispatch(makeDownFrame(0));
    session.dispatch({ ...makeDownFrame(40), phase: 'up', active: [] });

    // Immediate consecutive semantic nudge + zoom while ITI timer is still active MUST both fire!
    session.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 20, deltaY: 0, timeStamp: 60, isTrusted: true });
    session.dispatch({ kind: 'semantic', action: 'zoom', scaleFactor: 1.2, timeStamp: 80, isTrusted: true });
    expect(emitted).toEqual(['nudge:changed', 'zoom:changed']);
  });
});
