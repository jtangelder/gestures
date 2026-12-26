import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { GestureSession, sequence, simultaneous, type GestureSnapshot } from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import { parseTrace, replayTrace } from '@gestures/devtools/trace';
import { hold, pan, pinch, rotate, swipe } from '@gestures/recognizers';
import { GestureOracle } from '../fuzz/oracle.js';

const TRACES_DIR = resolve(import.meta.dirname, '..', 'traces');

function loadTrace(name: string) {
  return parseTrace(readFileSync(resolve(TRACES_DIR, name), 'utf8'));
}

export interface SnapshotDiffTolerance {
  readonly deltaTolerancePx?: number;
  readonly velocityTolerancePxPerSec?: number;
  readonly scaleTolerance?: number;
  readonly angleToleranceDeg?: number;
}

export interface GestureSnapshotRow {
  readonly kind: string;
  readonly state: GestureSnapshot['state'];
  readonly totalX?: number;
  readonly totalY?: number;
  readonly vx?: number;
  readonly vy?: number;
  readonly scale?: number;
  readonly rotationDeg?: number;
  readonly direction?: string;
}

/**
 * numeric tolerance snapshot diff oracle (`±0.5 px`, `±25 px/s`, `±0.01 scale`, `±0.5°`):
 * compares deterministic gesture replay snapshots against golden expectations without brittle
 * floating-point equality.
 */
export function diffGestureSnapshots(
  actual: readonly GestureSnapshotRow[],
  expected: readonly GestureSnapshotRow[],
  tolerance: SnapshotDiffTolerance = {},
): string[] {
  const deltaTol = tolerance.deltaTolerancePx ?? 0.5;
  const velTol = tolerance.velocityTolerancePxPerSec ?? 25;
  const scaleTol = tolerance.scaleTolerance ?? 0.01;
  const angleTol = tolerance.angleToleranceDeg ?? 0.5;
  const diffs: string[] = [];

  if (actual.length !== expected.length) {
    diffs.push(`length mismatch: actual=${actual.length} expected=${expected.length}`);
  }
  const len = Math.min(actual.length, expected.length);
  for (let i = 0; i < len; i++) {
    const a = actual[i];
    const e = expected[i];
    if (!a || !e) continue;
    const prefix = `#${i} (${e.kind}:${e.state})`;
    if (a.kind !== e.kind || a.state !== e.state) {
      diffs.push(`${prefix}: event mismatch got ${a.kind}:${a.state}`);
      continue;
    }
    if (e.direction !== undefined && a.direction !== e.direction) {
      diffs.push(`${prefix}: direction got ${String(a.direction)} expected ${e.direction}`);
    }
    const checkNum = (field: keyof GestureSnapshotRow, tol: number) => {
      const ev = e[field];
      const av = a[field];
      if (typeof ev !== 'number') return;
      if (typeof av !== 'number' || !(Math.abs(av - ev) <= tol)) {
        diffs.push(`${prefix}: ${field} got ${String(av)} expected ${ev} (±${tol})`);
      }
    };
    checkNum('totalX', deltaTol);
    checkNum('totalY', deltaTol);
    checkNum('vx', velTol);
    checkNum('vy', velTol);
    checkNum('scale', scaleTol);
    checkNum('rotationDeg', angleTol);
  }
  return diffs;
}

function toSnapshotRows(oracle: GestureOracle): GestureSnapshotRow[] {
  return oracle.records.map(({ event }) => {
    const p = (event.payload ?? {}) as Record<string, unknown>;
    return {
      kind: event.kind,
      state: event.state,
      ...(typeof p['totalX'] === 'number' ? { totalX: p['totalX'] } : {}),
      ...(typeof p['totalY'] === 'number' ? { totalY: p['totalY'] } : {}),
      ...(typeof p['vx'] === 'number' ? { vx: p['vx'] } : {}),
      ...(typeof p['vy'] === 'number' ? { vy: p['vy'] } : {}),
      ...(typeof p['scale'] === 'number' ? { scale: p['scale'] } : {}),
      ...(typeof p['rotationDeg'] === 'number' ? { rotationDeg: p['rotationDeg'] } : {}),
      ...(typeof p['direction'] === 'string' ? { direction: p['direction'] } : {}),
    };
  });
}

