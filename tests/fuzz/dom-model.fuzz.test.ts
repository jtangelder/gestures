// @vitest-environment happy-dom
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exclusive, race, simultaneous } from '@gestures/core';
import { attach, pointerSensor, standardPlugins, type GestureHandle } from '@gestures/dom';
import { hold, pan, pinch, rotate, swipe, tap } from '@gestures/recognizers';
import { fuzzOptions } from './config.js';
import { GestureOracle } from './oracle.js';

/** opaque pointerId pool (negative, zero, small, int32 max, uint32 max). */
const OPAQUE_POINTER_IDS = [-1, 0, 1, 2, 2147483647, 4294967295] as const;

interface TrackedTarget {
  readonly target: EventTarget;
  readonly origAdd: EventTarget['addEventListener'];
  readonly origRemove: EventTarget['removeEventListener'];
}

/**
 * Tracks exact active event listeners across `el`, `document`, and `window`,
 * accounting for explicit `removeEventListener`, `{ signal }` abort cleanup, and `{ once: true }`.
 */
class ListenerLeakTracker {
  readonly #records = new Map<
    EventTarget,
    Map<string, Map<EventListenerOrEventListenerObject, { wrapped: EventListenerOrEventListenerObject; cleanup?: () => void }>>
  >();
  readonly #installed: TrackedTarget[] = [];

  install(target: EventTarget): void {
    const origAdd = target.addEventListener.bind(target);
    const origRemove = target.removeEventListener.bind(target);
    this.#installed.push({ target, origAdd, origRemove });

    const byType = new Map<
      string,
      Map<EventListenerOrEventListenerObject, { wrapped: EventListenerOrEventListenerObject; cleanup?: () => void }>
    >();
    this.#records.set(target, byType);

    const drop = (key: string, fn: EventListenerOrEventListenerObject) => {
      const m = byType.get(key);
      if (!m) return;
      const entry = m.get(fn);
      if (entry) {
        entry.cleanup?.();
        m.delete(fn);
      }
      if (m.size === 0) byType.delete(key);
    };

    target.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (!listener) return;
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      const once = typeof options === 'object' && Boolean(options?.once);
      const signal = typeof options === 'object' ? options?.signal : undefined;
      if (signal?.aborted) return;

      const key = `${type}:${capture ? '1' : '0'}`;
      let m = byType.get(key);
      if (!m) {
        m = new Map();
        byType.set(key, m);
      }
      if (m.has(listener)) {
        origAdd(type, m.get(listener)?.wrapped ?? listener, options);
        return;
      }

      const wrapped: EventListenerOrEventListenerObject = once
        ? (ev: Event) => {
            drop(key, listener);
            if (typeof listener === 'function') listener.call(target, ev);
            else listener.handleEvent(ev);
          }
        : listener;

      const entry: { wrapped: EventListenerOrEventListenerObject; cleanup?: () => void } = { wrapped };
      if (signal) {
        const onAbort = () => drop(key, listener);
        signal.addEventListener('abort', onAbort, { once: true });
        entry.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      m.set(listener, entry);
      origAdd(type, wrapped, options);
    }) as EventTarget['addEventListener'];

    target.removeEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions,
    ) => {
      if (!listener) return;
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      const key = `${type}:${capture ? '1' : '0'}`;
      const existing = byType.get(key)?.get(listener);
      drop(key, listener);
      origRemove(type, existing?.wrapped ?? listener, options);
    }) as EventTarget['removeEventListener'];
  }

  get totalActive(): number {
    let total = 0;
    for (const byType of this.#records.values()) {
      for (const m of byType.values()) total += m.size;
    }
    return total;
  }

  restore(): void {
    for (const { target, origAdd, origRemove } of this.#installed) {
      target.addEventListener = origAdd;
      target.removeEventListener = origRemove;
    }
    this.#installed.length = 0;
    this.#records.clear();
  }
}

interface DomFuzzModel {
  mounted: boolean;
  readonly activePointers: Map<string, { pointerId: number; x: number; y: number; pointerType: 'touch' | 'mouse' | 'pen' }>;
  timeMs: number;
  initialMountListenerCount: number | null;
}

const ptrKey = (pointerType: 'touch' | 'mouse' | 'pen', pointerId: number): string => `${pointerType}:${pointerId}`;

