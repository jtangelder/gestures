// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import type { DirectContactFrame, InputFrame } from '@gestures/core';
import { pointerSensor } from '../../src/index.js';
import { pe } from '../dom-test-helpers.js';

function createRecorder() {
  const frames: InputFrame[] = [];
  const el = document.createElement('div');
  document.body.appendChild(el);
  const ac = new AbortController();
  pointerSensor().connect(el, (frame) => frames.push(frame), ac.signal);
  return {
    el,
    frames,
    direct: () => frames.filter((f): f is DirectContactFrame => f.kind === 'direct'),
    cleanup: () => {
      ac.abort();
      el.remove();
    },
  };
}

describe('Event timing, coalescing, and high-frequency mouse browser quirks', () => {
  it('falls back to the outer event sample when getCoalescedEvents is missing (insecure context)', () => {
    const rec = createRecorder();
    const down = pe('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 10, clientY: 10, buttons: 1, timeStamp: 10 });
    const move = pe('pointermove', { pointerId: 1, pointerType: 'touch', clientX: 25, clientY: 10, buttons: 1, timeStamp: 26 });
    Object.defineProperty(move, 'getCoalescedEvents', { value: undefined, configurable: true });

    rec.el.dispatchEvent(down);
    rec.el.dispatchEvent(move);

    const moves = rec.direct().filter((f) => f.phase === 'move');
    expect(moves).toHaveLength(1);
    expect(moves[0]?.coalesced.length).toBeGreaterThanOrEqual(1);
    expect(moves[0]?.coalesced.at(-1)?.x).toBe(25);
    rec.cleanup();
  });

  it('falls back cleanly when getCoalescedEvents returns an empty array (secondary iOS touch)', () => {
    const rec = createRecorder();
    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, clientX: 10, clientY: 10, buttons: 1, timeStamp: 10 }));
    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'touch', isPrimary: false, clientX: 80, clientY: 80, buttons: 1, timeStamp: 12 }));
    rec.el.dispatchEvent(
      pe('pointermove', { pointerId: 2, pointerType: 'touch', isPrimary: false, clientX: 96, clientY: 84, buttons: 1, timeStamp: 28, coalesced: [] }),
    );

    const moves = rec.direct().filter((f) => f.phase === 'move');
    expect(moves).toHaveLength(1);
    expect(moves[0]?.changed[0]?.x).toBe(96);
    expect(moves[0]?.coalesced.length).toBeGreaterThanOrEqual(1);
    rec.cleanup();
  });

  it('computes sub-pixel coordinates from clientX/clientY rather than trusting truncated or missing movementX/movementY', () => {
    const rec = createRecorder();
    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 10.25, clientY: 20.5, buttons: 1, timeStamp: 10 }));
    const move = pe('pointermove', { pointerId: 1, pointerType: 'touch', clientX: 11.75, clientY: 21.25, buttons: 1, timeStamp: 26 });
    Object.defineProperty(move, 'movementX', { value: 0, configurable: true });
    Object.defineProperty(move, 'movementY', { value: 0, configurable: true });
    rec.el.dispatchEvent(move);

    const moveFrame = rec.direct().find((f) => f.phase === 'move');
    expect(moveFrame?.changed[0]?.x).toBeCloseTo(11.75, 5);
    expect(moveFrame?.changed[0]?.y).toBeCloseTo(21.25, 5);
    rec.cleanup();
  });

  it('downsamples 8000 Hz gaming-mouse coalesced bursts into >= 4 ms buckets while retaining oldest and newest endpoints', () => {
    const rec = createRecorder();
    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, clientX: 0, clientY: 0, buttons: 1, timeStamp: 0 }));

    const burst: PointerEvent[] = [];
    for (let i = 1; i <= 133; i++) {
      burst.push(
        pe('pointermove', {
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: i,
          clientY: 0,
          buttons: 1,
          timeStamp: i * 0.125,
        }),
      );
    }
    rec.el.dispatchEvent(
      pe('pointermove', {
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
        clientX: 133,
        clientY: 0,
        buttons: 1,
        timeStamp: 133 * 0.125,
        coalesced: burst,
      }),
    );

    const moveFrame = rec.direct().find((f) => f.phase === 'move');
    const samples = moveFrame?.coalesced ?? [];
    expect(samples.length).toBeLessThanOrEqual(32);
    expect(samples[0]?.x).toBe(1);
    expect(samples.at(-1)?.x).toBe(133);
    for (let i = 1; i < samples.length - 1; i++) {
      const prev = samples[i - 1];
      const curr = samples[i];
      if (prev && curr) expect(curr.timeStamp - prev.timeStamp).toBeGreaterThanOrEqual(4);
    }
    rec.cleanup();
  });
});
