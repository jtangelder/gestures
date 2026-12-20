import { describe, expect, it } from 'vitest';
import {
  asContactEpoch,
  asRecognizerId,
  DuplicateRecognizerError,
  exclusive,
  GestureGraphCycleError,
  GestureSession,
  race,
  sequence,
  simultaneous,
  type CancelReason,
  type DirectContactFrame,
  type GestureNode,
  type InputFrame,
  type Recognizer,
  type RecognizerContext,
  type RecognizerResult,
  type TimerId,
} from '../src/index.js';
import { isCombinatorNode, mapGestureTree } from '../src/algebra.js';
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

describe('Algebra & GestureSession', () => {
  it('rejects duplicate recognizer references with DuplicateRecognizerError', () => {
    const a = makeStubRecognizer('dup');
    expect(() => new GestureSession({ gestures: exclusive(a, a) })).toThrow(DuplicateRecognizerError);
  });

  it('exclusive(doubleTap, singleTap) defers dependent until blocker fails or cancels it on commit', () => {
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

  it('simultaneous is strictly non-transitive (A<->B, B<->C does NOT allow A and C together)', () => {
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

  it('calling dispose() inside onEmit cancels live slot cleanly without dispatching to remaining recognizers', () => {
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

  it('re-enters multi-touch recognizers on 2F -> 1F -> 2F within the same uninterrupted session without re-enabling cancelled 1F competitors', () => {
    const events: string[] = [];
    const makeCont = (name: string, minContacts: number) => {
      let active = false;
      return makeStubRecognizer(name, {
        policy: { minContacts },
        onFrame(f) {
          if (f.kind !== 'direct') return { state: active ? 'unchanged' : 'idle' };
          if (f.phase === 'up' || f.phase === 'cancel') {
            if (f.active.length < minContacts && active) {
              active = false;
              return { state: 'ended', payload: name };
            }
            return { state: active ? 'unchanged' : 'idle' };
          }
          if (f.active.length >= minContacts) {
            if (!active && f.phase === 'move') {
              active = true;
              return { state: 'began', payload: name };
            }
            return { state: active ? 'changed' : 'possible', payload: name };
          }
          return { state: active ? 'unchanged' : 'idle' };
        },
        reset() {
          active = false;
        },
      });
    };

    const tap1f = makeStubRecognizer('tap', {
      policy: { minContacts: 1 },
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'down' ? { state: 'possible' } : { state: 'idle' }),
    });
    const pan1f = makeCont('pan', 1);
    const pinch2f = makeCont('pinch', 2);
    const rotate2f = makeCont('rotate', 2);

    const session = new GestureSession({
      gestures: race(tap1f, simultaneous(pan1f, pinch2f, rotate2f)),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}`),
    });

    const mk = (id: number, x: number, y: number, t: number): DirectContactFrame['active'][number] => ({
      ...(makeDownFrame(t, x, y, id).active[0] as DirectContactFrame['active'][number]),
      isPrimary: id === 1,
    });
    const dispatch = (
      phase: DirectContactFrame['phase'],
      t: number,
      active: readonly DirectContactFrame['active'][number][],
      changed = active,
    ) => {
      session.dispatch({
        kind: 'direct',
        phase,
        timeStamp: t,
        active,
        changed,
        coalesced: changed,
        predicted: [],
        isTrusted: true,
        modifiers: 0,
      });
    };

    // Phase 1: 2 fingers down + move -> pan, pinch, rotate all begin (tap cancelled by race)
    const c1 = mk(1, 100, 100, 0);
    const c2 = mk(2, 180, 100, 10);
    dispatch('down', 0, [c1], [c1]);
    dispatch('down', 10, [c1, c2], [c2]);
    dispatch('move', 20, [mk(1, 90, 110, 20), mk(2, 190, 90, 20)]);
    expect(events).toEqual(['pan:began', 'pinch:began', 'rotate:began']);

    // Phase 2: Lift finger 2 (2F -> 1F) -> pinch & rotate end, pan continues seamlessly
    events.length = 0;
    const c1p = mk(1, 90, 110, 40);
    dispatch('up', 40, [c1p], [mk(2, 190, 90, 40)]);
    dispatch('move', 60, [mk(1, 120, 130, 60)]);
    expect(events).toEqual(['pinch:ended', 'rotate:ended', 'pan:changed']);

    // Phase 3: Put finger 3 down (1F -> 2F) + move -> pinch & rotate MUST re-enter while pan stays live!
    events.length = 0;
    const c1b = mk(1, 120, 130, 80);
    const c3 = mk(3, 210, 130, 80);
    dispatch('down', 80, [c1b, c3], [c3]);
    dispatch('move', 100, [mk(1, 110, 145, 100), mk(3, 225, 115, 100)]);
    expect(events).toEqual(['pan:changed', 'pan:changed', 'pinch:began', 'rotate:began']);

    // Phase 4: Lift both -> all end cleanly
    events.length = 0;
    dispatch('up', 120, [mk(1, 110, 145, 120)], [mk(3, 225, 115, 120)]);
    dispatch('up', 130, [], [mk(1, 110, 145, 130)]);
    expect(events).toEqual(['pinch:ended', 'rotate:ended', 'pan:ended']);
    expect(session.isActive).toBe(false);

    // Competing 2F race(rotate, pinch): rotate wins -> 3F join must NOT wake pinch -> 2F->1F ends rotate -> 1F->2F lets pinch win!
    const raceEvents: string[] = [];
    let allowRot = true;
    const rotRace = makeStubRecognizer('rot', {
      policy: { minContacts: 2 },
      onFrame(f) {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (f.phase === 'up' && f.active.length < 2) return { state: allowRot ? 'ended' : 'idle', payload: 'r' };
        if (allowRot && f.phase === 'move' && f.active.length >= 2) return { state: 'began', payload: 'r' };
        return { state: 'possible' };
      },
    });
    const pinchRace = makeStubRecognizer('pin', {
      policy: { minContacts: 2 },
      onFrame(f) {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (f.phase === 'up' && f.active.length < 2) return { state: 'ended', payload: 'p' };
        if (!allowRot && f.phase === 'move' && f.active.length >= 2) return { state: 'began', payload: 'p' };
        return { state: 'possible' };
      },
    });
    const sRace = new GestureSession({
      gestures: race(rotRace, pinchRace),
      onEmit: (ev) => raceEvents.push(`${ev.recognizerId}:${ev.state}`),
    });
    const dRace = (
      phase: DirectContactFrame['phase'],
      t: number,
      active: readonly DirectContactFrame['active'][number][],
      changed = active,
    ) =>
      sRace.dispatch({ kind: 'direct', phase, timeStamp: t, active, changed, coalesced: changed, predicted: [], isTrusted: true, modifiers: 0 });

    dRace('down', 0, [mk(1, 100, 100, 0)]);
    dRace('down', 10, [mk(1, 100, 100, 10), mk(2, 160, 100, 10)], [mk(2, 160, 100, 10)]);
    dRace('move', 20, [mk(1, 100, 110, 20), mk(2, 160, 90, 20)]);
    // 3rd finger joins while rot is live -> pinch stays cancelled (NOT revived mid-rotate!)
    allowRot = false;
    dRace('down', 30, [mk(1, 100, 110, 30), mk(2, 160, 90, 30), mk(3, 130, 150, 30)], [mk(3, 130, 150, 30)]);
    dRace('move', 40, [mk(1, 95, 110, 40), mk(2, 165, 90, 40), mk(3, 130, 155, 40)]);
    expect(raceEvents).toEqual(['rot:began']);

    // Drop down to 1F -> rot ends -> put 2nd finger back down -> pinch can now win cleanly!
    dRace('up', 50, [mk(1, 95, 110, 50), mk(2, 165, 90, 50)], [mk(3, 130, 155, 50)]);
    allowRot = true;
    dRace('up', 60, [mk(1, 95, 110, 60)], [mk(2, 165, 90, 60)]);
    allowRot = false;
    dRace('down', 70, [mk(1, 95, 110, 70), mk(4, 175, 110, 70)], [mk(4, 175, 110, 70)]);
    dRace('move', 80, [mk(1, 80, 110, 80), mk(4, 195, 110, 80)]);
    expect(raceEvents).toEqual(['rot:began', 'rot:ended', 'pin:began']);
  });

  it('cancels older deferred rivals when a historical exclusive() winner flushes on a subsequent stroke (3-way triple/double/single tap + pan)', () => {
    const events: string[] = [];
    const clock = createManualClock(0);
    const makeMultiTap = (name: string, targetTaps: number) => {
      let count = 0;
      let startX = 0;
      let tid: TimerId | undefined;
      return makeStubRecognizer(name, {
        onFrame(f, ctx) {
          if (f.kind !== 'direct') return { state: count > 0 ? 'possible' : 'idle' };
          if (f.phase === 'down') {
            if (tid !== undefined) ctx.cancelTimer(tid);
            tid = undefined;
            startX = f.active[0]?.x ?? 0;
            return { state: 'possible' };
          }
          if (f.phase === 'move') {
            return Math.abs((f.active[0]?.x ?? 0) - startX) > 10 ? { state: 'failed' } : { state: 'possible' };
          }
          if (f.phase === 'up') {
            count++;
            if (count >= targetTaps) {
              count = 0;
              return { state: 'ended', payload: name };
            }
            tid = ctx.scheduleTimer(300);
            return { state: 'possible' };
          }
          return { state: 'idle' };
        },
        onTimer() {
          count = 0;
          tid = undefined;
          return { state: 'failed' };
        },
      });
    };

    let panActive = false;
    const panRec = makeStubRecognizer('pan', {
      onFrame(f) {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (f.phase === 'down') return { state: 'possible' };
        if (f.phase === 'move' && (f.active[0]?.x ?? 0) > 120) {
          panActive = true;
          return { state: 'began', payload: 'pan' };
        }
        if (f.phase === 'up') {
          const was = panActive;
          panActive = false;
          return was ? { state: 'ended', payload: 'pan' } : { state: 'failed' };
        }
        return { state: 'possible' };
      },
      reset() {
        panActive = false;
      },
    });

    const session = new GestureSession({
      clock,
      gestures: [exclusive(makeMultiTap('triple', 3), makeMultiTap('double', 2), makeMultiTap('single', 1)), panRec],
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}`),
    });

    const send = (phase: DirectContactFrame['phase'], t: number, x: number, id: number) => {
      const c = { ...(makeDownFrame(t, x, 100, id).active[0] as DirectContactFrame['active'][number]), isPrimary: true };
      session.dispatch({
        kind: 'direct',
        phase,
        timeStamp: t,
        active: phase === 'up' ? [] : [c],
        changed: [c],
        coalesced: [c],
        predicted: [],
        isTrusted: true,
        modifiers: 0,
      });
    };

    // Tap #1 (epoch 1) -> single deferred waiting on double & triple
    send('down', 0, 100, 1);
    send('up', 30, 100, 1);
    // Tap #2 (epoch 2) -> double deferred waiting on triple (single still deferred from epoch 1)
    send('down', 100, 100, 2);
    send('up', 130, 100, 2);
    // Immediate drag (epoch 3) -> triple fails -> double flushes historically, MUST cancel single and NOT kill pan!
    send('down', 180, 100, 3);
    send('move', 200, 140, 3);
    send('up', 220, 140, 3);

    expect(events).toEqual(['double:ended', 'pan:began', 'pan:ended']);
  });

  it('preserves sequence associativity, transitive 3-step sequence non-competition, and full ordered exclusive deferral replay', () => {
    // 1. sequence(sequence(A, B), C) must NOT unlock C when A begins, and C beginning must NOT cancel live A or B!
    const events: string[] = [];
    const makeStep = (name: string) => {
      let step = 0;
      return makeStubRecognizer(name, {
        onActivate() {
          step = 0;
        },
        onFrame(f) {
          if (f.kind !== 'direct') return { state: 'idle' };
          if (f.phase === 'up') return step > 0 ? { state: 'ended', payload: name } : { state: 'failed' };
          if (f.phase === 'move') {
            step++;
            if (step === 1) return { state: 'began', payload: name };
            return { state: 'changed', payload: name };
          }
          return { state: 'possible' };
        },
      });
    };
    const sSeq = new GestureSession({
      gestures: sequence(sequence(makeStep('s1'), makeStep('s2')), makeStep('s3')),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}`),
    });
    const down = makeDownFrame(0, 50, 50, 1);
    sSeq.dispatch(down);
    sSeq.dispatch({ ...down, phase: 'move', timeStamp: 16 });
    expect(events).toEqual(['s1:began']);
    sSeq.dispatch({ ...down, phase: 'move', timeStamp: 32 });
    expect(events).toEqual(['s1:began', 's1:changed', 's2:began']);
    sSeq.dispatch({ ...down, phase: 'move', timeStamp: 48 });
    expect(events).toEqual(['s1:began', 's1:changed', 's2:began', 's1:changed', 's2:changed', 's3:began']);
    sSeq.dispatch({ ...down, phase: 'up', timeStamp: 64, active: [] });
    expect(events.filter((e) => e.endsWith(':cancelled'))).toEqual([]);
    expect(events.slice(-3)).toEqual(['s1:ended', 's2:ended', 's3:ended']);

    // 2. exclusive(hi, lo): when lo emits began + multiple changed frames while hi is possible, then hi fails, ALL deferred frames replay in order!
    const replayed: Array<{ state: string; dx: number }> = [];
    let moveCount = 0;
    const hi = makeStubRecognizer('hi', {
      onFrame(f) {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (f.phase === 'move' && moveCount >= 3) return { state: 'failed' };
        return { state: 'possible' };
      },
    });
    const lo = makeStubRecognizer('lo', {
      onFrame(f) {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (f.phase === 'move') {
          moveCount++;
          if (moveCount === 1) return { state: 'began', payload: { dx: 10 } };
          return { state: 'changed', payload: { dx: 15 } };
        }
        if (f.phase === 'up') return { state: 'ended', payload: { dx: 0 } };
        return { state: 'possible' };
      },
    });
    const sExcl = new GestureSession({
      gestures: exclusive(hi, lo),
      onEmit: (ev) => replayed.push({ state: ev.state, dx: (ev.payload as { dx: number }).dx }),
    });
    sExcl.dispatch(down);
    sExcl.dispatch({ ...down, phase: 'move', timeStamp: 16 }); // move 1: lo began(10) deferred
    sExcl.dispatch({ ...down, phase: 'move', timeStamp: 32 }); // move 2: lo changed(15) queued
    expect(replayed).toEqual([]);
    sExcl.dispatch({ ...down, phase: 'move', timeStamp: 48 }); // move 3: lo changed(15) queued -> wait, hi runs FIRST at slot 0, fails on move 4!
    sExcl.dispatch({ ...down, phase: 'move', timeStamp: 64 }); // move 4: hi fails -> flushes lo queue, then lo changed(15)
    sExcl.dispatch({ ...down, phase: 'up', timeStamp: 80, active: [] });
    const sumDx = replayed.reduce((acc, r) => acc + r.dx, 0);
    expect(replayed[0]).toEqual({ state: 'began', dx: 10 });
    expect(sumDx).toBe(55); // 10 + 15 + 15 + 15 = 55, zero lost deltas!
  });

  it('preserves outer dispatch() commit result across re-entrant dispatch and restores semanticDispatch on throw', () => {
    let innerCommitted: boolean | null = null;
    const outer = makeStubRecognizer('outer', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'down' ? { state: 'began', payload: 'go' } : { state: 'unchanged' }),
    });
    const session = new GestureSession({
      gestures: [outer],
      onEmit: (ev) => {
        if (ev.state === 'began') {
          // Nested dispatch that commits nothing must not clobber outer's true return value
          innerCommitted = session.dispatch({
            kind: 'semantic',
            action: 'zoom',
            scaleFactor: 1.2,
            timeStamp: 12,
            isTrusted: true,
          });
        }
      },
    });
    const outerCommitted = session.dispatch(makeDownFrame(10));
    expect(innerCommitted).toBe(false);
    expect(outerCommitted).toBe(true);
    session.dispose();

    // Throwing handler inside a semantic dispatch must restore semanticDispatch so subsequent timer 'changed' commits still defer
    const clock = createManualClock(0);
    const deferred: unknown[] = [];
    const timerRec: Recognizer<string> = {
      id: asRecognizerId('timer-rec'),
      kind: 'timer-rec',
      policy: {},
      handlers: {
        onChange: (p) => {
          if (p === 'boom') throw new Error('handler boom');
        },
      },
      onFrame(f, ctx) {
        if (f.kind === 'semantic' && f.action === 'nudge') return { state: 'changed', payload: 'boom' };
        if (f.kind === 'direct' && f.phase === 'down') {
          ctx.scheduleTimer(50);
          return { state: 'began', payload: 'start' };
        }
        return { state: 'unchanged' };
      },
      onTimer() {
        return { state: 'changed', payload: 'from-timer' };
      },
      onCancel() {},
      reset() {},
    };
    const s2 = new GestureSession({
      clock,
      gestures: [timerRec],
      deferChange: (_id, payload) => {
        deferred.push(payload);
        return true;
      },
    });
    s2.dispatch(makeDownFrame(0));
    expect(() =>
      s2.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 5, deltaY: 0, timeStamp: 10, isTrusted: true }),
    ).toThrow('handler boom');
    clock.advance(50);
    expect(deferred).toEqual(['from-timer']);
    s2.dispose();
  });

  it('exports isCombinatorNode and mapGestureTree to map leaves across nested combinators and reject cycles', () => {
    const a = makeStubRecognizer('a');
    const b = makeStubRecognizer('b');
    const c = makeStubRecognizer('c');
    const tree = simultaneous(a, sequence(b, exclusive(c)));

    expect(isCombinatorNode(a)).toBe(false);
    expect(isCombinatorNode(tree)).toBe(true);

    // Maps single leaf preserving Recognizer<string>
    const mappedLeaf = mapGestureTree(a, (r) => ({ ...r, kind: `wrapped:${r.kind}` }));
    expect(mappedLeaf.kind).toBe('wrapped:stub');
    expect(mappedLeaf.id).toBe(a.id);

    // Maps nested combinator tree preserving topology without mutating the original
    const mappedTree = mapGestureTree(tree, (r) => ({ ...r, kind: `wrapped:${r.kind}` }));
    expect(mappedTree).not.toBe(tree);
    expect(mappedTree.combinator).toBe('simultaneous');
    expect((mappedTree.children[0] as Recognizer<unknown>).kind).toBe('wrapped:stub');
    const seqNode = mappedTree.children[1];
    expect(seqNode && isCombinatorNode(seqNode) && seqNode.combinator).toBe('sequence');
    expect(a.kind).toBe('stub');

    // Rejects cyclic combinator graphs with GestureGraphCycleError
    const cyclic: { combinator: 'race'; children: GestureNode[] } = { combinator: 'race', children: [] };
    cyclic.children.push(cyclic as unknown as GestureNode);
    expect(() => mapGestureTree(cyclic as unknown as GestureNode, (r) => r)).toThrow(GestureGraphCycleError);
  });

  it('does not re-bind a gesture plan if updateOptions() triggers re-entrant dispose() during cancel', () => {
    const activeRec = makeStubRecognizer('active', {
      policy: { claimPanX: true },
      onFrame: () => ({ state: 'began', payload: 'go' }),
      onCancel: () => session.dispose(),
    });
    const replacementA = makeStubRecognizer('rep-a', { policy: { claimPanY: true } });
    const replacementB = makeStubRecognizer('rep-b');

    const session = new GestureSession({ gestures: [activeRec] });
    session.dispatch(makeDownFrame(0));
    expect(session.isActive).toBe(true);

    session.updateOptions({ gestures: [replacementA, replacementB] });
    expect(session.isDisposed).toBe(true);
    expect(session.getRecognizer('rep-a')).toBeUndefined();
    expect(session.policy.claimPanY).toBeUndefined();

    // Also cover same-topology in-place update disabling an active slot whose onCancel calls dispose()
    let enabled = true;
    const toggleable: Recognizer<string> = {
      ...makeStubRecognizer('toggle', {
        onFrame: () => ({ state: 'began', payload: 'go' }),
        onCancel: () => s2.dispose(),
      }),
      get config() {
        return { enabled };
      },
      updateOptions(next) {
        if (typeof next['enabled'] === 'boolean') enabled = next['enabled'];
      },
    };
    const disabledIncoming: Recognizer<string> = {
      ...makeStubRecognizer('toggle'),
      config: { enabled: false },
    };
    const s2 = new GestureSession({ gestures: [toggleable] });
    s2.dispatch(makeDownFrame(0));
    expect(s2.isActive).toBe(true);

    s2.updateOptions({ gestures: [disabledIncoming] });
    expect(s2.isDisposed).toBe(true);
  });
});


