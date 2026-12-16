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
    const w2 = auditSurface(el);
    expect(w2.map((w) => w.code)).toContain('TOUCH_ACTION_STANDALONE_PINCH');
    expect(w2.find((w) => w.code === 'TOUCH_ACTION_STANDALONE_PINCH')?.message).toMatch(/Firefox|Gecko/i);
    expect(w2.map((w) => w.code)).not.toContain('NOT_KEYBOARD_FOCUSABLE');
  });

  it('audit regressions: W4 composite keys, bubble dragstart defaultPrevented, all-phase UNTRUSTED_MUTATION, W24/W28/W29 warnings, A[href]/tabindex=-1, and strict parseTrace', () => {
    // 1. W4: Concurrent mouse pointerId=1 and touch pointerId=1 must NOT trigger false UNMATCHED_POINTER_DOWN
    const w4Anomalies = analyzeAnomalies([
      { type: 'pointerdown', timeStamp: 10, pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10, isTrusted: true, defaultPrevented: false },
      { type: 'pointerdown', timeStamp: 12, pointerId: 1, pointerType: 'touch', clientX: 50, clientY: 50, isTrusted: true, defaultPrevented: false },
      { type: 'pointerup', timeStamp: 20, pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10, isTrusted: true, defaultPrevented: false },
      { type: 'pointerup', timeStamp: 25, pointerId: 1, pointerType: 'touch', clientX: 50, clientY: 50, isTrusted: false, defaultPrevented: false },
    ]);
    expect(w4Anomalies.map((a) => a.code)).not.toContain('UNMATCHED_POINTER_DOWN');
    // Untrusted pointerup targeting trusted touch pointerId=1 MUST trigger UNTRUSTED_MUTATION!
    expect(w4Anomalies.map((a) => a.code)).toContain('UNTRUSTED_MUTATION');

    // 2. DomTraceRecorder captures dragstart in bubble phase so target preventDefault() is observed
    const host = document.createElement('div');
    const child = document.createElement('div');
    host.appendChild(child);
    document.body.appendChild(host);
    child.addEventListener('dragstart', (e) => e.preventDefault());
    const rec = new DomTraceRecorder();
    rec.start(host);
    child.dispatchEvent(new Event('dragstart', { bubbles: true, cancelable: true }));
    expect(rec.entries().at(-1)?.defaultPrevented).toBe(true);
    rec.stop();
    host.remove();

    // 3. Warnings: W24 (non-replaced inline <span>), W28 (pointer-events: none + touch-action: none), W29 (editable pan-y), <a> without href, tabindex=-1
    const span = document.createElement('span');
    span.style.display = 'inline';
    span.style.setProperty('touch-action', 'none');
    span.style.pointerEvents = 'none';
    span.setAttribute('tabindex', '-1');
    const spanCodes = auditSurface(span).map((w) => w.code);
    expect(spanCodes).toContain('TOUCH_ACTION_IGNORED_DISPLAY');
    expect(spanCodes).toContain('POINTER_EVENTS_NONE_TOUCH_ACTION');
    expect(spanCodes).toContain('NOT_KEYBOARD_FOCUSABLE');

    const input = document.createElement('input');
    input.style.setProperty('touch-action', 'pan-y');
    expect(auditSurface(input).map((w) => w.code)).toContain('TOUCH_ACTION_EDITABLE_STYLUS_TRAP');

    const anchorNoHref = document.createElement('a');
    expect(auditSurface(anchorNoHref).map((w) => w.code)).toContain('NOT_KEYBOARD_FOCUSABLE');
    anchorNoHref.setAttribute('href', '#top');
    expect(auditSurface(anchorNoHref).map((w) => w.code)).not.toContain('NOT_KEYBOARD_FOCUSABLE');

    // 4. parseTrace rejects unsupported schema versions, invalid kinds, and non-finite timestamps
    const badJsonl = [
      JSON.stringify({ v: 99, frame: { kind: 'semantic', action: 'tap', timeStamp: 10, isTrusted: true } }),
      JSON.stringify({ v: 1, frame: { kind: 'bogus', timeStamp: 10 } }),
      JSON.stringify({ v: 1, frame: { kind: 'semantic', action: 'tap', timeStamp: 'not-a-number', isTrusted: true } }),
      JSON.stringify({ v: 1, frame: { kind: 'semantic', action: 'tap', timeStamp: 42, isTrusted: true } }),
    ].join('\n');
    const parsed = parseTrace(badJsonl);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.timeStamp).toBe(42);
  });

  it('Round 2 (Ch. 33-36): flags viewport/selection/ARIA/stylus surface traps, new trace anomalies, and exports JSONL', () => {
    // 1. Dynamic viewport, user-select prefix/contain, inline touch ancestor, aria-actions, missing name/role
    const wrapper = document.createElement('div');
    wrapper.setAttribute('ontouchstart', 'return false');
    const surface = document.createElement('div');
    surface.setAttribute('tabindex', '0');
    surface.setAttribute('aria-actions', 'act1');
    surface.setAttribute('style', 'height: 100dvh; user-select: none; overflow: hidden; touch-action: none;');
    wrapper.appendChild(surface);
    document.body.appendChild(wrapper);

    const codes = auditSurface(surface).map((w) => w.code);
    expect(codes).toContain('DYNAMIC_VIEWPORT_UNIT_THRASH');
    expect(codes).toContain('USER_SELECT_MISSING_WEBKIT_PREFIX');
    expect(codes).toContain('MISSING_ACCESSIBLE_NAME');
    expect(codes).toContain('MISSING_INTERACTIVE_ROLE');
    expect(codes).toContain('OVERFLOW_HIDDEN_SCROLL_TRAP');
    expect(codes).toContain('INLINE_TOUCH_HANDLER_ANCESTOR');
    expect(codes).toContain('ARIA_ACTIONS_NO_ANDROID_FALLBACK');

    // 2. Custom slider incomplete ARIA, user-select: contain, editable user-select: none, canvas stylus trap
    const slider = document.createElement('div');
    slider.setAttribute('role', 'slider');
    slider.setAttribute('tabindex', '0');
    slider.setAttribute('aria-label', 'Zoom');
    slider.setAttribute('style', 'user-select: contain; bottom: env(keyboard-inset-height);');
    const sliderCodes = auditSurface(slider).map((w) => w.code);
    expect(sliderCodes).toContain('CUSTOM_SLIDER_INCOMPLETE_ARIA');
    expect(sliderCodes).toContain('USER_SELECT_CONTAIN_UNSHIPPED');
    expect(sliderCodes).toContain('KEYBOARD_INSET_BOTTOM_TRAP');

    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    editable.style.setProperty('user-select', 'none');
    expect(auditSurface(editable).map((w) => w.code)).toContain('USER_SELECT_NONE_ON_EDITABLE');

    const canvas = document.createElement('canvas');
    expect(auditSurface(canvas).map((w) => w.code)).toContain('CANVAS_STYLUS_HANDWRITING_TRAP');

    // 3. New trace anomalies: PRESSURE_ZERO_PEN, RESTING_PALM_CANCEL_STORM, UNPREVENTED_SELECTSTART + exportJsonl()
    const anomalies = analyzeAnomalies([
      { type: 'pointerdown', timeStamp: 10, pointerId: 1, pointerType: 'pen', clientX: 50, clientY: 50, pressure: 0, isTrusted: true, defaultPrevented: false },
      { type: 'selectstart', timeStamp: 15, isTrusted: true, defaultPrevented: false },
      { type: 'pointerdown', timeStamp: 20, pointerId: 2, pointerType: 'touch', clientX: 80, clientY: 80, pressure: 0.5, isTrusted: true, defaultPrevented: false },
      { type: 'pointercancel', timeStamp: 30, pointerId: 2, pointerType: 'touch', clientX: 80, clientY: 80, isTrusted: true, defaultPrevented: false },
      { type: 'pointerdown', timeStamp: 40, pointerId: 3, pointerType: 'touch', clientX: 85, clientY: 85, pressure: 0.5, isTrusted: true, defaultPrevented: false },
      { type: 'pointercancel', timeStamp: 50, pointerId: 3, pointerType: 'touch', clientX: 85, clientY: 85, isTrusted: true, defaultPrevented: false },
      { type: 'pointerup', timeStamp: 80, pointerId: 1, pointerType: 'pen', clientX: 60, clientY: 60, pressure: 0, isTrusted: true, defaultPrevented: false },
    ]);
    const aCodes = anomalies.map((a) => a.code);
    expect(aCodes).toContain('PRESSURE_ZERO_PEN');
    expect(aCodes).toContain('UNPREVENTED_SELECTSTART');
    expect(aCodes).toContain('RESTING_PALM_CANCEL_STORM');

    const rec = new DomTraceRecorder();
    rec.start(surface);
    surface.dispatchEvent(new Event('selectstart', { bubbles: true, cancelable: true }));
    const jsonl = rec.exportJsonl({ surface: 'demo' });
    const lines = jsonl.trim().split('\n');
    expect(lines.length).toBe(2);
    expect(JSON.parse(lines[0] ?? '{}')).toEqual({ v: 1, meta: { surface: 'demo' } });
    expect(JSON.parse(lines[1] ?? '{}')).toMatchObject({ type: 'selectstart' });
    rec.stop();
    wrapper.remove();
  });
});
