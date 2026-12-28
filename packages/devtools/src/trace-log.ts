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

/** Error raised by `parseTrace()` in `'strict'` mode when a trace line fails schema validation. */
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

const VALID_FRAME_KINDS = new Set(['direct', 'indirect', 'semantic']);
const VALID_DIRECT_PHASES = new Set(['hover', 'down', 'move', 'chord', 'up', 'cancel']);
const VALID_INDIRECT_MODALITIES = new Set(['scroll', 'pinch', 'rotate']);
const VALID_INDIRECT_PHASES = new Set(['start', 'move', 'end', 'cancel']);
const VALID_SEMANTIC_ACTIONS = new Set(['tap', 'nudge', 'zoom', 'rotate', 'cancel']);
const VALID_CANCEL_REASONS = new Set([
  'platform-cancel',
  'lost-capture',
  'drag-start',
  'window-blur',
  'environment-change',
  'arbitration-denied',
  'escalated',
  'yielded',
  'reconfigured',
  'disposed',
  'ime-composition',
]);
const BLOCKED_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isValidDirectContact(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  return (
    isFiniteNum(c['epoch']) &&
    isFiniteNum(c['pointerId']) &&
    typeof c['deviceKind'] === 'string' &&
    c['deviceKind'].length > 0 &&
    typeof c['isPrimary'] === 'boolean' &&
    isFiniteNum(c['x']) &&
    isFiniteNum(c['y']) &&
    isFiniteNum(c['width']) &&
    isFiniteNum(c['height']) &&
    isFiniteNum(c['pressure']) &&
    typeof c['hasPressure'] === 'boolean' &&
    isFiniteNum(c['altitudeAngle']) &&
    isFiniteNum(c['azimuthAngle']) &&
    isFiniteNum(c['tiltX']) &&
    isFiniteNum(c['tiltY']) &&
    isFiniteNum(c['twist']) &&
    isFiniteNum(c['tangentialPressure']) &&
    isFiniteNum(c['button']) &&
    isFiniteNum(c['buttons']) &&
    typeof c['isEraser'] === 'boolean' &&
    (c['persistentDeviceId'] === undefined || isFiniteNum(c['persistentDeviceId'])) &&
    isFiniteNum(c['timeStamp']) &&
    typeof c['isTrusted'] === 'boolean'
  );
}

function isValidContactArray(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (!isValidDirectContact(value[i])) return false;
  }
  return true;
}

/** Formats untrusted JSON values safely for error messages (avoids TypeError on `{ "toString": 1 }`). */
function safeDescribe(value: unknown): string {
  return typeof value === 'object' && value !== null ? '[object]' : String(value);
}

