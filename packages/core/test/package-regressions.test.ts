import { describe, expect, it } from 'vitest';
import {
  asContactEpoch,
  asRecognizerId,
  exclusive,
  GestureSession,
  race,
  sequence,
  simultaneous,
  type CancelReason,
  type DirectContact,
  type DirectContactFrame,
  type GestureSnapshot,
  type Recognizer,
  type RecognizerContext,
  type RecognizerResult,
  type SurfacePolicyRequirements,
  type TimerId,
} from '../src/index.js';
import { createManualClock } from '../src/testing.js';

function pt(epoch: number, x: number, y: number, t: number): DirectContact {
  return {
    epoch: asContactEpoch(epoch),
    pointerId: epoch,
    deviceKind: 'touch',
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
}

function df(
  phase: DirectContactFrame['phase'],
  timeStamp: number,
  active: readonly DirectContact[],
  changed: readonly DirectContact[] = active,
): DirectContactFrame {
  return {
    kind: 'direct',
    phase,
    timeStamp,
    active,
    changed,
    coalesced: changed,
    predicted: [],
    isTrusted: true,
    modifiers: 0,
  };
}

function makeStubRecognizer(
  id: string,
  hooks: {
    policy?: () => SurfacePolicyRequirements;
    config?: Record<string, unknown>;
    onActivate?: (seed: { activeContacts: readonly DirectContact[]; timeStamp: number }, ctx: RecognizerContext) => void;
    onFrame?: (frame: DirectContactFrame, ctx: RecognizerContext) => RecognizerResult<unknown>;
    onTimer?: (tid: TimerId, now: number, ctx: RecognizerContext) => RecognizerResult<unknown>;
    onCancel?: (reason: CancelReason, ctx: RecognizerContext) => void;
    onReset?: () => void;
    onDispose?: () => void;
    onMetricsChange?: () => void;
    updateOptions?: (next: Readonly<Record<string, unknown>>) => void;
  } = {},
): Recognizer<unknown> {
  let cfg = { ...(hooks.config ?? {}) };
  return {
    id: asRecognizerId(id),
    kind: 'custom',
    get policy() {
      return hooks.policy?.() ?? {};
    },
    get config() {
      return cfg;
    },
    updateOptions(next) {
      cfg = { ...next };
      hooks.updateOptions?.(next);
    },
    ...(hooks.onActivate ? { onActivate: hooks.onActivate } : {}),
    ...(hooks.onTimer ? { onTimer: hooks.onTimer } : {}),
    ...(hooks.onDispose ? { onDispose: hooks.onDispose } : {}),
    ...(hooks.onMetricsChange ? { onMetricsChange: hooks.onMetricsChange } : {}),
    onFrame(frame, ctx) {
      return hooks.onFrame?.(frame as DirectContactFrame, ctx) ?? { state: 'idle' };
    },
    onCancel(reason, ctx) {
      hooks.onCancel?.(reason, ctx);
    },
    reset() {
      hooks.onReset?.();
    },
  };
}

describe('@gestures/core package-level regressions', () => {
  describe('onActivate()-seeded idle sequence successor lifecycle', () => {
    it('cancels and clears timers on updateOptions disable, cancelAll, dispose, and competing winner', () => {
      const makeScenario = () => {
        const clock = createManualClock(0);
        const cancels: CancelReason[] = [];
        let resets = 0;
        let timerFired = 0;

        const pred = makeStubRecognizer('pred', {
          onFrame: (f) => (f.phase === 'up' ? { state: 'ended', payload: {} } : { state: 'possible' }),
        });
        const succ = makeStubRecognizer('succ', {
          onActivate: (_seed, ctx) => {
            ctx.scheduleTimer(200);
          },
          onTimer: () => {
            timerFired++;
            return { state: 'ended', payload: {} };
          },
          onCancel: (r) => cancels.push(r),
          onReset: () => {
            resets++;
          },
        });
        const peer = makeStubRecognizer('peer', {
          onFrame: (f) => {
            if (f.active[0]?.epoch !== asContactEpoch(2)) return { state: 'idle' };
            return f.phase === 'move' ? { state: 'began', payload: {} } : { state: 'possible' };
          },
        });
        const s = new GestureSession({
          clock,
          gestures: exclusive(peer, sequence(pred, succ)),
        });
        const c1 = pt(1, 10, 10, 0);
        s.dispatch(df('down', 0, [c1]));
        s.dispatch(df('up', 10, [], [pt(1, 10, 10, 10)]));
        return { clock, cancels, getResets: () => resets, getTimerFired: () => timerFired, pred, succ, peer, s };
      };

      // 1) updateOptions disables successor
      {
        const sc = makeScenario();
        const disabledSucc = makeStubRecognizer('succ', { config: { enabled: false } });
        sc.s.updateOptions({ gestures: exclusive(sc.peer, sequence(sc.pred, disabledSucc)) });
        expect(sc.cancels).toEqual(['reconfigured']);
        sc.clock.advance(500);
        expect(sc.getTimerFired()).toBe(0);
      }

      // 2) cancelAll()
      {
        const sc = makeScenario();
        sc.s.cancelAll('platform-cancel');
        expect(sc.cancels).toEqual(['platform-cancel']);
        sc.clock.advance(500);
        expect(sc.getTimerFired()).toBe(0);
      }

      // 3) dispose()
      {
        const sc = makeScenario();
        sc.s.dispose();
        expect(sc.cancels).toEqual(['disposed']);
        sc.clock.advance(500);
        expect(sc.getTimerFired()).toBe(0);
      }

      // 4) competing peer wins arbitration
      {
        const sc = makeScenario();
        const c2 = pt(2, 20, 20, 20);
        sc.s.dispatch(df('down', 20, [c2]));
        sc.s.dispatch(df('move', 30, [pt(2, 40, 20, 30)]));
        expect(sc.cancels).toEqual(['arbitration-denied']);
        sc.clock.advance(500);
        expect(sc.getTimerFired()).toBe(0);
      }
    });

    it('resets an onActivate()-seeded idle successor when relocking an idle sequence', () => {
      const clock = createManualClock(0);
      let succResets = 0;
      let succActivated = 0;
      let succTimer = 0;

      const succ = makeStubRecognizer('succ', {
        onActivate: (_seed, ctx) => {
          succActivated++;
          ctx.scheduleTimer(100);
        },
        onTimer: () => {
          succTimer++;
          return { state: 'idle' };
        },
        onReset: () => {
          succResets++;
        },
      });
      const other = makeStubRecognizer('other', {
        onFrame: (f) => {
          if (f.phase === 'down') return { state: 'began', payload: {} };
          if (f.phase === 'up') return { state: 'unchanged' };
          return { state: 'unchanged' };
        },
      });
      const predContinuous = makeStubRecognizer('predC', {
        onFrame: (f) => {
          if (f.phase === 'down') return { state: 'began', payload: {} };
          if (f.phase === 'move') return { state: 'ended', payload: {} };
          return { state: 'idle' };
        },
      });
      const s2 = new GestureSession({
        clock,
        gestures: simultaneous(other, sequence(predContinuous, succ)),
      });
      const c1 = pt(1, 0, 0, 0);
      s2.dispatch(df('down', 0, [c1]));
      s2.dispatch(df('move', 10, [pt(1, 5, 0, 10)]));
      expect(succActivated).toBe(1);
      // Lift contact while `other` remains live so succ timer fires into #maybeResetIdle -> #relockIdleSequences
      s2.dispatch(df('up', 20, [], [pt(1, 5, 0, 20)]));
      clock.advance(100);
      expect(succTimer).toBe(1);
      expect(succResets).toBe(1);
      s2.dispose();
    });

    it('still relocks sequence when a timer scheduled in onActivate is discarded with zero active contacts', () => {
      const clock = createManualClock(0);
      const policies: SurfacePolicyRequirements[] = [];
      let succActivated = 0;
      const pred = makeStubRecognizer('pred', {
        onFrame: (f) => (f.phase === 'up' ? { state: 'ended', payload: {} } : { state: 'possible' }),
      });
      const succ = makeStubRecognizer('succ', {
        policy: () => ({ claimPanX: true }),
        onActivate: (_seed, ctx) => {
          succActivated++;
          ctx.scheduleTimer(100);
        },
        onTimer: () => ({ state: 'idle' }),
      });
      const s = new GestureSession({
        clock,
        gestures: sequence(pred, succ),
        onPolicyChange: (p) => policies.push(p),
      });
      const c1 = pt(1, 0, 0, 0);
      s.dispatch(df('down', 0, [c1]));
      s.dispatch(df('up', 10, [], [pt(1, 0, 0, 10)]));
      expect(succActivated).toBe(1);
      // Policy should now claimPanX because succ is unlocked
      expect(s.policy.claimPanX).toBe(true);

      const pHi = makeStubRecognizer('pHi', {
        policy: () => ({ minContacts: 1 }),
        onFrame: (f) => (f.phase === 'up' ? { state: 'ended', payload: {} } : { state: 'possible' }),
      });
      const predSeq = makeStubRecognizer('predSeq', {
        onFrame: (f) => (f.phase === 'up' ? { state: 'ended', payload: {} } : { state: 'possible' }),
      });
      let discardedTimerRan = false;
      const succSeq = makeStubRecognizer('succSeq', {
        policy: () => ({ claimPanY: true, minContacts: 2 }),
        onActivate: (_seed, ctx) => {
          ctx.scheduleTimer(200);
        },
        onTimer: () => {
          discardedTimerRan = true;
          return { state: 'idle' };
        },
      });
      const s3 = new GestureSession({
        clock,
        gestures: exclusive(pHi, sequence(predSeq, succSeq)),
      });
      s3.dispatch(df('down', 0, [pt(1, 0, 0, 0)]));
      s3.dispatch(df('up', 10, [], [pt(1, 0, 0, 10)]));
      expect(discardedTimerRan).toBe(false);
      // Even if a timer is discarded by slot checks, sequence must relock once idle.
      clock.advance(250);
      expect(s3.policy.claimPanY).toBeUndefined();
    });
  });

  describe('re-entrant updateOptions inside #stopAll', () => {
    it('does not let stale outer #stopAll cancel or wipe contacts after an inner same-topology updateOptions', () => {
      const clock = createManualClock(0);
      const ref: { s?: GestureSession } = {};
      let leafBCancelled = 0;
      let leafAMoves = 0;
      let innerCalled = false;

      const leafA = makeStubRecognizer('a', {
        onFrame: (f) => {
          if (f.phase === 'down') return { state: 'began', payload: {} };
          if (f.phase === 'move') {
            leafAMoves++;
            return { state: 'began', payload: {} };
          }
          return { state: 'unchanged' };
        },
        onCancel: (reason) => {
          if (reason === 'reconfigured' && !innerCalled) {
            innerCalled = true;
            // Re-entrant same-topology updateOptions during outer topology-changing updateOptions
            ref.s?.updateOptions({
              gestures: simultaneous(
                makeStubRecognizer('a', { config: { tag: 'inner' } }),
                makeStubRecognizer('b', { config: { tag: 'inner' } }),
              ),
            });
          }
        },
      });
      const leafB = makeStubRecognizer('b', {
        onFrame: (f) => (f.phase === 'down' ? { state: 'began', payload: {} } : { state: 'unchanged' }),
        onCancel: (reason) => {
          if (reason === 'reconfigured') leafBCancelled++;
        },
      });

      const s = new GestureSession({
        clock,
        gestures: simultaneous(leafA, leafB),
      });
      ref.s = s;
      s.dispatch(df('down', 0, [pt(1, 0, 0, 0)]));

      // Outer topology-changing updateOptions triggers #stopAll('reconfigured')
      s.updateOptions({
        gestures: exclusive(
          makeStubRecognizer('a', { config: { tag: 'outer' } }),
          makeStubRecognizer('c', { config: { tag: 'outer' } }),
        ),
      });

      expect(innerCalled).toBe(true);
      // Outer #stopAll must have aborted when inner updateOptions bumped #reconfigGen
      expect(leafBCancelled).toBe(0);
      expect(leafB.config?.['tag']).toBe('inner');
      // leafA must be reset back to 'idle' so subsequent move events are not dropped
      s.dispatch(df('move', 16, [pt(1, 10, 0, 16)]));
      expect(leafAMoves).toBe(1);
    });
  });

  describe('#bindPlan disposal, minContacts refresh, and #mergedPolicy sync', () => {
    it('disposes all dropped prevLeaves and syncs policy even if an earlier oldLeaf.onDispose calls cancelAll()', () => {
      const clock = createManualClock(0);
      const disposed: string[] = [];
      const ref: { s?: GestureSession } = {};

      const old1 = makeStubRecognizer('old1', {
        policy: () => ({ claimPanX: true }),
        onDispose: () => {
          disposed.push('old1');
          ref.s?.cancelAll('platform-cancel');
        },
      });
      const old2 = makeStubRecognizer('old2', {
        policy: () => ({ claimPanY: true }),
        onDispose: () => {
          disposed.push('old2');
        },
      });

      const s = new GestureSession({
        clock,
        gestures: simultaneous(old1, old2),
      });
      ref.s = s;
      expect(s.policy.claimPanX).toBe(true);
      expect(s.policy.claimPanY).toBe(true);

      const next = makeStubRecognizer('next', {
        policy: () => ({ claimPinchZoom: true }),
      });
      s.updateOptions({ gestures: next });

      expect(disposed).toEqual(['old1', 'old2']);
      expect(s.policy.claimPinchZoom).toBe(true);
      expect(s.policy.claimPanX).toBeUndefined();
      expect(s.policy.claimPanY).toBeUndefined();
    });

    it('refreshes slot.minContacts on same-topology updateOptions even when no slot is cancelled', () => {
      const clock = createManualClock(0);
      let minC = 1;
      let metricsMinSeen = -1;
      let beganCount = 0;

      const r = makeStubRecognizer('r', {
        policy: () => ({ minContacts: minC }),
        updateOptions: (next) => {
          if (typeof next['minContacts'] === 'number') minC = next['minContacts'];
        },
        onMetricsChange: () => {
          metricsMinSeen = minC;
        },
        onFrame: (f) => {
          if (f.phase === 'down') return f.active.length >= 2 ? { state: 'possible' } : { state: 'failed' };
          if (f.phase === 'move' && f.active.length >= 2) {
            beganCount++;
            return { state: 'began', payload: {} };
          }
          return { state: 'idle' };
        },
      });

      const s = new GestureSession({ clock, gestures: r });
      expect(s.policy.minContacts).toBe(1);

      // Update minContacts 1 -> 2 without cancelling any active slot
      s.updateOptions({
        gestures: makeStubRecognizer('r', {
          config: { minContacts: 2 },
          policy: () => ({ minContacts: 2 }),
        }),
      });
      expect(metricsMinSeen).toBe(2);
      expect(s.policy.minContacts).toBe(2);

      // Confirm slot.minContacts === 2 enables multi-touch re-entry after 1F failed
      s.dispatch(df('down', 0, [pt(1, 0, 0, 0)]));
      const c1 = pt(1, 0, 0, 10);
      const c2 = pt(2, 50, 0, 10);
      s.dispatch(df('down', 10, [c1, c2], [c2]));
      s.dispatch(df('move', 20, [c1, c2]));
      expect(beganCount).toBe(1);
    });
  });

  describe('deferred/historical sequence unlock and #prepareCommit re-arbitration', () => {
    it('passes Math.max(timeStamp, lastTime) to onActivate when active contacts are newer than historical end', () => {
      const clock = createManualClock(0);
      let activatedTime = -1;
      let activatedActiveLen = -1;

      const blocker = makeStubRecognizer('blocker', {
        onFrame: (f, ctx) => {
          if (f.phase === 'down' && f.active[0]?.epoch === asContactEpoch(1)) {
            return { state: 'possible' };
          }
          if (f.phase === 'up' && f.changed[0]?.epoch === asContactEpoch(1)) {
            ctx.scheduleTimer(300);
            return { state: 'possible' };
          }
          if (f.phase === 'down' && f.active[0]?.epoch === asContactEpoch(2)) {
            return { state: 'failed' };
          }
          return { state: 'possible' };
        },
      });
      const pred = makeStubRecognizer('pred', {
        onFrame: (f) => {
          if (f.phase === 'up' && f.changed[0]?.epoch === asContactEpoch(1)) return { state: 'ended', payload: {} };
          return { state: 'possible' };
        },
      });
      const succ = makeStubRecognizer('succ', {
        onActivate: (seed) => {
          activatedTime = seed.timeStamp;
          activatedActiveLen = seed.activeContacts.length;
        },
      });

      const s = new GestureSession({
        clock,
        gestures: exclusive(blocker, sequence(pred, succ)),
      });

      // Stroke 1: pred ends at t=10, deferred behind timer-held blocker (e.g. doubleTap)
      s.dispatch(df('down', 0, [pt(1, 0, 0, 0)]));
      s.dispatch(df('up', 10, [], [pt(1, 0, 0, 10)]));
      expect(activatedTime).toBe(-1);

      // Stroke 2: new contact arrives at t=250, failing blocker and flushing historical pred end
      s.dispatch(df('down', 250, [pt(2, 20, 20, 250)]));
      expect(activatedActiveLen).toBe(1);
      expect(activatedTime).toBe(250);
    });

    it('cancels a competing sequence successor activated during #prepareCommit historical flush', () => {
      const clock = createManualClock(0);
      const events: GestureSnapshot[] = [];
      const succCancels: CancelReason[] = [];
      let succActivated = false;

      // Graph where:
      // - `blocker` (exclusive priority over `pred`) defers `pred`'s t=10 historical end via a timer
      // - `race(lateWinner, peer, ...)` causes `lateWinner` to cancel `peer` (`cancelledPossible = true`)
      //   so `#prepareCommit` flushes historical `pred` while `lateWinner` does NOT block `pred`.
      // Note: `lateWinner` and `succ` are in `race` so they compete!
      const blocker = makeStubRecognizer('blocker', {
        onFrame: (f, ctx) => {
          if (f.phase === 'up' && f.changed[0]?.epoch === asContactEpoch(1)) {
            ctx.scheduleTimer(300);
          }
          if (f.phase === 'move') return { state: 'failed' };
          return { state: 'possible' };
        },
      });
      const pred = makeStubRecognizer('pred', {
        onFrame: (f) => {
          if (f.phase === 'up' && f.changed[0]?.epoch === asContactEpoch(1)) return { state: 'ended', payload: {} };
          return { state: 'possible' };
        },
      });
      const succ = makeStubRecognizer('succ', {
        onActivate: (_seed, ctx) => {
          succActivated = true;
          ctx.scheduleTimer(500);
        },
        onCancel: (r) => succCancels.push(r),
      });
      const lateWinner = makeStubRecognizer('lateWinner', {
        onFrame: (f) => {
          if (f.phase === 'move') return { state: 'began', payload: { ok: true } };
          return { state: 'possible' };
        },
      });
      const peer = makeStubRecognizer('peer', {
        onFrame: () => ({ state: 'possible' }),
      });

      const s = new GestureSession({
        clock,
        gestures: exclusive(blocker, race(lateWinner, peer, sequence(pred, succ))),
        onEmit: (snap) => events.push(snap),
      });

      // Stroke 1: blocker possible (with timer), pred ends deferred at t=10
      s.dispatch(df('down', 0, [pt(1, 0, 0, 0)]));
      s.dispatch(df('up', 10, [], [pt(1, 0, 0, 10)]));
      expect(succActivated).toBe(false);

      // Stroke 2: down keeps blocker possible; move fails blocker, lateWinner queues/wins cancelling peer,
      // and #prepareCommit flushes historical pred -> activates succ -> MUST cancel succ before committing lateWinner.
      s.dispatch(df('down', 200, [pt(2, 10, 10, 200)]));
      s.dispatch(df('move', 250, [pt(2, 30, 10, 250)]));

      expect(events.some((e) => e.recognizerId === asRecognizerId('lateWinner') && e.state === 'began')).toBe(true);
      expect(succActivated).toBe(true);
      expect(succCancels).toContain('arbitration-denied');
    });
  });
});