interface DomFuzzReal {
  readonly el: HTMLDivElement;
  readonly oracle: GestureOracle;
  readonly tracker: ListenerLeakTracker;
  readonly captures: Set<number>;
  readonly initialTouchAction: string;
  readonly makeGestures: () => ReturnType<typeof race>;
  handle: GestureHandle | null;
  visibilityState: 'visible' | 'hidden';
  transitions: number;
  mount(): void;
  dispose(): void;
}

function makePointerEvent(
  type: string,
  init: {
    pointerId: number;
    pointerType: 'touch' | 'mouse' | 'pen';
    clientX: number;
    clientY: number;
    isPrimary: boolean;
    button: number;
    buttons: number;
    pressure?: number;
  },
): PointerEvent {
  const ev = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: init.pointerId,
    pointerType: init.pointerType,
    clientX: init.clientX,
    clientY: init.clientY,
    isPrimary: init.isPrimary,
    button: init.button,
    buttons: init.buttons,
    pressure: init.pressure ?? (init.buttons > 0 ? 0.5 : 0),
    width: init.pointerType === 'touch' ? 14 : 1,
    height: init.pointerType === 'touch' ? 14 : 1,
  });
  return ev;
}

function advanceTime(m: DomFuzzModel, dtMs: number): void {
  const clamped = Math.max(0, dtMs);
  m.timeMs += clamped;
  if (clamped > 0) vi.advanceTimersByTime(clamped);
}

class PointerDownCmd implements fc.Command<DomFuzzModel, DomFuzzReal> {
  constructor(
    readonly pointerId: number,
    readonly pointerType: 'touch' | 'mouse' | 'pen',
    readonly x: number,
    readonly y: number,
    readonly dt: number,
  ) {}
  check(): boolean {
    return true;
  }
  run(m: DomFuzzModel, r: DomFuzzReal): void {
    r.transitions++;
    advanceTime(m, this.dt);
    const key = ptrKey(this.pointerType, this.pointerId);
    const isPrimary = m.activePointers.size === 0 || m.activePointers.has(key);
    m.activePointers.set(key, { pointerId: this.pointerId, x: this.x, y: this.y, pointerType: this.pointerType });
    const ev = makePointerEvent('pointerdown', {
      pointerId: this.pointerId,
      pointerType: this.pointerType,
      clientX: this.x,
      clientY: this.y,
      isPrimary,
      button: 0,
      buttons: 1,
    });
    expect(() => r.el.dispatchEvent(ev)).not.toThrow();
  }
  toString(): string {
    return `down(id=${this.pointerId},${this.pointerType},${this.x},${this.y},+${this.dt}ms)`;
  }
}

class PointerMoveCmd implements fc.Command<DomFuzzModel, DomFuzzReal> {
  constructor(
    readonly pointerId: number,
    readonly pointerType: 'touch' | 'mouse' | 'pen',
    readonly x: number,
    readonly y: number,
    readonly dt: number,
  ) {}
  check(): boolean {
    return true;
  }
  run(m: DomFuzzModel, r: DomFuzzReal): void {
    r.transitions++;
    advanceTime(m, this.dt);
    const key = ptrKey(this.pointerType, this.pointerId);
    const existing = m.activePointers.get(key);
    const ptType = existing?.pointerType ?? this.pointerType;
    if (existing) {
      existing.x = this.x;
      existing.y = this.y;
    }
    const ev = makePointerEvent('pointermove', {
      pointerId: this.pointerId,
      pointerType: ptType,
      clientX: this.x,
      clientY: this.y,
      isPrimary: m.activePointers.keys().next().value === key,
      button: -1,
      buttons: existing ? 1 : 0,
    });
    expect(() => document.dispatchEvent(ev)).not.toThrow();
  }
  toString(): string {
    return `move(id=${this.pointerId},${this.pointerType},${this.x},${this.y},+${this.dt}ms)`;
  }
}

class PointerUpCmd implements fc.Command<DomFuzzModel, DomFuzzReal> {
  constructor(
    readonly pointerId: number,
    readonly pointerType: 'touch' | 'mouse' | 'pen',
    readonly dt: number,
  ) {}
  check(): boolean {
    return true;
  }
  run(m: DomFuzzModel, r: DomFuzzReal): void {
    r.transitions++;
    advanceTime(m, this.dt);
    const key = ptrKey(this.pointerType, this.pointerId);
    const existing = m.activePointers.get(key);
    m.activePointers.delete(key);
    const ev = makePointerEvent('pointerup', {
      pointerId: this.pointerId,
      pointerType: this.pointerType,
      clientX: existing?.x ?? 100,
      clientY: existing?.y ?? 100,
      isPrimary: true,
      button: 0,
      buttons: 0,
    });
    expect(() => document.dispatchEvent(ev)).not.toThrow();
  }
  toString(): string {
    return `up(id=${this.pointerId},${this.pointerType},+${this.dt}ms)`;
  }
}

