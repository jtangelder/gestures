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

describe('RTL direction metadata on pan()', () => {
  it('exposes physical deltaX alongside direction on LTR and RTL surfaces', () => {
    const clock = createManualClock();
    const rtlEvents: PanPayload[] = [];
    const ltrEvents: PanPayload[] = [];

    const rtlSession = new GestureSession({
      clock,
      metrics: { width: 400, height: 200, direction: 'rtl' },
      gestures: pan({
        axis: 'x',
        onChange: (e) => rtlEvents.push(e),
      }),
    });

    const ltrSession = new GestureSession({
      clock,
      metrics: { width: 400, height: 200, direction: 'ltr' },
      gestures: pan({
        axis: 'x',
        onChange: (e) => ltrEvents.push(e),
      }),
    });

    const frames = [
      directFrame('down', 0, touch(1, 100, 100)),
      directFrame('move', 16, touch(1, 140, 100)),
      directFrame('move', 32, touch(1, 180, 100)),
      directFrame('up', 48, touch(1, 180, 100)),
    ];
    for (const f of frames) {
      rtlSession.dispatch(f);
      ltrSession.dispatch(f);
    }

    const rtlSample = rtlEvents.at(-1);
    const ltrSample = ltrEvents.at(-1);
    expect(rtlSample?.direction).toBe('rtl');
    expect(rtlSample?.deltaX).toBeGreaterThan(0);
    expect(ltrSample?.direction).toBe('ltr');
    expect(ltrSample?.deltaX).toBeGreaterThan(0);

    rtlSession.dispose();
    ltrSession.dispose();
  });
});
