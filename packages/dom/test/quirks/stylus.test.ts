// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import type { DirectContactFrame, InputFrame } from '@gestures/core';
import { hoverSensor, pointerSensor } from '../../src/index.js';
import { pe } from '../dom-test-helpers.js';

function createRecorder() {
  const frames: InputFrame[] = [];
  const el = document.createElement('div');
  document.body.appendChild(el);
  const ac = new AbortController();
  pointerSensor().connect(el, (frame) => frames.push(frame), ac.signal);
  return {
    el,
    direct: () => frames.filter((f): f is DirectContactFrame => f.kind === 'direct'),
    cleanup: () => {
      ac.abort();
      el.remove();
    },
  };
}

describe('Stylus, pen, and delegated ink browser quirks', () => {
  it('detects stylus eraser end via button === 5 or (buttons & 32) even when Android zeroes tilt, and keeps isEraser sticky on pointerup', () => {
    const rec = createRecorder();
    rec.el.dispatchEvent(
      pe('pointerdown', {
        pointerId: 3,
        pointerType: 'pen',
        isPrimary: true,
        button: 5,
        buttons: 32,
        tiltX: 0,
        tiltY: 0,
        clientX: 50,
        clientY: 50,
        timeStamp: 10,
      }),
    );
    rec.el.dispatchEvent(
      pe('pointerup', {
        pointerId: 3,
        pointerType: 'pen',
        isPrimary: true,
        button: 0,
        buttons: 0,
        clientX: 50,
        clientY: 50,
        timeStamp: 30,
      }),
    );

    const down = rec.direct().find((f) => f.phase === 'down');
    const up = rec.direct().find((f) => f.phase === 'up');
    expect(down?.changed[0]?.deviceKind).toBe('pen');
    expect(down?.changed[0]?.isEraser).toBe(true);
    expect(up?.changed[0]?.isEraser).toBe(true);
    rec.cleanup();
  });

  it('normalizes missing-tilt altitudeAngle === 0 to perpendicular pi/2 while preserving genuinely flat pens', () => {
    const rec = createRecorder();
    rec.el.dispatchEvent(
      pe('pointerdown', {
        pointerId: 6,
        pointerType: 'pen',
        isPrimary: true,
        altitudeAngle: 0,
        azimuthAngle: 0,
        tiltX: 0,
        tiltY: 0,
        buttons: 1,
        clientX: 20,
        clientY: 20,
        timeStamp: 10,
      }),
    );
    rec.el.dispatchEvent(
      pe('pointerdown', {
        pointerId: 7,
        pointerType: 'pen',
        isPrimary: true,
        altitudeAngle: 0,
        azimuthAngle: 0.5,
        tiltX: 90,
        tiltY: 0,
        buttons: 1,
        clientX: 30,
        clientY: 30,
        timeStamp: 20,
      }),
    );

    const downs = rec.direct().filter((f) => f.phase === 'down');
    expect(downs[0]?.changed[0]?.altitudeAngle).toBeCloseTo(Math.PI / 2, 6);
    expect(downs[1]?.changed[0]?.altitudeAngle).toBe(0);
    rec.cleanup();
  });

  it('tracks mid-stroke barrel button chord changes emitted as pointermove', () => {
    const rec = createRecorder();
    rec.el.dispatchEvent(
      pe('pointerdown', { pointerId: 4, pointerType: 'pen', isPrimary: true, button: 0, buttons: 1, clientX: 20, clientY: 20, timeStamp: 10 }),
    );
    rec.el.dispatchEvent(
      pe('pointermove', { pointerId: 4, pointerType: 'pen', isPrimary: true, button: 2, buttons: 3, clientX: 30, clientY: 25, timeStamp: 20 }),
    );

    const last = rec.direct().at(-1);
    expect(last?.changed[0]?.buttons).toBe(3);
    rec.cleanup();
  });

  it('normalizes USB-C zero-pressure pen to 0.5 with hasPressure === false and keeps hasPressure monotonic once real pressure appears', () => {
    const rec = createRecorder();
    rec.el.dispatchEvent(
      pe('pointerdown', { pointerId: 2, pointerType: 'pen', isPrimary: true, pressure: 0, buttons: 1, clientX: 10, clientY: 10, timeStamp: 10 }),
    );
    rec.el.dispatchEvent(
      pe('pointermove', { pointerId: 2, pointerType: 'pen', isPrimary: true, pressure: 0.35, buttons: 1, clientX: 20, clientY: 14, timeStamp: 20 }),
    );
    rec.el.dispatchEvent(
      pe('pointermove', { pointerId: 2, pointerType: 'pen', isPrimary: true, pressure: 0.5, buttons: 1, clientX: 28, clientY: 18, timeStamp: 30 }),
    );

    const down = rec.direct().find((f) => f.phase === 'down');
    const moves = rec.direct().filter((f) => f.phase === 'move');
    expect(down?.changed[0]?.pressure).toBe(0.5);
    expect(down?.changed[0]?.hasPressure).toBe(false);
    expect(moves[0]?.changed[0]?.hasPressure).toBe(true);
    // Crossing exact 0.5 mid-stroke must not flicker hasPressure back to false
    expect(moves[1]?.changed[0]?.hasPressure).toBe(true);
    rec.cleanup();
  });

  it('suppresses iPadOS split-pipeline pen hover events while a pen contact is actively down on the surface', () => {
    const rec = createRecorder();
    const hovers: number[] = [];
    const ac = new AbortController();
    hoverSensor().connect(rec.el, (frame) => {
      if (frame.kind === 'direct' && frame.phase === 'hover') hovers.push(frame.changed[0]?.x ?? -1);
    }, ac.signal);

    rec.el.dispatchEvent(pe('pointerdown', { pointerId: 10, pointerType: 'pen', isPrimary: true, buttons: 1, clientX: 20, clientY: 20, timeStamp: 10 }));
    rec.el.dispatchEvent(pe('pointermove', { pointerId: 99, pointerType: 'pen', isPrimary: false, buttons: 0, clientX: 40, clientY: 40, timeStamp: 20 }));
    expect(hovers).toHaveLength(0);

    rec.el.dispatchEvent(pe('pointerup', { pointerId: 10, pointerType: 'pen', isPrimary: true, buttons: 0, clientX: 20, clientY: 20, timeStamp: 30 }));
    rec.el.dispatchEvent(pe('pointermove', { pointerId: 99, pointerType: 'pen', isPrimary: false, buttons: 0, clientX: 45, clientY: 40, timeStamp: 40 }));
    expect(hovers).toEqual([45]);

    ac.abort();
    rec.cleanup();
  });

  it('derives spherical altitudeAngle from tiltX/tiltY when altitudeAngle is absent on pointer and hover events', () => {
    const rec = createRecorder();
    const hovers: number[] = [];
    const ac = new AbortController();
    hoverSensor().connect(rec.el, (frame) => {
      if (frame.kind === 'direct' && frame.phase === 'hover') {
        hovers.push(frame.changed[0]?.altitudeAngle ?? -1);
      }
    }, ac.signal);

    rec.el.dispatchEvent(
      pe('pointerdown', { pointerId: 21, pointerType: 'pen', isPrimary: true, tiltX: 30, tiltY: 0, buttons: 1, timeStamp: 10 }),
    );
    rec.el.dispatchEvent(
      pe('pointerdown', { pointerId: 22, pointerType: 'pen', isPrimary: true, tiltX: 45, tiltY: 45, buttons: 1, timeStamp: 20 }),
    );
    rec.el.dispatchEvent(
      pe('pointerdown', { pointerId: 23, pointerType: 'pen', isPrimary: true, tiltX: 90, tiltY: 0, buttons: 1, timeStamp: 30 }),
    );
    rec.el.dispatchEvent(
      pe('pointermove', { pointerId: 24, pointerType: 'pen', isPrimary: false, tiltX: 30, tiltY: 0, buttons: 0, timeStamp: 40 }),
    );
    const downs = rec.direct().filter((f) => f.phase === 'down');
    expect(downs[0]?.changed[0]?.altitudeAngle).toBeCloseTo(Math.PI / 3, 5);
    expect(downs[1]?.changed[0]?.altitudeAngle).toBeCloseTo(Math.atan2(1, Math.SQRT2), 5);
    expect(downs[2]?.changed[0]?.altitudeAngle).toBe(0);
    // Hover suppressed while pen is down; lift and re-test hover
    rec.el.dispatchEvent(
      pe('pointerup', { pointerId: 23, pointerType: 'pen', isPrimary: true, tiltX: 30, tiltY: 0, buttons: 0, timeStamp: 50 }),
    );
    rec.el.dispatchEvent(
      pe('pointermove', { pointerId: 24, pointerType: 'pen', isPrimary: false, tiltX: 30, tiltY: 0, buttons: 0, timeStamp: 60 }),
    );
    expect(hovers[0]).toBeCloseTo(Math.PI / 3, 5);

    ac.abort();
    rec.cleanup();
  });
});
