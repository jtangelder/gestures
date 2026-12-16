import type { GestureSession, InputFrame } from '@gestures/core';
import type { ManualClock } from '@gestures/core/testing';

export const TRACE_SCHEMA_VERSION = 1;

export interface TraceRecord {
  readonly v: number;
  readonly frame: InputFrame;
}

const VALID_FRAME_KINDS = new Set(['direct', 'indirect', 'semantic']);

function isValidInputFrame(value: unknown): value is InputFrame {
  if (!value || typeof value !== 'object') return false;
  const f = value as Record<string, unknown>;
  if (typeof f['kind'] !== 'string' || !VALID_FRAME_KINDS.has(f['kind'])) return false;
  if (typeof f['timeStamp'] !== 'number' || !Number.isFinite(f['timeStamp'])) return false;
  return true;
}

function stripPii(frame: InputFrame): InputFrame {
  if ('nativeEvent' in frame) {
    const copy = { ...frame } as Record<string, unknown>;
    delete copy['nativeEvent'];
    return copy as unknown as InputFrame;
  }
  return frame;
}

/** Serializes canonical InputFrames to zero-PII JSONL (one JSON record per line, nativeEvent stripped). */
export function serializeTrace(frames: readonly InputFrame[]): string {
  const lines: string[] = [];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (!f) continue;
    lines.push(JSON.stringify({ v: TRACE_SCHEMA_VERSION, frame: stripPii(f) }));
  }
  return lines.join('\n');
}

/** Parses JSONL trace text back into canonical InputFrames for deterministic replay, validating schema version, kind, and finite timestamps. */
export function parseTrace(jsonl: string): InputFrame[] {
  const out: InputFrame[] = [];
  const lines = jsonl.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const parsed = JSON.parse(line) as Partial<TraceRecord>;
    if (parsed.v === TRACE_SCHEMA_VERSION && isValidInputFrame(parsed.frame)) {
      out.push(parsed.frame);
    }
  }
  return out;
}

/** Deterministically replays recorded InputFrames against a GestureSession + optional ManualClock. */
export function replayTrace(
  frames: readonly InputFrame[],
  session: GestureSession,
  clock?: ManualClock,
): void {
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    if (!frame) continue;
    clock?.set(frame.timeStamp);
    session.dispatch(frame);
  }
}
