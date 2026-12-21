import type { InputFrame } from '@gestures/core';

export const TRACE_SCHEMA_VERSION = 1;

export interface TraceRecord {
  readonly v: number;
  readonly frame: InputFrame;
}

export interface ParseTraceOptions {
  /** `'strict'` throws `TraceParseError` on any invalid line; `'lenient'` (default) skips invalid lines. */
  readonly mode?: 'strict' | 'lenient';
}

export interface ReplayTarget {
  dispatch(frame: InputFrame): unknown;
}

export interface ReplayClock {
  set(nowMs: number): void;
  advance?(deltaMs: number): void;
}

export interface ReplayTraceOptions {
  /** Optional trailing clock advance in milliseconds after the final frame to flush pending timers. */
  readonly flushMs?: number;
}

/** Error raised by `parseTrace(jsonl, { mode: 'strict' })` when a trace line fails schema validation. */
export class TraceParseError extends Error {
  readonly line: number;
  readonly reason: string;

  constructor(line: number, reason: string) {
    super(`Trace parse error on line ${line}: ${reason}`);
    this.name = 'TraceParseError';
    this.line = line;
    this.reason = reason;
  }
}

const VALID_FRAME_KINDS = new Set(['direct', 'indirect', 'semantic', 'custom']);

function validateInputFrame(value: unknown): string | null {
  if (value === null || typeof value !== 'object') return 'frame must be an object';
  const f = value as Record<string, unknown>;
  const kind = f['kind'];
  if (typeof kind !== 'string' || !VALID_FRAME_KINDS.has(kind)) {
    return `unsupported frame kind "${String(kind)}"`;
  }
  if (typeof f['timeStamp'] !== 'number' || !Number.isFinite(f['timeStamp'])) {
    return 'frame.timeStamp must be a finite number';
  }
  if (typeof f['isTrusted'] !== 'boolean') {
    return 'frame.isTrusted must be a boolean';
  }
  if (kind === 'direct') {
    if (typeof f['phase'] !== 'string') return 'direct frame requires string phase';
    if (
      !Array.isArray(f['changed']) ||
      !Array.isArray(f['active']) ||
      !Array.isArray(f['coalesced']) ||
      !Array.isArray(f['predicted'])
    ) {
      return 'direct frame requires changed, active, coalesced, and predicted arrays';
    }
    if (typeof f['modifiers'] !== 'number' || !Number.isFinite(f['modifiers'])) {
      return 'direct frame requires finite numeric modifiers';
    }
  } else if (kind === 'indirect') {
    if (typeof f['modality'] !== 'string' || typeof f['phase'] !== 'string') {
      return 'indirect frame requires string modality and phase';
    }
    if (typeof f['modifiers'] !== 'number' || !Number.isFinite(f['modifiers'])) {
      return 'indirect frame requires finite numeric modifiers';
    }
  } else if (kind === 'semantic') {
    if (typeof f['action'] !== 'string') return 'semantic frame requires string action';
  } else if (kind === 'custom') {
    if (typeof f['sensorType'] !== 'string') return 'custom frame requires string sensorType';
  }
  return null;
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

/** Internal JSONL line parser shared by `parseTrace` and `parseDomTrace`; returning `false` from `visit` stops early. */
export function forEachJsonlObject(
  jsonl: string,
  strict: boolean,
  nonObjectMessage: string,
  visit: (obj: Record<string, unknown>, lineNum: number) => boolean,
): void {
  const lines = jsonl.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? '').trim();
    if (!line) continue;
    const lineNum = i + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      if (strict) throw new TraceParseError(lineNum, err instanceof Error ? err.message : 'invalid JSON');
      continue;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      if (strict) throw new TraceParseError(lineNum, nonObjectMessage);
      continue;
    }
    if (!visit(parsed as Record<string, unknown>, lineNum)) return;
  }
}

/**
 * Parses JSONL trace text back into canonical InputFrames for deterministic replay.
 * Validates schema version, frame kind (`direct`, `indirect`, `semantic`, `custom`),
 * finite timestamps, and per-kind required fields.
 */
export function parseTrace(jsonl: string, options: ParseTraceOptions = {}): InputFrame[] {
  const strict = options.mode === 'strict';
  const out: InputFrame[] = [];
  forEachJsonlObject(jsonl, strict, 'record must be a JSON object', (obj, lineNum) => {
    const rec = obj as Partial<TraceRecord>;
    if (rec.v !== TRACE_SCHEMA_VERSION) {
      if (strict) throw new TraceParseError(lineNum, `unsupported schema version ${String(rec.v)}`);
      return true;
    }
    const frameError = validateInputFrame(rec.frame);
    if (frameError !== null) {
      if (strict) throw new TraceParseError(lineNum, frameError);
      return true;
    }
    out.push(rec.frame as InputFrame);
    return true;
  });
  return out;
}

/** Deterministically replays recorded InputFrames against a session/target and optional manual clock. */
export function replayTrace(
  frames: readonly InputFrame[],
  target: ReplayTarget,
  clock?: ReplayClock,
  options?: ReplayTraceOptions,
): void {
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    if (!frame) continue;
    clock?.set(frame.timeStamp);
    target.dispatch(frame);
  }
  const flushMs = options?.flushMs;
  if (flushMs !== undefined && Number.isFinite(flushMs) && flushMs > 0) {
    clock?.advance?.(flushMs);
  }
}
