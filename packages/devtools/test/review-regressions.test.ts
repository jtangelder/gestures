// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import type { InputFrame } from '@gestures/core';
import { DomTraceRecorder } from '../src/dom-recorder.js';
import { replayTrace } from '../src/trace-log.js';

describe('devtools review regressions', () => {
  it('replayTrace advances clock monotonically using maxTimeStamp for out-of-order frames', () => {
    const times: number[] = [];
    const clock = { set: (t: number) => times.push(t) };
    const mk = (timeStamp: number): InputFrame => ({
      kind: 'direct',
      phase: 'move',
      timeStamp,
      active: [],
      changed: [],
      coalesced: [],
      predicted: [],
      isTrusted: true,
      modifiers: 0,
    });
    const dispatched: number[] = [];
    replayTrace([mk(100), mk(50), mk(120)], { dispatch: (f) => dispatched.push(f.timeStamp) }, clock);
    expect(times).toEqual([100, 100, 120]);
    expect(dispatched).toEqual([100, 50, 120]);
  });

  it('DomTraceRecorder does not mistake a Node with a custom document property for a Window', () => {
    const el = document.createElement('div');
    Object.defineProperty(el, 'document', { value: document });
    const rec = new DomTraceRecorder({ maxEntries: 10 });
    const ac = new AbortController();
    rec.start(el, { signal: ac.signal });
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1 }));
    // Window blur listener should still be attached to real window, not el
    window.dispatchEvent(new Event('blur'));
    const types = rec.entries().map((e) => e.type);
    expect(types).toContain('blur');
    ac.abort();
  });

  it('DomTraceRecorder rebinds reconciliation and lifecycle listeners across adoptNode and late ShadowRoot insertion', () => {
    // 1) Cross-document adoption
    const el = document.createElement('div');
    document.body.appendChild(el);
    const rec = new DomTraceRecorder({ maxEntries: 20 });
    const ac = new AbortController();
    rec.start(el, { signal: ac.signal });

    const docB = document.implementation.createHTMLDocument('child');
    docB.adoptNode(el);
    docB.body.appendChild(el);
    // Register bubble preventDefault listener on docB
    docB.addEventListener('pointerdown', (e) => e.preventDefault());

    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 1 }));
    const pd = rec.entries().find((e) => e.type === 'pointerdown');
    expect(pd?.defaultPrevented).toBe(true);

    // visibilitychange on old document must be ignored; visibilitychange on docB must be recorded
    document.dispatchEvent(new Event('visibilitychange'));
    expect(rec.entries().filter((e) => e.type === 'visibilitychange').length).toBe(0);
    docB.dispatchEvent(new Event('visibilitychange'));
    expect(rec.entries().filter((e) => e.type === 'visibilitychange').length).toBe(1);
    ac.abort();

    // 2) Late ShadowRoot insertion for non-composed selectstart
    const detached = document.createElement('div');
    const rec2 = new DomTraceRecorder({ maxEntries: 20 });
    const ac2 = new AbortController();
    rec2.start(detached, { signal: ac2.signal });

    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.appendChild(detached);
    shadow.addEventListener('selectstart', (e) => e.preventDefault());

    detached.dispatchEvent(new Event('selectstart', { bubbles: true, cancelable: true }));
    const ss = rec2.entries().find((e) => e.type === 'selectstart');
    expect(ss?.defaultPrevented).toBe(true);
    ac2.abort();
  });
});
