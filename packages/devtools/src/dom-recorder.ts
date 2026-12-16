export const MAX_TRACE_ENTRIES = 4096;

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
  | 'PRESSURE_ZERO_TOUCH';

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
  readonly pressure?: number;
  readonly buttons?: number;
  readonly coalescedCount?: number;
  readonly ctrlKey?: boolean;
  readonly isTrusted: boolean;
  readonly defaultPrevented: boolean;
}

interface MutableDomTraceEntry {
  type: string;
  timeStamp: number;
  pointerId?: number;
  pointerType?: string;
  isPrimary?: boolean;
  clientX?: number;
  clientY?: number;
  pressure?: number;
  buttons?: number;
  coalescedCount?: number;
  ctrlKey?: boolean;
  isTrusted: boolean;
  defaultPrevented: boolean;
}

const CAPTURE_EVENTS = [
  'pointerdown',
  'pointermove',
  'pointerup',
  'pointercancel',
  'lostpointercapture',
  'wheel',
  'gesturestart',
  'gesturechange',
  'gestureend',
] as const;

/** Analyzes recorded DOM event entries for all 10 known cross-browser gesture anomalies. */
export function analyzeAnomalies(entries: readonly DomTraceEntry[]): TraceAnomaly[] {
  const anomalies: TraceAnomaly[] = [];
  // W04: Key active contacts by `${pointerType}:${pointerId}` so concurrent mouse/touch ID collisions don't false-positive
  const active = new Map<string, { x: number; y: number; t: number; trusted: boolean; type: string; pid: number }>();
  let lastT = -Infinity;
  let lastTouchUp = -Infinity;
  let safariGestureOpen = false;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e) continue;

    if (e.timeStamp < lastT) {
      anomalies.push({
        code: 'NON_MONOTONIC_TIMESTAMP',
        severity: 'warn',
        timeStamp: e.timeStamp,
        message: `Timestamp regressed from ${lastT}ms to ${e.timeStamp}ms on ${e.type}.`,
      });
    }
    lastT = e.timeStamp;

    if (e.type === 'gesturestart') safariGestureOpen = true;
    if (e.type === 'gestureend') safariGestureOpen = false;
    if (e.type === 'wheel' && e.ctrlKey && safariGestureOpen) {
      anomalies.push({
        code: 'SAFARI_DOUBLE_ZOOM',
        severity: 'error',
        timeStamp: e.timeStamp,
        message: 'Paired wheel(ctrlKey) arrived while Safari GestureEvent is active (W45).',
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

    if ((e.coalescedCount ?? 0) > 32) {
      anomalies.push({
        code: 'COALESCED_OVERFLOW',
        severity: 'warn',
        timeStamp: e.timeStamp,
        message: `getCoalescedEvents() returned ${e.coalescedCount} samples (> 32 cap).`,
      });
    }

    const pid = e.pointerId;
    if (pid === undefined) continue;
    const pointerType = e.pointerType ?? 'unknown';
    const key = `${pointerType}:${pid}`;
    const prev = active.get(key);

    // Check untrusted interference across ALL active-contact phases (down/move/up/cancel/lostpointercapture)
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
      if (pointerType === 'touch' && e.timeStamp - lastTouchUp < 40) {
        anomalies.push({
          code: 'TOUCH_BOUNCE_RAPID_TAP',
          severity: 'warn',
          timeStamp: e.timeStamp,
          message: `Touch bounce detected (${(e.timeStamp - lastTouchUp).toFixed(1)}ms < 40ms).`,
        });
      }
      if (pointerType === 'touch' && e.pressure === 0) {
        anomalies.push({
          code: 'PRESSURE_ZERO_TOUCH',
          severity: 'warn',
          timeStamp: e.timeStamp,
          message: 'Touch pointerdown reported pressure === 0 (Safari W08).',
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
      if (dt < 32 && Math.hypot(x - prev.x, y - prev.y) > 500) {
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
      if (prev?.type === 'touch') lastTouchUp = e.timeStamp;
      active.delete(key);
    } else if (e.type === 'pointercancel' || e.type === 'lostpointercapture') {
      if (prev && (e.clientX ?? 0) === 0 && (e.clientY ?? 0) === 0 && Math.hypot(prev.x, prev.y) > 20) {
        anomalies.push({
          code: 'ZERO_COORDS_ON_CANCEL',
          severity: 'warn',
          timeStamp: e.timeStamp,
          message: `${e.type} reported (0,0) while prior sample was (${prev.x},${prev.y}) (W01).`,
        });
      }
      active.delete(key);
    }
  }

  for (const [key, st] of active) {
    anomalies.push({
      code: 'UNMATCHED_POINTER_DOWN',
      severity: 'error',
      timeStamp: st.t,
      message: `Leaked ${key} never received pointerup or pointercancel.`,
    });
  }

  return anomalies;
}

/** Zero-observer-effect passive DOM trace recorder backed by a bounded 4096-entry ring buffer. */
export class DomTraceRecorder {
  #buf: (DomTraceEntry | undefined)[] = new Array<DomTraceEntry | undefined>(MAX_TRACE_ENTRIES);
  #head = 0;
  #size = 0;
  #ac: AbortController | null = null;

  start(target: EventTarget): void {
    this.stop();
    const ac = new AbortController();
    this.#ac = ac;
    // STRICTLY passive — ZERO observer effect on compositor or gesture arbitration!
    const captureOpts: AddEventListenerOptions = { passive: true, capture: true, signal: ac.signal };
    // Bubble phase for dragstart so defaultPrevented accurately reflects whether surface policy suppressed drag
    const bubbleOpts: AddEventListenerOptions = { passive: true, capture: false, signal: ac.signal };

    const onEvent = (raw: Event) => {
      const pe = raw as PointerEvent;
      const we = raw as WheelEvent;
      const entry: MutableDomTraceEntry = {
        type: raw.type,
        timeStamp: raw.timeStamp,
        isTrusted: raw.isTrusted,
        defaultPrevented: raw.defaultPrevented,
      };
      if (typeof pe.pointerId === 'number') entry.pointerId = pe.pointerId;
      if (typeof pe.pointerType === 'string' && pe.pointerType) entry.pointerType = pe.pointerType;
      if (typeof pe.isPrimary === 'boolean') entry.isPrimary = pe.isPrimary;
      if (typeof pe.clientX === 'number') {
        entry.clientX = pe.clientX;
        entry.clientY = pe.clientY;
      }
      if (typeof pe.pressure === 'number') entry.pressure = pe.pressure;
      if (typeof pe.buttons === 'number') entry.buttons = pe.buttons;
      if (raw.type === 'pointermove' && typeof pe.getCoalescedEvents === 'function') {
        entry.coalescedCount = pe.getCoalescedEvents().length;
      }
      if (typeof we.ctrlKey === 'boolean') entry.ctrlKey = we.ctrlKey;
      this.push(entry);
    };

    for (const type of CAPTURE_EVENTS) {
      target.addEventListener(type, onEvent, captureOpts);
    }
    target.addEventListener('dragstart', onEvent, bubbleOpts);
  }

  push(entry: DomTraceEntry): void {
    this.#buf[this.#head] = entry;
    this.#head = (this.#head + 1) & (MAX_TRACE_ENTRIES - 1);
    if (this.#size < MAX_TRACE_ENTRIES) this.#size++;
  }

  entries(): DomTraceEntry[] {
    const out: DomTraceEntry[] = [];
    const start = (this.#head - this.#size) & (MAX_TRACE_ENTRIES - 1);
    for (let i = 0; i < this.#size; i++) {
      const item = this.#buf[(start + i) & (MAX_TRACE_ENTRIES - 1)];
      if (item) out.push(item);
    }
    return out;
  }

  analyze(): TraceAnomaly[] {
    return analyzeAnomalies(this.entries());
  }

  clear(): void {
    this.#buf.fill(undefined);
    this.#head = 0;
    this.#size = 0;
  }

  stop(): void {
    this.#ac?.abort();
    this.#ac = null;
  }
}
