import { TRACE_SCHEMA_VERSION, TraceParseError, type ParseTraceOptions } from './trace-log.js';

export type AnomalyCode =
  | 'UNMATCHED_POINTER_DOWN'
  | 'ZERO_COORDS_ON_CANCEL'
  | 'NON_MONOTONIC_TIMESTAMP'
  | 'HIGH_DELTA_JUMP'
  | 'SAFARI_DOUBLE_ZOOM'
  | 'TOUCH_BOUNCE_RAPID_TAP'
  | 'COALESCED_OVERFLOW'
  | 'UNTRUSTED_MUTATION'
  | 'UNPREVENTED_DRAGSTART'
  | 'PRESSURE_ZERO_TOUCH'
  | 'PRESSURE_ZERO_PEN'
  | 'RESTING_PALM_CANCEL_STORM'
  | 'UNPREVENTED_SELECTSTART';

export interface TraceAnomaly {
  readonly code: AnomalyCode;
  readonly severity: 'warn' | 'error';
  readonly timeStamp: number;
  readonly message: string;
}

export interface DomTraceEntry {
  readonly type: string;
  readonly timeStamp: number;
  readonly pointerId?: number;
  readonly pointerType?: string;
  readonly isPrimary?: boolean;
  readonly clientX?: number;
  readonly clientY?: number;
  readonly width?: number;
  readonly height?: number;
  readonly pressure?: number;
  readonly button?: number;
  readonly buttons?: number;
  readonly tiltX?: number;
  readonly tiltY?: number;
  readonly persistentDeviceId?: number;
  readonly coalescedCount?: number;
  readonly ctrlKey?: boolean;
  readonly isTrusted: boolean;
  readonly defaultPrevented: boolean;
}

export interface AnalyzeAnomaliesOptions {
  /**
   * When `true` (default), contacts still active at the end of the trace are flagged as `UNMATCHED_POINTER_DOWN`.
   * Set to `false` when inspecting a live mid-gesture snapshot.
   */
  readonly includeOpenContacts?: boolean;
}

export interface ParsedDomTrace {
  readonly version: number;
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly entries: DomTraceEntry[];
}

const TOUCH_BOUNCE_WINDOW_MS = 40;
const TOUCH_BOUNCE_RADIUS_PX = 50;
const MAX_COALESCED_SAMPLES = 32;

function isValidDomTraceEntry(value: unknown): value is DomTraceEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e['type'] === 'string' &&
    typeof e['timeStamp'] === 'number' &&
    Number.isFinite(e['timeStamp']) &&
    typeof e['isTrusted'] === 'boolean' &&
    typeof e['defaultPrevented'] === 'boolean'
  );
}

/** Parses JSONL exported by `DomTraceRecorder.exportJsonl()` back into versioned metadata and entries. */
export function parseDomTrace(jsonl: string, options: ParseTraceOptions = {}): ParsedDomTrace {
  const strict = options.mode === 'strict';
  let version = TRACE_SCHEMA_VERSION;
  let meta: Readonly<Record<string, unknown>> | undefined;
  let headerSeen = false;
  const entries: DomTraceEntry[] = [];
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
      if (strict) throw new TraceParseError(lineNum, 'DOM trace line must be a JSON object');
      continue;
    }
    const obj = parsed as Record<string, unknown>;
    if (!headerSeen && 'v' in obj && !('type' in obj)) {
      headerSeen = true;
      if (obj['v'] !== TRACE_SCHEMA_VERSION) {
        if (strict) throw new TraceParseError(lineNum, `unsupported DOM trace schema version ${String(obj['v'])}`);
        return { version: typeof obj['v'] === 'number' ? obj['v'] : -1, entries: [] };
      }
      version = obj['v'];
      const rawMeta = obj['meta'];
      if (rawMeta !== undefined && rawMeta !== null && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
        meta = rawMeta as Readonly<Record<string, unknown>>;
      }
      continue;
    }
    if (isValidDomTraceEntry(obj)) {
      entries.push(obj);
    } else if (strict) {
      throw new TraceParseError(lineNum, 'invalid DOM trace entry shape');
    }
  }

  return meta !== undefined ? { version, meta, entries } : { version, entries };
}