/** Browser-zeroed pointercancel (clientX: 0, clientY: 0 — INV-4). */
class ZeroedPointerCancelCmd implements fc.Command<DomFuzzModel, DomFuzzReal> {
  constructor(
    readonly pointerId: number,
    readonly pointerType: 'touch' | 'mouse' | 'pen',
    readonly dt: number,
  ) {}
  check(): boolean {
    return true;
  }
  run(m: DomFuzzModel, r: DomFuzzReal): void {
    r.transitions++;
    advanceTime(m, this.dt);
    const key = ptrKey(this.pointerType, this.pointerId);
    m.activePointers.delete(key);
    const ev = makePointerEvent('pointercancel', {
      pointerId: this.pointerId,
      pointerType: this.pointerType,
      clientX: 0,
      clientY: 0,
      isPrimary: true,
      button: 0,
      buttons: 0,
      pressure: 0,
    });
    expect(() => document.dispatchEvent(ev)).not.toThrow();
  }
  toString(): string {
    return `zeroedCancel(id=${this.pointerId},${this.pointerType},+${this.dt}ms)`;
  }
}

class WindowBlurCmd implements fc.Command<DomFuzzModel, DomFuzzReal> {
  check(): boolean {
    return true;
  }
  run(m: DomFuzzModel, r: DomFuzzReal): void {
    r.transitions++;
    m.activePointers.clear();
    expect(() => window.dispatchEvent(new Event('blur'))).not.toThrow();
  }
  toString(): string {
    return 'window.blur()';
  }
}

class VisibilityHiddenCmd implements fc.Command<DomFuzzModel, DomFuzzReal> {
  check(): boolean {
    return true;
  }
  run(m: DomFuzzModel, r: DomFuzzReal): void {
    r.transitions++;
    r.visibilityState = 'hidden';
    m.activePointers.clear();
    expect(() => document.dispatchEvent(new Event('visibilitychange'))).not.toThrow();
    r.visibilityState = 'visible';
  }
  toString(): string {
    return 'visibilitychange(hidden)';
  }
}

class DragStartCmd implements fc.Command<DomFuzzModel, DomFuzzReal> {
  constructor(readonly cancelable: boolean) {}
  check(): boolean {
    return true;
  }
  run(_m: DomFuzzModel, r: DomFuzzReal): void {
    r.transitions++;
    const ev = new Event('dragstart', { bubbles: true, cancelable: this.cancelable });
    expect(() => r.el.dispatchEvent(ev)).not.toThrow();
  }
  toString(): string {
    return `dragstart(cancelable=${String(this.cancelable)})`;
  }
}

class DestroyAndRemountCmd implements fc.Command<DomFuzzModel, DomFuzzReal> {
  constructor(readonly remount: boolean) {}
  check(): boolean {
    return true;
  }
  run(m: DomFuzzModel, r: DomFuzzReal): void {
    r.transitions++;
    if (m.mounted) {
      r.dispose();
      m.mounted = false;
      m.activePointers.clear();

      // INV-7: Touch-action & root user-select restored + zero leaked listeners after dispose()
      r.oracle.checkTeardown({
        expectedTouchAction: r.initialTouchAction,
        actualTouchAction: r.el.style.getPropertyValue('touch-action'),
        leakedListeners: r.tracker.totalActive,
      });
      expect(document.documentElement.style.getPropertyValue('user-select')).toBe('');

      // INV-3: Events fired while disposed must never emit
      r.el.dispatchEvent(
        makePointerEvent('pointerdown', {
          pointerId: 99,
          pointerType: 'touch',
          clientX: 120,
          clientY: 120,
          isPrimary: true,
          button: 0,
          buttons: 1,
        }),
      );
      document.dispatchEvent(
        makePointerEvent('pointermove', {
          pointerId: 99,
          pointerType: 'touch',
          clientX: 200,
          clientY: 120,
          isPrimary: true,
          button: -1,
          buttons: 1,
        }),
      );
      document.dispatchEvent(
        makePointerEvent('pointerup', {
          pointerId: 99,
          pointerType: 'touch',
          clientX: 200,
          clientY: 120,
          isPrimary: true,
          button: 0,
          buttons: 0,
        }),
      );
      vi.advanceTimersByTime(350);
    }

    if (this.remount) {
      r.mount();
      m.mounted = true;
      if (m.initialMountListenerCount === null) {
        m.initialMountListenerCount = r.tracker.totalActive;
      } else {
        // INV-7: Listener count must not drift across mount -> dispose -> mount cycles
        expect(r.tracker.totalActive).toBe(m.initialMountListenerCount);
      }
    }
  }
  toString(): string {
    return this.remount ? 'destroyAndRemount()' : 'destroy()';
  }
}