function validateInputFrame(value: unknown): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'frame must be an object';
  const f = value as Record<string, unknown>;
  const kind = f['kind'];
  if (typeof kind !== 'string' || !VALID_FRAME_KINDS.has(kind)) {
    return `unsupported frame kind "${safeDescribe(kind)}"`;
  }
  if (!isFiniteNum(f['timeStamp'])) {
    return 'frame.timeStamp must be a finite number';
  }
  if (typeof f['isTrusted'] !== 'boolean') {
    return 'frame.isTrusted must be a boolean';
  }
  if (kind === 'direct') {
    if (typeof f['phase'] !== 'string' || !VALID_DIRECT_PHASES.has(f['phase'])) {
      return `unsupported direct frame phase "${safeDescribe(f['phase'])}"`;
    }
    if (
      !isValidContactArray(f['changed']) ||
      !isValidContactArray(f['active']) ||
      !isValidContactArray(f['coalesced']) ||
      !isValidContactArray(f['predicted'])
    ) {
      return 'direct frame requires valid changed, active, coalesced, and predicted contact arrays';
    }
    if (!isFiniteNum(f['modifiers'])) {
      return 'direct frame requires finite numeric modifiers';
    }
    if (
      f['cancelReason'] !== undefined &&
      (typeof f['cancelReason'] !== 'string' || !VALID_CANCEL_REASONS.has(f['cancelReason']))
    ) {
      return `unsupported direct frame cancelReason "${safeDescribe(f['cancelReason'])}"`;
    }
  } else if (kind === 'indirect') {
    const modality = f['modality'];
    if (typeof modality !== 'string' || !VALID_INDIRECT_MODALITIES.has(modality)) {
      return `unsupported indirect frame modality "${safeDescribe(modality)}"`;
    }
    if (typeof f['phase'] !== 'string' || !VALID_INDIRECT_PHASES.has(f['phase'])) {
      return `unsupported indirect frame phase "${safeDescribe(f['phase'])}"`;
    }
    if (!isFiniteNum(f['modifiers'])) {
      return 'indirect frame requires finite numeric modifiers';
    }
    if (
      modality === 'scroll' &&
      (!isFiniteNum(f['deltaX']) ||
        !isFiniteNum(f['deltaY']) ||
        !isFiniteNum(f['x']) ||
        !isFiniteNum(f['y']) ||
        typeof f['isMomentum'] !== 'boolean' ||
        typeof f['isDiscrete'] !== 'boolean')
    ) {
      return 'indirect scroll frame requires finite deltaX, deltaY, x, y and boolean isMomentum/isDiscrete';
    }
    if (
      modality === 'pinch' &&
      (!isFiniteNum(f['scale']) ||
        !isFiniteNum(f['deltaScale']) ||
        !isFiniteNum(f['x']) ||
        !isFiniteNum(f['y']) ||
        typeof f['isDiscrete'] !== 'boolean' ||
        (f['deltaRotationRad'] !== undefined && !isFiniteNum(f['deltaRotationRad'])))
    ) {
      return 'indirect pinch frame requires finite scale, deltaScale, x, y, optional deltaRotationRad, and boolean isDiscrete';
    }
    if (
      modality === 'rotate' &&
      (!isFiniteNum(f['rotationRad']) || !isFiniteNum(f['deltaRotationRad']) || !isFiniteNum(f['x']) || !isFiniteNum(f['y']))
    ) {
      return 'indirect rotate frame requires finite rotationRad, deltaRotationRad, x, and y';
    }
  } else if (kind === 'semantic') {
    const action = f['action'];
    if (typeof action !== 'string' || !VALID_SEMANTIC_ACTIONS.has(action)) {
      return `unsupported semantic frame action "${safeDescribe(action)}"`;
    }
    if (action === 'nudge' && (!isFiniteNum(f['deltaX']) || !isFiniteNum(f['deltaY']))) {
      return 'semantic nudge frame requires finite deltaX and deltaY';
    }
    if (action === 'zoom' && !isFiniteNum(f['scaleFactor'])) {
      return 'semantic zoom frame requires finite scaleFactor';
    }
    if (action === 'rotate' && !isFiniteNum(f['deltaRotationRad'])) {
      return 'semantic rotate frame requires finite deltaRotationRad';
    }
    if (
      (f['x'] !== undefined && !isFiniteNum(f['x'])) ||
      (f['y'] !== undefined && !isFiniteNum(f['y']))
    ) {
      return 'semantic frame optional x and y must be finite numbers';
    }
    if (f['boundary'] !== undefined && f['boundary'] !== 'min' && f['boundary'] !== 'max') {
      return `unsupported semantic frame boundary "${safeDescribe(f['boundary'])}"`;
    }
    if (
      action === 'cancel' &&
      f['reason'] !== undefined &&
      (typeof f['reason'] !== 'string' || !VALID_CANCEL_REASONS.has(f['reason']))
    ) {
      return `unsupported semantic frame reason "${safeDescribe(f['reason'])}"`;
    }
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

function safeJsonReviver(key: string, value: unknown): unknown {
  return BLOCKED_JSON_KEYS.has(key) ? undefined : value;
}

/** Checks whether a raw JSON line could contain a blocked property key (including `\uXXXX`-escaped spellings). */
function mayContainBlockedKey(line: string): boolean {
  return (
    line.includes('__proto__') ||
    line.includes('constructor') ||
    line.includes('prototype') ||
    line.includes('\\u')
  );
}

/** Internal JSONL line parser used by `parseTrace`; returning `false` from `visit` stops early. */
function forEachJsonlObject(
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
      // Only pass the JS reviver when a blocked key or Unicode escape is present so clean traces stay on the C++ fast path
      parsed = mayContainBlockedKey(line) ? JSON.parse(line, safeJsonReviver) : JSON.parse(line);
    } catch (err) {
      if (strict) {
        const msg =
          err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string'
            ? (err as { message: string }).message
            : 'invalid JSON';
        throw new TraceParseError(lineNum, msg);
      }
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
 * Validates schema version, frame kind (`direct`, `indirect`, `semantic`),
 * finite timestamps, and per-kind required fields.
 */
export function parseTrace(jsonl: string, options: ParseTraceOptions = {}): InputFrame[] {
  const strict = options.mode === 'strict';
  const out: InputFrame[] = [];
  forEachJsonlObject(jsonl, strict, 'record must be a JSON object', (obj, lineNum) => {
    const rec = obj as Partial<TraceRecord>;
    if (rec.v !== TRACE_SCHEMA_VERSION) {
      if (strict) throw new TraceParseError(lineNum, `unsupported schema version ${safeDescribe(rec.v)}`);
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
  let maxTimeStamp = -Infinity;
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    if (!frame) continue;
    if (frame.timeStamp > maxTimeStamp) maxTimeStamp = frame.timeStamp;
    clock?.set(maxTimeStamp);
    target.dispatch(frame);
  }
  const flushMs = options?.flushMs;
  if (clock && flushMs !== undefined && Number.isFinite(flushMs) && flushMs > 0) {
    if (clock.advance) clock.advance(flushMs);
    else if (Number.isFinite(maxTimeStamp)) clock.set(maxTimeStamp + flushMs);
  }
}
