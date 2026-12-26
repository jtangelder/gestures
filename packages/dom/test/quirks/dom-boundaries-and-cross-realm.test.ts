// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hold, pan, tap } from '@gestures/recognizers';
import { attachSurface } from '../../src/index.js';
import { requestSmartPointerLock } from '../../src/helpers.js';
import { flatParent } from '../../src/sensor-state.js';
import { pe } from '../dom-test-helpers.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('DOM boundaries, Pointer Lock, and cross-realm lifecycle quirks', () => {
  it('snapshots Shadow DOM composedPath()[0] synchronously to skip editable shadow inputs and complete async holds after dispatch ends', () => {
    vi.useFakeTimers();
    try {
      const host = document.createElement('div');
      const shadow = host.attachShadow({ mode: 'open' });
      const innerInput = document.createElement('input');
      const innerCard = document.createElement('div');
      shadow.appendChild(innerInput);
      shadow.appendChild(innerCard);
      document.body.appendChild(host);

      const onTap = vi.fn();
      const onHoldStart = vi.fn();
      const handle = attachSurface(host, {
        gestures: [
          tap({ onRecognize: onTap }),
          hold({ delayMs: 250, onStart: onHoldStart }),
        ],
      });

      expect(flatParent(innerInput)).toBe(host);

      // 1. Dispatched event originating inside a shadow <input> is blocked synchronously via composedPath()[0]
      const inputDown = pe('pointerdown', { pointerId: 1, pointerType: 'touch', isPrimary: true, buttons: 1, clientX: 10, clientY: 10, timeStamp: 10 });
      const inputUp = pe('pointerup', { pointerId: 1, pointerType: 'touch', isPrimary: true, buttons: 0, clientX: 10, clientY: 10, timeStamp: 40 });
      Object.defineProperty(inputDown, 'composedPath', { value: () => [innerInput, shadow, host, document.body], configurable: true });
      Object.defineProperty(inputUp, 'composedPath', { value: () => [innerInput, shadow, host, document.body], configurable: true });
      host.dispatchEvent(inputDown);
      host.dispatchEvent(inputUp);
      expect(onTap).toHaveBeenCalledTimes(0);

      // 2. Non-editable shadow child completes an async hold timer even after composedPath() clears to [] post-dispatch
      const holdDown = pe('pointerdown', { pointerId: 2, pointerType: 'touch', isPrimary: true, buttons: 1, clientX: 30, clientY: 30, timeStamp: 100 });
      let dispatched = false;
      Object.defineProperty(holdDown, 'composedPath', {
        value: () => (dispatched ? [] : [innerCard, shadow, host, document.body]),
        configurable: true,
      });
      host.dispatchEvent(holdDown);
      dispatched = true;
      expect(holdDown.composedPath()).toEqual([]);

      vi.advanceTimersByTime(300);
      expect(onHoldStart).toHaveBeenCalledTimes(1);

      handle.dispose();
      host.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('catches InvalidStateError cleanly if setPointerCapture() throws during active pointer lock on a trusted contact', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const captureSpy = vi.fn(() => {
      const err = new Error('Pointer capture unavailable under pointer lock');
      err.name = 'InvalidStateError';
      throw err;
    });
    el.setPointerCapture = captureSpy;

    const prev = Object.getOwnPropertyDescriptor(document, 'pointerLockElement');
    let handle: ReturnType<typeof attachSurface> | undefined;
    try {
      Object.defineProperty(document, 'pointerLockElement', { value: el, configurable: true });
      handle = attachSurface(el, {
        gestures: [pan({ axis: 'both' })],
      });
      const down = pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 0, clientY: 0, timeStamp: 1 });
      const move = pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 40, clientY: 0, timeStamp: 16 });
      Object.defineProperty(down, 'isTrusted', { value: true, configurable: true });
      Object.defineProperty(move, 'isTrusted', { value: true, configurable: true });

      el.dispatchEvent(down);
      expect(() => el.dispatchEvent(move)).not.toThrow();
      expect(captureSpy).toHaveBeenCalledTimes(1);
    } finally {
      handle?.dispose();
      if (prev) Object.defineProperty(document, 'pointerLockElement', prev);
      else delete (document as unknown as Record<string, unknown>).pointerLockElement;
      el.remove();
    }
  });

  it('falls back to plain requestPointerLock() when unadjustedMovement throws NotSupportedError (macOS built-in trackpad)', async () => {
    const el = document.createElement('div');
    const calls: unknown[] = [];
    el.requestPointerLock = vi.fn(async (opts?: unknown) => {
      calls.push(opts);
      if (opts && typeof opts === 'object' && 'unadjustedMovement' in opts) {
        const err = new Error('unadjustedMovement unsupported');
        err.name = 'NotSupportedError';
        throw err;
      }
    }) as unknown as typeof el.requestPointerLock;

    await requestSmartPointerLock(el);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({ unadjustedMovement: true });
    expect(calls[1]).toBeUndefined();
  });

  it('cancels active contacts, detaches old document listeners, and resumes recognition in the new Document after adopt()', () => {
    const doc2 = document.implementation.createHTMLDocument('pip');
    const el = document.createElement('div');
    document.body.appendChild(el);
    const cancels: string[] = [];
    const changes: number[] = [];
    const handle = attachSurface(el, {
      gestures: [
        pan({
          axis: 'both',
          onChange: (e) => changes.push(e.totalX),
          onCancel: (e) => cancels.push(e.reason),
        }),
      ],
    });

    el.dispatchEvent(pe('pointerdown', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 0, clientY: 0, timeStamp: 1 }));
    el.dispatchEvent(pe('pointermove', { pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 30, clientY: 0, timeStamp: 16 }));
    const beforeAdopt = changes.length;

    doc2.adoptNode(el);
    doc2.body.appendChild(el);
    handle.adopt();

    expect(handle.isDisposed).toBe(false);
    expect(cancels.length).toBeGreaterThanOrEqual(1);
    const cancelsAfterAdopt = cancels.length;

    // Start a fresh drag inside doc2; blurring the OLD window must not cancel doc2's drag
    el.dispatchEvent(pe('pointerdown', { pointerId: 2, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 0, clientY: 0, timeStamp: 40 }));
    el.dispatchEvent(pe('pointermove', { pointerId: 2, pointerType: 'mouse', isPrimary: true, buttons: 1, clientX: 40, clientY: 0, timeStamp: 56 }));
    window.dispatchEvent(new Event('blur'));

    expect(changes.length).toBeGreaterThan(beforeAdopt);
    expect(cancels.length).toBe(cancelsAfterAdopt);

    handle.dispose();
    el.remove();
  });
});
