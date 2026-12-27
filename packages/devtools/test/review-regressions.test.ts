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
});