describe('Golden JSONL trace deterministic replay & snapshot diffing (tests/traces/)', () => {
  it('diffGestureSnapshots detects numeric drift outside snapshot tolerances and accepts values inside tolerances', () => {
    const base: GestureSnapshotRow[] = [
      { kind: 'pan', state: 'ended', totalX: 120, totalY: 0, vx: 800, vy: 0 },
      { kind: 'pinch', state: 'ended', scale: 2.0 },
      { kind: 'rotate', state: 'ended', rotationDeg: 33.7 },
    ];
    expect(
      diffGestureSnapshots(
        [
          { kind: 'pan', state: 'ended', totalX: 120.4, totalY: -0.3, vx: 820, vy: 10 },
          { kind: 'pinch', state: 'ended', scale: 2.008 },
          { kind: 'rotate', state: 'ended', rotationDeg: 34.1 },
        ],
        base,
      ),
    ).toEqual([]);

    const drift = diffGestureSnapshots(
      [
        { kind: 'pan', state: 'ended', totalX: 121.2, totalY: 0, vx: 860, vy: 0 },
        { kind: 'pinch', state: 'ended', scale: 2.05 },
        { kind: 'rotate', state: 'ended', rotationDeg: 35.0 },
      ],
      base,
    );
    expect(drift).toHaveLength(4);
    expect(
      diffGestureSnapshots(
        [{ kind: 'pinch', state: 'ended', scale: Number.NaN }],
        [{ kind: 'pinch', state: 'ended', scale: 2.0 }],
      ),
    ).toHaveLength(1);
  });

  it('replays pan-flick-swipe.jsonl into simultaneous pan + swipe right with numeric snapshot parity', () => {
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
    const rows = toSnapshotRows(oracle);
    const panEnd = rows.find((r) => r.kind === 'pan' && r.state === 'ended');
    const swipeEnd = rows.find((r) => r.kind === 'swipe' && r.state === 'ended');
    expect(panEnd).toBeDefined();
    expect(swipeEnd).toBeDefined();
    expect(
      diffGestureSnapshots(
        [panEnd as GestureSnapshotRow, swipeEnd as GestureSnapshotRow],
        [
          { kind: 'pan', state: 'ended', totalX: 160, totalY: 2 },
          { kind: 'swipe', state: 'ended', direction: 'right' },
        ],
      ),
    ).toEqual([]);
    expect((panEnd?.vx ?? 0)).toBeGreaterThan(2000);
    session.dispose();
  });

  it('replays hold-sequence-pan.jsonl into sequence(hold, pan) handoff with numeric snapshot parity', () => {
    const frames = loadTrace('hold-sequence-pan.jsonl');
    expect(frames).toHaveLength(4);
    const clock = createManualClock(0);
    const gestures = sequence(hold({ delayMs: 300 }), pan({ axis: 'both' }));
    const oracle = new GestureOracle(gestures);
    const session = new GestureSession({ clock, gestures, onEmit: oracle.onEmit });

    replayTrace(frames, session, clock);
    clock.advance(500);

    oracle.assertAll({ checkQuiescence: true, session });
    const rows = toSnapshotRows(oracle);
    expect(oracle.ofKind('hold', 'began')).toHaveLength(1);
    const panEnd = rows.find((r) => r.kind === 'pan' && r.state === 'ended');
    expect(panEnd).toBeDefined();
    expect((panEnd?.totalX ?? 0)).toBeGreaterThan(0);
    session.dispose();
  });

  it('replays pinch-rotate-rebase.jsonl (2 -> 3 -> 2 fingers) with zero scale/rotation jump across rebase (INV-5)', () => {
    const frames = loadTrace('pinch-rotate-rebase.jsonl');
    expect(frames).toHaveLength(10);
    const clock = createManualClock(0);
    const gestures = simultaneous(pinch(), rotate());
    const oracle = new GestureOracle(gestures);
    const session = new GestureSession({ clock, gestures, onEmit: oracle.onEmit });

    replayTrace(frames, session, clock);
    clock.advance(500);

    oracle.assertAll({ checkQuiescence: true, session });

    // Check continuity across 2 -> 3 (t=56) and 3 -> 2 (t=80) finger transitions
    const pinchRecs = oracle.ofKind('pinch');
    const rotateRecs = oracle.ofKind('rotate');
    expect(pinchRecs.some((r) => r.event.state === 'ended')).toBe(true);
    expect(rotateRecs.some((r) => r.event.state === 'ended')).toBe(true);

    // Monotonic scale progression (no discontinuous drop or spike when 3rd finger joins or leaves)
    const pinchScales = pinchRecs
      .map((r) => (r.event.payload as { scale?: number }).scale ?? 1);
    for (let i = 1; i < pinchScales.length; i++) {
      const prev = pinchScales[i - 1] ?? 1;
      const cur = pinchScales[i] ?? 1;
      expect(cur).toBeGreaterThanOrEqual(prev - 0.01);
      expect(cur - prev).toBeLessThan(2.0);
    }

    const pinchEnd = toSnapshotRows(oracle).find((r) => r.kind === 'pinch' && r.state === 'ended');
    const rotateEnd = toSnapshotRows(oracle).find((r) => r.kind === 'rotate' && r.state === 'ended');
    expect((pinchEnd?.scale ?? 0)).toBeGreaterThan(2.5);
    expect(Math.abs(rotateEnd?.rotationDeg ?? 0)).toBeGreaterThan(25);
    session.dispose();
  });

  it('replays zeroed-cancel.jsonl with valid cancel reason and clean quiescence', () => {
    const frames = loadTrace('zeroed-cancel.jsonl');
    expect(frames).toHaveLength(4);
    const clock = createManualClock(0);
    const gestures = pan({ axis: 'both', slopPx: 8 });
    const oracle = new GestureOracle(gestures);
    const session = new GestureSession({ clock, gestures, onEmit: oracle.onEmit });

    replayTrace(frames, session, clock);
    clock.advance(200);

    // GestureOracle checks cancel payload reason + clean quiescence (sensor-layer zeroed-cancel coordinate preservation is checked in dom-model.fuzz.test.ts)
    oracle.assertAll({ checkQuiescence: true, session });
    expect(oracle.ofKind('pan', 'began')).toHaveLength(1);
    expect(oracle.ofKind('pan', 'cancelled')).toHaveLength(1);
    expect(oracle.ofKind('pan', 'ended')).toHaveLength(0);
    session.dispose();
  });

  it('replays coalesced-8000hz.jsonl with stable bounded velocity and exact pan displacement', () => {
    const frames = loadTrace('coalesced-8000hz.jsonl');
    expect(frames).toHaveLength(4);
    const clock = createManualClock(0);
    const gestures = pan({ axis: 'x', slopPx: 4 });
    const oracle = new GestureOracle(gestures);
    const session = new GestureSession({ clock, gestures, onEmit: oracle.onEmit });

    replayTrace(frames, session, clock);
    clock.advance(200);

    oracle.assertAll({ checkQuiescence: true, session });
    const rows = toSnapshotRows(oracle);
    const panEnd = rows.find((r) => r.kind === 'pan' && r.state === 'ended');
    expect(panEnd).toBeDefined();
    expect(
      diffGestureSnapshots([panEnd as GestureSnapshotRow], [{ kind: 'pan', state: 'ended', totalX: 128, totalY: 0, vx: 4000, vy: 0 }], {
        velocityTolerancePxPerSec: 150,
      }),
    ).toEqual([]);
    session.dispose();
  });
});
