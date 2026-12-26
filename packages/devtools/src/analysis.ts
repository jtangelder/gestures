import {
  forEachJsonlObject,
  safeDescribe,
  TRACE_SCHEMA_VERSION,
  TraceParseError,
  type ParseTraceOptions,
} from './trace-log.js';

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

const DOM_ENTRY_OPTIONAL_NUMS = [
  'pointerId',
  'clientX',
  'clientY',
  'width',
  'height',
  'pressure',
  'button',
  'buttons',
  'tiltX',
  'tiltY',
  'persistentDeviceId',
  'coalescedCount',
] as const;

function isValidDomTraceEntry(value: unknown): value is DomTraceEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const e = value as Record<string, unknown>;
  if (
    typeof e['type'] !== 'string' ||
    typeof e['timeStamp'] !== 'number' ||
    !Number.isFinite(e['timeStamp']) ||
    typeof e['isTrusted'] !== 'boolean' ||
    typeof e['defaultPrevented'] !== 'boolean'
  ) {
    return false;
  }
  if (e['pointerType'] !== undefined && typeof e['pointerType'] !== 'string') return false;
  if (e['isPrimary'] !== undefined && typeof e['isPrimary'] !== 'boolean') return false;
  if (e['ctrlKey'] !== undefined && typeof e['ctrlKey'] !== 'boolean') return false;
  for (const key of DOM_ENTRY_OPTIONAL_NUMS) {
    const v = e[key];
    if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v))) return false;
  }
  return true;
}

/** Parses JSONL exported by `DomTraceRecorder.exportJsonl()` back into versioned metadata and entries. */
export function parseDomTrace(jsonl: string, options: ParseTraceOptions = {}): ParsedDomTrace {
  const strict = options.mode === 'strict';
  let version = TRACE_SCHEMA_VERSION;
  let meta: Readonly<Record<string, unknown>> | undefined;
  let headerSeen = false;
  let versionMismatch: ParsedDomTrace | null = null;
  const entries: DomTraceEntry[] = [];

  forEachJsonlObject(jsonl, strict, 'DOM trace line must be a JSON object', (obj, lineNum) => {
    if (!headerSeen && entries.length === 0 && 'v' in obj && !('type' in obj)) {
      headerSeen = true;
      if (obj['v'] !== TRACE_SCHEMA_VERSION) {
        if (strict) throw new TraceParseError(lineNum, `unsupported DOM trace schema version ${safeDescribe(obj['v'])}`);
        versionMismatch = { version: typeof obj['v'] === 'number' ? obj['v'] : -1, entries: [] };
        return false;
      }
      version = obj['v'];
      const rawMeta = obj['meta'];
      if (rawMeta !== undefined && rawMeta !== null && typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
        meta = rawMeta as Readonly<Record<string, unknown>>;
      }
      return true;
    }
    if (isValidDomTraceEntry(obj)) {
      entries.push(obj);
    } else if (strict) {
      throw new TraceParseError(lineNum, 'invalid DOM trace entry shape');
    }
    return true;
  });

  if (versionMismatch) return versionMismatch;
  return meta !== undefined ? { version, meta, entries } : { version, entries };
}

interface ActivePointerState {
  x: number;
  y: number;
  t: number;
  trusted: boolean;
  type: string;
}

interface AnomalyTracker {
  readonly anomalies: TraceAnomaly[];
  readonly active: Map<string, ActivePointerState>;
  readonly recentTouchCancels: number[];
  lastT: number;
  lastTouchUp: number;
  lastTouchUpX: number | undefined;
  lastTouchUpY: number | undefined;
  safariGestureOpen: boolean;
}

