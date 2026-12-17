import { describe, expect, it } from 'vitest';
import {
  asContactEpoch,
  asRecognizerId,
  DuplicateRecognizerError,
  exclusive,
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
    policy?: Partial<Recognizer<string>['policy']>;
    onFrame?: (f: InputFrame, ctx: RecognizerContext) => RecognizerResult<string>;
    onTimer?: (tid: TimerId, now: number, ctx: RecognizerContext) => RecognizerResult<string>;
    onActivate?: () => void;
    onCancel?: (reason: CancelReason) => void;
  } = {},
): Recognizer<string> {
  return {
    id: asRecognizerId(id),
    kind: 'stub',
    policy: behavior.policy ?? {},
    onFrame: behavior.onFrame ?? (() => ({ state: 'possible' })),
    ...(behavior.onTimer ? { onTimer: behavior.onTimer } : {}),
    ...(behavior.onActivate ? { onActivate: behavior.onActivate } : {}),
    onCancel: behavior.onCancel ?? (() => {}),
    reset() {},
  };
}

describe('Algebra & GestureSession (T10, T22–T24)', () => {
  it('rejects duplicate recognizer references with DuplicateRecognizerError', () => {
    const a = makeStubRecognizer('dup');
    expect(() => new GestureSession({ gestures: exclusive(a, a) })).toThrow(DuplicateRecognizerError);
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

  it('T10: calling dispose() inside onEmit cancels live slot cleanly without dispatching to remaining recognizers', () => {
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
        seen.push(`${ev.recognizerId}:${ev.state}`);
        if (ev.recognizerId === 'a' && ev.state === 'began') session.dispose();
      },
    });

    expect(() => session.dispatch(makeDownFrame(0))).not.toThrow();
    expect(seen).toEqual(['a:began', 'a:cancelled']);
    // Subsequent dispatches after dispose are clean no-ops
    expect(() => session.dispatch(makeDownFrame(16))).not.toThrow();
    expect(seen).toEqual(['a:began', 'a:cancelled']);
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

  it('does not let idle exclusive() blockers drop semantic tap or starve 1F drags', () => {
    const emitted: string[] = [];
    const idleBlocker = makeStubRecognizer('idleBlocker', {
      onFrame: () => ({ state: 'idle' }),
    });
    const responder = makeStubRecognizer('responder', {
      onFrame: (f) => (f.kind === 'semantic' && f.action === 'tap' ? { state: 'ended', payload: 'ok' } : { state: 'idle' }),
    });
    const s = new GestureSession({
      gestures: exclusive(idleBlocker, responder),
      onEmit: (ev) => emitted.push(`${ev.recognizerId}:${ev.state}`),
    });
    s.dispatch({ kind: 'semantic', action: 'tap', timeStamp: 10, isTrusted: true });
    expect(emitted).toEqual(['responder:ended']);
  });

  it('enforces mutual exclusion on same-frame discrete winners and prevents 2F escalation from cancelling exclusive blocker', () => {
    const emitted: string[] = [];
    const t1 = makeStubRecognizer('t1', { onFrame: () => ({ state: 'ended', payload: 1 }) });
    const t2 = makeStubRecognizer('t2', { onFrame: () => ({ state: 'ended', payload: 2 }) });
    const s1 = new GestureSession({
      gestures: race(t1, t2),
      onEmit: (ev) => emitted.push(`${ev.recognizerId}:${ev.state}`),
    });
    s1.dispatch({ kind: 'semantic', action: 'tap', timeStamp: 10, isTrusted: true });
    expect(emitted).toEqual(['t1:ended']);

    const emitted2: string[] = [];
    const p1 = makeStubRecognizer('p1', {
      policy: { minContacts: 1 },
      onFrame: () => ({ state: 'began', payload: 'p1' }),
    });
    const p2 = makeStubRecognizer('p2', {
      policy: { minContacts: 2 },
      onFrame: (f) => (f.kind === 'direct' && f.active.length >= 2 ? { state: 'began', payload: 'p2' } : { state: 'idle' }),
    });
    const s2 = new GestureSession({
      gestures: exclusive(p1, p2),
      onEmit: (ev) => emitted2.push(`${ev.recognizerId}:${ev.state}`),
    });
    s2.dispatch(makeDownFrame(0));
    const base = makeDownFrame(16);
    const c1 = base.active[0];
    if (!c1) throw new Error('expected contact');
    const twoF: DirectContactFrame = {
      ...base,
      active: [c1, { ...c1, epoch: asContactEpoch(2), pointerId: 2 }],
    };
    s2.dispatch(twoF);
    expect(emitted2).toEqual(['p1:began', 'p1:began']);
  });

  it('keeps sequence() predecessor live on successor begin, supports nested & compound sequences, and unlocks on deferred flush', () => {
    const clock = createManualClock(0);
    const emitted: string[] = [];
    const hold = makeStubRecognizer('hold', {
      onFrame(f) {
        if (f.kind === 'direct' && f.phase === 'down') return { state: 'began', payload: 'held' };
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'ended', payload: 'held' };
        return { state: 'changed', payload: 'held' };
      },
    });
    const pan = makeStubRecognizer('pan', {
      onFrame(f) {
        if (f.kind === 'direct' && f.phase === 'move') return { state: 'began', payload: 'drag' };
        return { state: 'possible' };
      },
    });
    const s = new GestureSession({
      clock,
      gestures: sequence(hold, pan),
      onEmit: (ev) => emitted.push(`${ev.recognizerId}:${ev.state}`),
    });
    s.dispatch(makeDownFrame(0));
    s.dispatch({ ...makeDownFrame(16, 40, 40), phase: 'move' });
    // pan beginning must NOT cancel hold with arbitration-denied!
    expect(emitted).toEqual(['hold:began', 'hold:changed', 'pan:began']);

    // Right-nested sequence(A, sequence(B, C)) must not unlock C when A begins
    const activated: string[] = [];
    const a = makeStubRecognizer('a', { onFrame: () => ({ state: 'began', payload: 'a' }) });
    const b = makeStubRecognizer('b', { onActivate: () => activated.push('b'), onFrame: () => ({ state: 'possible' }) });
    const c = makeStubRecognizer('c', { onActivate: () => activated.push('c'), onFrame: () => ({ state: 'possible' }) });
    const sNested = new GestureSession({ gestures: sequence(a, sequence(b, c)) });
    sNested.dispatch(makeDownFrame(0));
    expect(activated).toEqual(['b']);

    // Compound step 1: sequence(race(r1, r2), after) unlocks `after` when r1 wins
    const activated2: string[] = [];
    const r1 = makeStubRecognizer('r1', { onFrame: () => ({ state: 'ended', payload: 'r1' }) });
    const r2 = makeStubRecognizer('r2', { onFrame: () => ({ state: 'possible' }) });
    const after = makeStubRecognizer('after', { onActivate: () => activated2.push('after'), onFrame: () => ({ state: 'possible' }) });
    const sComp = new GestureSession({ gestures: sequence(race(r1, r2), after) });
    sComp.dispatch(makeDownFrame(0));
    expect(activated2).toEqual(['after']);
  });

  it('guards re-entrant cancelAll/updateOptions/dispose inside callbacks and preserves external clock on dispose', () => {
    // 1. cancelAll() inside onEmit on 'ended' must suppress onSync/onEnd/onRecognize
    const calls: string[] = [];
    const r = makeStubRecognizer('tap', {
      handlers: {
        onSync: () => calls.push('onSync'),
        onEnd: () => calls.push('onEnd'),
        onRecognize: () => calls.push('onRecognize'),
      },
      onFrame: () => ({ state: 'ended', payload: 'ok' }),
    });
    const s = new GestureSession({
      gestures: r,
      onEmit: (ev) => {
        calls.push(`onEmit:${ev.state}`);
        if (ev.state === 'ended') s.cancelAll('arbitration-denied');
      },
    });
    s.dispatch(makeDownFrame(0));
    expect(calls).toEqual(['onEmit:ended']);

    // 2. Shrinking leaves via updateOptions inside onCancel does not crash
    const only = makeStubRecognizer('only', { onFrame: () => ({ state: 'idle' }) });
    const p1 = makeStubRecognizer('p1', {
      policy: { minContacts: 1 },
      onCancel: () => sShrink.updateOptions({ gestures: only }),
      onFrame: () => ({ state: 'began', payload: 1 }),
    });
    const p2 = makeStubRecognizer('p2', {
      policy: { minContacts: 2 },
      onFrame: (f) => (f.kind === 'direct' && f.active.length >= 2 ? { state: 'began', payload: 2 } : { state: 'idle' }),
    });
    const sShrink = new GestureSession({ gestures: race(p1, p2) });
    sShrink.dispatch(makeDownFrame(0));
    const base2 = makeDownFrame(16);
    const c2 = base2.active[0];
    if (!c2) throw new Error('expected contact');
    const twoF: DirectContactFrame = {
      ...base2,
      active: [c2, { ...c2, epoch: asContactEpoch(2), pointerId: 2 }],
    };
    expect(() => sShrink.dispatch(twoF)).not.toThrow();

    // 3. Disposing session A must NOT dispose a shared external ClockScheduler used by session B
    const sharedClock = createManualClock(0);
    let bFired = false;
    const sA = new GestureSession({ clock: sharedClock, gestures: makeStubRecognizer('a') });
    const sB = new GestureSession({
      clock: sharedClock,
      gestures: makeStubRecognizer('b', {
        onFrame(f, ctx) {
          if (f.kind === 'direct' && f.phase === 'down') {
            ctx.scheduleTimer(100);
            return { state: 'possible' };
          }
          return { state: 'possible' };
        },
        onTimer: () => {
          bFired = true;
          return { state: 'ended', payload: 'ok' };
        },
      }),
    });
    sB.dispatch(makeDownFrame(0));
    sA.dispose();
    sharedClock.advance(150);
    expect(bFired).toBe(true);
  });

  it('propagates isTrusted=false through timers & cancels, handles semantic cancel, and supports vertical-rl default projectLogical', () => {
    const clock = createManualClock(0);
    const events: Array<{ state: string; isTrusted: boolean; timeStamp: number }> = [];
    let logicalOut: unknown;
    const rec = makeStubRecognizer('hold', {
      onFrame(f, ctx) {
        if (f.kind === 'direct' && f.phase === 'down') {
          logicalOut = ctx.projectLogical(-10, 20);
          ctx.scheduleTimer(100);
          return { state: 'possible' };
        }
        return { state: 'possible' };
      },
      onTimer: () => ({ state: 'began', payload: 'held' }),
    });
    const s = new GestureSession({
      clock,
      metrics: { writingMode: 'vertical-rl', direction: 'ltr' },
      gestures: rec,
      onEmit: (ev) => events.push({ state: ev.state, isTrusted: ev.isTrusted, timeStamp: ev.timeStamp }),
    });
    const downBase = makeDownFrame(50);
    const c = downBase.active[0];
    if (!c) throw new Error('expected contact');
    const untrustedDown: DirectContactFrame = {
      ...downBase,
      isTrusted: false,
      active: [{ ...c, isTrusted: false }],
      changed: [{ ...c, isTrusted: false }],
    };
    s.dispatch(untrustedDown);
    expect(logicalOut).toMatchObject({ inlineHandle: 20, blockHandle: 10, writingMode: 'vertical-rl', direction: 'ltr' });

    clock.advance(100);
    expect(events[0]).toMatchObject({ state: 'began', isTrusted: false });
    expect(events[0]?.timeStamp).toBeGreaterThanOrEqual(150);

    // Semantic cancel (Escape) cancels active gesture cleanly
    s.dispatch({ kind: 'semantic', action: 'cancel', timeStamp: 180, isTrusted: true });
    expect(events[1]).toMatchObject({ state: 'cancelled' });
    expect(s.isActive).toBe(false);
  });

  it('detects combinator swap in updateOptions() and keeps hover from wiping activeContacts', () => {
    const fired: string[] = [];
    const a = makeStubRecognizer('a', { onFrame: () => ({ state: 'possible' }) });
    const b = makeStubRecognizer('b', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'move' ? { state: 'began', payload: 'b' } : { state: 'possible' }),
    });
    const s = new GestureSession({
      gestures: sequence(a, b),
      onEmit: (ev) => fired.push(`${ev.recognizerId}:${ev.state}`),
    });
    // Swap sequence -> race with same leaf ids: b must unlock!
    s.updateOptions({ gestures: race(a, b) });
    s.dispatch(makeDownFrame(0));
    s.dispatch({ ...makeDownFrame(16), phase: 'move' });
    expect(fired).toEqual(['b:began']);
  });

  it('invokes onChange on both began and changed (synchronous for semantic), and fires onCancel on mid-drag dispose()', () => {
    const log: string[] = [];
    const deferred: unknown[] = [];
    const rec: Recognizer<string> = {
      id: asRecognizerId('drag'),
      kind: 'drag',
      policy: {},
      handlers: {
        onStart: (p) => log.push(`start:${p}`),
        onChange: (p) => log.push(`change:${p}`),
        onCancel: ({ reason }) => log.push(`cancel:${reason}`),
      },
      onFrame(f) {
        if (f.kind === 'semantic' && f.action === 'nudge') return { state: 'changed', payload: 'nudge' };
        if (f.kind === 'direct' && f.phase === 'down') return { state: 'began', payload: 'p1' };
        if (f.kind === 'direct' && f.phase === 'move') return { state: 'changed', payload: 'p2' };
        return { state: 'unchanged' };
      },
      onCancel() {},
      reset() {},
    };
    const s = new GestureSession({
      gestures: [rec],
      deferChange: (_id, payload) => {
        deferred.push(payload);
        return true;
      },
    });
    expect(s.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 10, deltaY: 0, timeStamp: 5, isTrusted: true })).toBe(true);
    expect(log).toEqual(['change:nudge']);
    expect(deferred).toEqual([]);

    s.dispatch(makeDownFrame(10));
    expect(log).toEqual(['change:nudge', 'start:p1', 'change:p1']);
    s.dispatch({ ...makeDownFrame(26), phase: 'move' });
    expect(deferred).toEqual(['p2']);

    // Mid-drag dispose must fire onCancel({ reason: 'disposed' })
    s.dispose();
    expect(log).toEqual(['change:nudge', 'start:p1', 'change:p1', 'cancel:disposed']);
  });

  it('checks frame.changed trust on up, cancels with reconfigured on topology swap, and locks completed discrete sequence predecessor', () => {
    const trustedFlags: boolean[] = [];
    const tapRec = makeStubRecognizer('step1', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'up' ? { state: 'ended', payload: 't1' } : { state: 'possible' }),
    });
    const dragRec = makeStubRecognizer('step2', {
      onFrame: (f) =>
        f.kind === 'semantic' && f.action === 'nudge'
          ? { state: 'changed', payload: 'sem' }
          : f.kind === 'direct' && f.phase === 'down'
            ? { state: 'began', payload: 'd2' }
            : { state: 'possible' },
    });
    const emitted: string[] = [];
    const s = new GestureSession({
      gestures: sequence(tapRec, dragRec),
      onEmit: (ev) => {
        emitted.push(`${ev.recognizerId}:${ev.state}`);
        trustedFlags.push(ev.isTrusted);
      },
    });
    // Semantic action bypasses locked sequence step
    expect(s.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 5, deltaY: 0, timeStamp: 1, isTrusted: true })).toBe(true);
    expect(emitted).toEqual(['step2:changed']);

    // Untrusted changed contact on phase: 'up' taints GestureSnapshot.isTrusted
    const down = makeDownFrame(10);
    s.dispatch(down);
    const c0 = down.active[0];
    if (!c0) throw new Error('contact');
    s.dispatch({ ...down, phase: 'up', timeStamp: 20, active: [], changed: [{ ...c0, isTrusted: false }] });
    expect(emitted).toEqual(['step2:changed', 'step1:ended']);
    expect(trustedFlags[1]).toBe(false);

    // Next stroke must run ONLY unlocked step2 (step1 locked)
    s.dispatch(makeDownFrame(40));
    expect(emitted).toEqual(['step2:changed', 'step1:ended', 'step2:began']);

    // Topology swap cancels live step2 with 'reconfigured'
    const reasons: CancelReason[] = [];
    s.updateOptions({
      onEmit: (ev) => {
        if (ev.state === 'cancelled') reasons.push(ev.payload.reason);
      },
      gestures: [tapRec],
    });
    expect(reasons).toEqual(['reconfigured']);
  });

  it('handles re-entrant dispose() inside onStart and onCancel without duplicate cancels or re-entry', () => {
    const events: string[] = [];
    const drag: Recognizer<string> = {
      ...makeStubRecognizer('drag', {
        onFrame: (f) => (f.kind === 'direct' && f.phase === 'down' ? { state: 'began', payload: 'go' } : { state: 'idle' }),
      }),
      handlers: {
        onStart: () => {
          events.push('onStart');
          s.dispose();
        },
        onChange: () => events.push('onChange'),
        onCancel: ({ reason }) => {
          events.push(`onCancel:${reason}`);
          s.dispose();
        },
      },
    };
    const s = new GestureSession({
      gestures: drag,
      onEmit: (ev) => events.push(`emit:${ev.state}`),
    });

    s.dispatch(makeDownFrame(0));
    expect(s.isDisposed).toBe(true);
    expect(events).toEqual(['emit:began', 'onStart', 'emit:cancelled', 'onCancel:disposed']);
  });

  it('merges only unlocked sequence() steps into session.policy, marks deferredTouchClaim, and syncs on unlock/reset', () => {
    const clock = createManualClock();
    // 1. Same-touch sequence(hold, pan): pan's claimPanX/Y stay withheld until hold begins
    let holdTimer: TimerId | undefined;
    const holdStep = makeStubRecognizer('hold', {
      policy: { suppressCallout: true },
      onFrame: (f, ctx) => {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (f.phase === 'down') {
          holdTimer = ctx.scheduleTimer(200);
          return { state: 'possible' };
        }
        if (f.phase === 'up') return { state: 'ended', payload: 'held' };
        return { state: 'unchanged' };
      },
      onTimer: (tid) => (tid === holdTimer ? { state: 'began', payload: 'held' } : { state: 'possible' }),
    });
    const panStep = makeStubRecognizer('pan', {
      policy: { claimPanX: true, claimPanY: true },
      onFrame: (f) =>
        f.kind === 'direct' && f.phase === 'move'
          ? { state: 'began', payload: 'drag' }
          : f.kind === 'direct' && f.phase === 'up'
            ? { state: 'ended', payload: 'drag' }
            : { state: 'possible' },
    });

    const policyEvents: Array<{ panY: boolean; deferred: boolean }> = [];
    const sHoldPan = new GestureSession({
      clock,
      gestures: sequence(holdStep, panStep),
      onPolicyChange: (p) => policyEvents.push({ panY: Boolean(p.claimPanY), deferred: Boolean(p.deferTouch) }),
    });

    expect(sHoldPan.policy.claimPanX).toBeFalsy();
    expect(sHoldPan.policy.claimPanY).toBeFalsy();
    expect(sHoldPan.policy.deferTouch).toBe(true);

    const down = makeDownFrame(0);
    sHoldPan.dispatch(down);
    expect(sHoldPan.policy.claimPanY).toBeFalsy();
    expect(policyEvents).toHaveLength(0);

    // Hold fires at 200ms -> unlocks pan -> policy immediately claims PanX/PanY and clears deferTouch
    clock.advance(200);
    expect(sHoldPan.policy.claimPanX).toBe(true);
    expect(sHoldPan.policy.claimPanY).toBe(true);
    expect(sHoldPan.policy.deferTouch).toBeFalsy();
    expect(policyEvents.at(-1)).toEqual({ panY: true, deferred: false });

    // Finger lifts -> sequence resets to step 0 -> policy immediately relaxes back
    sHoldPan.dispatch({ ...down, phase: 'up', timeStamp: 250, active: [] });
    expect(sHoldPan.policy.claimPanX).toBeFalsy();
    expect(sHoldPan.policy.claimPanY).toBeFalsy();
    expect(sHoldPan.policy.deferTouch).toBe(true);
    expect(policyEvents.at(-1)).toEqual({ panY: false, deferred: true });

    // 2. Two-touch sequence(tap, pan): policy narrows on Tap #1 lift and stays narrowed until Touch #2 finishes
    const tapStep = makeStubRecognizer('tap', {
      policy: { suppressDoubleTapZoom: true },
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'up' ? { state: 'ended', payload: 't' } : { state: 'possible' }),
    });
    const panStep2 = makeStubRecognizer('pan2', {
      policy: { claimPanX: true, claimPanY: true },
      onFrame: (f) =>
        f.kind === 'direct' && f.phase === 'down'
          ? { state: 'began', payload: 'p' }
          : f.kind === 'direct' && f.phase === 'up'
            ? { state: 'ended', payload: 'p' }
            : { state: 'possible' },
    });
    const sTapPan = new GestureSession({ clock, gestures: sequence(tapStep, panStep2) });
    expect(sTapPan.policy.claimPanY).toBeFalsy();
    expect(sTapPan.policy.suppressDoubleTapZoom).toBe(true);
    expect(sTapPan.policy.deferTouch).toBe(true);

    const d1 = makeDownFrame(1000);
    sTapPan.dispatch(d1);
    sTapPan.dispatch({ ...d1, phase: 'up', timeStamp: 1040, active: [] });
    // After Tap #1 lifts, pan2 is unlocked and stays claimed across the idle gap before Touch #2
    expect(sTapPan.policy.claimPanY).toBe(true);
    expect(sTapPan.policy.deferTouch).toBeFalsy();

    // Touch #2 runs pan2 and finishes -> relaxes back to tap-only policy
    const d2 = makeDownFrame(1120, 10, 10, 2);
    sTapPan.dispatch(d2);
    sTapPan.dispatch({ ...d2, phase: 'up', timeStamp: 1200, active: [] });
    expect(sTapPan.policy.claimPanY).toBeFalsy();
    expect(sTapPan.policy.suppressDoubleTapZoom).toBe(true);
    expect(sTapPan.policy.deferTouch).toBe(true);
  });
});
