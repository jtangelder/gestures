import { performance } from 'node:perf_hooks';
import {
  asContactEpoch,
  exclusive,
  GestureSession,
  simultaneous,
  type DirectContact,
  type DirectContactFrame,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import { hold, pan, pinch, rotate, swipe, tap } from '@gestures/recognizers';
import { describe, expect, it } from 'vitest';

const FRAME_120HZ_MS = 1000 / 120; // 8.333 ms
/** Generous CI regression guard: hot-path dispatch must consume < 5% of a 120 Hz frame (~416 us/op). */
const MAX_HOT_PATH_MS_PER_OP = FRAME_120HZ_MS * 0.05;

function makeContact(id: number, x: number, y: number, timeStamp: number): DirectContact {
  return {
    epoch: asContactEpoch(id),
    pointerId: id,
    deviceKind: 'touch',
    isPrimary: id === 1,
    x,
    y,
    width: 10,
    height: 10,
    pressure: 0.5,
    hasPressure: true,
    altitudeAngle: Math.PI / 2,
    azimuthAngle: 0,
    tiltX: 0,
    tiltY: 0,
    twist: 0,
    tangentialPressure: 0,
    button: 0,
    buttons: 1,
    isEraser: false,
    timeStamp,
    isTrusted: true,
  };
}

function makeDirectFrame(
  phase: DirectContactFrame['phase'],
  active: readonly DirectContact[],
  changed: readonly DirectContact[],
  timeStamp: number,
): DirectContactFrame {
  return {
    kind: 'direct',
    phase,
    active,
    changed,
    coalesced: [],
    predicted: [],
    modifiers: 0,
    timeStamp,
    isTrusted: true,
  };
}

interface BenchResult {
  readonly label: string;
  readonly ops: number;
  readonly totalMs: number;
  readonly usPerOp: number;
  readonly opsPerSec: number;
  readonly pctOf120HzFrame: number;
}

function runBench(label: string, warmup: number, iterations: number, fn: (i: number) => void): BenchResult {
  for (let i = 0; i < warmup; i++) fn(i);
  const start = performance.now();
  for (let i = 0; i < iterations; i++) fn(warmup + i);
  const totalMs = Math.max(0.001, performance.now() - start);
  const msPerOp = totalMs / iterations;
  return {
    label,
    ops: iterations,
    totalMs,
    usPerOp: msPerOp * 1000,
    opsPerSec: Math.round((iterations / totalMs) * 1000),
    pctOf120HzFrame: (msPerOp / FRAME_120HZ_MS) * 100,
  };
}

describe('120 Hz Hot-Path Performance & Lifecycle Regression Guard', () => {
  it('stays well below 5% of a 120 Hz frame budget across 1F pan, full recognizer graph, 2F Procrustes transform, and session lifecycle', () => {
    const results: BenchResult[] = [];
    let sink = 0;

    // 1. Single-finger pan hot-path move
    {
      const clock = createManualClock(0);
      const session = new GestureSession({
        clock,
        gestures: [
          pan({
            axis: 'both',
            onChange: (p) => {
              sink += p.deltaX;
            },
          }),
        ],
      });
      const c0 = makeContact(1, 100, 100, 0);
      session.dispatch(makeDirectFrame('down', [c0], [c0], 0));
      const c1 = makeContact(1, 130, 100, 8);
      session.dispatch(makeDirectFrame('move', [c1], [c1], 8));

      const res = runBench('1F pan move', 1000, 20_000, (i) => {
        const t = 16 + i * 8;
        const x = 130 + (i & 255);
        const c = makeContact(1, x, 100 + ((i >> 3) & 31), t);
        session.dispatch(makeDirectFrame('move', [c], [c], t));
      });
      session.dispose();
      results.push(res);
      expect(res.usPerOp / 1000).toBeLessThan(MAX_HOT_PATH_MS_PER_OP);
    }

    // 2. Full multi-recognizer tree 1F move (pan + pinch + rotate + tap2/tap1 + swipe + hold)
    {
      const clock = createManualClock(0);
      const session = new GestureSession({
        clock,
        gestures: [
          simultaneous(
            pan({
              axis: 'both',
              onChange: (p) => {
                sink += p.deltaX;
              },
            }),
            pinch(),
            rotate(),
          ),
          exclusive(tap({ taps: 2 }), tap({ taps: 1 })),
          swipe(),
          hold(),
        ],
      });
      const c0 = makeContact(1, 100, 100, 0);
      session.dispatch(makeDirectFrame('down', [c0], [c0], 0));
      const c1 = makeContact(1, 130, 100, 8);
      session.dispatch(makeDirectFrame('move', [c1], [c1], 8));

      const res = runBench('Full graph 1F move', 500, 10_000, (i) => {
        const t = 16 + i * 8;
        const c = makeContact(1, 130 + (i & 255), 100 + ((i >> 2) & 63), t);
        session.dispatch(makeDirectFrame('move', [c], [c], t));
      });
      session.dispose();
      results.push(res);
      expect(res.usPerOp / 1000).toBeLessThan(MAX_HOT_PATH_MS_PER_OP);
    }

    // 3. Two-finger simultaneous pinch + rotate + pan Procrustes move
    {
      const clock = createManualClock(0);
      const session = new GestureSession({
        clock,
        gestures: [
          simultaneous(
            pan({ axis: 'both' }),
            pinch({
              onChange: (p) => {
                sink += p.scale;
              },
            }),
            rotate({
              onChange: (r) => {
                sink += r.rotationRad;
              },
            }),
          ),
        ],
      });
      const a0 = makeContact(1, 120, 150, 0);
      const b0 = makeContact(2, 200, 150, 4);
      session.dispatch(makeDirectFrame('down', [a0], [a0], 0));
      session.dispatch(makeDirectFrame('down', [a0, b0], [b0], 4));

      const res = runBench('2F pinch+rotate+pan', 500, 10_000, (i) => {
        const t = 16 + i * 8;
        const angle = (i & 63) * 0.05;
        const radius = 50 + (i & 31);
        const dx = Math.cos(angle) * radius;
        const dy = Math.sin(angle) * radius;
        const a = makeContact(1, 160 - dx, 150 - dy, t);
        const b = makeContact(2, 160 + dx, 150 + dy, t);
        session.dispatch(makeDirectFrame('move', [a, b], [a, b], t));
      });
      session.dispose();
      results.push(res);
      expect(res.usPerOp / 1000).toBeLessThan(MAX_HOT_PATH_MS_PER_OP);
    }

    // 4. GestureSession construction (DAG compile) + dispose lifecycle
    {
      const res = runBench('Session construct+dispose', 200, 2_000, () => {
        const s = new GestureSession({
          clock: createManualClock(0),
          gestures: [
            simultaneous(pan({ axis: 'both' }), pinch(), rotate()),
            exclusive(tap({ taps: 2 }), tap({ taps: 1 })),
            swipe(),
            hold(),
          ],
        });
        sink += s.policy.minContacts ?? 0;
        s.dispose();
      });
      results.push(res);
      // Lifecycle must complete in well under 2 ms/op
      expect(res.usPerOp / 1000).toBeLessThan(2);
    }

    expect(Number.isFinite(sink)).toBe(true);

    const summary = results
      .map(
        (r) =>
          `  ${r.label.padEnd(26)} ${r.usPerOp.toFixed(2).padStart(7)} us/op  (${String(r.opsPerSec).padStart(8)} ops/s, ${r.pctOf120HzFrame.toFixed(3)}% of 120Hz frame)`,
      )
      .join('\n');
    console.info(`\n[@gestures 120 Hz microbench]\n${summary}`);
  });
});