function checkPointerDown(
  tr: AnomalyTracker,
  e: DomTraceEntry,
  key: string,
  pointerType: string,
  prev: ActivePointerState | undefined,
): void {
  if (prev) {
    tr.anomalies.push({
      code: 'UNMATCHED_POINTER_DOWN',
      severity: 'error',
      timeStamp: e.timeStamp,
      message: `Duplicate pointerdown for ${key} without prior pointerup/cancel.`,
    });
  }
  const bounceDt = e.timeStamp - tr.lastTouchUp;
  if (
    pointerType === 'touch' &&
    bounceDt >= 0 &&
    bounceDt < TOUCH_BOUNCE_WINDOW_MS &&
    (typeof e.clientX !== 'number' ||
      typeof e.clientY !== 'number' ||
      tr.lastTouchUpX === undefined ||
      tr.lastTouchUpY === undefined ||
      Math.hypot(e.clientX - tr.lastTouchUpX, e.clientY - tr.lastTouchUpY) <= TOUCH_BOUNCE_RADIUS_PX)
  ) {
    tr.anomalies.push({
      code: 'TOUCH_BOUNCE_RAPID_TAP',
      severity: 'warn',
      timeStamp: e.timeStamp,
      message: `Touch bounce detected (${bounceDt.toFixed(1)}ms < ${TOUCH_BOUNCE_WINDOW_MS}ms).`,
    });
  }
  if (pointerType === 'touch' && e.pressure === 0) {
    tr.anomalies.push({
      code: 'PRESSURE_ZERO_TOUCH',
      severity: 'warn',
      timeStamp: e.timeStamp,
      message: 'Touch pointerdown reported pressure === 0 (non-pressure touch digitizer / Safari).',
    });
  }
  if (pointerType === 'pen' && e.pressure === 0) {
    tr.anomalies.push({
      code: 'PRESSURE_ZERO_PEN',
      severity: 'warn',
      timeStamp: e.timeStamp,
      message: 'Pen pointerdown reported pressure === 0 (non-pressure stylus such as Apple Pencil USB-C).',
    });
  }
  tr.active.set(key, {
    x: e.clientX ?? 0,
    y: e.clientY ?? 0,
    t: e.timeStamp,
    trusted: e.isTrusted,
    type: pointerType,
  });
}

function checkPointerCancel(
  tr: AnomalyTracker,
  e: DomTraceEntry,
  pointerType: string,
  key: string,
  prev: ActivePointerState | undefined,
): void {
  if (
    prev &&
    typeof e.clientX === 'number' &&
    typeof e.clientY === 'number' &&
    e.clientX === 0 &&
    e.clientY === 0 &&
    Math.hypot(prev.x, prev.y) > 20
  ) {
    tr.anomalies.push({
      code: 'ZERO_COORDS_ON_CANCEL',
      severity: 'warn',
      timeStamp: e.timeStamp,
      message: `${e.type} reported (0,0) while prior sample was (${prev.x},${prev.y}).`,
    });
  }
  if (e.type === 'pointercancel') tr.active.delete(key);
  if (e.type !== 'pointercancel' || pointerType !== 'touch') return;

  tr.recentTouchCancels.push(e.timeStamp);
  while (tr.recentTouchCancels.length > 0 && e.timeStamp - (tr.recentTouchCancels[0] ?? 0) > 500) {
    tr.recentTouchCancels.shift();
  }
  let hasActivePen = false;
  for (const st of tr.active.values()) {
    if (st.type === 'pen') {
      hasActivePen = true;
      break;
    }
  }
  // Burst of touch pointercancels while pen is active (or >=3 in 500ms) signals a resting-palm storm
  if ((hasActivePen && tr.recentTouchCancels.length >= 2) || tr.recentTouchCancels.length >= 3) {
    tr.anomalies.push({
      code: 'RESTING_PALM_CANCEL_STORM',
      severity: 'warn',
      timeStamp: e.timeStamp,
      message: `Resting-palm cancellation storm detected (${tr.recentTouchCancels.length} touch cancels within 500ms).`,
    });
  }
}

