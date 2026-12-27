import { TRACE_SCHEMA_VERSION } from './trace-log.js';

const DEFAULT_MAX_TRACE_ENTRIES = 4096;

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
  readonly twist?: number;
  readonly tangentialPressure?: number;
  readonly persistentDeviceId?: number;
  readonly coalescedCount?: number;
  readonly ctrlKey?: boolean;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
  readonly deltaX?: number;
  readonly deltaY?: number;
  readonly deltaMode?: number;
  readonly scale?: number;
  readonly rotation?: number;
  readonly isTrusted: boolean;
  readonly defaultPrevented: boolean;
}

export interface DomTraceRecorderOptions {
  /** Maximum ring buffer capacity before oldest entries are evicted (default: 4096). */
  readonly maxEntries?: number;
}

export interface DomTraceRecordOptions {
  /** Optional AbortSignal to stop recording automatically. */
  readonly signal?: AbortSignal;
  /** Record `getCoalescedEvents().length` on `pointermove` (default: `true`). */
  readonly recordCoalesced?: boolean;
}

type MutableDomTraceEntry = { -readonly [K in keyof DomTraceEntry]: DomTraceEntry[K] };

// Strictly zero touchstart/touchmove/touchend listeners so recording never triggers WebKit VoiceOver click suppression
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

const TARGET_BUBBLE_EVENTS = ['dragstart', 'selectstart', 'contextmenu'] as const;
const RECONCILE_CAPTURE_EVENTS = [
  'pointerdown',
  'pointermove',
  'pointerup',
  'wheel',
  'gesturestart',
  'gesturechange',
  'gestureend',
] as const;

function resolveOwnerDocument(target: EventTarget): Document | null {
  if ('nodeType' in target) {
    const node = target as Node;
    return node.nodeType === 9 ? (node as Document) : (node.ownerDocument ?? null);
  }
  if ('document' in target) return (target as Window).document ?? null;
  return null;
}

function resolveOwnerWindow(target: EventTarget, doc: Document | null): Window | null {
  if (!('nodeType' in target) && 'document' in target && 'addEventListener' in target) return target as Window;
  return doc?.defaultView ?? null;
}

/** Zero-observer-effect passive DOM trace recorder backed by a bounded ring buffer. */
export class DomTraceRecorder {
  readonly #capacity: number;
  #buf: (DomTraceEntry | undefined)[];
  #head = 0;
  #size = 0;
  #droppedCount = 0;
  #ac: AbortController | null = null;
  #cleanupSignal: (() => void) | null = null;

  constructor(options: DomTraceRecorderOptions = {}) {
    const raw = options.maxEntries;
    this.#capacity =
      raw !== undefined && Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_MAX_TRACE_ENTRIES;
    this.#buf = new Array<DomTraceEntry | undefined>(this.#capacity);
  }

  get isRecording(): boolean {
    return this.#ac !== null;
  }

  get size(): number {
    return this.#size;
  }

  get droppedCount(): number {
    return this.#droppedCount;
  }

