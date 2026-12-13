import type { GestureSession, InputFrame } from '@gestures/core';
import type { ManualClock } from '@gestures/core/testing';

export const TRACE_SCHEMA_VERSION = 1;

export interface TraceRecord {
  readonly v: number;
  readonly frame: InputFrame;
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

/** Parses JSONL trace text back into canonical InputFrames for deterministic replay. */
export function parseTrace(jsonl: string): InputFrame[] {
  const out: InputFrame[] = [];
  const lines = jsonl.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const parsed = JSON.parse(line) as Partial<TraceRecord>;
    if (parsed.frame && typeof parsed.frame === 'object' && 'kind' in parsed.frame && 'timeStamp' in parsed.frame) {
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
