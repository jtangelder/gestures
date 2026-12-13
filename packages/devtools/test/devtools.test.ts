// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import {
  asContactEpoch,
  GestureSession,
  type DirectContactFrame,
  type InputFrame,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import { tap } from '@gestures/recognizers';
import {
  analyzeAnomalies,
  auditSurface,
  DomTraceRecorder,
  MAX_TRACE_ENTRIES,
  parseTrace,
  replayTrace,
  serializeTrace,
} from '../src/index.js';

describe('@gestures/devtools (Task 18)', () => {
  it('serializes zero-PII JSONL stripping nativeEvent and replays deterministically', () => {
    const down: DirectContactFrame = {
      kind: 'direct',
      phase: 'down',
      timeStamp: 100,
      changed: [{
        epoch: asContactEpoch(1), pointerId: 1, deviceKind: 'touch', isPrimary: true,
        x: 50, y: 50, width: 10, height: 10, pressure: 0.5, hasPressure: false,
        altitudeAngle: Math.PI / 2, azimuthAngle: 0, tiltX: 0, tiltY: 0, twist: 0,
        tangentialPressure: 0, button: 0, buttons: 1, isEraser: false, timeStamp: 100, isTrusted: true,
      }],
      active: [{
        epoch: asContactEpoch(1), pointerId: 1, deviceKind: 'touch', isPrimary: true,
        x: 50, y: 50, width: 10, height: 10, pressure: 0.5, hasPressure: false,
        altitudeAngle: Math.PI / 2, azimuthAngle: 0, tiltX: 0, tiltY: 0, twist: 0,
        tangentialPressure: 0, button: 0, buttons: 1, isEraser: false, timeStamp: 100, isTrusted: true,
      }],
      coalesced: [],
      predicted: [],
      isTrusted: true,
      modifiers: 0,
      nativeEvent: { secretPii: 'must-not-serialize' },
    };
    const up: DirectContactFrame = { ...down, phase: 'up', timeStamp: 150, active: [] };

    const jsonl = serializeTrace([down, up]);
    expect(jsonl).not.toContain('secretPii');
    expect(jsonl).not.toContain('nativeEvent');

    const parsed: InputFrame[] = parseTrace(jsonl);
    expect(parsed).toHaveLength(2);

    const clock = createManualClock(0);
    const hits: number[] = [];
    const session = new GestureSession({
      clock,
      gestures: tap({ onRecognize: (p) => hits.push(p.taps) }),
    });
    replayTrace(parsed, session, clock);
    expect(hits).toEqual([1]);
  });

  it('DomTraceRecorder uses bounded 4096 ring buffer and detects all 10 browser anomalies', () => {
    const rec = new DomTraceRecorder();
    for (let i = 0; i < MAX_TRACE_ENTRIES + 50; i++) {
      rec.push({ type: 'pointermove', timeStamp: i, isTrusted: true, defaultPrevented: false });
    }
    expect(rec.entries()).toHaveLength(MAX_TRACE_ENTRIES);
    rec.clear();

    const anomalies = analyzeAnomalies([
      { type: 'pointerdown', timeStamp: 10, pointerId: 1, pointerType: 'touch', clientX: 100, clientY: 100, pressure: 0, isTrusted: true, defaultPrevented: false },
      { type: 'pointermove', timeStamp: 5, pointerId: 1, pointerType: 'touch', clientX: 800, clientY: 100, coalescedCount: 40, isTrusted: false, defaultPrevented: false },
      { type: 'dragstart', timeStamp: 12, isTrusted: true, defaultPrevented: false },
      { type: 'pointercancel', timeStamp: 15, pointerId: 1, pointerType: 'touch', clientX: 0, clientY: 0, isTrusted: true, defaultPrevented: false },
      { type: 'pointerdown', timeStamp: 20, pointerId: 2, pointerType: 'touch', clientX: 10, clientY: 10, isTrusted: true, defaultPrevented: false },
      { type: 'pointerup', timeStamp: 30, pointerId: 2, pointerType: 'touch', clientX: 10, clientY: 10, isTrusted: true, defaultPrevented: false },
      { type: 'pointerdown', timeStamp: 45, pointerId: 3, pointerType: 'touch', clientX: 10, clientY: 10, isTrusted: true, defaultPrevented: false },
      { type: 'gesturestart', timeStamp: 50, isTrusted: true, defaultPrevented: false },
      { type: 'wheel', timeStamp: 55, ctrlKey: true, isTrusted: true, defaultPrevented: false },
      { type: 'gestureend', timeStamp: 60, isTrusted: true, defaultPrevented: false },
    ]);

    const codes = new Set(anomalies.map((a) => a.code));
    expect(codes).toEqual(
      new Set([
        'PRESSURE_ZERO_TOUCH',
        'NON_MONOTONIC_TIMESTAMP',
        'COALESCED_OVERFLOW',
        'UNTRUSTED_MUTATION',
        'HIGH_DELTA_JUMP',
        'UNPREVENTED_DRAGSTART',
        'ZERO_COORDS_ON_CANCEL',
        'TOUCH_BOUNCE_RAPID_TAP',
        'SAFARI_DOUBLE_ZOOM',
        'UNMATCHED_POINTER_DOWN',
      ]),
    );

    // Verify passive DOM listener attachment & stop
    const el = document.createElement('div');
    rec.start(el);
    el.dispatchEvent(new Event('dragstart'));
    expect(rec.entries()).toHaveLength(1);
    rec.stop();
  });

  it('auditSurface flags WCAG 2.2 SC 2.5.8 small target, directional touch-action trap, standalone pinch-zoom, and missing tabindex', () => {
    const el = document.createElement('div');
    el.style.setProperty('touch-action', 'pan-left');
    el.getBoundingClientRect = () => ({ width: 16, height: 16, top: 0, left: 0, right: 16, bottom: 16, x: 0, y: 0, toJSON: () => ({}) });

    const w1 = auditSurface(el).map((w) => w.code);
    expect(w1).toContain('TARGET_TOO_SMALL');
    expect(w1).toContain('TOUCH_ACTION_DIRECTIONAL_TRAP');
    expect(w1).toContain('NOT_KEYBOARD_FOCUSABLE');

    el.style.setProperty('touch-action', 'pinch-zoom');
    el.setAttribute('tabindex', '0');
    const w2 = auditSurface(el).map((w) => w.code);
    expect(w2).toContain('TOUCH_ACTION_STANDALONE_PINCH');
    expect(w2).not.toContain('NOT_KEYBOARD_FOCUSABLE');
  });
});