function checkEventOrderingAndStreams(tr: AnomalyTracker, e: DomTraceEntry): boolean {
  if (!Number.isFinite(e.timeStamp)) {
    tr.anomalies.push({
      code: 'NON_MONOTONIC_TIMESTAMP',
      severity: 'warn',
      timeStamp: e.timeStamp,
      message: `Non-finite timestamp (${String(e.timeStamp)}) reported on ${e.type}.`,
    });
    return false;
  }

  if (e.timeStamp < tr.lastT) {
    tr.anomalies.push({
      code: 'NON_MONOTONIC_TIMESTAMP',
      severity: 'warn',
      timeStamp: e.timeStamp,
      message: `Timestamp regressed from ${tr.lastT}ms to ${e.timeStamp}ms on ${e.type}.`,
    });
  } else {
    tr.lastT = e.timeStamp;
  }

  if (e.type === 'gesturestart') tr.safariGestureOpen = true;
  if (e.type === 'gestureend' || e.type === 'visibilitychange' || e.type === 'blur' || e.type === 'pagehide') {
    tr.safariGestureOpen = false;
  }
  if (e.type === 'wheel' && e.ctrlKey && tr.safariGestureOpen) {
    tr.anomalies.push({
      code: 'SAFARI_DOUBLE_ZOOM',
      severity: 'error',
      timeStamp: e.timeStamp,
      message: 'Paired ctrl+wheel event arrived while Safari GestureEvent is active.',
    });
  }
  if (e.type === 'dragstart' && !e.defaultPrevented && tr.active.size > 0) {
    tr.anomalies.push({
      code: 'UNPREVENTED_DRAGSTART',
      severity: 'warn',
      timeStamp: e.timeStamp,
      message: 'Native HTML5 dragstart fired unprevented while pointers were active.',
    });
  }
  if (e.type === 'selectstart' && !e.defaultPrevented && tr.active.size > 0) {
    tr.anomalies.push({
      code: 'UNPREVENTED_SELECTSTART',
      severity: 'warn',
      timeStamp: e.timeStamp,
      message: 'Native selectstart fired unprevented while pointers were active.',
    });
  }
  if ((e.coalescedCount ?? 0) > MAX_COALESCED_SAMPLES) {
    tr.anomalies.push({
      code: 'COALESCED_OVERFLOW',
      severity: 'warn',
      timeStamp: e.timeStamp,
      message: `getCoalescedEvents() returned ${e.coalescedCount} samples (> ${MAX_COALESCED_SAMPLES} cap).`,
    });
  }
  return true;
}

/** Analyzes recorded DOM event entries for known cross-browser gesture anomalies (pure ES2022, Node-safe). */
export function analyzeAnomalies(
  entries: readonly DomTraceEntry[],
  options: AnalyzeAnomaliesOptions = {},
): TraceAnomaly[] {
  const includeOpenContacts = options.includeOpenContacts !== false;
  // Key active contacts by `${pointerType}:${pointerId}` so concurrent mouse/touch ID collisions do not false-positive
  const tr: AnomalyTracker = {
    anomalies: [],
    active: new Map(),
    recentTouchCancels: [],
    lastT: -Infinity,
    lastTouchUp: -Infinity,
    lastTouchUpX: undefined,
    lastTouchUpY: undefined,
    safariGestureOpen: false,
  };

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e || !checkEventOrderingAndStreams(tr, e)) continue;

    const pid = e.pointerId;
    if (pid === undefined) continue;
    const pointerType = e.pointerType ?? 'unknown';
    const key = `${pointerType}:${pid}`;
    const prev = tr.active.get(key);

    // Check untrusted interference across all active-contact phases
    if (prev && prev.trusted && !e.isTrusted) {
      tr.anomalies.push({
        code: 'UNTRUSTED_MUTATION',
        severity: 'error',
        timeStamp: e.timeStamp,
        message: `Untrusted ${e.type} targeted active trusted ${key}.`,
      });
    }

    if (e.type === 'pointerdown') {
      checkPointerDown(tr, e, key, pointerType, prev);
    } else if (e.type === 'pointermove' && prev) {
      const x = e.clientX ?? prev.x;
      const y = e.clientY ?? prev.y;
      const dt = e.timeStamp - prev.t;
      if (dt >= 0 && dt < 32 && Math.hypot(x - prev.x, y - prev.y) > 500) {
        tr.anomalies.push({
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
      if (pointerType === 'touch' || prev?.type === 'touch') {
        tr.lastTouchUp = e.timeStamp;
        tr.lastTouchUpX = e.clientX ?? prev?.x;
        tr.lastTouchUpY = e.clientY ?? prev?.y;
      }
      tr.active.delete(key);
    } else if (e.type === 'pointercancel' || e.type === 'lostpointercapture') {
      checkPointerCancel(tr, e, pointerType, key, prev);
    }
  }

  if (includeOpenContacts) {
    for (const [key, st] of tr.active) {
      tr.anomalies.push({
        code: 'UNMATCHED_POINTER_DOWN',
        severity: 'error',
        timeStamp: st.t,
        message: `Leaked ${key} never received pointerup or pointercancel.`,
      });
    }
  }

  return tr.anomalies;
}
