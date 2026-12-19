import { describe, expect, it } from 'vitest';
import {
  asContactEpoch,
  GestureSession,
  MOD_ALT,
  MOD_SHIFT,
  simultaneous,
  type DirectContact,
  type DirectContactFrame,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import {
  edge,
  hold,
  pan,
  pinch,
  quickScale,
  rotate,
  swipe,
  tap,
  transform,
  withPalmGuard,
} from '../src/index.js';
import { makeContact, makeDirectFrame } from './helpers.js';

const c = (x: number, y: number, t: number, epoch = 1): DirectContact =>
  makeContact(x, y, t, asContactEpoch(epoch), { pointerId: epoch, isPrimary: epoch === 1 });

const df = (
  phase: DirectContactFrame['phase'],
  t: number,
  contacts: DirectContact[],
  modifiers = 0,
): DirectContactFrame => ({
  ...makeDirectFrame(phase, t, phase === 'up' || phase === 'cancel' ? [] : contacts, contacts),
  modifiers,
});

describe('Recognizer modifiers payloads and enabled option', () => {
  it('propagates keyboard modifiers bitmask onto pan, tap, hold, swipe, edge, pinch, rotate, transform, and quickScale payloads', () => {
    const seen: Record<string, number> = {};
    const clock = createManualClock(0);

    // pan + swipe
    const s1 = new GestureSession({
      clock,
      gestures: simultaneous(
        pan({ axis: 'x', slopPx: 4, onChange: (p) => { seen['pan'] = p.modifiers; } }),
        swipe({ mode: 'fling', minDistancePx: 20, minVelocityPxPerSec: 100, onRecognize: (p) => { seen['swipe'] = p.modifiers; } }),
      ),
    });
    s1.dispatch(df('down', 0, [c(0, 0, 0)], MOD_SHIFT));
    s1.dispatch(df('move', 16, [c(40, 0, 16)], MOD_SHIFT | MOD_ALT));
    s1.dispatch(df('up', 32, [c(80, 0, 32)], MOD_SHIFT | MOD_ALT));
    expect(seen['pan']).toBe(MOD_SHIFT | MOD_ALT);
    expect(seen['swipe']).toBe(MOD_SHIFT | MOD_ALT);
    s1.dispose();

    // tap
    const s2 = new GestureSession({
      clock,
      gestures: tap({ onRecognize: (p) => { seen['tap'] = p.modifiers; } }),
    });
    s2.dispatch(df('down', 100, [c(10, 10, 100)], MOD_SHIFT));
    s2.dispatch(df('up', 120, [c(10, 10, 120)], MOD_SHIFT));
    expect(seen['tap']).toBe(MOD_SHIFT);
    s2.dispose();

    // hold (timer-fired payload retains active modifiers)
    const s3 = new GestureSession({
      clock,
      gestures: hold({ delayMs: 50, onStart: (p) => { seen['hold'] = p.modifiers; } }),
    });
    s3.dispatch(df('down', 200, [c(10, 10, 200)], MOD_ALT));
    clock.advance(60);
    expect(seen['hold']).toBe(MOD_ALT);
    s3.dispose();

    // edge
    const s4 = new GestureSession({
      clock,
      metrics: { width: 400, height: 400 },
      gestures: edge({ edge: 'left', edgeWidthPx: 30, slopPx: 4, onStart: (p) => { seen['edge'] = p.modifiers; } }),
    });
    s4.dispatch(df('down', 300, [c(10, 50, 300)], MOD_SHIFT));
    s4.dispatch(df('move', 316, [c(40, 50, 316)], MOD_SHIFT));
    expect(seen['edge']).toBe(MOD_SHIFT);
    s4.dispose();

    // pinch + rotate + transform
    const s5 = new GestureSession({
      clock,
      metrics: { width: 400, height: 400 },
      gestures: simultaneous(
        pinch({ slopPx: 2, scaleSlop: 0.01, onChange: (p) => { seen['pinch'] = p.modifiers; } }),
        rotate({ arcSlopPx: 2, minAngleDeg: 1, onChange: (p) => { seen['rotate'] = p.modifiers; } }),
        transform({ onChange: (p) => { seen['transform'] = p.modifiers; } }),
      ),
    });
    s5.dispatch({ ...makeDirectFrame('down', 400, [c(100, 100, 400, 1), c(200, 100, 400, 2)], [c(100, 100, 400, 1), c(200, 100, 400, 2)]), modifiers: MOD_SHIFT });
    s5.dispatch({ ...makeDirectFrame('move', 416, [c(80, 70, 416, 1), c(220, 130, 416, 2)], [c(80, 70, 416, 1), c(220, 130, 416, 2)]), modifiers: MOD_SHIFT });
    expect(seen['pinch']).toBe(MOD_SHIFT);
    expect(seen['rotate']).toBe(MOD_SHIFT);
    expect(seen['transform']).toBe(MOD_SHIFT);
    s5.dispose();

    // quickScale
    const s6 = new GestureSession({
      clock,
      gestures: quickScale({ dragSlopPx: 4, onChange: (p) => { seen['quickScale'] = p.modifiers; } }),
    });
    s6.dispatch(df('down', 500, [c(50, 50, 500)], MOD_ALT));
    s6.dispatch(df('up', 520, [c(50, 50, 520)], MOD_ALT));
    s6.dispatch(df('down', 600, [c(50, 50, 600)], MOD_ALT));
    s6.dispatch(df('move', 616, [c(50, 90, 616)], MOD_ALT));
    expect(seen['quickScale']).toBe(MOD_ALT);
    s6.dispose();
  });

  it('supports enabled: false on recognizers without claiming policy or blocking peers, and cancels live gestures when toggled off', () => {
    const events: string[] = [];
    const build = (panEnabled: boolean) =>
      withPalmGuard(
        simultaneous(
          pan({
            id: 'drag',
            axis: 'x',
            slopPx: 4,
            enabled: panEnabled,
            onStart: () => events.push('pan:start'),
            onCancel: (e) => events.push(`pan:cancel:${e.reason}`),
          }),
          tap({
            id: 'tap',
            onRecognize: () => events.push('tap'),
          }),
        ),
      );

    const session = new GestureSession({ gestures: build(false) });
    // Disabled pan must NOT claim pan-x in merged surface policy
    expect(session.policy.claimPanX).toBeFalsy();

    // Drag while disabled does not trigger pan
    session.dispatch(df('down', 0, [c(0, 0, 0)]));
    session.dispatch(df('move', 16, [c(50, 0, 16)]));
    session.dispatch(df('up', 32, [c(50, 0, 32)]));
    expect(events).toEqual([]);

    // Re-enable pan via topology-preserving updateOptions -> policy updates & pan activates
    session.updateOptions({ gestures: build(true) });
    expect(session.policy.claimPanX).toBe(true);
    session.dispatch(df('down', 100, [c(0, 0, 100)]));
    session.dispatch(df('move', 116, [c(50, 0, 116)]));
    expect(events).toEqual(['pan:start']);

    // Toggling enabled: false mid-drag cancels the live pan cleanly without cancelling unrelated recognizers
    session.updateOptions({ gestures: build(false) });
    expect(events).toEqual(['pan:start', 'pan:cancel:reconfigured']);
    expect(session.policy.claimPanX).toBeFalsy();
    session.dispose();
  });
});