describe('Stateful DOM Model-Checking Fuzzer (12,000+ transitions, INV-1..INV-7)', () => {
  const origVisibilityStateDesc = Object.getOwnPropertyDescriptor(document, 'visibilityState');

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
  });

  afterEach(() => {
    vi.useRealTimers();
    if (origVisibilityStateDesc) Object.defineProperty(document, 'visibilityState', origVisibilityStateDesc);
    else delete (document as unknown as Record<string, unknown>)['visibilityState'];
    document.body.replaceChildren();
    document.documentElement.style.removeProperty('user-select');
    document.documentElement.style.removeProperty('-webkit-user-select');
  });

  it('satisfies INV-1..INV-7 across 12,000+ adversarial DOM pointer, blur, visibility, zeroed-cancel, and destroy/remount transitions', () => {
    let totalTransitions = 0;

    const arbPointerId = fc.constantFrom(...OPAQUE_POINTER_IDS);
    const arbPointerType = fc.constantFrom<'touch' | 'mouse' | 'pen'>('touch', 'mouse', 'pen');
    const arbCoord = fc.oneof(
      { weight: 18, arbitrary: fc.integer({ min: 15, max: 360 }) },
      { weight: 1, arbitrary: fc.constantFrom(-20, 0, 380) },
    );
    const arbDt = fc.oneof(
      { weight: 6, arbitrary: fc.integer({ min: 1, max: 40 }) },
      { weight: 2, arbitrary: fc.constant(0) }, // duplicate timestamp
      { weight: 1, arbitrary: fc.integer({ min: 45, max: 320 }) },
    );

    const allCommands = [
      fc.tuple(arbPointerId, arbPointerType, arbCoord, arbCoord, arbDt).map(
        ([id, pt, x, y, dt]) => new PointerDownCmd(id, pt, x, y, dt),
      ),
      fc.tuple(arbPointerId, arbPointerType, arbCoord, arbCoord, arbDt).map(
        ([id, pt, x, y, dt]) => new PointerMoveCmd(id, pt, x, y, dt),
      ),
      fc.tuple(arbPointerId, arbPointerType, arbDt).map(([id, pt, dt]) => new PointerUpCmd(id, pt, dt)),
      fc.tuple(arbPointerId, arbPointerType, arbDt).map(([id, pt, dt]) => new ZeroedPointerCancelCmd(id, pt, dt)),
      fc.constant(new WindowBlurCmd()),
      fc.constant(new VisibilityHiddenCmd()),
      fc.boolean().map((c) => new DragStartCmd(c)),
      fc.boolean().map((remount) => new DestroyAndRemountCmd(remount)),
    ];

    fc.assert(
      fc.property(fc.commands(allCommands, { size: 'large', maxCommands: 60 }), (cmds) => {
        const el = document.createElement('div');
        el.style.setProperty('touch-action', 'pan-y');
        document.body.appendChild(el);

        const captures = new Set<number>();
        el.setPointerCapture = (id: number) => {
          captures.add(id);
        };
        el.releasePointerCapture = (id: number) => {
          captures.delete(id);
        };
        el.hasPointerCapture = (id: number) => captures.has(id);

        const tracker = new ListenerLeakTracker();
        tracker.install(el);
        tracker.install(document);
        tracker.install(window);

        const makeGestures = () =>
          race(
            exclusive(tap({ taps: 2, maxIntervalMs: 220 }), tap({ taps: 1 })),
            simultaneous(pan({ axis: 'both', slopPx: 8 }), pinch(), rotate()),
            swipe(),
            hold({ delayMs: 240 }),
          );

        const oracle = new GestureOracle(makeGestures());
        const real: DomFuzzReal = {
          el,
          oracle,
          tracker,
          captures,
          initialTouchAction: 'pan-y',
          makeGestures,
          handle: null,
          visibilityState: 'visible',
          transitions: 0,
          mount() {
            oracle.markMounted();
            const lastContactPts = new Map<number, readonly [number, number]>();
            this.handle = attach(el, {
              sensors: [pointerSensor()],
              plugins: standardPlugins(),
              gestures: makeGestures(),
              onEmit: oracle.onEmit,
              onFrame: (frame) => {
                if (frame.kind !== 'direct') return;
                for (const c of frame.changed) {
                  const prev = lastContactPts.get(c.epoch);
                  if (frame.phase === 'cancel') {
                    if (prev && Math.hypot(prev[0], prev[1]) > 10 && c.x === 0 && c.y === 0) {
                      oracle.violations.push(
                        `INV-4 violation: pointercancel teleported epoch ${c.epoch} to (0, 0) from (${prev[0].toFixed(1)}, ${prev[1].toFixed(1)})`,
                      );
                    }
                    lastContactPts.delete(c.epoch);
                  } else if (frame.phase === 'up') {
                    lastContactPts.delete(c.epoch);
                  } else {
                    lastContactPts.set(c.epoch, [c.x, c.y]);
                  }
                }
              },
            });
          },
          dispose() {
            if (this.handle) {
              this.handle.dispose();
              this.handle = null;
            }
            // Flush any pending setTimeout(0) click-suppressor disarm timer
            vi.advanceTimersByTime(10);
            oracle.markDisposed();
          },
        };

        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => real.visibilityState,
        });

        try {
          real.mount();
          const model: DomFuzzModel = {
            mounted: true,
            activePointers: new Map(),
            timeMs: 0,
            initialMountListenerCount: tracker.totalActive,
          };

          fc.modelRun(() => ({ model, real }), cmds);
          totalTransitions += real.transitions;

          // Quiescence & recovery verification
          if (model.mounted && real.handle) {
            for (const pt of [...model.activePointers.values()]) {
              document.dispatchEvent(
                makePointerEvent('pointercancel', {
                  pointerId: pt.pointerId,
                  pointerType: pt.pointerType,
                  clientX: 0,
                  clientY: 0,
                  isPrimary: true,
                  button: 0,
                  buttons: 0,
                }),
              );
            }
            model.activePointers.clear();
            vi.advanceTimersByTime(500);

            // INV-2: Session quiescent, zero leaked root selection lock, zero violations
            oracle.assertAll({ checkQuiescence: true, session: real.handle.session });
            expect(document.documentElement.style.getPropertyValue('user-select')).toBe('');

            // Sentinel recovery probe: clean touch pan must still recognize cleanly
            const beforeCount = oracle.records.length;
            el.dispatchEvent(
              makePointerEvent('pointerdown', {
                pointerId: 777,
                pointerType: 'touch',
                clientX: 60,
                clientY: 120,
                isPrimary: true,
                button: 0,
                buttons: 1,
              }),
            );
            vi.advanceTimersByTime(16);
            document.dispatchEvent(
              makePointerEvent('pointermove', {
                pointerId: 777,
                pointerType: 'touch',
                clientX: 140,
                clientY: 120,
                isPrimary: true,
                button: -1,
                buttons: 1,
              }),
            );
            vi.advanceTimersByTime(60);
            document.dispatchEvent(
              makePointerEvent('pointerup', {
                pointerId: 777,
                pointerType: 'touch',
                clientX: 140,
                clientY: 120,
                isPrimary: true,
                button: 0,
                buttons: 0,
              }),
            );
            vi.advanceTimersByTime(50);

            const sentinelRecords = oracle.records.slice(beforeCount);
            expect(sentinelRecords.some((rec) => rec.event.kind === 'pan' && rec.event.state === 'began')).toBe(true);
            expect(sentinelRecords.some((rec) => rec.event.kind === 'pan' && rec.event.state === 'ended')).toBe(true);
            oracle.assertAll({ checkQuiescence: true, session: real.handle.session });
          }

          // Final INV-7 teardown check
          real.dispose();
          oracle.checkTeardown({
            expectedTouchAction: real.initialTouchAction,
            actualTouchAction: el.style.getPropertyValue('touch-action'),
            leakedListeners: tracker.totalActive,
          });
          oracle.assertAll();
        } finally {
          real.dispose();
          tracker.restore();
          el.remove();
        }
      }),
      fuzzOptions(520),
    );

    // Non-vacuous volume check: default runs drive >= 12,000 stateful DOM transitions
    if (!process.env['FUZZ_RUNS']) {
      expect(totalTransitions).toBeGreaterThanOrEqual(12_000);
    }
  }, 60_000);
});
