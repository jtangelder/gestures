import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  attach,
  pointerSensor,
  rafSchedulePlugin,
  surfacePolicyPlugin,
  trackpadSensor,
} from '@gestures/dom';
import { pan, tap } from '@gestures/recognizers';

interface RealmListenerEntry {
  readonly type: string;
  readonly listener: EventListenerOrEventListenerObject;
  readonly capture: boolean;
}

interface MockRealm {
  readonly name: string;
  readonly window: Window & {
    readonly __rafCalls: number;
    readonly __flushRaf: () => void;
    readonly __listenerCount: () => number;
  };
  readonly document: Document & {
    readonly __listenerCount: () => number;
    adoptNode<T extends Node>(node: T): T;
  };
  createElement(tag: string): HTMLElement & { readonly __listenerCount: () => number };
  createShadowHost(): { host: HTMLElement; shadowRoot: ShadowRoot; inner: HTMLElement };
  createPointerEvent(
    type: string,
    init: {
      pointerId: number;
      pointerType?: string;
      clientX: number;
      clientY: number;
      isPrimary?: boolean;
      button?: number;
      buttons?: number;
      timeStamp?: number;
    },
  ): PointerEvent;
  createWheelEvent(init: {
    clientX: number;
    clientY: number;
    deltaX: number;
    deltaY: number;
    deltaMode?: number;
    ctrlKey?: boolean;
    timeStamp?: number;
  }): WheelEvent;
}

/**
 * Creates a genuinely isolated `node:vm` JS realm with distinct `Event`, `PointerEvent`,
 * `WheelEvent`, `Element`, `Document`, `Window`, and `ShadowRoot` constructors so any
 * accidental `instanceof` check across realms immediately returns `false`.
 */