  /** Starts passive recording on `target` (plus ownerDocument/ownerWindow lifecycle events) and returns a `stop` function. */
  start(target: EventTarget, options: DomTraceRecordOptions = {}): () => void {
    this.stop();
    if (options.signal?.aborted) return () => {};
    const ac = new AbortController();
    this.#ac = ac;
    const recordCoalesced = options.recordCoalesced !== false;

    // Strictly passive: zero observer effect on compositor or gesture arbitration
    const captureOpts: AddEventListenerOptions = { passive: true, capture: true, signal: ac.signal };
    // Bubble phase for dragstart/selectstart/contextmenu so defaultPrevented accurately reflects surface policy suppression
    const bubbleOpts: AddEventListenerOptions = { passive: true, capture: false, signal: ac.signal };
    const pendingBubbleEntries = new WeakMap<Event, MutableDomTraceEntry>();

    const resolveShadowRoot = (t: EventTarget): Node | null => {
      const root = 'getRootNode' in t ? (t as Node).getRootNode() : null;
      return root?.nodeType === 11 ? root : null;
    };

    const syncPrevented = (raw: Event) => {
      const entry = pendingBubbleEntries.get(raw);
      if (entry && raw.defaultPrevented) entry.defaultPrevented = true;
    };

    let realmAc: AbortController | null = null;
    let boundDoc: Document | null = null;
    let boundWin: Window | null = null;
    let boundShadowRoot: Node | null = null;

    const syncRealm = (checkShadow: boolean): { doc: Document | null; win: Window | null } => {
      const doc = resolveOwnerDocument(target);
      const win = resolveOwnerWindow(target, doc);
      const docChanged = doc !== boundDoc || win !== boundWin;
      const shadowRoot = checkShadow || docChanged ? resolveShadowRoot(target) : boundShadowRoot;
      if (realmAc === null || docChanged || shadowRoot !== boundShadowRoot) {
        realmAc?.abort();
        realmAc = new AbortController();
        boundDoc = doc;
        boundWin = win;
        boundShadowRoot = shadowRoot;
        const realmBubbleOpts: AddEventListenerOptions = { passive: true, capture: false, signal: realmAc.signal };
        const syncBubbleTarget = win ?? doc;
        for (const type of RECONCILE_CAPTURE_EVENTS) {
          if (syncBubbleTarget && syncBubbleTarget !== target) {
            syncBubbleTarget.addEventListener(type, syncPrevented, realmBubbleOpts);
          }
        }
        for (const type of TARGET_BUBBLE_EVENTS) {
          // selectstart is non-composed so it stops at the ShadowRoot boundary; dragstart is composed.
          const bubbleTarget = type === 'selectstart' ? (shadowRoot ?? syncBubbleTarget) : syncBubbleTarget;
          if (bubbleTarget && bubbleTarget !== target) {
            bubbleTarget.addEventListener(type, syncPrevented, realmBubbleOpts);
          }
        }
        const onLifecycle = (raw: Event) => {
          const realm = syncRealm(false);
          const expected = raw.type === 'visibilitychange' ? realm.doc : realm.win;
          const source = raw.type === 'visibilitychange' ? doc : win;
          if (source !== expected) return;
          recordEvent(raw);
        };
        // Bind document/window lifecycle events on their real EventTargets (never on Element where they never fire)
        doc?.addEventListener('visibilitychange', onLifecycle, realmBubbleOpts);
        win?.addEventListener('blur', onLifecycle, realmBubbleOpts);
        win?.addEventListener('pagehide', onLifecycle, realmBubbleOpts);
      }
      return { doc, win };
    };

    const onEvent = (raw: Event) => {
      syncRealm(raw.type === 'selectstart');
      recordEvent(raw);
    };

    const recordEvent = (raw: Event) => {
      const pe = raw as PointerEvent & { readonly persistentDeviceId?: number };
      const we = raw as WheelEvent;
      const entry: MutableDomTraceEntry = {
        type: raw.type,
        timeStamp: raw.timeStamp,
        isTrusted: Boolean(raw.isTrusted),
        defaultPrevented: Boolean(raw.defaultPrevented),
      };
      if (typeof pe.pointerId === 'number') entry.pointerId = pe.pointerId;
      if (typeof pe.pointerType === 'string' && pe.pointerType) entry.pointerType = pe.pointerType;
      if (typeof pe.isPrimary === 'boolean') entry.isPrimary = pe.isPrimary;
      if (typeof pe.clientX === 'number') {
        entry.clientX = pe.clientX;
        entry.clientY = pe.clientY;
      }
      if (typeof pe.width === 'number' && pe.width > 0) entry.width = pe.width;
      if (typeof pe.height === 'number' && pe.height > 0) entry.height = pe.height;
      if (typeof pe.pressure === 'number') entry.pressure = pe.pressure;
      if (typeof pe.button === 'number') entry.button = pe.button;
      if (typeof pe.buttons === 'number') entry.buttons = pe.buttons;
      if (typeof pe.tiltX === 'number' && pe.tiltX !== 0) entry.tiltX = pe.tiltX;
      if (typeof pe.tiltY === 'number' && pe.tiltY !== 0) entry.tiltY = pe.tiltY;
      if (typeof pe.twist === 'number' && pe.twist !== 0) entry.twist = pe.twist;
      if (typeof pe.tangentialPressure === 'number' && pe.tangentialPressure !== 0) {
        entry.tangentialPressure = pe.tangentialPressure;
      }
      if (typeof pe.persistentDeviceId === 'number' && pe.persistentDeviceId > 0) {
        entry.persistentDeviceId = pe.persistentDeviceId;
      }
      if (recordCoalesced && raw.type === 'pointermove' && typeof pe.getCoalescedEvents === 'function') {
        entry.coalescedCount = pe.getCoalescedEvents().length;
      }
      if (typeof we.ctrlKey === 'boolean') entry.ctrlKey = we.ctrlKey;
      if (we.shiftKey) entry.shiftKey = true;
      if (we.altKey) entry.altKey = true;
      if (we.metaKey) entry.metaKey = true;
      if (raw.type === 'wheel') {
        // Read deltaMode before deltaX/deltaY so Firefox lazy WheelEvent deltaMode state is never mutated early
        if (typeof we.deltaMode === 'number') entry.deltaMode = we.deltaMode;
        if (typeof we.deltaX === 'number') entry.deltaX = we.deltaX;
        if (typeof we.deltaY === 'number') entry.deltaY = we.deltaY;
        pendingBubbleEntries.set(raw, entry);
      } else if (raw.type === 'gesturestart' || raw.type === 'gesturechange' || raw.type === 'gestureend') {
        const ge = raw as Event & { readonly scale?: number; readonly rotation?: number };
        if (typeof ge.scale === 'number') entry.scale = ge.scale;
        if (typeof ge.rotation === 'number') entry.rotation = ge.rotation;
        pendingBubbleEntries.set(raw, entry);
      } else if (
        raw.type === 'pointerdown' ||
        raw.type === 'pointermove' ||
        raw.type === 'pointerup' ||
        raw.type === 'dragstart' ||
        raw.type === 'selectstart' ||
        raw.type === 'contextmenu'
      ) {
        pendingBubbleEntries.set(raw, entry);
      }
      this.#record(entry);
    };

    for (const type of CAPTURE_EVENTS) {
      target.addEventListener(type, onEvent, captureOpts);
    }
    for (const type of TARGET_BUBBLE_EVENTS) {
      target.addEventListener(type, onEvent, bubbleOpts);
    }
    // Reconcile defaultPrevented after target bubble handlers (e.g. attachSurface registered after start())
    for (const type of RECONCILE_CAPTURE_EVENTS) {
      target.addEventListener(type, syncPrevented, bubbleOpts);
    }
    ac.signal.addEventListener('abort', () => realmAc?.abort(), { once: true });
    syncRealm(true);

    const extSignal = options.signal;
    if (extSignal) {
      const onAbort = () => {
        if (this.#ac === ac) this.stop();
      };
      extSignal.addEventListener('abort', onAbort, { once: true });
      this.#cleanupSignal = () => extSignal.removeEventListener('abort', onAbort);
    }

    return () => {
      if (this.#ac === ac) this.stop();
    };
  }

  #record(entry: DomTraceEntry): void {
    if (this.#size === this.#capacity) this.#droppedCount++;
    this.#buf[this.#head] = entry;
    this.#head = (this.#head + 1) % this.#capacity;
    if (this.#size < this.#capacity) this.#size++;
  }

  entries(): DomTraceEntry[] {
    const out: DomTraceEntry[] = [];
    const start = (this.#head - this.#size + this.#capacity) % this.#capacity;
    for (let i = 0; i < this.#size; i++) {
      const item = this.#buf[(start + i) % this.#capacity];
      if (item) out.push(item);
    }
    return out;
  }

  /** Exports recorded zero-PII DOM events as versioned JSONL (always prefixed with a schema header line). */
  exportJsonl(meta?: Readonly<Record<string, unknown>>): string {
    const header = meta !== undefined ? { v: TRACE_SCHEMA_VERSION, meta } : { v: TRACE_SCHEMA_VERSION };
    const lines: string[] = [JSON.stringify(header)];
    for (const entry of this.entries()) lines.push(JSON.stringify(entry));
    return lines.join('\n');
  }

  clear(): void {
    this.#buf.fill(undefined);
    this.#head = 0;
    this.#size = 0;
    this.#droppedCount = 0;
  }

  stop(): void {
    this.#cleanupSignal?.();
    this.#cleanupSignal = null;
    this.#ac?.abort();
    this.#ac = null;
  }
}
