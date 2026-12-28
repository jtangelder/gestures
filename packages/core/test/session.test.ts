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
  type GestureSnapshot,
  type InputFrame,
  type Recognizer,
  type RecognizerContext,
  type RecognizerResult,
  type SurfaceMetrics,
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

function makeStubRecognizer<T = unknown>(
  id: string,
  behavior: {
    kind?: string;
    policy?: Partial<Recognizer<T>['policy']>;
    handlers?: Recognizer<T>['handlers'];
    config?: Readonly<Record<string, unknown>>;
    updateOptions?: (next: Readonly<Record<string, unknown>>) => void;
    shouldInterceptWheel?: Recognizer<T>['shouldInterceptWheel'];
    onFrame?: (f: InputFrame, ctx: RecognizerContext) => RecognizerResult<T>;
    onTimer?: (tid: TimerId, now: number, ctx: RecognizerContext) => RecognizerResult<T>;
    onActivate?: () => void;
    onCancel?: (reason: CancelReason) => void;
    onMetricsChange?: (m: SurfaceMetrics) => void;
    onDispose?: () => void;
    reset?: () => void;
  } = {},
): Recognizer<T> {
  return {
    id: asRecognizerId(id),
    kind: behavior.kind ?? 'stub',
    policy: behavior.policy ?? {},
    ...(behavior.handlers ? { handlers: behavior.handlers } : {}),
    ...(behavior.config ? { config: behavior.config } : {}),
    ...(behavior.updateOptions ? { updateOptions: behavior.updateOptions } : {}),
    ...(behavior.shouldInterceptWheel ? { shouldInterceptWheel: behavior.shouldInterceptWheel } : {}),
    onFrame: behavior.onFrame ?? (() => ({ state: 'possible' })),
    ...(behavior.onTimer ? { onTimer: behavior.onTimer } : {}),
    ...(behavior.onActivate ? { onActivate: behavior.onActivate } : {}),
    onCancel: behavior.onCancel ?? (() => {}),
    ...(behavior.onMetricsChange ? { onMetricsChange: behavior.onMetricsChange } : {}),
    ...(behavior.onDispose ? { onDispose: behavior.onDispose } : {}),
    reset: behavior.reset ?? (() => {}),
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

    // Immediate consecutive semantic nudge + zoom while ITI timer is still active must both fire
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
    // pan beginning must not cancel hold with arbitration-denied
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

    // 3. Disposing session A must not dispose a shared external ClockScheduler used by session B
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

  it('propagates isTrusted=false through timers & cancels and handles semantic cancel', () => {
    const clock = createManualClock(0);
    const events: Array<{ state: string; isTrusted: boolean; timeStamp: number }> = [];
    let dirOut: unknown;
    const rec = makeStubRecognizer('hold', {
      onFrame(f, ctx) {
        if (f.kind === 'direct' && f.phase === 'down') {
          dirOut = ctx.metrics.direction;
          ctx.scheduleTimer(100);
          return { state: 'possible' };
        }
        return { state: 'possible' };
      },
      onTimer: () => ({ state: 'began', payload: 'held' }),
    });
    const s = new GestureSession({
      clock,
      metrics: { direction: 'rtl' },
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
    expect(dirOut).toBe('rtl');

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
    // Swap sequence -> race with same leaf ids: b must unlock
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
    });
    expect(s.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 10, deltaY: 0, timeStamp: 5, isTrusted: true })).toBe(true);
    expect(log).toEqual(['change:nudge']);
    expect(deferred).toEqual([]);

    s.dispatch(makeDownFrame(10));
    expect(log).toEqual(['change:nudge', 'start:p1', 'change:p1']);
    s.dispatch({ ...makeDownFrame(26), phase: 'move' });
    expect(log).toEqual(['change:nudge', 'start:p1', 'change:p1', 'change:p2']);

    // Mid-drag dispose must fire onCancel({ reason: 'disposed' })
    s.dispose();
    expect(log).toEqual(['change:nudge', 'start:p1', 'change:p1', 'change:p2', 'cancel:disposed']);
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

    // Phase 3: Put finger 3 down (1F -> 2F) + move -> pinch & rotate must re-enter while pan stays live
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

    // Competing 2F race(rotate, pinch): rotate wins -> 3F join must not wake pinch -> 2F->1F ends rotate -> 1F->2F lets pinch win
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
    // 3rd finger joins while rot is live -> pinch stays cancelled (not revived mid-rotate)
    allowRot = false;
    dRace('down', 30, [mk(1, 100, 110, 30), mk(2, 160, 90, 30), mk(3, 130, 150, 30)], [mk(3, 130, 150, 30)]);
    dRace('move', 40, [mk(1, 95, 110, 40), mk(2, 165, 90, 40), mk(3, 130, 155, 40)]);
    expect(raceEvents).toEqual(['rot:began']);

    // Drop down to 1F -> rot ends -> put 2nd finger back down -> pinch can now win cleanly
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
    // Immediate drag (epoch 3) -> triple fails -> double flushes historically, must cancel single and not kill pan
    send('down', 180, 100, 3);
    send('move', 200, 140, 3);
    send('up', 220, 140, 3);

    expect(events).toEqual(['double:ended', 'pan:began', 'pan:ended']);
  });

  it('preserves sequence associativity, transitive 3-step sequence non-competition, and full ordered exclusive deferral replay', () => {
    // 1. sequence(sequence(A, B), C) must not unlock C when A begins, and C beginning must not cancel live A or B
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

    // 2. exclusive(hi, lo): when lo emits began + multiple changed frames while hi is possible, then hi fails, all deferred frames replay in order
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
    });
    s2.dispatch(makeDownFrame(0));
    expect(() =>
      s2.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 5, deltaY: 0, timeStamp: 10, isTrusted: true }),
    ).toThrow('handler boom');
    clock.advance(50);
    expect(deferred).toEqual([]);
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

  it('clears #pendingStepUnlock on subsequent strokes, guards #stopAll re-entrancy, skips non-finite timers, and blocks stale ctx.emit after topology swap', () => {
    // 1. simultaneous(sequence(tap, pan), doubleTap) must not stay stuck on step 2 after a timer defers idle reset
    const clock = createManualClock(0);
    let tapSeen = 0;
    let panSeen = 0;
    let dtTimer: TimerId | null = null;
    const tapLike = makeStubRecognizer('tap-like', {
      onFrame: (f) => {
        tapSeen++;
        return f.kind === 'direct' && f.phase === 'up' ? { state: 'ended', payload: 't' } : { state: 'possible' };
      },
    });
    const panLike = makeStubRecognizer('pan-like', {
      onFrame: (f) => {
        panSeen++;
        if (f.kind === 'direct' && f.phase === 'move') return { state: 'began', payload: 'p' };
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'ended', payload: 'p' };
        return { state: 'possible' };
      },
    });
    const dtLike = makeStubRecognizer('dt-like', {
      onFrame: (f, ctx) => {
        if (f.kind === 'direct' && f.phase === 'up' && dtTimer === null) {
          dtTimer = ctx.scheduleTimer(300);
          return { state: 'possible' };
        }
        if (f.kind === 'direct' && f.phase === 'down' && dtTimer !== null) {
          ctx.cancelTimer(dtTimer);
          dtTimer = null;
          return { state: 'failed' };
        }
        return { state: 'possible' };
      },
      onTimer: () => {
        dtTimer = null;
        return { state: 'failed' };
      },
      reset: () => {
        dtTimer = null;
      },
    });
    const mkMove = (t: number, x: number, y: number): DirectContactFrame => {
      const base = makeDownFrame(t, x, y);
      return { ...base, phase: 'move' };
    };
    const mkUp = (t: number, x = 10, y = 10): DirectContactFrame => {
      const base = makeDownFrame(t, x, y);
      return { ...base, phase: 'up', active: [] };
    };
    const s1 = new GestureSession({ clock, gestures: simultaneous(sequence(tapLike, panLike), dtLike) });
    s1.dispatch(makeDownFrame(0));
    s1.dispatch(mkUp(50));
    s1.dispatch(makeDownFrame(150));
    s1.dispatch(mkMove(180, 20, 0));
    s1.dispatch(mkUp(210, 20, 0));
    const tapBefore = tapSeen;
    const panBefore = panSeen;
    s1.dispatch(makeDownFrame(500));
    s1.dispatch(mkMove(520, 20, 0));
    expect(tapSeen).toBeGreaterThan(tapBefore);
    expect(panSeen).toBe(panBefore);
    s1.dispose();

    // 2. Re-entrant updateOptions() inside cancelAll() onCancel must not cancel newly bound recognizers
    const cancels: string[] = [];
    const rNew = makeStubRecognizer('new-rec', {
      onFrame: () => ({ state: 'began', payload: 'new' }),
      onCancel: (r) => cancels.push(`new:${r}`),
    });
    const rOldA = makeStubRecognizer('old-a', {
      onFrame: () => ({ state: 'began', payload: 'a' }),
      onCancel: (r) => {
        cancels.push(`a:${r}`);
        s2.updateOptions({ gestures: [rNew] });
      },
    });
    const rOldB = makeStubRecognizer('old-b', {
      onFrame: () => ({ state: 'began', payload: 'b' }),
      onCancel: (r) => cancels.push(`b:${r}`),
    });
    const s2 = new GestureSession({ gestures: simultaneous(rOldA, rOldB) });
    s2.dispatch(makeDownFrame(0));
    s2.cancelAll('platform-cancel');
    expect(cancels).toEqual(['a:platform-cancel', 'b:reconfigured']);
    s2.dispose();

    // 3. Invalid non-finite scheduleTimer(NaN / -Infinity) must not leak a phantom #activeTimers entry blocking idle resets
    const clock3 = createManualClock(0);
    let resets3 = 0;
    const infRec = makeStubRecognizer('inf', {
      onFrame: (f, ctx) => {
        if (f.kind === 'direct' && f.phase === 'down') {
          ctx.scheduleTimer(Number.NaN);
          ctx.scheduleTimer(-Infinity);
        }
        return { state: 'possible' };
      },
      reset: () => {
        resets3++;
      },
    });
    const s3 = new GestureSession({ clock: clock3, gestures: [infRec] });
    s3.dispatch(makeDownFrame(0));
    s3.dispatch(mkUp(20));
    expect(clock3.pendingCount).toBe(0);
    expect(resets3).toBeGreaterThan(0);
    s3.dispose();
  });

  it('isolates idle untrusted hover, applies same-topology updateOptions before flushing, guards re-entrant updateOptions/deferred disables, and locks all sequence predecessors', () => {
    // untrusted idle hover must not taint next trusted stroke
    let lastSnap: GestureSnapshot | undefined;
    const rTap = makeStubRecognizer('tap-r4', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'hover') return { state: 'idle' };
        if (f.kind === 'direct' && f.phase === 'down') return { state: 'possible' };
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'ended', payload: 'ok' };
        return { state: 'idle' };
      },
    });
    const s1 = new GestureSession({ gestures: [rTap], onEmit: (sn) => { lastSnap = sn; } });
    const baseHover = makeDownFrame(10);
    const untrustedHover: DirectContactFrame = {
      ...baseHover,
      phase: 'hover',
      active: [],
      isTrusted: false,
      changed: baseHover.changed.map((c) => ({ ...c, buttons: 0, isTrusted: false })),
    };
    s1.dispatch(untrustedHover);
    s1.dispatch(makeDownFrame(20));
    s1.dispatch({ ...makeDownFrame(40), phase: 'up', active: [] });
    expect(lastSnap?.isTrusted).toBe(true);
    s1.dispose();

    // disabling both peers in exclusive(A, B) in one updateOptions must not flush B
    let bFired = false;
    const mkExclusiveRec = (id: string, enabled: boolean, onEnd?: () => void) => {
      let enabledFlag = enabled;
      return {
        ...makeStubRecognizer(id, {
          onFrame: (f) => {
            if (f.kind === 'direct' && f.phase === 'down') return { state: 'possible' };
            if (f.kind === 'direct' && f.phase === 'up') return id === 'ex-b' ? { state: 'ended', payload: 'b' } : { state: 'possible' };
            return { state: 'possible' };
          },
          handlers: onEnd ? { onRecognize: onEnd } : undefined,
        }),
        get config() {
          return { enabled: enabledFlag };
        },
        updateOptions(next: Readonly<Record<string, unknown>>) {
          if (typeof next['enabled'] === 'boolean') enabledFlag = next['enabled'];
        },
      };
    };
    const s2 = new GestureSession({
      gestures: exclusive(mkExclusiveRec('ex-a', true), mkExclusiveRec('ex-b', true, () => { bFired = true; })),
    });
    s2.dispatch(makeDownFrame(0));
    s2.dispatch({ ...makeDownFrame(20), phase: 'up', active: [] });
    s2.updateOptions({
      gestures: exclusive(mkExclusiveRec('ex-a', false), mkExclusiveRec('ex-b', false, () => { bFired = true; })),
    });
    expect(bFired).toBe(false);
    s2.dispose();

    // re-entrant updateOptions inside onCancel must not be overwritten by outer updateOptions
    const rC = makeStubRecognizer('rec-c');
    const rB = makeStubRecognizer('rec-b');
    const rA = makeStubRecognizer('rec-a', {
      onFrame: () => ({ state: 'began', payload: 'a' }),
      onCancel: () => {
        s3a.updateOptions({ gestures: [rC] });
      },
    });
    const s3a = new GestureSession({ gestures: [rA] });
    s3a.dispatch(makeDownFrame(0));
    s3a.updateOptions({ gestures: [rB] });
    expect(s3a.getRecognizer(rC.id)).toBe(rC);
    expect(s3a.getRecognizer(rB.id)).toBeUndefined();
    s3a.dispose();

    // disabling slot via same-topology updateOptions inside deferred onStart must not commit queued changed
    const c3bEvents: string[] = [];
    const rBlocker = makeStubRecognizer('blk', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'up' ? { state: 'failed' } : { state: 'possible' }),
    });
    const makeDeferredPan = (enabled: boolean) => {
      let isEnabled = enabled;
      return {
        ...makeStubRecognizer('dp', {
          onFrame: (f) => {
            if (f.kind === 'direct' && f.phase === 'down') return { state: 'began', payload: 1 };
            if (f.kind === 'direct' && f.phase === 'move') return { state: 'changed', payload: 2 };
            return { state: 'possible' };
          },
        }),
        handlers: {
          onStart: () => {
            c3bEvents.push('start');
            s3b.updateOptions({ gestures: exclusive(rBlocker, makeDeferredPan(false)) });
          },
          onChange: () => c3bEvents.push('change'),
          onCancel: () => c3bEvents.push('cancel'),
        },
        get config() {
          return { enabled: isEnabled };
        },
        updateOptions(next: Readonly<Record<string, unknown>>) {
          if (typeof next['enabled'] === 'boolean') isEnabled = next['enabled'];
        },
      };
    };
    const s3b = new GestureSession({ gestures: exclusive(rBlocker, makeDeferredPan(true)) });
    s3b.dispatch(makeDownFrame(0));
    s3b.dispatch({ ...makeDownFrame(10), phase: 'move' });
    s3b.dispatch({ ...makeDownFrame(20), phase: 'up', active: [] });
    expect(c3bEvents).toEqual(['start', 'cancel']);
    s3b.dispose();

    // sequence(race(predA, predB), step2) discrete unlock must lock both predA and predB on Stroke 2
    let predBFiredOnStroke2 = false;
    let stroke = 1;
    const predA = makeStubRecognizer('pred-a', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'up' ? { state: 'ended', payload: 'a' } : { state: 'possible' }),
    });
    const predB = makeStubRecognizer('pred-b', {
      onFrame: () => {
        if (stroke === 2) predBFiredOnStroke2 = true;
        return { state: 'failed' };
      },
    });
    const step2 = makeStubRecognizer('step-2', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'down' ? { state: 'began', payload: 's2' } : { state: 'possible' }),
    });
    const s5 = new GestureSession({ gestures: sequence(race(predA, predB), step2) });
    s5.dispatch(makeDownFrame(0));
    s5.dispatch({ ...makeDownFrame(20), phase: 'up', active: [] });
    stroke = 2;
    s5.dispatch(makeDownFrame(50));
    expect(predBFiredOnStroke2).toBe(false);
    s5.dispose();
  });

  it('does not treat a sequence ancestor as competing with its active successor in sequence(simultaneous(pred1, pred2), succ)', () => {
    const events: string[] = [];
    let moveCount = 0;
    const pred1 = makeStubRecognizer('pred-1', {
      onFrame: (f) => {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (f.phase === 'move') return moveCount === 1 ? { state: 'began', payload: 'p1' } : { state: 'changed', payload: 'p1' };
        if (f.phase === 'up') return { state: 'ended', payload: 'p1' };
        return { state: 'possible' };
      },
    });
    const pred2 = makeStubRecognizer('pred-2', {
      onFrame: (f) => {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (f.phase === 'move' && moveCount === 3) return { state: 'began', payload: 'p2' };
        if (f.phase === 'up') return { state: 'ended', payload: 'p2' };
        return { state: 'possible' };
      },
    });
    const succ = makeStubRecognizer('succ', {
      onFrame: (f) => {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (f.phase === 'move') return moveCount === 2 ? { state: 'began', payload: 's' } : { state: 'changed', payload: 's' };
        if (f.phase === 'up') return { state: 'ended', payload: 's' };
        return { state: 'possible' };
      },
    });

    const session = new GestureSession({
      gestures: sequence(simultaneous(pred1, pred2), succ),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}`),
    });

    const down = makeDownFrame(0, 50, 50, 1);
    session.dispatch(down);
    moveCount = 1;
    session.dispatch({ ...down, phase: 'move', timeStamp: 16 }); // pred1 begins -> unlocks succ
    moveCount = 2;
    session.dispatch({ ...down, phase: 'move', timeStamp: 32 }); // succ begins while pred2 is still 'possible'
    moveCount = 3;
    session.dispatch({ ...down, phase: 'move', timeStamp: 48 }); // pred2 begins while succ is live -> must NOT be blocked or cancel succ
    session.dispatch({ ...down, phase: 'up', timeStamp: 64, active: [] });

    expect(events).toContain('pred-2:began');
    expect(events).toContain('succ:ended');
    expect(events.filter((e) => e.endsWith(':cancelled'))).toEqual([]);
    session.dispose();
  });

  it('guards against re-entrant dispose/updateOptions during onFrame and onTimer', () => {
    const clock = createManualClock(0);
    const emitted: string[] = [];

    // 1. Re-entrant dispose() inside onFrame must not emit began afterwards
    const ref1: { current?: GestureSession } = {};
    const disposingRec = makeStubRecognizer('r1', {
      onFrame: () => {
        ref1.current?.dispose();
        return { state: 'began', payload: 'should-not-emit' };
      },
    });
    const session1 = new GestureSession({
      clock,
      gestures: [disposingRec],
      onEmit: (s) => emitted.push(`${s.recognizerId}:${s.state}`),
    });
    ref1.current = session1;
    session1.dispatch(makeDownFrame(10));
    expect(emitted).toEqual([]);

    // 2. Re-entrant updateOptions shrinking #leaves during onFrame must not throw TypeError
    const ref2: { current?: GestureSession } = {};
    const rA = makeStubRecognizer('rA', { onFrame: () => ({ state: 'possible' }) });
    const rB = makeStubRecognizer('rB', {
      onFrame: () => {
        ref2.current?.updateOptions({ gestures: [makeStubRecognizer('only')] });
        return { state: 'began', payload: 'stale' };
      },
    });
    const session2 = new GestureSession({
      clock,
      gestures: [rA, rB],
      onEmit: (s) => emitted.push(`${s.recognizerId}:${s.state}`),
    });
    ref2.current = session2;
    expect(() => session2.dispatch(makeDownFrame(20))).not.toThrow();
    expect(emitted).toEqual([]);
    session2.dispose();

    // 3. Same-topology disable inside onTimer must not re-enter possible state and block exclusive sibling
    const ref3: { current?: GestureSession } = {};
    const makeBlocker = (isEnabled: boolean): Recognizer<string> => {
      let blkEnabled = isEnabled;
      return {
        id: asRecognizerId('blk'),
        explicitId: true,
        kind: 'blk',
        policy: {},
        get config() {
          return { enabled: blkEnabled };
        },
        updateOptions(next) {
          blkEnabled = Boolean((next as { enabled?: boolean }).enabled);
        },
        onFrame(f, ctx) {
          if (f.kind === 'direct' && f.phase === 'down') {
            ctx.scheduleTimer(50);
            return { state: 'possible' };
          }
          return { state: 'unchanged' };
        },
        onTimer() {
          ref3.current?.updateOptions({ gestures: exclusive(makeBlocker(false), makeDependent()) });
          return { state: 'possible' };
        },
        onCancel() {},
        reset() {},
      };
    };
    const makeDependent = (): Recognizer<string> => ({
      id: asRecognizerId('dep'),
      explicitId: true,
      kind: 'dep',
      policy: {},
      config: { enabled: true },
      updateOptions() {},
      onFrame(f) {
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'ended', payload: 'dep-ok' };
        return { state: 'possible' };
      },
      onCancel() {},
      reset() {},
    });
    const session3 = new GestureSession({
      clock,
      gestures: exclusive(makeBlocker(true), makeDependent()),
      onEmit: (s) => emitted.push(`${s.recognizerId}:${s.state}`),
    });
    ref3.current = session3;
    const d3 = makeDownFrame(0);
    session3.dispatch(d3);
    session3.dispatch({ ...d3, phase: 'up', timeStamp: 10, active: [] });
    clock.advance(60);
    expect(emitted).toContain('dep:ended');
    session3.dispose();
  });

  it('handles deep sequence(simultaneous(...)) DAGs in O(1) without exponential blowup', () => {
    const layers: GestureNode[] = [];
    for (let i = 0; i < 24; i++) {
      layers.push(
        simultaneous(
          makeStubRecognizer(`l${i}-a`, {
            onFrame: (f) =>
              i === 0 && f.kind === 'direct'
                ? f.phase === 'down'
                  ? { state: 'began', payload: 'win' }
                  : { state: 'unchanged' }
                : { state: 'possible' },
          }),
          makeStubRecognizer(`l${i}-b`, { onFrame: () => ({ state: 'possible' }) }),
        ),
      );
    }
    const [first, ...rest] = layers as [GestureNode, ...GestureNode[]];
    // Include a competing exclusive peer at the root so #claimWinner and isPeerBlockedSlot traverse hasSequenceAncestor
    const peer = makeStubRecognizer('competing-peer', { onFrame: () => ({ state: 'possible' }) });
    const session = new GestureSession({ gestures: exclusive(sequence(first, ...rest), peer) });
    const t0 = performance.now();
    const down = makeDownFrame(0);
    session.dispatch(down);
    session.dispatch({ ...down, phase: 'move', timeStamp: 16 });
    const elapsedMs = performance.now() - t0;
    expect(session.isActive).toBe(true);
    expect(elapsedMs).toBeLessThan(200);
    session.dispose();
  });

  it('still clears timers and owned clock if onCancel throws during dispose', () => {
    const clock = createManualClock(0);
    let timerFired = false;
    const throwingRec = makeStubRecognizer('throw-cancel', {
      onFrame: (f, ctx) => {
        if (f.kind === 'direct' && f.phase === 'down') {
          ctx.scheduleTimer(50);
          return { state: 'began', payload: 'live' };
        }
        return { state: 'unchanged' };
      },
      onTimer: () => {
        timerFired = true;
        return { state: 'idle' };
      },
      onCancel: () => {
        throw new Error('boom');
      },
    });
    const session = new GestureSession({ clock, gestures: [throwingRec] });
    session.dispatch(makeDownFrame(0));
    expect(() => session.dispose()).toThrow('boom');
    clock.advance(100);
    expect(timerFired).toBe(false);
  });

  it('ignores non-finite frame.timeStamp and bounds deferredQueues', () => {
    const clock = createManualClock(0);
    const emitted: Array<{ readonly state: string; readonly timeStamp: number }> = [];
    let blockerFail = false;
    const blocker = makeStubRecognizer('blk', {
      onFrame: () => (blockerFail ? { state: 'failed' } : { state: 'possible' }),
    });
    const continuous = makeStubRecognizer('cont', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'down') return { state: 'began', payload: 'b' };
        if (f.kind === 'direct' && f.phase === 'move') return { state: 'changed', payload: 'c' };
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'ended', payload: 'e' };
        return { state: 'idle' };
      },
    });
    const session = new GestureSession({
      clock,
      gestures: exclusive(blocker, continuous),
      onEmit: (s) => emitted.push({ state: s.state, timeStamp: s.timeStamp }),
    });

    // Non-finite timestamp must not permanently lock #lastTime to Infinity
    session.dispatch({ ...makeDownFrame(Infinity), timeStamp: Infinity });
    session.dispatch(makeDownFrame(10));
    for (let i = 1; i <= 500; i++) {
      session.dispatch({ ...makeDownFrame(10 + i), phase: 'move', timeStamp: 10 + i });
    }
    blockerFail = true;
    session.dispatch({ ...makeDownFrame(600), phase: 'up', timeStamp: 600, active: [] });

    expect(emitted.length).toBeLessThanOrEqual(260);
    expect(emitted[0]?.state).toBe('began');
    expect(emitted[emitted.length - 1]?.state).toBe('ended');
    expect(Number.isFinite(emitted[emitted.length - 1]?.timeStamp)).toBe(true);
    session.dispose();
  });

  it('does not unlock sequence() successors when predecessor disables itself via same-topology updateOptions in onStart', () => {
    let successorActivated = false;
    const makeHold = (enabled: boolean): Recognizer<string> => {
      let cfg: Readonly<Record<string, unknown>> = { enabled };
      const rec: Recognizer<string> = {
        ...makeStubRecognizer('hold', {
          onFrame: (f) => (f.kind === 'direct' && f.phase === 'down' ? { state: 'began', payload: 'held' } : { state: 'possible' }),
        }),
        get config() {
          return cfg;
        },
        updateOptions: (next) => {
          cfg = next;
        },
        handlers: {
          onStart: () => {
            session.updateOptions({ gestures: sequence(makeHold(false), panStep) });
          },
        },
      };
      return rec;
    };
    const panStep: Recognizer<string> = {
      ...makeStubRecognizer('pan', {
        policy: { claimPanX: true },
        onFrame: (f) => (f.kind === 'direct' && f.phase === 'move' ? { state: 'began', payload: 'panned' } : { state: 'possible' }),
      }),
      onActivate: () => {
        successorActivated = true;
      },
    };
    const emitted: string[] = [];
    const session = new GestureSession({
      gestures: sequence(makeHold(true), panStep),
      onEmit: (ev) => emitted.push(`${ev.recognizerId}:${ev.state}`),
    });

    session.dispatch(makeDownFrame(0));
    expect(successorActivated).toBe(false);
    expect(session.policy.claimPanX).toBeFalsy();
    expect(emitted).toEqual(['hold:began', 'hold:cancelled']);
    session.dispose();
  });

  it('cancels pending timers when an exclusive() slot queues an ended result behind a possible blocker', () => {
    const clock = createManualClock(0);
    let blockerTimer: TimerId | undefined;
    let shortTimerFired = false;
    const blocker = makeStubRecognizer('blk', {
      onFrame: (f, ctx) => {
        if (f.kind === 'direct' && f.phase === 'down') {
          blockerTimer = ctx.scheduleTimer(200);
          return { state: 'possible' };
        }
        return { state: 'possible' };
      },
      onTimer: (id) => (id === blockerTimer ? { state: 'failed' } : { state: 'possible' }),
    });
    const quick = makeStubRecognizer('quick', {
      onFrame: (f, ctx) => {
        if (f.kind === 'direct' && f.phase === 'down') {
          ctx.scheduleTimer(50);
          return { state: 'possible' };
        }
        if (f.kind === 'direct' && f.phase === 'up') {
          return { state: 'ended', payload: 'ok' };
        }
        return { state: 'possible' };
      },
      onTimer: () => {
        shortTimerFired = true;
        return { state: 'failed' };
      },
    });

    const emitted: string[] = [];
    const session = new GestureSession({
      clock,
      gestures: exclusive(blocker, quick),
      onEmit: (ev) => emitted.push(`${ev.recognizerId}:${ev.state}`),
    });

    const down = makeDownFrame(0);
    session.dispatch(down);
    const c0 = down.active[0];
    if (!c0) throw new Error('contact');
    session.dispatch({ ...down, phase: 'up', timeStamp: 20, active: [], changed: [c0] });
    clock.advance(100);
    expect(shortTimerFired).toBe(false);
    clock.advance(150);
    expect(emitted).toEqual(['quick:ended']);
    session.dispose();
  });

  it('guards slot cancellation against re-entrant updateOptions calls', () => {
    const emitted1: string[] = [];
    let newCancelled = false;
    const only = makeStubRecognizer('only', {
      handlers: { onCancel: () => { newCancelled = true; } },
      onFrame: () => ({ state: 'possible' }),
    });
    const p2 = makeStubRecognizer('p2', {
      policy: { minContacts: 2 },
      onFrame: (f) => (f.kind === 'direct' && f.active.length >= 2 ? { state: 'began', payload: '2f' } : { state: 'idle' }),
    });
    const holder: { session?: GestureSession } = {};
    const p1 = makeStubRecognizer('p1', {
      policy: { minContacts: 1 },
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'down' ? { state: 'began', payload: '1f' } : { state: 'unchanged' }),
      onCancel: () => {
        holder.session?.updateOptions({ gestures: [only] });
      },
    });
    const s1 = new GestureSession({
      gestures: race(p2, p1),
      onEmit: (ev) => emitted1.push(`${ev.recognizerId}:${ev.state}`),
    });
    holder.session = s1;
    const d1 = makeDownFrame(0, 10, 10, 1);
    s1.dispatch(d1);
    const d2 = makeDownFrame(16, 40, 10, 2);
    expect(() => s1.dispatch({ ...d2, active: [...d1.active, ...d2.active], changed: d2.active })).not.toThrow();
    expect(s1.isActive).toBe(false);
    expect(newCancelled).toBe(false);
    expect(emitted1).not.toContain('only:cancelled');
    s1.dispose();
  });

  it('revives simultaneous direct strokes while a hover recognizer stays live', () => {
    const hits: string[] = [];
    const hoverLive = makeStubRecognizer('hover-live', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'hover' ? { state: 'began', payload: 'h' } : { state: 'unchanged' }),
    });
    const clickRec = makeStubRecognizer('click', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'down') return { state: 'possible' };
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'ended', payload: 'tap' };
        return { state: 'unchanged' };
      },
    });
    const s2 = new GestureSession({
      gestures: simultaneous(hoverLive, clickRec),
      onEmit: (ev) => hits.push(`${ev.recognizerId}:${ev.state}`),
    });
    const hoverFrame = { ...makeDownFrame(0, 5, 5, 1), phase: 'hover' as const };
    s2.dispatch(hoverFrame); // hoverLive is now 'began' (live)
    const tap1Down = makeDownFrame(10, 5, 5, 2);
    s2.dispatch(tap1Down);
    s2.dispatch({ ...tap1Down, phase: 'up', timeStamp: 20, active: [], changed: tap1Down.active });
    // Second fresh 1F stroke while hoverLive is STILL live must also succeed
    const tap2Down = makeDownFrame(30, 5, 5, 3);
    s2.dispatch(tap2Down);
    s2.dispatch({ ...tap2Down, phase: 'up', timeStamp: 40, active: [], changed: tap2Down.active });
    expect(hits.filter((h) => h === 'click:ended')).toHaveLength(2);
    s2.dispose();
  });

  it('replaces a recognizer when updateOptions keeps the same id with a different kind', () => {
    let oldUpdated = false;
    const oldKind = makeStubRecognizer('main', {
      kind: 'pan',
      config: { a: 1 },
      updateOptions: () => { oldUpdated = true; },
    });
    const newKind = makeStubRecognizer('main', { kind: 'pinch', config: { b: 2 } });
    const s3 = new GestureSession({ gestures: [oldKind] });
    s3.updateOptions({ gestures: [newKind] });
    expect(oldUpdated).toBe(false);
    expect(s3.getRecognizer('main')?.kind).toBe('pinch');
    s3.dispose();
  });

  it('delivers one-shot semantic actions when an exclusive blocker is possible', () => {
    const semEmits: string[] = [];
    const blocker = makeStubRecognizer('double-tap', {
      onFrame: (f) => (f.kind === 'direct' ? { state: 'possible' } : { state: 'possible' }),
    });
    const nudger = makeStubRecognizer('nudger', {
      onFrame: (f) => (f.kind === 'semantic' && f.action === 'nudge' ? { state: 'changed', payload: 'nudged' } : { state: 'failed' }),
    });
    const s4 = new GestureSession({
      gestures: exclusive(blocker, nudger),
      onEmit: (ev) => semEmits.push(`${ev.recognizerId}:${ev.state}`),
    });
    s4.dispatch(makeDownFrame(0));
    s4.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 20, deltaY: 0, timeStamp: 50, isTrusted: true });
    expect(semEmits).toEqual(['nudger:changed']);
    s4.dispose();
  });

  it('ignores updateMetrics after the session is disposed', () => {
    let metricsCalls = 0;
    const mRec = makeStubRecognizer('metrics', {
      onMetricsChange: () => { metricsCalls++; },
    });
    const s5 = new GestureSession({ gestures: [mRec] });
    expect(metricsCalls).toBe(1);
    s5.dispose();
    s5.updateMetrics({ width: 900 });
    expect(metricsCalls).toBe(1);
  });

  it('revives finished slots on semantic actions while a simultaneous hover recognizer is live', () => {
    const semLog: string[] = [];
    const hoverLive = makeStubRecognizer('hover-sem', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'hover' ? { state: 'began', payload: 'h' } : { state: 'unchanged' }),
    });
    const tapSem = makeStubRecognizer('tap-sem', {
      onFrame: (f) => {
        if (f.kind === 'semantic' && f.action === 'tap') return { state: 'ended', payload: 'sem-tap' };
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'ended', payload: 'ptr-tap' };
        return f.kind === 'direct' && f.phase === 'down' ? { state: 'possible' } : { state: 'unchanged' };
      },
    });
    const s1 = new GestureSession({
      gestures: simultaneous(hoverLive, tapSem),
      onEmit: (ev) => semLog.push(`${ev.recognizerId}:${ev.state}:${String(ev.payload)}`),
    });
    s1.dispatch({ ...makeDownFrame(0, 5, 5, 1), phase: 'hover' as const });
    s1.dispatch({ kind: 'semantic', action: 'tap', timeStamp: 10, isTrusted: true });
    s1.dispatch({ kind: 'semantic', action: 'tap', timeStamp: 20, isTrusted: true });
    expect(semLog.filter((e) => e === 'tap-sem:ended:sem-tap')).toHaveLength(2);
    s1.dispose();
  });

  it('evaluates shouldInterceptWheel across repeated simultaneous streams and active race peers', () => {
    const hoverLive = makeStubRecognizer('hover-sem', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'hover' ? { state: 'began', payload: 'h' } : { state: 'unchanged' }),
    });
    const wheelRec = makeStubRecognizer('wheel-sim', {
      shouldInterceptWheel: () => 'intercept',
      onFrame: (f) => {
        if (f.kind !== 'indirect' || f.modality !== 'scroll') return { state: 'unchanged' };
        if (f.phase === 'start') return { state: 'began', payload: 'w' };
        if (f.phase === 'end') return { state: 'ended', payload: 'w' };
        return { state: 'changed', payload: 'w' };
      },
    });
    const s2 = new GestureSession({ gestures: simultaneous(hoverLive, wheelRec) });
    s2.dispatch({ ...makeDownFrame(0, 5, 5, 1), phase: 'hover' as const });
    const wStart = {
      kind: 'indirect' as const,
      modality: 'scroll' as const,
      phase: 'start' as const,
      deltaX: 0,
      deltaY: 10,
      x: 5,
      y: 5,
      isMomentum: false,
      isDiscrete: false,
      modifiers: 0,
      timeStamp: 10,
      isTrusted: true,
    };
    expect(s2.shouldInterceptWheel(wStart)).toBe('intercept');
    s2.dispatch(wStart);
    s2.dispatch({ ...wStart, phase: 'end', timeStamp: 20 });
    expect(s2.shouldInterceptWheel({ ...wStart, timeStamp: 30 })).toBe('intercept');
    s2.dispose();

    const activePan = makeStubRecognizer('active-pan', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'down' ? { state: 'began', payload: 'p' } : { state: 'unchanged' }),
    });
    const s2Race = new GestureSession({ gestures: race(activePan, wheelRec) });
    s2Race.dispatch(makeDownFrame(0, 5, 5, 1));
    expect(s2Race.shouldInterceptWheel(wStart)).toBe('passthrough');
    s2Race.dispose();
  });

  it('relocks sequence steps cleanly after finishing while a simultaneous hover recognizer is live', () => {
    const hoverLive = makeStubRecognizer('hover-sem', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'hover' ? { state: 'began', payload: 'h' } : { state: 'unchanged' }),
    });
    const seqLog: string[] = [];
    const seqHold = makeStubRecognizer('seq-hold', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'down') return { state: 'began', payload: 'h' };
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'ended', payload: 'h' };
        return { state: 'unchanged' };
      },
    });
    const seqPan = makeStubRecognizer('seq-pan', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'move') return { state: 'began', payload: 'p' };
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'ended', payload: 'p' };
        return { state: 'unchanged' };
      },
    });
    const s3 = new GestureSession({
      gestures: simultaneous(sequence(seqHold, seqPan), hoverLive),
      onEmit: (ev) => seqLog.push(`${ev.recognizerId}:${ev.state}`),
    });
    s3.dispatch({ ...makeDownFrame(0, 5, 5, 1), phase: 'hover' as const });
    const dA = makeDownFrame(10, 5, 5, 2);
    s3.dispatch(dA);
    s3.dispatch({ ...dA, phase: 'move', timeStamp: 20 });
    s3.dispatch({ ...dA, phase: 'up', timeStamp: 30, active: [], changed: dA.active });
    // After Stroke 1 finishes, seqPan must be relocked so a bare move without seqHold does not fire seqPan
    seqLog.length = 0;
    const dB = makeDownFrame(40, 10, 10, 3);
    s3.dispatch({ ...dB, phase: 'move', timeStamp: 45 });
    expect(seqLog).toEqual([]);
    s3.dispose();

    const stepLog: string[] = [];
    const stepTap = makeStubRecognizer('step-tap', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'up' ? { state: 'ended', payload: 't' } : { state: 'unchanged' }),
    });
    const stepPan = makeStubRecognizer('step-pan', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'move') return { state: 'began', payload: 'p' };
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'ended', payload: 'p' };
        return { state: 'unchanged' };
      },
    });
    const s3b = new GestureSession({
      gestures: simultaneous(sequence(stepTap, stepPan), hoverLive),
      onEmit: (ev) => stepLog.push(`${ev.recognizerId}:${ev.state}`),
    });
    s3b.dispatch({ ...makeDownFrame(0, 5, 5, 1), phase: 'hover' as const });
    const st1 = makeDownFrame(10, 5, 5, 2);
    s3b.dispatch(st1);
    s3b.dispatch({ ...st1, phase: 'up', timeStamp: 20, active: [], changed: st1.active });
    const st2 = makeDownFrame(30, 5, 5, 3);
    s3b.dispatch(st2);
    s3b.dispatch({ ...st2, phase: 'move', timeStamp: 40 });
    s3b.dispatch({ ...st2, phase: 'up', timeStamp: 50, active: [], changed: st2.active });
    // Stroke 3: stepTap must be unlocked again (and stepPan relocked)
    stepLog.length = 0;
    const st3 = makeDownFrame(60, 5, 5, 4);
    s3b.dispatch(st3);
    s3b.dispatch({ ...st3, phase: 'up', timeStamp: 70, active: [], changed: st3.active });
    expect(stepLog).toEqual(['step-tap:ended']);
    s3b.dispose();
  });

  it('flushes deferred exclusive results from an earlier stroke when a competing race peer wins', () => {
    const raceClock = createManualClock(0);
    const raceLog: string[] = [];
    const panRace = makeStubRecognizer('pan-race', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'move' ? { state: 'began', payload: 'drag' } : { state: 'unchanged' }),
    });
    const dblRace = makeStubRecognizer('dbl-race', {
      onFrame: (f, ctx) => {
        if (f.kind === 'direct' && f.phase === 'up') ctx.scheduleTimer(300);
        return { state: 'possible' };
      },
      onTimer: () => ({ state: 'failed' }),
    });
    const sglRace = makeStubRecognizer('sgl-race', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'up' ? { state: 'ended', payload: 'tap1' } : { state: 'possible' }),
    });
    const s4 = new GestureSession({
      clock: raceClock,
      gestures: [panRace, exclusive(dblRace, sglRace)],
      onEmit: (ev) => raceLog.push(`${ev.recognizerId}:${ev.state}`),
    });
    const r1 = makeDownFrame(0, 0, 0, 1);
    s4.dispatch(r1);
    s4.dispatch({ ...r1, phase: 'up', timeStamp: 20, active: [], changed: r1.active });
    expect(raceLog).toEqual([]); // deferred behind dblRace
    const r2 = makeDownFrame(80, 0, 0, 2);
    s4.dispatch(r2);
    s4.dispatch({ ...r2, phase: 'move', timeStamp: 96 });
    expect(raceLog).toEqual(['sgl-race:ended', 'pan-race:began']);
    s4.dispose();
  });

  it('notifies onPolicyChange once with the new policy when updateOptions replaces the gesture tree', () => {
    const policyEvents: Array<{ readonly claimPanX?: boolean; readonly claimPanY?: boolean; readonly deferTouch?: boolean }> = [];
    const holdPol = makeStubRecognizer('hp', {
      policy: {},
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'down' ? { state: 'began', payload: 'h' } : { state: 'unchanged' }),
    });
    const panXPol = makeStubRecognizer('px', { policy: { claimPanX: true }, onFrame: () => ({ state: 'idle' }) });
    const panYPol = makeStubRecognizer('py', { policy: { claimPanY: true }, onFrame: () => ({ state: 'idle' }) });
    const s5 = new GestureSession({
      gestures: [sequence(holdPol, panXPol)],
      onPolicyChange: (p) => policyEvents.push(p),
    });
    // Unlock successor so #hasUnlockedSuccessor is true before topology swap
    s5.dispatch(makeDownFrame(0, 0, 0, 1));
    policyEvents.length = 0;
    s5.updateOptions({ gestures: [panYPol] });
    expect(policyEvents).toHaveLength(1);
    expect(policyEvents[0]?.claimPanY).toBe(true);
    expect(policyEvents[0]?.deferTouch).toBeUndefined();
    s5.dispose();
  });

  it('revives competing peers in race() after a prior stroke ended while simultaneous hover stays live', () => {
    const hoverLive = makeStubRecognizer('hover', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'hover' ? { state: 'began', payload: 'h' } : { state: 'unchanged' }),
    });
    const log: string[] = [];
    const pan = makeStubRecognizer('pan', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'move') return { state: 'began', payload: 'drag' };
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'failed' };
        return f.kind === 'direct' && f.phase === 'down' ? { state: 'possible' } : { state: 'unchanged' };
      },
    });
    const tap = makeStubRecognizer('tap', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'ended', payload: 'tap' };
        return f.kind === 'direct' && f.phase === 'down' ? { state: 'possible' } : { state: 'unchanged' };
      },
    });
    const session = new GestureSession({
      gestures: simultaneous(hoverLive, race(pan, tap)),
      onEmit: (ev) => log.push(`${ev.recognizerId}:${ev.state}`),
    });
    session.dispatch({ ...makeDownFrame(0, 5, 5, 1), phase: 'hover' as const });
    const c1 = makeDownFrame(10, 5, 5, 2);
    session.dispatch(c1);
    session.dispatch({ ...c1, phase: 'up', timeStamp: 20, active: [], changed: c1.active });
    expect(log).toContain('tap:ended');

    // Second stroke drag should revive pan even though tap ended on the first stroke
    const c2 = makeDownFrame(30, 5, 5, 3);
    session.dispatch(c2);
    session.dispatch({ ...c2, phase: 'move', timeStamp: 40 });
    expect(log).toContain('pan:began');
    session.dispose();
  });

  it('intercepts wheel on tick 1 after a tap ends while simultaneous hover stays live', () => {
    const hoverLive = makeStubRecognizer('hover', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'hover' ? { state: 'began', payload: 'h' } : { state: 'unchanged' }),
    });
    const tap = makeStubRecognizer('tap', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'ended', payload: 'tap' };
        return f.kind === 'direct' && f.phase === 'down' ? { state: 'possible' } : { state: 'unchanged' };
      },
    });
    const wheel = makeStubRecognizer('wheel', {
      shouldInterceptWheel: () => 'intercept',
      onFrame: (f) => (f.kind === 'indirect' && f.modality === 'scroll' ? { state: 'began', payload: 'w' } : { state: 'failed' }),
    });
    const session = new GestureSession({ gestures: simultaneous(hoverLive, race(wheel, tap)) });
    session.dispatch({ ...makeDownFrame(0, 5, 5, 1), phase: 'hover' as const });
    const tDown = makeDownFrame(10, 5, 5, 2);
    session.dispatch(tDown);
    session.dispatch({ ...tDown, phase: 'up', timeStamp: 20, active: [], changed: tDown.active });
    expect(
      session.shouldInterceptWheel({
        kind: 'indirect',
        modality: 'scroll',
        phase: 'start',
        deltaX: 0,
        deltaY: 12,
        x: 5,
        y: 5,
        isMomentum: false,
        isDiscrete: false,
        modifiers: 0,
        timeStamp: 30,
        isTrusted: true,
      }),
    ).toBe('intercept');
    session.dispose();
  });

  it('clears untrusted taint on idle slots after a one-shot semantic nudge while simultaneous hover is live', () => {
    const hoverLive = makeStubRecognizer('hover', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'hover' ? { state: 'began', payload: 'h' } : { state: 'unchanged' }),
    });
    const trustedFlags: boolean[] = [];
    const nudger = makeStubRecognizer('nudger', {
      onFrame: (f) => {
        if (f.kind === 'semantic' && f.action === 'nudge') return { state: 'changed', payload: 'n' };
        if (f.kind === 'direct' && f.phase === 'move') return { state: 'began', payload: 'd' };
        return f.kind === 'direct' && f.phase === 'down' ? { state: 'possible' } : { state: 'unchanged' };
      },
    });
    const session = new GestureSession({
      gestures: simultaneous(hoverLive, nudger),
      onEmit: (ev) => {
        if (ev.recognizerId === ('nudger' as unknown)) trustedFlags.push(ev.isTrusted);
      },
    });
    session.dispatch({ ...makeDownFrame(0, 5, 5, 1), phase: 'hover' as const });
    session.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 10, deltaY: 0, timeStamp: 10, isTrusted: false });
    session.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 10, deltaY: 0, timeStamp: 20, isTrusted: true });
    expect(trustedFlags).toEqual([false, true]);
    session.dispose();
  });

  it('does not flush onRequestCapture for an already-ended deferred gesture in exclusive()', () => {
    const captures: unknown[] = [];
    const emitted: string[] = [];
    const blocker = makeStubRecognizer('blocker', {
      onFrame: (f, ctx) => {
        if (f.kind === 'direct' && f.phase === 'down') {
          ctx.scheduleTimer(200);
          return { state: 'possible' };
        }
        return { state: 'unchanged' };
      },
      onTimer: () => ({ state: 'failed' }),
    });
    const follower = makeStubRecognizer('follower', {
      onFrame: (f, ctx) => {
        if (f.kind !== 'direct') return { state: 'unchanged' };
        if (f.phase === 'move') {
          const active = f.active[0];
          if (active) ctx.requestCapture(active.epoch);
          return { state: 'began', payload: 'go' };
        }
        if (f.phase === 'up') return { state: 'ended', payload: 'done' };
        return { state: 'possible' };
      },
    });
    const clock = createManualClock(0);
    const session = new GestureSession({
      gestures: exclusive(blocker, follower),
      clock,
      onRequestCapture: (ep) => captures.push(ep),
      onEmit: (ev) => emitted.push(`${ev.recognizerId}:${ev.state}`),
    });
    const downF = makeDownFrame(0, 10, 10, 1);
    session.dispatch(downF);
    session.dispatch({ ...downF, phase: 'move', timeStamp: 16 });
    session.dispatch({ ...downF, phase: 'up', active: [], timeStamp: 32 });
    expect(emitted).toEqual([]);
    expect(captures).toEqual([]);
    clock.advance(250);
    expect(emitted).toEqual(['follower:began', 'follower:ended']);
    expect(captures).toEqual([]);
    session.dispose();
  });

  it('keeps a queued exclusive() slot blocked when a semantic changed frame arrives while blocker is possible', () => {
    const events: string[] = [];
    const blocker = makeStubRecognizer('blocker', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'down' ? { state: 'possible' } : { state: 'unchanged' }),
    });
    const follower = makeStubRecognizer('follower', {
      onFrame: (f) => {
        if (f.kind === 'semantic' && f.action === 'nudge') return { state: 'changed', payload: 'nudge' };
        if (f.kind === 'direct' && f.phase === 'move') return { state: 'began', payload: 'drag' };
        return f.kind === 'direct' && f.phase === 'down' ? { state: 'possible' } : { state: 'unchanged' };
      },
    });
    const session = new GestureSession({
      gestures: exclusive(blocker, follower),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}`),
    });
    const down = makeDownFrame(0, 10, 10, 1);
    session.dispatch(down);
    session.dispatch({ ...down, phase: 'move', timeStamp: 16 }); // follower began -> queued behind possible blocker
    session.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 10, deltaY: 0, timeStamp: 20, isTrusted: true });
    expect(events).toEqual([]);
    expect(session.isActive).toBe(false);
    session.dispose();
  });

  it('calls reset() on ended slots during cancelAll() when a simultaneous sibling is still live', () => {
    let endedResets = 0;
    const endedRec = makeStubRecognizer('endedRec', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'ended', payload: 'done' };
        return f.kind === 'direct' && f.phase === 'down' ? { state: 'possible' } : { state: 'unchanged' };
      },
      reset: () => {
        endedResets++;
      },
    });
    const hoverLive = makeStubRecognizer('hover', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'hover' ? { state: 'began', payload: 'h' } : { state: 'unchanged' }),
    });
    const session = new GestureSession({ gestures: simultaneous(hoverLive, endedRec) });
    session.dispatch({ ...makeDownFrame(0, 5, 5, 1), phase: 'hover' as const });
    const down = makeDownFrame(10, 5, 5, 2);
    session.dispatch(down);
    session.dispatch({ ...down, phase: 'up', active: [], timeStamp: 20 });
    endedResets = 0;

    session.cancelAll('window-blur');
    expect(endedResets).toBe(1);
    session.dispose();
  });

  it('keeps a sequence() successor unlocked when a simultaneous peer timer expires during the inter-stroke gap', () => {
    const clock = createManualClock(0);
    const events: string[] = [];
    const dbl = makeStubRecognizer('dbl', {
      onFrame: (f, ctx) => {
        if (f.kind === 'direct' && f.phase === 'up') {
          ctx.scheduleTimer(300);
          return { state: 'possible' };
        }
        return f.kind === 'direct' && f.phase === 'down' ? { state: 'possible' } : { state: 'unchanged' };
      },
      onTimer: () => ({ state: 'failed' }),
    });
    const single = makeStubRecognizer('single', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'ended', payload: 'tap' };
        return f.kind === 'direct' && f.phase === 'down' ? { state: 'possible' } : { state: 'unchanged' };
      },
    });
    const drag = makeStubRecognizer('drag', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'move') return { state: 'began', payload: 'go' };
        return f.kind === 'direct' && f.phase === 'down' ? { state: 'possible' } : { state: 'unchanged' };
      },
    });

    const session = new GestureSession({
      clock,
      gestures: simultaneous(dbl, sequence(single, drag)),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}`),
    });

    // Stroke 1: single ends (unlocks drag) while dbl schedules a 300ms inter-tap timer
    const d1 = makeDownFrame(0, 10, 10, 1);
    session.dispatch(d1);
    session.dispatch({ ...d1, phase: 'up', active: [], timeStamp: 16 });
    expect(events).toEqual(['single:ended']);

    // Inter-stroke gap: dbl's timer expires and fails before Stroke 2 starts
    clock.advance(300);

    // Stroke 2: drag must still be unlocked and recognize
    const d2 = makeDownFrame(350, 10, 10, 2);
    session.dispatch(d2);
    session.dispatch({ ...d2, phase: 'move', timeStamp: 366 });
    expect(events).toEqual(['single:ended', 'drag:began']);
    session.dispose();
  });

  it('preserves cumulative semantic state on idle slots, ignores phaseless resets during active direct strokes, and guards #commitQueue i===0 terminal cancels', async () => {
    const core = await import('../src/index.js');
    expect(typeof core.asSurfaceId).toBe('function');
    expect(typeof core.asTimerId).toBe('function');
    expect(core.asSurfaceId(7)).toBe(7);
    expect(core.asTimerId(3)).toBe(3);

    // 1. Semantic action when idle must NOT call reset() on already-idle slots (preserves cumulative semantic state)
    let resets = 0;
    const semanticRec = makeStubRecognizer('sem', {
      reset: () => { resets++; },
      onFrame: (f) => (f.kind === 'semantic' && f.action === 'nudge' ? { state: 'changed', payload: f.deltaX } : { state: 'idle' }),
    });
    const s1 = new GestureSession({ gestures: semanticRec });
    s1.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 10, deltaY: 0, timeStamp: 10, isTrusted: true });
    expect(resets).toBe(0);
    s1.dispose();

    // 2. Re-entrant terminal cancel before deferred queue item 0 commits stops stale emission
    const seen: string[] = [];
    const s3Ref: { current?: GestureSession } = {};
    const peer = makeStubRecognizer('peer', {
      onFrame: (f, ctx) => {
        if (f.kind === 'direct' && f.phase === 'down') {
          ctx.scheduleTimer(100);
          return { state: 'possible' };
        }
        return { state: 'unchanged' };
      },
      onCancel: () => {
        s3Ref.current?.dispatch({ ...makeDownFrame(20, 10, 10, 1), phase: 'cancel', active: [] });
      },
    });
    const hi2 = makeStubRecognizer('hi2', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'move' ? { state: 'failed' } : { state: 'possible' }),
    });
    const lo2 = makeStubRecognizer('lo2', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'down') return { state: 'began', payload: 'b' };
        if (f.kind === 'direct' && f.phase === 'move') return { state: 'changed', payload: 'c' };
        if (f.kind === 'direct' && f.phase === 'cancel') return { state: 'cancelled' };
        return { state: 'possible' };
      },
    });
    const s3 = new GestureSession({
      clock: createManualClock(0),
      gestures: simultaneous(
        makeStubRecognizer('keeper', {
          onFrame: (f) => (f.kind === 'direct' && f.phase === 'down' ? { state: 'began', payload: 'k' } : { state: 'unchanged' }),
        }),
        race(peer, exclusive(hi2, lo2)),
      ),
      onEmit: (ev) => seen.push(`${ev.recognizerId}:${ev.state}`),
    });
    s3Ref.current = s3;
    s3.dispatch(makeDownFrame(0, 10, 10, 1));
    s3.dispatch({ ...makeDownFrame(16, 10, 10, 1), phase: 'move' });
    expect(seen).not.toContain('lo2:began');
    s3.dispose();
  });

  it('keeps sequence() successor unlocked when a simultaneous sibling commits on the same up frame', () => {
    const events: string[] = [];
    const t1 = makeStubRecognizer('t1', {
      onFrame: (f) =>
        f.kind === 'direct' ? (f.phase === 'up' ? { state: 'ended', payload: 't1' } : { state: 'possible' }) : { state: 'idle' },
    });
    const p2 = makeStubRecognizer('p2', {
      onActivate: () => events.push('p2:unlocked'),
      onFrame: (f) => {
        if (f.kind === 'direct') {
          events.push(`p2:${f.phase}`);
          return { state: 'possible' };
        }
        return { state: 'idle' };
      },
    });
    const t3 = makeStubRecognizer('t3', {
      onFrame: (f) =>
        f.kind === 'direct' ? (f.phase === 'up' ? { state: 'ended', payload: 't3' } : { state: 'possible' }) : { state: 'idle' },
    });

    const session = new GestureSession({
      gestures: simultaneous(sequence(t1, p2), t3),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}`),
    });

    session.dispatch(makeDownFrame(0, 10, 10, 1));
    session.dispatch({ ...makeDownFrame(16, 10, 10, 1), phase: 'up', active: [] });
    session.dispatch(makeDownFrame(32, 10, 10, 2));

    expect(events).toContain('t1:ended');
    expect(events).toContain('p2:unlocked');
    expect(events).toContain('t3:ended');
    expect(events).toContain('p2:down');
    session.dispose();
  });

  it('keeps sequence() successor unlocked when an unrelated sequence component commits on the same up frame', () => {
    const events: string[] = [];
    const t1 = makeStubRecognizer('t1', {
      onFrame: (f) =>
        f.kind === 'direct' ? (f.phase === 'up' ? { state: 'ended', payload: 't1' } : { state: 'possible' }) : { state: 'idle' },
    });
    const p2 = makeStubRecognizer('p2', {
      onActivate: () => events.push('p2:unlocked'),
      onFrame: (f) => {
        if (f.kind === 'direct') {
          events.push(`p2:${f.phase}`);
          return { state: 'possible' };
        }
        return { state: 'idle' };
      },
    });
    const h3 = makeStubRecognizer('h3', {
      onFrame: (f) => {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (f.phase === 'move') return { state: 'began', payload: 'h3' };
        if (f.phase === 'up') return { state: 'ended', payload: 'h3' };
        return { state: 'possible' };
      },
    });
    const t4 = makeStubRecognizer('t4', {
      onFrame: (f) =>
        f.kind === 'direct' ? (f.phase === 'up' ? { state: 'ended', payload: 't4' } : { state: 'possible' }) : { state: 'idle' },
    });

    const session = new GestureSession({
      gestures: simultaneous(sequence(t1, p2), sequence(h3, t4)),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}`),
    });
    session.dispatch(makeDownFrame(0, 10, 10, 1));
    session.dispatch({ ...makeDownFrame(16, 20, 10, 1), phase: 'move' });
    session.dispatch({ ...makeDownFrame(32, 20, 10, 1), phase: 'up', active: [] });
    session.dispatch(makeDownFrame(48, 10, 10, 2));

    expect(events).toContain('t1:ended');
    expect(events).toContain('p2:unlocked');
    expect(events).toContain('t4:ended');
    expect(events).toContain('p2:down');
    session.dispose();
  });

  it('guards #bindPlan against re-entrant updateOptions inside oldLeaf.onDispose', () => {
    const log: string[] = [];
    const mk = (name: string, onDispose?: () => void): Recognizer<unknown> => ({
      ...makeStubRecognizer(name, {
        onFrame: () => ({ state: 'idle' }),
      }),
      onDispose: () => {
        log.push(`${name}:disposed`);
        onDispose?.();
      },
      onMetricsChange: () => {
        log.push(`${name}:metrics`);
      },
    });
    const ref: { session?: GestureSession } = {};
    const leafB = mk('B');
    const leafE = mk('E');
    const leafA = mk('A', () => {
      ref.session?.updateOptions({ gestures: [leafB, leafE] });
    });
    const leafC = mk('C');
    const leafD = mk('D');
    const session = new GestureSession({ gestures: [leafA, leafB] });
    ref.session = session;
    log.length = 0;

    session.updateOptions({ gestures: [leafC, leafD] });
    expect(log).not.toContain('B:disposed');
    expect(log.filter((entry) => entry === 'B:metrics')).toHaveLength(1);
    expect(log.filter((entry) => entry === 'E:metrics')).toHaveLength(1);
    session.dispose();
  });

  it('suppresses intermediate ctx.syncPolicy() notifications during updateOptions teardown', () => {
    const policyCalls: number[] = [];
    const mkPolicyStub = (id: string) => {
      let lastCtx: { syncPolicy?: () => void } | undefined;
      return makeStubRecognizer(id, {
        policy: { claimPanX: true },
        onFrame(f, ctx) {
          lastCtx = ctx;
          if (f.kind === 'direct' && f.phase === 'down') return { state: 'possible' };
          return { state: 'unchanged' };
        },
        onCancel() {
          lastCtx?.syncPolicy?.();
        },
      });
    };
    const session = new GestureSession({
      gestures: [mkPolicyStub('p1')],
      onPolicyChange: () => policyCalls.push(1),
    });
    session.dispatch(makeDownFrame(0, 50, 50, 1));
    policyCalls.length = 0;

    // Non-preserving topology change cancels p1 -> calls ctx.syncPolicy() inside onCancel
    session.updateOptions({ gestures: [simultaneous(mkPolicyStub('p1'), mkPolicyStub('p2'))] });
    expect(policyCalls).toHaveLength(1);
    session.dispose();
  });

  it('clears stale deferred queue and timers when a possible slot returns idle', () => {
    const clock = createManualClock(0);
    const events: string[] = [];
    let timerFired = false;
    let blockerDone = false;
    let followerResetToIdle = false;
    const blocker = makeStubRecognizer('blocker', {
      onFrame(f) {
        if (f.kind !== 'direct') return { state: 'idle' };
        return blockerDone ? { state: 'failed' } : { state: 'possible' };
      },
    });
    const follower = makeStubRecognizer('follower', {
      onFrame(f, ctx) {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (f.phase === 'down') {
          ctx.scheduleTimer(100);
          return { state: 'began', payload: 'stale' };
        }
        if (f.phase === 'move' && !followerResetToIdle) {
          followerResetToIdle = true;
          return { state: 'idle' };
        }
        return { state: 'idle' };
      },
      onTimer() {
        timerFired = true;
        return { state: 'failed' };
      },
    });
    const session = new GestureSession({
      clock,
      gestures: exclusive(blocker, follower),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}`),
    });
    session.dispatch(makeDownFrame(0, 10, 10, 1));
    session.dispatch({ ...makeDownFrame(16, 20, 10, 1), phase: 'move' });
    blockerDone = true;
    session.dispatch({ ...makeDownFrame(32, 30, 10, 1), phase: 'move' });
    clock.advance(200);
    expect(events).toEqual([]);
    expect(timerFired).toBe(false);
    session.dispose();
  });

  it('resets idle after a wheel momentum-stop emits ended on phase move', () => {
    const events: string[] = [];
    let active = false;
    const wheelStub = makeStubRecognizer('wheel', {
      onFrame(f) {
        if (f.kind !== 'indirect' || f.modality !== 'scroll') return { state: 'idle' };
        if (f.isMomentum) {
          active = false;
          return { state: 'ended', payload: 'stop' };
        }
        if (!active || f.phase === 'start') {
          active = true;
          return { state: 'began', payload: 'start' };
        }
        return { state: 'changed', payload: 'move' };
      },
    });
    const session = new GestureSession({
      gestures: [wheelStub],
      onEmit: (ev) => events.push(`${ev.state}`),
    });
    const base = { kind: 'indirect' as const, modality: 'scroll' as const, x: 50, y: 50, modifiers: 0, isDiscrete: false, isTrusted: true };
    session.dispatch({ ...base, phase: 'start', deltaX: 12, deltaY: 0, isMomentum: false, timeStamp: 10 });
    session.dispatch({ ...base, phase: 'move', deltaX: 12, deltaY: 0, isMomentum: false, timeStamp: 20 });
    session.dispatch({ ...base, phase: 'move', deltaX: 8, deltaY: 0, isMomentum: true, timeStamp: 30 });
    expect(events).toEqual(['began', 'changed', 'ended']);

    events.length = 0;
    // Follow-up wheel move without explicit start must still begin cleanly
    session.dispatch({ ...base, phase: 'move', deltaX: 14, deltaY: 0, isMomentum: false, timeStamp: 100 });
    expect(events).toContain('began');
    session.dispose();
  });

  it('keeps pending simultaneous sequence predecessors unlocked until their timer fires, then re-locks them', () => {
    const clock = createManualClock(0);
    const events: string[] = [];
    let timerFired = false;
    let pendingCalledOnStroke2 = false;
    let stroke = 1;

    const tapLike = makeStubRecognizer('tap-like', {
      onFrame(f) {
        if (f.kind !== 'direct') return { state: 'idle' };
        return f.phase === 'up' ? { state: 'ended', payload: 'tap1' } : { state: 'possible' };
      },
    });
    const pendingTimer = makeStubRecognizer('pending-timer', {
      onFrame(f, ctx) {
        if (stroke === 2) pendingCalledOnStroke2 = true;
        if (f.kind !== 'direct') return { state: 'idle' };
        if (f.phase === 'up') {
          ctx.scheduleTimer(200);
          return { state: 'possible' };
        }
        return { state: 'possible' };
      },
      onTimer() {
        timerFired = true;
        return { state: 'failed' };
      },
    });
    const step2 = makeStubRecognizer('step-2', {
      onFrame(f) {
        if (f.kind !== 'direct') return { state: 'idle' };
        return f.phase === 'down' ? { state: 'began', payload: 's2' } : { state: 'possible' };
      },
    });

    const session = new GestureSession({
      clock,
      gestures: sequence(simultaneous(tapLike, pendingTimer), step2),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}`),
    });

    session.dispatch(makeDownFrame(0));
    session.dispatch({ ...makeDownFrame(20), phase: 'up', active: [] });
    clock.advance(250);
    expect(timerFired).toBe(true);

    stroke = 2;
    session.dispatch(makeDownFrame(300));
    expect(pendingCalledOnStroke2).toBe(false);
    expect(events).toEqual(['tap-like:ended', 'step-2:began']);
    session.dispose();
  });

  it('commits a completed historical-end winner before flushing a competing Stroke-2 queue', () => {
    const clock = createManualClock(0);
    const events: string[] = [];
    let failX = false;
    let stroke = 1;

    const X = makeStubRecognizer('X', {
      onFrame: (f, ctx) => {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (f.phase === 'up') {
          ctx.scheduleTimer(300);
          return { state: 'possible' };
        }
        if (f.phase === 'move') return failX ? { state: 'failed' } : { state: 'possible' };
        return { state: 'possible' };
      },
      onTimer: () => ({ state: 'failed' }),
    });
    const W = makeStubRecognizer('W', {
      onFrame: (f) => {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (stroke === 1 && f.phase === 'up') return { state: 'ended', payload: 'w-end' };
        return { state: 'idle' };
      },
    });
    const F = makeStubRecognizer('F', {
      onFrame: (f) => {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (stroke === 1 && f.phase === 'up') return { state: 'ended', payload: 'f-end' };
        return { state: 'idle' };
      },
    });
    const G = makeStubRecognizer('G', {
      onFrame: (f) => {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (stroke === 2 && f.phase === 'down') return { state: 'began', payload: 'g-start' };
        return { state: 'idle' };
      },
    });

    const session = new GestureSession({
      clock,
      gestures: exclusive(X, race(W, exclusive(F, G))),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}`),
    });

    // Stroke 1: X schedules timer and stays possible; W and F both complete and queue as historical ends
    session.dispatch(makeDownFrame(0));
    session.dispatch({ ...makeDownFrame(20), phase: 'up', active: [] });

    // Stroke 2: G emits began blocked by X and F; X then fails -> W commits BEFORE G flushes
    stroke = 2;
    session.dispatch(makeDownFrame(50));
    failX = true;
    session.dispatch({ ...makeDownFrame(60), phase: 'move' });

    expect(events).toEqual(['W:ended', 'G:began']);
    session.dispose();
  });

  it('keeps later-slot simultaneous sequence predecessors unlocked for the rest of the frame when an earlier sibling ends', () => {
    const clock = createManualClock(0);
    let timerFired = false;
    const tapLike = makeStubRecognizer('tap-like', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'up' ? { state: 'ended', payload: 't' } : { state: 'possible' }),
    });
    const pendingOnUp = makeStubRecognizer('pending-on-up', {
      onFrame: (f, ctx) => {
        if (f.kind === 'direct' && f.phase === 'up') {
          ctx.scheduleTimer(200);
          return { state: 'possible' };
        }
        return { state: 'idle' };
      },
      onTimer: () => {
        timerFired = true;
        return { state: 'failed' };
      },
    });
    const step2 = makeStubRecognizer('step-2', {
      onFrame: () => ({ state: 'idle' }),
    });

    const session = new GestureSession({
      clock,
      gestures: sequence(simultaneous(tapLike, pendingOnUp), step2),
    });
    session.dispatch(makeDownFrame(0));
    session.dispatch({ ...makeDownFrame(20), phase: 'up', active: [] });
    clock.advance(250);
    expect(timerFired).toBe(true);
    session.dispose();
  });

  it('clears #untrusted when a possible slot returns idle', () => {
    const trustedFlags: boolean[] = [];
    let phaseStep = 0;
    const rec = makeStubRecognizer('r', {
      onFrame: () => {
        phaseStep++;
        if (phaseStep === 1) return { state: 'possible' };
        if (phaseStep === 2) return { state: 'idle' };
        return { state: 'began', payload: 'ok' };
      },
    });
    const session = new GestureSession({
      gestures: [rec],
      onEmit: (ev) => trustedFlags.push(ev.isTrusted),
    });
    session.dispatch({ ...makeDownFrame(0), isTrusted: false });
    session.dispatch({ ...makeDownFrame(10), phase: 'move', isTrusted: true });
    // Non-fresh trusted move while idle does not run resetUnblockedDone
    session.dispatch({ ...makeDownFrame(20), phase: 'move', isTrusted: true });
    expect(trustedFlags).toEqual([true]);
    session.dispose();
  });

  it('commits and relocks deferred exclusive predecessor when sequence peer fails on a non-end frame', () => {
    const clock = createManualClock(0);
    const events: string[] = [];
    const policySnapshots: Array<{ claimPanX: boolean; claimPanY: boolean }> = [];
    const recD = makeStubRecognizer('D', {
      onFrame: (frame, ctx) => {
        if (frame.kind === 'direct' && frame.phase === 'down') {
          ctx.scheduleTimer(300);
          return { state: 'possible' };
        }
        if (frame.kind === 'indirect' && frame.phase === 'move') {
          return { state: 'failed' };
        }
        return { state: 'possible' };
      },
    });
    const recA = makeStubRecognizer('A', {
      policy: { claimPanX: true },
      onFrame: (frame) => {
        if (frame.kind === 'direct' && frame.phase === 'down') {
          return { state: 'ended', payload: 'a' };
        }
        return { state: 'idle' };
      },
    });
    const recC = makeStubRecognizer('C', {
      policy: { claimPanY: true },
      onFrame: (frame) => (frame.kind === 'direct' && frame.phase === 'down' ? { state: 'ended', payload: 'c' } : { state: 'idle' }),
    });

    const session = new GestureSession({
      clock,
      gestures: sequence(exclusive(recD, recA), recC),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}`),
      onPolicyChange: (policy) => {
        policySnapshots.push({ claimPanX: Boolean(policy.claimPanX), claimPanY: Boolean(policy.claimPanY) });
      },
    });

    // Stroke 1: D stays possible (with active timer), A ends (deferred behind D)
    session.dispatch(makeDownFrame(0));
    session.dispatch({ ...makeDownFrame(10), phase: 'up', active: [] });
    expect(events).toEqual([]);

    // Non-end indirect move fails D -> A commits deferred ended and unlocks C,
    // and A must be relocked inside #unlockSuccessors (before #maybeResetIdle runs).
    session.dispatch({
      kind: 'indirect',
      modality: 'scroll',
      phase: 'move',
      x: 0,
      y: 0,
      deltaX: 1,
      deltaY: 0,
      isDiscrete: false,
      isMomentum: false,
      modifiers: 0,
      isTrusted: true,
      timeStamp: 20,
    });
    expect(events).toEqual(['A:ended']);
    expect(policySnapshots.some((p) => p.claimPanY && !p.claimPanX)).toBe(true);
    expect(policySnapshots.some((p) => p.claimPanY && p.claimPanX)).toBe(false);

    // Stroke 2: C is unlocked; A must NOT fire again while C runs on Stroke 2.
    session.dispatch(makeDownFrame(40));
    session.dispatch({ ...makeDownFrame(50), phase: 'up', active: [] });
    expect(events).toEqual(['A:ended', 'C:ended']);
    session.dispose();
  });

  it('does not wipe a re-entrant dispatch started inside onEnd during #commitQueue', () => {
    const clock = createManualClock(0);
    const events: string[] = [];
    let reentered = false;
    let timerId: TimerId | undefined;
    const recD = makeStubRecognizer('D', {
      onFrame: (frame, ctx) => {
        if (frame.kind === 'direct' && frame.phase === 'down') {
          if (reentered) return { state: 'idle' };
          if (timerId === undefined) timerId = ctx.scheduleTimer(300);
          return { state: 'possible' };
        }
        return !reentered && timerId !== undefined ? { state: 'possible' } : { state: 'idle' };
      },
      onTimer: () => ({ state: 'failed' }),
    });
    const recA = makeStubRecognizer('A', {
      onFrame: (frame) => {
        if (frame.kind === 'direct' && frame.phase === 'down') {
          return { state: reentered ? 'began' : 'ended', payload: reentered ? 'stroke-2' : 'stroke-1' };
        }
        if (reentered && frame.kind === 'direct' && frame.phase === 'move') {
          return { state: 'changed', payload: 'stroke-2-move' };
        }
        return { state: 'idle' };
      },
      handlers: {
        onEnd: () => {
          if (!reentered) {
            reentered = true;
            session.dispatch(makeDownFrame(310));
          }
        },
      },
    });

    const session = new GestureSession({
      clock,
      gestures: exclusive(recD, recA),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}:${String(ev.payload)}`),
    });

    session.dispatch(makeDownFrame(0));
    session.dispatch({ ...makeDownFrame(10), phase: 'up', active: [] });
    // Increment #strokeEpoch to 2 so Stroke 1's queued ended is genuinely historicalEnd === true
    session.dispatch(makeDownFrame(20));
    clock.advance(300);
    // Stroke 2 began must stay live (not reset to idle after #commitQueue resumes).
    expect(session.isActive).toBe(true);
    session.dispatch({ ...makeDownFrame(320), phase: 'move' });
    expect(events).toEqual(['A:ended:stroke-1', 'A:began:stroke-2', 'A:changed:stroke-2-move']);
    session.dispose();
  });

  it('does not unlock sequence successors with stale ended after onEnd starts a new stroke', () => {
    const activated: number[] = [];
    let reentered = false;
    const recA = makeStubRecognizer('A', {
      onFrame: (frame) => {
        if (frame.kind === 'direct' && frame.phase === 'down') {
          return { state: reentered ? 'began' : 'ended', payload: reentered ? 's2' : 's1' };
        }
        return { state: 'idle' };
      },
      handlers: {
        onEnd: () => {
          if (!reentered) {
            reentered = true;
            session.dispatch(makeDownFrame(50));
          }
        },
      },
    });
    const recB: Recognizer<unknown> = {
      ...makeStubRecognizer('B', { onFrame: () => ({ state: 'idle' }) }),
      onActivate: (info) => {
        activated.push(info.timeStamp);
      },
    };
    const session = new GestureSession({ gestures: sequence(recA, recB) });
    session.dispatch(makeDownFrame(10));
    // Re-entrant began at t=50 unlocked B with discreteEnd=false at t=50; the superseded ended at t=10 must not call onActivate again.
    expect(activated).toEqual([50]);
    session.dispose();
  });

  it('cancels outer race() winner when re-entrant historical onEnd lets rival win', () => {
    const clock = createManualClock(0);
    const events: string[] = [];
    let reentered = false;
    let dtTimer: TimerId | undefined;
    const doubleTap = makeStubRecognizer('dt', {
      onFrame: (f, ctx) => {
        if (f.kind === 'direct' && f.phase === 'down') {
          if (dtTimer === undefined) dtTimer = ctx.scheduleTimer(300);
          return { state: 'possible' };
        }
        return dtTimer !== undefined && !reentered ? { state: 'possible' } : { state: 'idle' };
      },
      onTimer: () => ({ state: 'failed' }),
    });
    const singleTap = makeStubRecognizer('st', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'up' && !reentered) return { state: 'ended', payload: 's1' };
        return f.kind === 'direct' && f.phase === 'down' && !reentered ? { state: 'possible' } : { state: 'idle' };
      },
      handlers: {
        onEnd: () => {
          reentered = true;
          session.dispatch(makeDownFrame(35));
          session.dispatch({ ...makeDownFrame(36), phase: 'move' });
        },
      },
    });
    const outerPan = makeStubRecognizer('outer', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'move' && !reentered) return { state: 'began', payload: 'outer' };
        return { state: 'idle' };
      },
    });
    const rival = makeStubRecognizer('rival', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'move' && f.timeStamp === 36) return { state: 'began', payload: 'rival' };
        return reentered ? { state: 'unchanged' } : { state: 'idle' };
      },
    });

    const session = new GestureSession({
      clock,
      gestures: race(exclusive(doubleTap, singleTap), outerPan, rival),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}`),
    });

    session.dispatch(makeDownFrame(0));
    session.dispatch({ ...makeDownFrame(10), phase: 'up', active: [] });
    session.dispatch(makeDownFrame(20));
    session.dispatch({ ...makeDownFrame(30), phase: 'move' });
    expect(events).toEqual(['st:ended', 'rival:began']);
    session.dispose();
  });

  it('orders began before changed when re-entrant move fires inside historical onEnd', () => {
    const clock = createManualClock(0);
    const events: string[] = [];
    let reentered = false;
    let dtTimer: TimerId | undefined;
    const doubleTap = makeStubRecognizer('dt', {
      onFrame: (f, ctx) => {
        if (f.kind === 'direct' && f.phase === 'down') {
          if (dtTimer === undefined) dtTimer = ctx.scheduleTimer(300);
          return { state: 'possible' };
        }
        return dtTimer !== undefined && !reentered ? { state: 'possible' } : { state: 'idle' };
      },
      onTimer: () => ({ state: 'failed' }),
    });
    const singleTap = makeStubRecognizer('st', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'up' && !reentered) return { state: 'ended', payload: 's1' };
        return f.kind === 'direct' && f.phase === 'down' && !reentered ? { state: 'possible' } : { state: 'idle' };
      },
      handlers: {
        onEnd: () => {
          reentered = true;
          session.dispatch(makeDownFrame(35, 20, 10));
          session.dispatch({ ...makeDownFrame(36, 30, 10), phase: 'move' });
        },
      },
    });
    const outerPan = makeStubRecognizer('pan', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'move') {
          return reentered
            ? { state: 'changed', payload: 's2-move' }
            : { state: 'began', payload: 's2-began' };
        }
        return reentered ? { state: 'unchanged' } : { state: 'idle' };
      },
    });

    const session = new GestureSession({
      clock,
      gestures: race(exclusive(doubleTap, singleTap), outerPan),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}:${String(ev.payload)}`),
    });

    session.dispatch(makeDownFrame(0));
    session.dispatch({ ...makeDownFrame(10), phase: 'up', active: [] });
    session.dispatch(makeDownFrame(20));
    session.dispatch({ ...makeDownFrame(30, 20, 10), phase: 'move' });
    expect(events).toEqual(['st:ended:s1', 'pan:began:s2-began', 'pan:changed:s2-move']);
    session.dispose();
  });

  it('re-defers outer winner on blocker activation in historical onEnd while still flushing unblocked peers', () => {
    const clock = createManualClock(0);
    const events: string[] = [];
    let reentered = false;
    let releaseBlocker = false;
    let dtTimer: TimerId | undefined;
    const doubleTap = makeStubRecognizer('dt', {
      onFrame: (f, ctx) => {
        if (f.kind === 'direct' && f.phase === 'down' && !reentered) {
          if (dtTimer === undefined) dtTimer = ctx.scheduleTimer(300);
          return { state: 'possible' };
        }
        return dtTimer !== undefined && !reentered ? { state: 'possible' } : { state: 'idle' };
      },
      onTimer: () => ({ state: 'failed' }),
    });
    const singleTap = makeStubRecognizer('st', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'up' && !reentered) return { state: 'ended', payload: 's1' };
        return f.kind === 'direct' && f.phase === 'down' && !reentered ? { state: 'possible' } : { state: 'idle' };
      },
      handlers: {
        onEnd: () => {
          reentered = true;
          session.dispatch(makeDownFrame(35));
        },
      },
    });
    const unblockedPeer = makeStubRecognizer('peer', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'up' && f.timeStamp === 10) return { state: 'ended', payload: 's1-peer' };
        if (f.kind === 'direct' && f.phase === 'down' && f.timeStamp === 0) return { state: 'possible' };
        return f.timeStamp >= 20 ? { state: 'unchanged' } : { state: 'idle' };
      },
    });
    const blocker = makeStubRecognizer('blk', {
      onFrame: () => {
        if (releaseBlocker) return { state: 'failed' };
        return reentered ? { state: 'possible' } : { state: 'idle' };
      },
    });
    const outer = makeStubRecognizer('outer', {
      onFrame: (f) =>
        f.kind === 'direct' && f.phase === 'move' && !reentered
          ? { state: 'began', payload: 'outer' }
          : reentered
            ? { state: 'unchanged' }
            : { state: 'idle' },
    });

    const session = new GestureSession({
      clock,
      gestures: race(exclusive(doubleTap, simultaneous(singleTap, unblockedPeer)), exclusive(blocker, outer)),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}`),
    });

    session.dispatch(makeDownFrame(0));
    session.dispatch({ ...makeDownFrame(10), phase: 'up', active: [] });
    session.dispatch(makeDownFrame(20));
    session.dispatch({ ...makeDownFrame(30), phase: 'move' });
    expect(events).toEqual(['st:ended', 'peer:ended']);

    releaseBlocker = true;
    session.dispatch({ ...makeDownFrame(40), phase: 'move' });
    expect(events).toEqual(['st:ended', 'peer:ended', 'outer:began']);
    session.dispose();
  });

  it('re-defers outer winner when live peer onCancel activates an exclusive blocker', () => {
    const events: string[] = [];
    let reentered = false;
    let releaseBlocker = false;
    const livePeer = makeStubRecognizer('live', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'down' ? { state: 'began', payload: 'live' } : { state: 'unchanged' }),
      handlers: {
        onCancel: () => {
          reentered = true;
          session.dispatch({ ...makeDownFrame(15), phase: 'move' });
        },
      },
    });
    const blocker = makeStubRecognizer('blk', {
      onFrame: () => {
        if (releaseBlocker) return { state: 'failed' };
        return reentered ? { state: 'possible' } : { state: 'idle' };
      },
    });
    const outer = makeStubRecognizer('outer', {
      policy: { minContacts: 2 },
      onFrame: (f) =>
        f.kind === 'direct' && f.phase === 'move' && f.active.length >= 2 && !reentered
          ? { state: 'began', payload: 'outer' }
          : reentered
            ? { state: 'unchanged' }
            : { state: 'idle' },
    });

    const session = new GestureSession({
      gestures: race(livePeer, exclusive(blocker, outer)),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}`),
    });

    const c1 = makeDownFrame(0, 10, 10, 1).active[0] as DirectContactFrame['active'][number];
    const c2 = makeDownFrame(10, 40, 10, 2).active[0] as DirectContactFrame['active'][number];
    session.dispatch(makeDownFrame(0, 10, 10, 1));
    session.dispatch({
      ...makeDownFrame(10, 40, 10, 2),
      phase: 'move',
      active: [c1, c2],
      changed: [c2],
    });
    expect(events).toEqual(['live:began', 'live:cancelled']);

    releaseBlocker = true;
    session.dispatch({
      ...makeDownFrame(20, 50, 10, 2),
      phase: 'move',
      active: [c1, c2],
      changed: [c2],
    });
    expect(events).toEqual(['live:began', 'live:cancelled', 'outer:began']);
    session.dispose();
  });

  it('flushes unblocked Stroke-1 historical ended before Stroke-2 race() winner in #flushDeferred()', () => {
    const clock = createManualClock(0);
    const events: string[] = [];
    let dtTimer: TimerId | undefined;
    const doubleTap = makeStubRecognizer('dt', {
      onFrame: (f, ctx) => {
        if (f.kind === 'direct' && f.phase === 'down') {
          if (dtTimer === undefined) dtTimer = ctx.scheduleTimer(300);
          return { state: 'possible' };
        }
        return dtTimer !== undefined ? { state: 'possible' } : { state: 'idle' };
      },
      onTimer: () => ({ state: 'failed' }),
    });
    const outer = makeStubRecognizer('outer', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'move' && f.timeStamp === 30) return { state: 'began', payload: 's2' };
        return { state: 'idle' };
      },
    });
    const singleTap = makeStubRecognizer('st', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'up' && f.timeStamp === 10) return { state: 'ended', payload: 's1' };
        return f.kind === 'direct' && f.phase === 'down' && f.timeStamp === 0 ? { state: 'possible' } : { state: 'idle' };
      },
    });
    const session = new GestureSession({
      clock,
      gestures: exclusive(doubleTap, race(outer, singleTap)),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}`),
    });

    session.dispatch(makeDownFrame(0));
    session.dispatch({ ...makeDownFrame(10), phase: 'up', active: [] });
    session.dispatch(makeDownFrame(20));
    session.dispatch({ ...makeDownFrame(30), phase: 'move' });
    expect(events).toEqual([]);
    clock.advance(300);
    expect(events).toEqual(['st:ended', 'outer:began']);
    session.dispose();
  });

  it('does not set deferTouch for locked sequence() successors that do not claim touch scrolling', () => {
    const holdStub = makeStubRecognizer('seq-hold');
    const tapStub = makeStubRecognizer('seq-tap');
    const panStub = makeStubRecognizer('seq-pan', { policy: { claimPanX: true } });

    const nonPanSession = new GestureSession({ gestures: sequence(holdStub, tapStub) });
    expect(nonPanSession.policy.deferTouch).toBeUndefined();
    nonPanSession.dispose();

    const panSession = new GestureSession({ gestures: sequence(holdStub, panStub) });
    expect(panSession.policy.deferTouch).toBe(true);
    panSession.dispose();
  });

  it('clears #untrusted when a one-shot untrusted semantic action restores an idle slot', () => {
    const otherLive = makeStubRecognizer('other-live', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'down') return { state: 'began', payload: 'live' };
        return { state: 'unchanged' };
      },
    });
    const tapLike = makeStubRecognizer('tap-like', {
      onFrame: (f) => {
        if (f.kind === 'semantic' && f.action === 'nudge') return { state: 'began', payload: 'sem' };
        if (f.kind === 'direct' && f.phase === 'move' && f.timeStamp === 20) return { state: 'began', payload: 'dir' };
        return { state: 'idle' };
      },
    });
    const seen: { id: string; state: string; trusted: boolean }[] = [];
    const session = new GestureSession({
      gestures: simultaneous(otherLive, tapLike),
      onEmit: (ev) => seen.push({ id: ev.recognizerId, state: ev.state, trusted: ev.isTrusted }),
    });

    // Keep otherLive active so #resetSlots does not wipe tapLike after the untrusted semantic action
    session.dispatch(makeDownFrame(0));
    session.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 10, deltaY: 0, timeStamp: 10, isTrusted: false });
    session.dispatch({ ...makeDownFrame(20, 15, 0, 1), phase: 'move' });

    expect(seen.filter((e) => e.id === 'tap-like').map((e) => e.trusted)).toEqual([false, true]);
    session.dispose();
  });

  it('exposes initial and updated surface metrics via the readonly metrics getter', () => {
    const session = new GestureSession({
      gestures: makeStubRecognizer('idle-stub'),
      metrics: { width: 320, height: 240, direction: 'ltr' },
    });

    expect(session.metrics.width).toBe(320);
    expect(session.metrics.height).toBe(240);
    expect(session.metrics.direction).toBe('ltr');

    session.updateMetrics({ width: 640, direction: 'rtl' });
    expect(session.metrics.width).toBe(640);
    expect(session.metrics.height).toBe(240);
    expect(session.metrics.direction).toBe('rtl');
    session.dispose();
  });

  it('cancels abandoned possible 2F escalator on 2F->1F lift and prevents phantom timer from killing live 1F gesture', () => {
    const clock = createManualClock(0);
    const events: string[] = [];
    let holdTid: TimerId | undefined;
    let holdCancelled = 0;
    let pan1Began = false;
    const pan1 = makeStubRecognizer('pan1', {
      onFrame(f) {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (f.phase === 'move') {
          const state = pan1Began ? 'changed' : 'began';
          pan1Began = true;
          return { state, payload: 'p' };
        }
        if (f.phase === 'up' && f.active.length === 0) return { state: 'ended', payload: 'p' };
        return { state: pan1Began ? 'unchanged' : 'possible' };
      },
    });
    const hold2 = makeStubRecognizer('hold2', {
      policy: { minContacts: 2 },
      onFrame(f, ctx) {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (f.phase === 'down' && f.active.length >= 2) {
          holdTid = ctx.scheduleTimer(200);
          return { state: 'possible' };
        }
        return { state: 'possible' };
      },
      onTimer() {
        return { state: 'began', payload: 'h2' };
      },
      onCancel() {
        holdCancelled++;
      },
    });
    const session = new GestureSession({
      clock,
      gestures: race(pan1, hold2),
      onEmit: (ev) => events.push(`${ev.recognizerId}:${ev.state}`),
    });

    const c1 = makeDownFrame(0, 10, 10, 1).active[0] as DirectContactFrame['active'][number];
    const c2 = makeDownFrame(30, 80, 10, 2).active[0] as DirectContactFrame['active'][number];
    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, active: [c1], changed: [c1], coalesced: [c1], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'move', timeStamp: 16, active: [c1], changed: [c1], coalesced: [c1], predicted: [], isTrusted: true, modifiers: 0 });
    // Finger 2 joins -> hold2 becomes possible and schedules timer
    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 30, active: [c1, c2], changed: [c2], coalesced: [c2], predicted: [], isTrusted: true, modifiers: 0 });
    expect(holdTid).toBeDefined();
    holdCancelled = 0;
    // Finger 2 lifts -> hold2 is peer-blocked again and must be cancelled (no phantom timer)
    session.dispatch({ kind: 'direct', phase: 'up', timeStamp: 50, active: [c1], changed: [c2], coalesced: [c2], predicted: [], isTrusted: true, modifiers: 0 });
    expect(holdCancelled).toBe(1);
    clock.advance(250);
    expect(events).toEqual(['pan1:began']);
    session.dispose();
  });

  it('preserves active contact count on hover frames so 2F hover recognizers are not erroneously peer-blocked', () => {
    let hoverSeen = 0;
    let pan1Began = false;
    const pan1 = makeStubRecognizer('pan1', {
      onFrame(f) {
        if (f.kind === 'direct' && f.phase === 'move') {
          const state = pan1Began ? 'changed' : 'began';
          pan1Began = true;
          return { state, payload: 'p' };
        }
        return { state: pan1Began ? 'unchanged' : 'possible' };
      },
    });
    const hover2 = makeStubRecognizer('hover2', {
      policy: { minContacts: 2, requireHoverFrames: true },
      onFrame(f) {
        if (f.kind === 'direct' && f.phase === 'hover') hoverSeen++;
        return { state: 'possible' };
      },
    });
    const session = new GestureSession({ gestures: race(pan1, hover2) });
    const c1 = makeDownFrame(0, 10, 10, 1).active[0] as DirectContactFrame['active'][number];
    const c2 = makeDownFrame(10, 80, 10, 2).active[0] as DirectContactFrame['active'][number];
    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, active: [c1], changed: [c1], coalesced: [c1], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'move', timeStamp: 5, active: [c1], changed: [c1], coalesced: [c1], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 10, active: [c1, c2], changed: [c2], coalesced: [c2], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'hover', timeStamp: 15, active: [], changed: [], coalesced: [], predicted: [], isTrusted: true, modifiers: 0 });
    expect(hoverSeen).toBe(1);
    session.dispose();
  });

  it('does not taint live or possible trusted slots with ignored untrusted hover/semantic frames or one-shot untrusted semantic nudges', () => {
    let began = false;
    const trustedPan = makeStubRecognizer('trusted-pan', {
      onFrame(f) {
        if (f.kind === 'direct' && f.phase === 'hover') return { state: 'unchanged' };
        if (f.kind === 'direct' && f.phase === 'down') return { state: 'possible' };
        if (f.kind === 'direct' && f.phase === 'move') {
          const state = began ? 'changed' : 'began';
          began = true;
          return { state, payload: 'd' };
        }
        if (f.kind === 'semantic' && f.action === 'nudge') return { state: 'changed', payload: 's' };
        return { state: 'idle' };
      },
    });
    const seen: { state: string; trusted: boolean }[] = [];
    const session = new GestureSession({
      gestures: trustedPan,
      onEmit: (ev) => seen.push({ state: ev.state, trusted: ev.isTrusted }),
    });

    // Trusted down (possible) -> untrusted one-shot semantic nudge -> untrusted hover -> trusted move (began)
    session.dispatch(makeDownFrame(0));
    session.dispatch({ kind: 'semantic', action: 'nudge', deltaX: 5, deltaY: 0, timeStamp: 10, isTrusted: false });
    session.dispatch({ kind: 'direct', phase: 'hover', timeStamp: 15, active: [], changed: [], coalesced: [], predicted: [], isTrusted: false, modifiers: 0 });
    session.dispatch({ ...makeDownFrame(20, 20, 0, 1), phase: 'move' });
    // Now while live, untrusted hover returns 'unchanged' -> subsequent trusted move must remain trusted
    session.dispatch({ kind: 'direct', phase: 'hover', timeStamp: 25, active: [], changed: [], coalesced: [], predicted: [], isTrusted: false, modifiers: 0 });
    session.dispatch({ ...makeDownFrame(30, 30, 0, 1), phase: 'move' });

    expect(seen).toEqual([
      { state: 'changed', trusted: false },
      { state: 'began', trusted: true },
      { state: 'changed', trusted: true },
    ]);
    session.dispose();
  });

  it('defers re-entrant dispose() triggered inside onStart flushed by updateOptions() until unwind', () => {
    const order: string[] = [];
    const sessionRef: { current: GestureSession | null } = { current: null };
    const makeHi = (enabled: boolean) =>
      makeStubRecognizer('hi', {
        config: { enabled },
        onFrame(f) {
          if (f.kind === 'direct' && f.phase === 'down') return { state: 'possible' };
          return { state: 'idle' };
        },
      });
    const lo = makeStubRecognizer('lo', {
      onFrame(f) {
        if (f.kind === 'direct' && f.phase === 'move') return { state: 'began', payload: 'lo' };
        return { state: 'possible' };
      },
      handlers: {
        onStart() {
          order.push('start:enter');
          sessionRef.current?.dispose();
          order.push('start:exit');
        },
        onCancel({ reason }) {
          order.push(`cancel:${reason}`);
        },
      },
    });
    const session = new GestureSession({ gestures: exclusive(makeHi(true), lo) });
    sessionRef.current = session;
    session.dispatch(makeDownFrame(0));
    session.dispatch({ ...makeDownFrame(10, 20, 0, 1), phase: 'move' });
    session.updateOptions({ gestures: exclusive(makeHi(false), lo) });
    expect(order).toEqual(['start:enter', 'start:exit', 'cancel:disposed']);
  });

  it('does not revive a finished 2F sequence predecessor while its successor is still live', () => {
    let predRuns = 0;
    const pred = makeStubRecognizer('pred2', {
      policy: { minContacts: 2 },
      onFrame(f) {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (f.phase === 'down' && f.active.length >= 2) {
          predRuns++;
          return { state: 'ended', payload: 'ok' };
        }
        return { state: 'possible' };
      },
    });
    const succ = makeStubRecognizer('succ', {
      onFrame(f) {
        if (f.kind !== 'direct') return { state: 'idle' };
        if (f.phase === 'move') return { state: 'began', payload: 's' };
        return { state: 'possible' };
      },
    });
    const session = new GestureSession({ gestures: sequence(pred, succ) });
    const c1 = makeDownFrame(0, 10, 10, 1).active[0] as DirectContactFrame['active'][number];
    const c2 = makeDownFrame(10, 80, 10, 2).active[0] as DirectContactFrame['active'][number];
    const c3 = makeDownFrame(40, 90, 10, 3).active[0] as DirectContactFrame['active'][number];
    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, active: [c1], changed: [c1], coalesced: [c1], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 10, active: [c1, c2], changed: [c2], coalesced: [c2], predicted: [], isTrusted: true, modifiers: 0 });
    expect(predRuns).toBe(1);
    // Lift c2, start succ with c1, then drop c3 -> pred2 must NOT revive while succ is live
    session.dispatch({ kind: 'direct', phase: 'up', timeStamp: 20, active: [c1], changed: [c2], coalesced: [c2], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'move', timeStamp: 30, active: [c1], changed: [c1], coalesced: [c1], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 40, active: [c1, c3], changed: [c3], coalesced: [c3], predicted: [], isTrusted: true, modifiers: 0 });
    expect(predRuns).toBe(1);
    session.dispose();
  });

  it('preserves live recognizer plan on repeated same-topology updateOptions()', () => {
    let enabled = true;
    const liveRec: Recognizer<string> = {
      ...makeStubRecognizer('live-keep', {
        onFrame: () => ({ state: 'began', payload: 'ok' }),
      }),
      get config() {
        return { enabled };
      },
      updateOptions(next) {
        if (typeof next['enabled'] === 'boolean') enabled = next['enabled'];
      },
    };
    const desc1: Recognizer<string> = { ...makeStubRecognizer('live-keep'), config: { enabled: true } };
    const desc2: Recognizer<string> = { ...makeStubRecognizer('live-keep'), config: { enabled: true } };
    const session = new GestureSession({ gestures: [liveRec] });
    session.dispatch(makeDownFrame(0));
    session.updateOptions({ gestures: [desc1] });
    expect(session.getRecognizer('live-keep')).toBe(liveRec);
    // Second same-topology update must still compare against liveRec (not discarded desc1)
    session.updateOptions({ gestures: [desc2] });
    expect(session.getRecognizer('live-keep')).toBe(liveRec);
    expect(session.isActive).toBe(true);
    session.dispose();
  });

  it('blocks 2F+ race() peer after a competing 1F peer has already ended', () => {
    const events: string[] = [];
    const r1 = makeStubRecognizer('r1', {
      policy: { minContacts: 1 },
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'down' ? { state: 'ended', payload: '1f' } : { state: 'idle' }),
    });
    const r2 = makeStubRecognizer('r2', {
      policy: { minContacts: 2 },
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'down' && f.active.length >= 2 ? { state: 'began', payload: '2f' } : { state: 'possible' }),
    });
    const session = new GestureSession({
      gestures: race(r1, r2),
      onEmit: (s) => events.push(`${s.recognizerId}:${s.state}`),
    });
    const c1 = makeDownFrame(0, 10, 10, 1).active[0] as DirectContactFrame['active'][number];
    const c2 = makeDownFrame(10, 80, 10, 2).active[0] as DirectContactFrame['active'][number];
    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, active: [c1], changed: [c1], coalesced: [c1], predicted: [], isTrusted: true, modifiers: 0 });
    session.dispatch({ kind: 'direct', phase: 'down', timeStamp: 10, active: [c1, c2], changed: [c2], coalesced: [c2], predicted: [], isTrusted: true, modifiers: 0 });
    expect(events).toEqual(['r1:ended']);
    session.dispose();
  });

  it('defers re-entrant dispose() during semantic cancel until unwind', () => {
    const order: string[] = [];
    const ref: { s?: GestureSession } = {};
    const a = makeStubRecognizer('a', {
      onFrame: () => ({ state: 'began', payload: 'a' }),
      handlers: {
        onCancel({ reason }) {
          order.push(`a:cancel:${reason}:enter`);
          ref.s?.dispose();
          order.push('a:cancel:exit');
        },
      },
    });
    const b = makeStubRecognizer('b', {
      onFrame: () => ({ state: 'began', payload: 'b' }),
      handlers: {
        onCancel({ reason }) {
          order.push(`b:cancel:${reason}`);
        },
      },
    });
    const session = new GestureSession({ gestures: simultaneous(a, b) });
    ref.s = session;
    session.dispatch(makeDownFrame(0));
    session.dispatch({ kind: 'semantic', action: 'cancel', timeStamp: 10, isTrusted: true });
    expect(order).toEqual(['a:cancel:platform-cancel:enter', 'a:cancel:exit', 'b:cancel:disposed']);
    expect(session.isDisposed).toBe(true);
  });

  it('flushes unblocked deferred queue and cancels peer-blocked non-historical queue when peer-blocked blocker cancels', () => {
    const events: string[] = [];
    const pan1 = makeStubRecognizer('pan1', {
      policy: { minContacts: 1 },
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'down' ? { state: 'began', payload: 'p1' } : { state: 'unchanged' }),
    });
    const g3 = makeStubRecognizer('g3', {
      policy: { minContacts: 3 },
      onFrame: (f) => (f.kind === 'direct' && f.active.length >= 3 ? { state: 'possible' } : { state: 'idle' }),
    });
    const g2 = makeStubRecognizer('g2', {
      policy: { minContacts: 2 },
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'down' && f.active.length >= 3) return { state: 'began', payload: 'g2' };
        return { state: 'unchanged' };
      },
    });
    const s = new GestureSession({
      gestures: race(pan1, exclusive(g3, g2)),
      onEmit: (sn) => events.push(`${sn.recognizerId}:${sn.state}`),
    });
    const c1 = makeDownFrame(0, 0, 0, 1).active[0] as DirectContactFrame['active'][number];
    const c2 = makeDownFrame(5, 20, 0, 2).active[0] as DirectContactFrame['active'][number];
    const c3 = makeDownFrame(10, 40, 0, 3).active[0] as DirectContactFrame['active'][number];
    s.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, active: [c1], changed: [c1], coalesced: [c1], predicted: [], isTrusted: true, modifiers: 0 });
    s.dispatch({ kind: 'direct', phase: 'down', timeStamp: 5, active: [c1, c2, c3], changed: [c2, c3], coalesced: [c2, c3], predicted: [], isTrusted: true, modifiers: 0 });
    // Lift c3 (3F -> 2F): g3 is peer-blocked (2 < 3) and cancelled; g2 (2 >= 2) must flush immediately
    s.dispatch({ kind: 'direct', phase: 'up', timeStamp: 15, active: [c1, c2], changed: [c3], coalesced: [c3], predicted: [], isTrusted: true, modifiers: 0 });
    expect(events).toContain('g2:began');
    expect(events).toContain('pan1:cancelled');
    s.dispose();

    // Non-historical peer-blocked ended queue must NOT survive to cancel live 1F peer on later flush
    const ev2: string[] = [];
    let p1Started = false;
    const p1 = makeStubRecognizer('p1', {
      policy: { minContacts: 1 },
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'down' && !p1Started) {
          p1Started = true;
          return { state: 'began', payload: 'p1' };
        }
        return { state: 'unchanged' };
      },
    });
    const hi2 = makeStubRecognizer('hi2', {
      policy: { minContacts: 2 },
      onFrame: (f) => (f.kind === 'direct' && f.active.length >= 2 ? { state: 'possible' } : { state: 'idle' }),
    });
    const lo2 = makeStubRecognizer('lo2', {
      policy: { minContacts: 2 },
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'down' && f.active.length >= 2 ? { state: 'ended', payload: 'lo2' } : { state: 'unchanged' }),
    });
    const s2 = new GestureSession({
      gestures: race(p1, exclusive(hi2, lo2)),
      onEmit: (sn) => ev2.push(`${sn.recognizerId}:${sn.state}`),
    });
    s2.dispatch({ kind: 'direct', phase: 'down', timeStamp: 0, active: [c1], changed: [c1], coalesced: [c1], predicted: [], isTrusted: true, modifiers: 0 });
    s2.dispatch({ kind: 'direct', phase: 'down', timeStamp: 5, active: [c1, c2], changed: [c2], coalesced: [c2], predicted: [], isTrusted: true, modifiers: 0 });
    // Lift c2 (2F -> 1F): hi2 cancels, lo2's current-stroke ended queue is now peer-blocked and must cancel
    s2.dispatch({ kind: 'direct', phase: 'up', timeStamp: 15, active: [c1], changed: [c2], coalesced: [c2], predicted: [], isTrusted: true, modifiers: 0 });
    expect(ev2).toEqual(['p1:began']);
    expect(s2.isPending).toBe(false);
    s2.dispose();
  });

  it('locks sequence predecessors and relocks completed sequences on semantic dispatch and disabled-slot updateOptions', () => {
    const events: string[] = [];
    const t1 = makeStubRecognizer('t1', {
      onFrame: (f) => (f.kind === 'semantic' && f.action === 'tap' ? { state: 'ended', payload: 't1' } : { state: 'idle' }),
    });
    const h1 = makeStubRecognizer('h1', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'down') {
          events.push('h1:down');
          return { state: 'possible' };
        }
        return { state: 'idle' };
      },
    });
    const p2 = makeStubRecognizer('p2', {
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'down' ? { state: 'began', payload: 'p2' } : { state: 'idle' }),
    });
    const s = new GestureSession({ gestures: sequence(simultaneous(t1, h1), p2) });
    s.dispatch({ kind: 'semantic', action: 'tap', timeStamp: 10, isTrusted: true });
    s.dispatch(makeDownFrame(20));
    expect(events).toEqual([]);
    s.dispose();

    // Disabling active indirect sequence step with 0 active contacts must relock its unlocked successor
    let wheelEnabled = true;
    const wheelStep: Recognizer<string> = {
      ...makeStubRecognizer('ws', {
        onFrame: (f) => (f.kind === 'indirect' && f.phase === 'start' ? { state: 'began', payload: 'w' } : { state: 'idle' }),
      }),
      get config() {
        return { enabled: wheelEnabled };
      },
      updateOptions(next) {
        if (typeof next['enabled'] === 'boolean') wheelEnabled = next['enabled'];
      },
    };
    let succSawDown = false;
    const dragStep = makeStubRecognizer('ds', {
      policy: { claimPanX: true },
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'down') {
          succSawDown = true;
          return { state: 'began', payload: 'd' };
        }
        return { state: 'idle' };
      },
    });
    const s2 = new GestureSession({ gestures: sequence(wheelStep, dragStep) });
    s2.dispatch({ kind: 'indirect', modality: 'scroll', phase: 'start', x: 0, y: 0, deltaX: 10, deltaY: 0, isDiscrete: false, isMomentum: false, timeStamp: 10, isTrusted: true, modifiers: 0 });
    expect(s2.policy.claimPanX).toBe(true);
    const disabledWs: Recognizer<string> = { ...makeStubRecognizer('ws'), config: { enabled: false } };
    s2.updateOptions({ gestures: sequence(disabledWs, dragStep) });
    expect(s2.policy.claimPanX).toBeFalsy();
    s2.dispatch(makeDownFrame(20));
    expect(succSawDown).toBe(false);
    s2.dispose();
  });

  it('exposes isPending while timers or deferred queues are active', () => {
    const clock = createManualClock(0);
    const blocker = makeStubRecognizer('b', {
      onFrame: (f, ctx) => {
        if (f.kind === 'direct' && f.phase === 'down') {
          ctx.scheduleTimer(200);
          return { state: 'possible' };
        }
        return { state: 'possible' };
      },
      onTimer: () => ({ state: 'failed' }),
    });
    const s = new GestureSession({ clock, gestures: [blocker] });
    expect(s.isPending).toBe(false);
    s.dispatch(makeDownFrame(0));
    expect(s.isPending).toBe(true);
    clock.advance(200);
    expect(s.isPending).toBe(false);
    s.dispose();
  });

  it('initializes minContacts from policy before onMetricsChange fires during #bindPlan', () => {
    let sawDuringBind: number | undefined;
    const r1 = makeStubRecognizer('r1', {
      policy: { minContacts: 1 },
      onFrame: (f) => (f.kind === 'direct' && f.phase === 'down' ? { state: 'began', payload: '1' } : { state: 'unchanged' }),
    });
    const sessionRef: { current?: GestureSession } = {};
    const r2: Recognizer<string> = {
      ...makeStubRecognizer('r2', {
        policy: { minContacts: 2 },
        onFrame: (f) => {
          if (f.kind === 'direct' && f.phase === 'down') {
            sawDuringBind = f.active.length;
            return { state: 'began', payload: '2' };
          }
          return { state: 'unchanged' };
        },
      }),
      onMetricsChange() {
        // Trigger a re-entrant 1F dispatch while #bindPlan is still executing
        sessionRef.current?.dispatch(makeDownFrame(5));
      },
    };
    sessionRef.current = new GestureSession({ gestures: race(r1, r2) });
    sessionRef.current.updateMetrics({ width: 100 });
    expect(sawDuringBind).toBeUndefined();
    sessionRef.current.dispose();
  });

  it('still cancels sibling recognizers, rethrows, and recovers on next stroke when onCancel throws in simultaneous(a, b)', () => {
    const events: string[] = [];
    const boom = new Error('cancel boom');
    let shouldThrow = true;
    const a = makeStubRecognizer('a', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'down') return { state: 'began', payload: 'a' };
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'ended', payload: 'a' };
        return { state: 'unchanged' };
      },
      onCancel: () => {
        events.push('cancel:a');
        if (shouldThrow) {
          shouldThrow = false;
          throw boom;
        }
      },
    });
    const b = makeStubRecognizer('b', {
      onFrame: (f) => {
        if (f.kind === 'direct' && f.phase === 'down') {
          events.push('down:b');
          return { state: 'began', payload: 'b' };
        }
        if (f.kind === 'direct' && f.phase === 'up') return { state: 'ended', payload: 'b' };
        return { state: 'unchanged' };
      },
      onCancel: () => {
        events.push('cancel:b');
      },
    });

    const s = new GestureSession({ gestures: simultaneous(a, b) });
    s.dispatch(makeDownFrame(0));
    expect(() => s.cancelAll('platform-cancel')).toThrow(boom);
    expect(events).toEqual(['down:b', 'cancel:a', 'cancel:b']);
    expect(s.isActive).toBe(false);

    // Next stroke must immediately reach b
    s.dispatch(makeDownFrame(20));
    expect(events).toEqual(['down:b', 'cancel:a', 'cancel:b', 'down:b']);
    expect(s.isActive).toBe(true);
    s.dispose();
  });

  it('tracks Infinity timers in #activeTimers so idle reset does not wipe pending slots', () => {
    const clock = createManualClock(0);
    let timerId: TimerId | undefined;
    const waitInf = makeStubRecognizer('wait-inf', {
      onFrame: (f, ctx) => {
        if (f.kind === 'direct' && f.phase === 'up') {
          timerId = ctx.scheduleTimer(Infinity);
          return { state: 'possible' };
        }
        return { state: 'possible' };
      },
      onCancel: () => {},
      reset: () => {},
    });
    const s = new GestureSession({ clock, gestures: [waitInf] });
    s.dispatch(makeDownFrame(0));
    const upContact = makeDownFrame(10).changed[0];
    if (!upContact) throw new Error('expected contact');
    s.dispatch({
      kind: 'direct',
      phase: 'up',
      timeStamp: 10,
      changed: [upContact],
      active: [],
      coalesced: [],
      predicted: [],
      isTrusted: true,
      modifiers: 0,
    });
    expect(timerId).toBeDefined();
    expect(clock.pendingCount).toBe(0);
    expect(s.isPending).toBe(true);
    clock.advance(1_000_000);
    expect(s.isPending).toBe(true);
    s.dispose();
  });
});

