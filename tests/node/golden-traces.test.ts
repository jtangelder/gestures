import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GestureSession, sequence, simultaneous } from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import { parseTrace, replayTrace } from '@gestures/devtools';
import { hold, pan, pinch, rotate, swipe } from '@gestures/recognizers';
import { GestureOracle } from '../fuzz/oracle.js';

const TRACES_DIR = resolve(import.meta.dirname, '..', 'traces');

function loadTrace(name: string) {
  return parseTrace(readFileSync(resolve(TRACES_DIR, name), 'utf8'));
}

describe('Golden JSONL trace deterministic replay (tests/traces/)', () => {
  it('replays pan-flick-swipe.jsonl into simultaneous pan + swipe right with zero oracle violations', () => {
    const frames = loadTrace('pan-flick-swipe.jsonl');
    expect(frames).toHaveLength(5);
    const clock = createManualClock(0);
    const gestures = simultaneous(
      pan({ axis: 'both', slopPx: 8 }),
      swipe({ maxDurationMs: Infinity, requireDisplacementAlignment: false }),
    );
    const oracle = new GestureOracle(gestures);
    const session = new GestureSession({ clock, gestures, onEmit: oracle.onEmit });

    replayTrace(frames, session, clock);
    clock.advance(500);

    oracle.assertAll({ checkQuiescence: true, session });
    expect(oracle.ofKind('pan', 'ended')).toHaveLength(1);
    const swipes = oracle.ofKind('swipe', 'ended');
    expect(swipes).toHaveLength(1);
    expect((swipes[0]?.event.payload as { direction?: string })?.direction).toBe('right');
    session.dispose();
  });

  it('replays hold-sequence-pan.jsonl into sequence(hold, pan) handoff with zero oracle violations', () => {
    const frames = loadTrace('hold-sequence-pan.jsonl');
    expect(frames).toHaveLength(4);
    const clock = createManualClock(0);
    const gestures = sequence(hold({ delayMs: 300 }), pan({ axis: 'both' }));
    const oracle = new GestureOracle(gestures);
    const session = new GestureSession({ clock, gestures, onEmit: oracle.onEmit });

    replayTrace(frames, session, clock);
    clock.advance(500);

    oracle.assertAll({ checkQuiescence: true, session });
    expect(oracle.ofKind('hold', 'began')).toHaveLength(1);
    expect(oracle.ofKind('pan', 'began')).toHaveLength(1);
    expect(oracle.ofKind('pan', 'ended')).toHaveLength(1);
    session.dispose();
  });

  it('replays pinch-rotate-rebase.jsonl into simultaneous pinch + rotate with zero oracle violations', () => {
    const frames = loadTrace('pinch-rotate-rebase.jsonl');
    expect(frames).toHaveLength(6);
    const clock = createManualClock(0);
    const gestures = simultaneous(pinch(), rotate());
    const oracle = new GestureOracle(gestures);
    const session = new GestureSession({ clock, gestures, onEmit: oracle.onEmit });

    replayTrace(frames, session, clock);
    clock.advance(500);

    oracle.assertAll({ checkQuiescence: true, session });
    expect(oracle.ofKind('pinch', 'ended')).toHaveLength(1);
    expect(oracle.ofKind('rotate', 'ended')).toHaveLength(1);
    session.dispose();
  });
});