function createVmDomRealm(name: string): MockRealm {
  const ctx = vm.createContext({
    setTimeout,
    clearTimeout,
    performance,
    Math,
    Number,
    String,
    Array,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Object,
    Symbol,
  });

  const factory = vm.runInContext(
    `(function buildRealm(realmName) {
      class RealmStyle {
        constructor() { this._map = new Map(); }
        getPropertyValue(prop) { return this._map.get(prop)?.v ?? ''; }
        getPropertyPriority(prop) { return this._map.get(prop)?.p ?? ''; }
        setProperty(prop, val, prio = '') { this._map.set(prop, { v: String(val), p: String(prio) }); }
        removeProperty(prop) { this._map.delete(prop); }
        get touchAction() { return this.getPropertyValue('touch-action'); }
        set touchAction(v) { this.setProperty('touch-action', v); }
        get userSelect() { return this.getPropertyValue('user-select'); }
        set userSelect(v) { this.setProperty('user-select', v); }
      }

      class RealmEvent {
        constructor(type, init = {}) {
          this.type = type;
          this.bubbles = Boolean(init.bubbles);
          this.cancelable = Boolean(init.cancelable);
          this.defaultPrevented = false;
          this.isTrusted = true;
          this.timeStamp = init.timeStamp ?? performance.now();
          this.target = null;
          this.currentTarget = null;
          this._path = [];
        }
        preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
        stopImmediatePropagation() { this._stopped = true; }
        composedPath() { return this._path.slice(); }
      }

      class RealmPointerEvent extends RealmEvent {
        constructor(type, init = {}) {
          super(type, { bubbles: true, cancelable: true, ...init });
          this.pointerId = init.pointerId ?? 1;
          this.pointerType = init.pointerType ?? 'mouse';
          this.clientX = init.clientX ?? 0;
          this.clientY = init.clientY ?? 0;
          this.isPrimary = init.isPrimary ?? true;
          this.button = init.button ?? 0;
          this.buttons = init.buttons ?? 0;
          this.pressure = init.pressure ?? (this.buttons > 0 ? 0.5 : 0);
          this.width = 1;
          this.height = 1;
          this.tiltX = 0;
          this.tiltY = 0;
          this.twist = 0;
          this.tangentialPressure = 0;
          this.altitudeAngle = Math.PI / 2;
          this.azimuthAngle = 0;
          this.ctrlKey = Boolean(init.ctrlKey);
          this.shiftKey = Boolean(init.shiftKey);
          this.altKey = Boolean(init.altKey);
          this.metaKey = Boolean(init.metaKey);
        }
        getCoalescedEvents() { return []; }
        getPredictedEvents() { return []; }
      }

      class RealmWheelEvent extends RealmEvent {
        constructor(init = {}) {
          super('wheel', { bubbles: true, cancelable: true, ...init });
          this.clientX = init.clientX ?? 0;
          this.clientY = init.clientY ?? 0;
          this.deltaX = init.deltaX ?? 0;
          this.deltaY = init.deltaY ?? 0;
          this.deltaMode = init.deltaMode ?? 0;
          this.ctrlKey = Boolean(init.ctrlKey);
          this.shiftKey = Boolean(init.shiftKey);
          this.altKey = Boolean(init.altKey);
          this.metaKey = Boolean(init.metaKey);
        }
      }

      class RealmEventTarget {
        constructor() { this._listeners = []; }
        addEventListener(type, listener, options) {
          if (!listener) return;
          const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
          const once = typeof options === 'object' && Boolean(options?.once);
          const signal = typeof options === 'object' ? options?.signal : undefined;
          if (signal?.aborted) return;
          if (this._listeners.some((e) => e.type === type && e.listener === listener && e.capture === capture)) return;
          const entry = { type, listener, capture, once };
          this._listeners.push(entry);
          if (signal) {
            signal.addEventListener('abort', () => {
              const i = this._listeners.indexOf(entry);
              if (i >= 0) this._listeners.splice(i, 1);
            }, { once: true });
          }
        }
        removeEventListener(type, listener, options) {
          const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
          const i = this._listeners.findIndex((e) => e.type === type && e.listener === listener && e.capture === capture);
          if (i >= 0) this._listeners.splice(i, 1);
        }
        __listenerCount() { return this._listeners.length; }
        dispatchEvent(ev) {
          if (!ev.target) ev.target = this;
          if (!ev._path.length) ev._path = [this];
          const snapshot = this._listeners.filter((e) => e.type === ev.type);
          for (const entry of snapshot) {
            if (ev._stopped) break;
            if (entry.once) {
              const i = this._listeners.indexOf(entry);
              if (i >= 0) this._listeners.splice(i, 1);
            }
            ev.currentTarget = this;
            if (typeof entry.listener === 'function') entry.listener.call(this, ev);
            else entry.listener.handleEvent(ev);
          }
          return !ev.defaultPrevented;
        }
      }

      class RealmElement extends RealmEventTarget {
        constructor(tagName, ownerDocument) {
          super();
          this.nodeType = 1;
          this.tagName = tagName.toUpperCase();
          this.ownerDocument = ownerDocument;
          this.parentElement = null;
          this.parentNode = null;
          this.isConnected = true;
          this.isContentEditable = false;
          this.style = new RealmStyle();
          this._attrs = new Map();
          this._captures = new Set();
        }
        getAttribute(k) { return this._attrs.get(k) ?? null; }
        setAttribute(k, v) { this._attrs.set(k, String(v)); }
        hasAttribute(k) { return this._attrs.has(k); }
        getRootNode() { return this._root ?? this.ownerDocument; }
        contains(other) { return other === this; }
        setPointerCapture(id) { this._captures.add(id); }
        releasePointerCapture(id) { this._captures.delete(id); }
        hasPointerCapture(id) { return this._captures.has(id); }
        getBoundingClientRect() { return { left: 0, top: 0, width: 320, height: 240, right: 320, bottom: 240 }; }
      }

      class RealmShadowRoot extends RealmEventTarget {
        constructor(host) {
          super();
          this.nodeType = 11;
          this.host = host;
          this.ownerDocument = host.ownerDocument;
        }
      }

      class RealmDocument extends RealmEventTarget {
        constructor(win) {
          super();
          this.nodeType = 9;
          this.defaultView = win;
          this.visibilityState = 'visible';
          this.pointerLockElement = null;
          this.documentElement = new RealmElement('HTML', this);
          this.body = new RealmElement('BODY', this);
        }
        getSelection() { return { isCollapsed: true, rangeCount: 0, removeAllRanges() {} }; }
        adoptNode(node) {
          node.ownerDocument = this;
          if (node._root && node._root.nodeType === 9) node._root = this;
          return node;
        }
      }

      class RealmWindow extends RealmEventTarget {
        constructor() {
          super();
          this.devicePixelRatio = 2;
          this.__rafCalls = 0;
          this._rafQueue = new Map();
          this._nextRafId = 1;
          this.requestAnimationFrame = (cb) => {
            this.__rafCalls++;
            const id = this._nextRafId++;
            this._rafQueue.set(id, cb);
            return id;
          };
          this.cancelAnimationFrame = (id) => {
            this._rafQueue.delete(id);
          };
          this.__flushRaf = () => {
            const entries = [...this._rafQueue.entries()];
            this._rafQueue.clear();
            for (const [, cb] of entries) cb(performance.now());
          };
          this.getComputedStyle = (el) => ({
            direction: 'ltr',
            writingMode: 'horizontal-tb',
            touchAction: el.style.touchAction || 'auto',
          });
          this.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
        }
      }

      const win = new RealmWindow();
      const doc = new RealmDocument(win);
      win.document = doc;

      return {
        name: realmName,
        window: win,
        document: doc,
        createElement: (tag) => new RealmElement(tag, doc),
        createShadowHost: () => {
          const host = new RealmElement('DIV', doc);
          const shadowRoot = new RealmShadowRoot(host);
          const inner = new RealmElement('DIV', doc);
          inner.parentNode = shadowRoot;
          inner._root = shadowRoot;
          return { host, shadowRoot, inner };
        },
        createPointerEvent: (type, init) => new RealmPointerEvent(type, init),
        createWheelEvent: (init) => new RealmWheelEvent(init),
      };
    })`,
    ctx,
  ) as (realmName: string) => MockRealm;

  return factory(name);
}