/** Analyzes recorded DOM event entries for known cross-browser gesture anomalies (pure ES2022, Node-safe). */
export function analyzeAnomalies(
  entries: readonly DomTraceEntry[],
  options: AnalyzeAnomaliesOptions = {},
): TraceAnomaly[] {
  const includeOpenContacts = options.includeOpenContacts !== false;
  const anomalies: TraceAnomaly[] = [];
  // Key active contacts by `${pointerType}:${pointerId}` so concurrent mouse/touch ID collisions do not false-positive
  const active = new Map<string, { x: number; y: number; t: number; trusted: boolean; type: string; pid: number }>();
  let lastT = -Infinity;
  let lastTouchUp = -Infinity;
  let lastTouchUpX: number | undefined;
  let lastTouchUpY: number | undefined;
  let safariGestureOpen = false;
  const recentTouchCancels: number[] = [];

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e) continue;

    if (!Number.isFinite(e.timeStamp)) {
      anomalies.push({
        code: 'NON_MONOTONIC_TIMESTAMP',
        severity: 'warn',
        timeStamp: e.timeStamp,
        message: `Non-finite timestamp (${String(e.timeStamp)}) reported on ${e.type}.`,
      });
      continue;
    }

    if (e.timeStamp < lastT) {
      anomalies.push({
        code: 'NON_MONOTONIC_TIMESTAMP',
        severity: 'warn',
        timeStamp: e.timeStamp,
        message: `Timestamp regressed from ${lastT}ms to ${e.timeStamp}ms on ${e.type}.`,
      });
    } else {
      lastT = e.timeStamp;
    }

    if (e.type === 'gesturestart') safariGestureOpen = true;
    if (e.type === 'gestureend') safariGestureOpen = false;
    if (e.type === 'wheel' && e.ctrlKey && safariGestureOpen) {
      anomalies.push({
        code: 'SAFARI_DOUBLE_ZOOM',
        severity: 'error',
        timeStamp: e.timeStamp,
        message: 'Paired ctrl+wheel event arrived while Safari GestureEvent is active.',
      });
    }

    if (e.type === 'dragstart' && !e.defaultPrevented && active.size > 0) {
      anomalies.push({
        code: 'UNPREVENTED_DRAGSTART',
        severity: 'warn',
        timeStamp: e.timeStamp,
        message: 'Native HTML5 dragstart fired unprevented while pointers were active.',
      });
    }

    if (e.type === 'selectstart' && !e.defaultPrevented && active.size > 0) {
      anomalies.push({
        code: 'UNPREVENTED_SELECTSTART',
        severity: 'warn',
        timeStamp: e.timeStamp,
        message: 'Native selectstart fired unprevented while pointers were active.',
      });
    }

    if ((e.coalescedCount ?? 0) > MAX_COALESCED_SAMPLES) {
      anomalies.push({
        code: 'COALESCED_OVERFLOW',
        severity: 'warn',
        timeStamp: e.timeStamp,
        message: `getCoalescedEvents() returned ${e.coalescedCount} samples (> ${MAX_COALESCED_SAMPLES} cap).`,
      });
    }

    const pid = e.pointerId;
    if (pid === undefined) continue;
    const pointerType = e.pointerType ?? 'unknown';
    const key = `${pointerType}:${pid}`;
    const prev = active.get(key);

    // Check untrusted interference across all active-contact phases
    if (prev && prev.trusted && !e.isTrusted) {
      anomalies.push({
        code: 'UNTRUSTED_MUTATION',
        severity: 'error',
        timeStamp: e.timeStamp,
        message: `Untrusted ${e.type} targeted active trusted ${key}.`,
      });
    }

    if (e.type === 'pointerdown') {
      if (prev) {
        anomalies.push({
          code: 'UNMATCHED_POINTER_DOWN',
          severity: 'error',
          timeStamp: e.timeStamp,
          message: `Duplicate pointerdown for ${key} without prior pointerup/cancel.`,
        });
      }
      const bounceDt = e.timeStamp - lastTouchUp;
      const nearPrevTouch =
        typeof e.clientX !== 'number' ||
        typeof e.clientY !== 'number' ||
        lastTouchUpX === undefined ||
        lastTouchUpY === undefined ||
        Math.hypot(e.clientX - lastTouchUpX, e.clientY - lastTouchUpY) <= TOUCH_BOUNCE_RADIUS_PX;
      if (pointerType === 'touch' && bounceDt >= 0 && bounceDt < TOUCH_BOUNCE_WINDOW_MS && nearPrevTouch) {
        anomalies.push({
          code: 'TOUCH_BOUNCE_RAPID_TAP',
          severity: 'warn',
          timeStamp: e.timeStamp,
          message: `Touch bounce detected (${bounceDt.toFixed(1)}ms < ${TOUCH_BOUNCE_WINDOW_MS}ms).`,
        });
      }
      if (pointerType === 'touch' && e.pressure === 0) {
        anomalies.push({
          code: 'PRESSURE_ZERO_TOUCH',
          severity: 'warn',
          timeStamp: e.timeStamp,
          message: 'Touch pointerdown reported pressure === 0 (non-pressure touch digitizer / Safari).',
        });
      }
      if (pointerType === 'pen' && e.pressure === 0) {
        anomalies.push({
          code: 'PRESSURE_ZERO_PEN',
          severity: 'warn',
          timeStamp: e.timeStamp,
          message: 'Pen pointerdown reported pressure === 0 (non-pressure stylus such as Apple Pencil USB-C).',
        });
      }
      active.set(key, {
        x: e.clientX ?? 0,
        y: e.clientY ?? 0,
        t: e.timeStamp,
        trusted: e.isTrusted,
        type: pointerType,
        pid,
      });
    } else if (e.type === 'pointermove' && prev) {
      const x = e.clientX ?? prev.x;
      const y = e.clientY ?? prev.y;
      const dt = e.timeStamp - prev.t;
      if (dt >= 0 && dt < 32 && Math.hypot(x - prev.x, y - prev.y) > 500) {
        anomalies.push({
          code: 'HIGH_DELTA_JUMP',
          severity: 'warn',
          timeStamp: e.timeStamp,
          message: `Single-frame pointer teleport > 500px detected on ${key}.`,
        });
      }
      prev.x = x;
      prev.y = y;
      prev.t = e.timeStamp;
    } else if (e.type === 'pointerup') {
      if (prev?.type === 'touch') {
        lastTouchUp = e.timeStamp;
        lastTouchUpX = e.clientX ?? prev.x;
        lastTouchUpY = e.clientY ?? prev.y;
      }
      active.delete(key);
    } else if (e.type === 'pointercancel' || e.type === 'lostpointercapture') {
      if (
        prev &&
        typeof e.clientX === 'number' &&
        typeof e.clientY === 'number' &&
        e.clientX === 0 &&
        e.clientY === 0 &&
        Math.hypot(prev.x, prev.y) > 20
      ) {
        anomalies.push({
          code: 'ZERO_COORDS_ON_CANCEL',
          severity: 'warn',
          timeStamp: e.timeStamp,
          message: `${e.type} reported (0,0) while prior sample was (${prev.x},${prev.y}).`,
        });
      }
      active.delete(key);
      if (e.type === 'pointercancel' && pointerType === 'touch') {
        recentTouchCancels.push(e.timeStamp);
        while (recentTouchCancels.length > 0 && e.timeStamp - (recentTouchCancels[0] ?? 0) > 500) {
          recentTouchCancels.shift();
        }
        let hasActivePen = false;
        for (const st of active.values()) {
          if (st.type === 'pen') {
            hasActivePen = true;
            break;
          }
        }
        // Burst of touch pointercancels while pen is active (or >=3 in 500ms) signals a resting-palm storm
        if ((hasActivePen && recentTouchCancels.length >= 2) || recentTouchCancels.length >= 3) {
          anomalies.push({
            code: 'RESTING_PALM_CANCEL_STORM',
            severity: 'warn',
            timeStamp: e.timeStamp,
            message: `Resting-palm cancellation storm detected (${recentTouchCancels.length} touch cancels within 500ms).`,
          });
        }
      }
    }
  }

  if (includeOpenContacts) {
    for (const [key, st] of active) {
      anomalies.push({
        code: 'UNMATCHED_POINTER_DOWN',
        severity: 'error',
        timeStamp: st.t,
        message: `Leaked ${key} never received pointerup or pointercancel.`,
      });
    }
  }

  return anomalies;
}
