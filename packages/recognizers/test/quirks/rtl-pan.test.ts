import { describe, expect, it } from 'vitest';
import { asContactEpoch, GestureSession } from '@gestures/core';
import { createDirectContact, createManualClock } from '@gestures/core/testing';
import { pan, type PanPayload } from '../../src/index.js';

const touch = (epoch: number, x: number, y: number) =>
  createDirectContact({ epoch: asContactEpoch(epoch), pointerId: 1, deviceKind: 'touch', isPrimary: true, x, y });

const directFrame = (phase: 'down' | 'move' | 'up', timeStamp: number, pt: ReturnType<typeof touch>) => ({
  kind: 'direct' as const,
  phase,
  timeStamp,
  changed: [pt],
  active: phase === 'up' ? [] : [pt],
  coalesced: [],
  predicted: [],
  isTrusted: true,
  modifiers: 0,
});

describe('RTL physical-axis pan quirks', () => {
  it('keeps pan({ physical: true }) media scrubbers physically left-to-right in RTL while default pan mirrors logical inlineHandle', () => {
    const clock = createManualClock();
    const logicalEvents: PanPayload[] = [];
    const physicalEvents: PanPayload[] = [];

    const logicalSession = new GestureSession({
      clock,
      metrics: { width: 400, height: 200, direction: 'rtl' },
      gestures: pan({
        axis: 'x',
        onChange: (e) => logicalEvents.push(e),
      }),
    });

    const physicalSession = new GestureSession({
      clock,
      metrics: { width: 400, height: 200, direction: 'rtl' },
      gestures: pan({
        axis: 'x',
        physical: true,
        onChange: (e) => physicalEvents.push(e),
      }),
    });

    // Drag physically rightward (+deltaX) in an RTL surface
    const frames = [
      directFrame('down', 0, touch(1, 100, 100)),
      directFrame('move', 16, touch(1, 140, 100)),
      directFrame('move', 32, touch(1, 180, 100)),
      directFrame('up', 48, touch(1, 180, 100)),
    ];
    for (const f of frames) {
      logicalSession.dispatch(f);
      physicalSession.dispatch(f);
    }

    const logSample = logicalEvents.at(-1);
    const physSample = physicalEvents.at(-1);
    expect(logSample).toBeDefined();
    expect(physSample).toBeDefined();

    // Default RTL pan mirrors logical inline axes (rightward drag moves backward in RTL inline flow)
    expect(logSample?.physical).toBe(false);
    expect(logSample?.deltaX).toBeGreaterThan(0);
    expect(logSample?.logical.direction).toBe('rtl');
    expect(logSample?.logical.inlineHandle).toBeCloseTo(-(logSample?.deltaX ?? 0), 5);
    expect(logSample?.logical.inlineAdvance).toBeCloseTo(logSample?.deltaX ?? 0, 5);

    // physical: true keeps media scrubbers / timelines strictly left-to-right even in RTL
    expect(physSample?.physical).toBe(true);
    expect(physSample?.deltaX).toBeGreaterThan(0);
    expect(physSample?.logical.direction).toBe('rtl');
    expect(physSample?.logical.inlineHandle).toBeCloseTo(physSample?.deltaX ?? 0, 5);
    expect(physSample?.logical.inlineAdvance).toBeCloseTo(-(physSample?.deltaX ?? 0), 5);

    logicalSession.dispose();
    physicalSession.dispose();
  });
});