describe('Cross-Realm node:vm Isolation & adoptNode() Verification', () => {
  it('handles Blink-style adoptNode() + handle.adopt() across two distinct node:vm realms with zero opener listener leaks', () => {
    const realmA = createVmDomRealm('opener-realm');
    const realmB = createVmDomRealm('pip-realm');

    // Sanity check: events from realmA and realmB do not share prototypes or global Event
    const evA = realmA.createPointerEvent('pointerdown', { pointerId: 1, clientX: 10, clientY: 10 });
    const evB = realmB.createPointerEvent('pointerdown', { pointerId: 1, clientX: 10, clientY: 10 });
    expect(Object.getPrototypeOf(evA)).not.toBe(Object.getPrototypeOf(evB));
    expect(evA instanceof globalThis.Event).toBe(false);
    expect(evB instanceof globalThis.Event).toBe(false);

    const el = realmA.createElement('div');
    const events: string[] = [];
    const moves: number[] = [];
    const handle = attach(el, {
      sensors: [pointerSensor(), trackpadSensor()],
      plugins: [surfacePolicyPlugin(), rafSchedulePlugin()],
      gestures: [pan({ axis: 'both', slopPx: 6, onChange: (p) => moves.push(p.totalX) }), tap()],
      onEmit: (ev) => events.push(`${ev.kind}:${ev.state}`),
    });

    // 1. Start a drag in realmA (opener window) and trigger a deferred onChange in realmA's rAF
    el.dispatchEvent(
      realmA.createPointerEvent('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 40, clientY: 80, buttons: 1, timeStamp: 10 }),
    );
    realmA.document.dispatchEvent(
      realmA.createPointerEvent('pointermove', { pointerId: 1, pointerType: 'touch', clientX: 90, clientY: 80, buttons: 1, timeStamp: 26 }),
    );
    realmA.document.dispatchEvent(
      realmA.createPointerEvent('pointermove', { pointerId: 1, pointerType: 'touch', clientX: 115, clientY: 80, buttons: 1, timeStamp: 42 }),
    );
    expect(realmA.window.__rafCalls).toBeGreaterThan(0);
    realmA.window.__flushRaf();
    expect(events).toContain('pan:began');
    expect(moves.length).toBeGreaterThan(0);
    // RootSelectionLock active on realmA documentElement
    expect(realmA.document.documentElement.style.getPropertyValue('user-select')).toBe('none');

    // 2. Blink-style adoptNode() into realmB + handle.adopt()
    realmB.document.adoptNode(el);
    expect(el.ownerDocument).toBe(realmB.document);
    handle.adopt();

    // Active drag was cleanly cancelled, realmA RootSelectionLock & listeners are 100% detached
    expect(events).toContain('pan:cancelled');
    expect(realmA.document.documentElement.style.getPropertyValue('user-select')).toBe('');
    expect(realmA.document.__listenerCount()).toBe(0);
    expect(realmA.window.__listenerCount()).toBe(0);

    // 3. New drag in realmB works cleanly and uses realmB's rAF + realmB's RootSelectionLock
    events.length = 0;
    moves.length = 0;
    const rafBeforeB = realmB.window.__rafCalls;
    el.dispatchEvent(
      realmB.createPointerEvent('pointerdown', { pointerId: 2, pointerType: 'mouse', clientX: 50, clientY: 100, buttons: 1, timeStamp: 100 }),
    );
    realmB.document.dispatchEvent(
      realmB.createPointerEvent('pointermove', { pointerId: 2, pointerType: 'mouse', clientX: 120, clientY: 100, buttons: 1, timeStamp: 116 }),
    );
    realmB.document.dispatchEvent(
      realmB.createPointerEvent('pointermove', { pointerId: 2, pointerType: 'mouse', clientX: 150, clientY: 100, buttons: 1, timeStamp: 132 }),
    );
    expect(realmB.window.__rafCalls).toBeGreaterThan(rafBeforeB);
    realmB.window.__flushRaf();
    expect(moves.length).toBeGreaterThan(0);
    expect(realmB.document.documentElement.style.getPropertyValue('user-select')).toBe('none');

    realmB.document.dispatchEvent(
      realmB.createPointerEvent('pointerup', { pointerId: 2, pointerType: 'mouse', clientX: 150, clientY: 100, buttons: 0, timeStamp: 148 }),
    );
    realmB.window.__flushRaf();
    expect(events).toEqual(['pan:began', 'pan:changed', 'pan:ended']);
    expect(realmB.document.documentElement.style.getPropertyValue('user-select')).toBe('');

    // 4. Wheel event from realmB works without cross-realm instanceof failure
    events.length = 0;
    el.dispatchEvent(realmB.createWheelEvent({ clientX: 100, clientY: 100, deltaX: 30, deltaY: 0, timeStamp: 200 }));
    realmB.window.__flushRaf();
    expect(events).toContain('pan:began');

    // 5. Dispose leaves zero listeners in either realm
    handle.dispose();
    expect(realmA.document.__listenerCount()).toBe(0);
    expect(realmA.window.__listenerCount()).toBe(0);
    expect(realmB.document.__listenerCount()).toBe(0);
    expect(realmB.window.__listenerCount()).toBe(0);
    expect(el.__listenerCount()).toBe(0);
  });

  it('handles Gecko-style silent adoption without explicit handle.adopt() and cross-realm ShadowRoot (nodeType === 11)', () => {
    const realmA = createVmDomRealm('gecko-opener');
    const realmB = createVmDomRealm('gecko-iframe');

    const { host, inner } = realmA.createShadowHost();
    const events: string[] = [];
    const handle = attach(inner, {
      sensors: [pointerSensor()],
      gestures: [pan({ axis: 'x', slopPx: 6 })],
      onEmit: (ev) => events.push(`${ev.kind}:${ev.state}`),
    });

    // Silently adopt shadow inner & host into realmB without calling handle.adopt()
    realmB.document.adoptNode(host);
    realmB.document.adoptNode(inner);

    // Next pointerdown in realmB automatically rebinds doc/win tracking listeners to realmB
    inner.dispatchEvent(
      realmB.createPointerEvent('pointerdown', { pointerId: 7, pointerType: 'touch', clientX: 30, clientY: 50, buttons: 1, timeStamp: 10 }),
    );
    expect(realmA.document.__listenerCount()).toBe(0);
    expect(realmB.document.__listenerCount()).toBeGreaterThan(0);

    realmB.document.dispatchEvent(
      realmB.createPointerEvent('pointermove', { pointerId: 7, pointerType: 'touch', clientX: 110, clientY: 50, buttons: 1, timeStamp: 26 }),
    );
    realmB.document.dispatchEvent(
      realmB.createPointerEvent('pointerup', { pointerId: 7, pointerType: 'touch', clientX: 110, clientY: 50, buttons: 0, timeStamp: 42 }),
    );

    expect(events).toEqual(['pan:began', 'pan:ended']);

    handle.dispose();
    expect(realmA.document.__listenerCount()).toBe(0);
    expect(realmB.document.__listenerCount()).toBe(0);
    expect((inner as unknown as { __listenerCount(): number }).__listenerCount()).toBe(0);
  });
});

// Keep RealmListenerEntry referenced for strict type-checking of listener inspection helpers
export type { RealmListenerEntry };
