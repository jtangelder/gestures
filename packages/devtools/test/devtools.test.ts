// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import {
  asContactEpoch,
  GestureSession,
  type CustomSensorFrame,
  type DirectContactFrame,
  type InputFrame,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import { hold, tap } from '@gestures/recognizers';
import {
  analyzeAnomalies,
  auditSurface,
  DomTraceRecorder,
  parseDomTrace,
  parseTrace,
  replayTrace,
  serializeTrace,
  TRACE_SCHEMA_VERSION,
  TraceParseError,
} from '../src/index.js';
import * as traceSubpath from '../src/trace.js';

describe('@gestures/devtools', () => {
  it('serializes zero-PII JSONL (including custom frames), validates strict/lenient modes, and replays with flushMs', () => {
    const down: DirectContactFrame = {
      kind: 'direct',
      phase: 'down',
      timeStamp: 100,
      changed: [
        {
          epoch: asContactEpoch(1),
          pointerId: 1,
          deviceKind: 'touch',
          isPrimary: true,
          x: 50,
          y: 50,
          width: 10,
          height: 10,
          pressure: 0.5,
          hasPressure: false,
          altitudeAngle: Math.PI / 2,
          azimuthAngle: 0,
          tiltX: 0,
          tiltY: 0,
          twist: 0,
          tangentialPressure: 0,
          button: 0,
          buttons: 1,
          isEraser: false,
          timeStamp: 100,
          isTrusted: true,
        },
      ],
      active: [
        {
          epoch: asContactEpoch(1),
          pointerId: 1,
          deviceKind: 'touch',
          isPrimary: true,
          x: 50,
          y: 50,
          width: 10,
          height: 10,
          pressure: 0.5,
          hasPressure: false,
          altitudeAngle: Math.PI / 2,
          azimuthAngle: 0,
          tiltX: 0,
          tiltY: 0,
          twist: 0,
          tangentialPressure: 0,
          button: 0,
          buttons: 1,
          isEraser: false,
          timeStamp: 100,
          isTrusted: true,
        },
      ],
      coalesced: [],
      predicted: [],
      isTrusted: true,
      modifiers: 0,
      nativeEvent: { secretPii: 'must-not-serialize' },
    };
    const up: DirectContactFrame = { ...down, phase: 'up', timeStamp: 150, active: [] };
    const custom: CustomSensorFrame = {
      kind: 'custom',
      sensorType: 'gamepad-stick',
      timeStamp: 175,
      data: { axis: 0.5 },
      isTrusted: false,
    };

    const jsonl = serializeTrace([down, up, custom]);
    expect(jsonl).not.toContain('secretPii');
    expect(jsonl).not.toContain('nativeEvent');

    const parsed: InputFrame[] = parseTrace(jsonl, { mode: 'strict' });
    expect(parsed).toHaveLength(3);
    expect(parsed[2]?.kind).toBe('custom');

    // Pure-Node trace subpath exposes identical functions
    expect(traceSubpath.parseTrace).toBe(parseTrace);
    expect(traceSubpath.analyzeAnomalies).toBe(analyzeAnomalies);

    // Replay with tap + flushMs settling a hold timer
    const clock = createManualClock(0);
    const hits: string[] = [];
    const session = new GestureSession({
      clock,
      gestures: tap({ onRecognize: (p) => hits.push(`tap:${p.taps}`) }),
    });
    replayTrace(parsed, session, clock);
    expect(hits).toEqual(['tap:1']);

    const holdClock = createManualClock(0);
    const holdEvents: string[] = [];
    const holdSession = new GestureSession({
      clock: holdClock,
      gestures: hold({ delayMs: 200, onStart: () => holdEvents.push('hold') }),
    });
    replayTrace([down], holdSession, holdClock, { flushMs: 250 });
    expect(holdEvents).toEqual(['hold']);

    // Lenient mode skips null, invalid JSON, wrong version, and malformed per-kind frames without crashing
    const badJsonl = [
      'null',
      '{not-json',
      JSON.stringify({ v: 99, frame: { kind: 'semantic', action: 'tap', timeStamp: 10, isTrusted: true } }),
      JSON.stringify({ v: 1, frame: { kind: 'bogus', timeStamp: 10, isTrusted: true } }),
      JSON.stringify({ v: 1, frame: { kind: 'direct', phase: 'down', timeStamp: 10, isTrusted: true } }),
      JSON.stringify({ v: 1, frame: { kind: 'semantic', action: 'tap', timeStamp: 'not-a-number', isTrusted: true } }),
      JSON.stringify({ v: 1, frame: { kind: 'semantic', action: 'tap', timeStamp: 42, isTrusted: true } }),
    ].join('\n');
    const lenient = parseTrace(badJsonl);
    expect(lenient).toHaveLength(1);
    expect(lenient[0]?.timeStamp).toBe(42);

    // Strict mode throws TraceParseError with 1-based line number
    expect(() => parseTrace('null', { mode: 'strict' })).toThrowError(TraceParseError);
    try {
      parseTrace(
        `${JSON.stringify({ v: 1, frame: { kind: 'semantic', action: 'tap', timeStamp: 1, isTrusted: true } })}\n${JSON.stringify({ v: 1, frame: { kind: 'direct', phase: 'down', timeStamp: 2, isTrusted: true } })}`,
        { mode: 'strict' },
      );
      expect.unreachable('expected TraceParseError');
    } catch (err) {
      expect(err).toBeInstanceOf(TraceParseError);
      expect((err as TraceParseError).line).toBe(2);
    }
  });

  it('DomTraceRecorder supports configurable maxEntries, droppedCount, document/window lifecycle capture, signal cleanup, and JSONL round-trip', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);

    const rec = new DomTraceRecorder({ maxEntries: 3 });
    expect(rec.isRecording).toBe(false);
    const ac = new AbortController();
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');
    const stop = rec.start(el, { signal: ac.signal, recordCoalesced: false });
    expect(rec.isRecording).toBe(true);

    // Capture events on element PLUS document visibilitychange and window blur/pagehide
    el.dispatchEvent(new Event('dragstart'));
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('pagehide'));
    el.dispatchEvent(new Event('selectstart'));

    // Ring buffer capacity = 3 -> kept latest 3, dropped oldest 2
    expect(rec.entries().map((e) => e.type)).toEqual(['blur', 'pagehide', 'selectstart']);
    expect(rec.droppedCount).toBe(2);

    // exportJsonl ALWAYS writes versioned header even without meta, and round-trips via parseDomTrace
    const bareJsonl = rec.exportJsonl();
    const bareParsed = parseDomTrace(bareJsonl, { mode: 'strict' });
    expect(bareParsed.version).toBe(TRACE_SCHEMA_VERSION);
    expect(bareParsed.meta).toBeUndefined();
    expect(bareParsed.entries).toHaveLength(3);

    const metaJsonl = rec.exportJsonl({ surface: 'demo' });
    const metaParsed = parseDomTrace(metaJsonl, { mode: 'strict' });
    expect(metaParsed.meta).toEqual({ surface: 'demo' });
    expect(metaParsed.entries.at(-1)?.type).toBe('selectstart');

    stop();
    expect(rec.isRecording).toBe(false);
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    rec.clear();
    expect(rec.entries()).toHaveLength(0);
    expect(rec.droppedCount).toBe(0);
    el.remove();
  });

  it('analyzeAnomalies detects all browser anomalies while avoiding false positives on live snapshots, out-of-order moves, distant two-hand taps, and missing cancel coords', () => {
    const anomalies = analyzeAnomalies([
      { type: 'pointerdown', timeStamp: 10, pointerId: 1, pointerType: 'touch', clientX: 100, clientY: 100, pressure: 0, isTrusted: true, defaultPrevented: false },
      { type: 'pointermove', timeStamp: 5, pointerId: 1, pointerType: 'touch', clientX: 110, clientY: 100, coalescedCount: 40, isTrusted: false, defaultPrevented: false },
      { type: 'pointermove', timeStamp: 12, pointerId: 1, pointerType: 'touch', clientX: 800, clientY: 100, isTrusted: true, defaultPrevented: false },
      { type: 'dragstart', timeStamp: 13, isTrusted: true, defaultPrevented: false },
      { type: 'pointercancel', timeStamp: 15, pointerId: 1, pointerType: 'touch', clientX: 0, clientY: 0, isTrusted: true, defaultPrevented: false },
      { type: 'pointerdown', timeStamp: 20, pointerId: 2, pointerType: 'touch', clientX: 10, clientY: 10, isTrusted: true, defaultPrevented: false },
      { type: 'pointerup', timeStamp: 30, pointerId: 2, pointerType: 'touch', clientX: 10, clientY: 10, isTrusted: true, defaultPrevented: false },
      { type: 'pointerdown', timeStamp: 45, pointerId: 3, pointerType: 'touch', clientX: 15, clientY: 12, isTrusted: true, defaultPrevented: false },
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
    // No private internal book codes leaked in messages
    for (const a of anomalies) {
      expect(a.message).not.toMatch(/\b(W\d{2,3}|T\d{2}|WAT\d+)\b/);
    }

    // False-positive guards:
    // 1. Live snapshot (includeOpenContacts: false) does not flag active contact as leaked
    // 2. Distant rapid two-hand taps (300px apart) do not flag TOUCH_BOUNCE_RAPID_TAP
    // 3. pointercancel without clientX/clientY does not flag ZERO_COORDS_ON_CANCEL
    // 4. Out-of-order move (dt < 0) flags NON_MONOTONIC_TIMESTAMP, not HIGH_DELTA_JUMP
    const fpAnomalies = analyzeAnomalies(
      [
        { type: 'pointerdown', timeStamp: 10, pointerId: 1, pointerType: 'touch', clientX: 10, clientY: 10, isTrusted: true, defaultPrevented: false },
        { type: 'pointerup', timeStamp: 20, pointerId: 1, pointerType: 'touch', clientX: 10, clientY: 10, isTrusted: true, defaultPrevented: false },
        { type: 'pointerdown', timeStamp: 30, pointerId: 2, pointerType: 'touch', clientX: 400, clientY: 400, isTrusted: true, defaultPrevented: false },
        { type: 'pointermove', timeStamp: 25, pointerId: 2, pointerType: 'touch', clientX: 1000, clientY: 400, isTrusted: true, defaultPrevented: false },
        { type: 'pointercancel', timeStamp: 40, pointerId: 2, pointerType: 'touch', isTrusted: true, defaultPrevented: false },
        { type: 'pointerdown', timeStamp: 50, pointerId: 3, pointerType: 'mouse', clientX: 20, clientY: 20, isTrusted: true, defaultPrevented: false },
      ],
      { includeOpenContacts: false },
    );
    expect(fpAnomalies.map((a) => a.code)).toEqual(['NON_MONOTONIC_TIMESTAMP']);

    // NaN timestamp reports NON_MONOTONIC_TIMESTAMP without corrupting subsequent monotonic checks
    const nanAnomalies = analyzeAnomalies([
      { type: 'pointermove', timeStamp: Number.NaN, isTrusted: true, defaultPrevented: false },
      { type: 'pointermove', timeStamp: 10, isTrusted: true, defaultPrevented: false },
    ]);
    expect(nanAnomalies.map((a) => a.code)).toEqual(['NON_MONOTONIC_TIMESTAMP']);

    // Concurrent mouse pointerId=1 and touch pointerId=1 + resting palm storm + pressure zero pen + selectstart
    const extraAnomalies = analyzeAnomalies([
      { type: 'pointerdown', timeStamp: 10, pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10, isTrusted: true, defaultPrevented: false },
      { type: 'pointerdown', timeStamp: 12, pointerId: 1, pointerType: 'pen', clientX: 50, clientY: 50, pressure: 0, isTrusted: true, defaultPrevented: false },
      { type: 'selectstart', timeStamp: 15, isTrusted: true, defaultPrevented: false },
      { type: 'pointerdown', timeStamp: 20, pointerId: 2, pointerType: 'touch', clientX: 80, clientY: 80, pressure: 0.5, isTrusted: true, defaultPrevented: false },
      { type: 'pointercancel', timeStamp: 30, pointerId: 2, pointerType: 'touch', clientX: 80, clientY: 80, isTrusted: true, defaultPrevented: false },
      { type: 'pointerdown', timeStamp: 40, pointerId: 3, pointerType: 'touch', clientX: 85, clientY: 85, pressure: 0.5, isTrusted: true, defaultPrevented: false },
      { type: 'pointercancel', timeStamp: 50, pointerId: 3, pointerType: 'touch', clientX: 85, clientY: 85, isTrusted: true, defaultPrevented: false },
      { type: 'pointerup', timeStamp: 60, pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10, isTrusted: true, defaultPrevented: false },
      { type: 'pointerup', timeStamp: 80, pointerId: 1, pointerType: 'pen', clientX: 60, clientY: 60, pressure: 0, isTrusted: false, defaultPrevented: false },
    ]);
    const extraCodes = extraAnomalies.map((a) => a.code);
    expect(extraCodes).not.toContain('UNMATCHED_POINTER_DOWN');
    expect(extraCodes).toContain('UNTRUSTED_MUTATION');
    expect(extraCodes).toContain('PRESSURE_ZERO_PEN');
    expect(extraCodes).toContain('UNPREVENTED_SELECTSTART');
    expect(extraCodes).toContain('RESTING_PALM_CANCEL_STORM');
  });

  it('auditSurface flags WCAG/CSS/ARIA traps with severities and fixes SVG inline, input[type=range], and descendant accessible name bugs', () => {
    const el = document.createElement('div');
    el.style.setProperty('touch-action', 'pan-left');
    el.getBoundingClientRect = () => ({ width: 16, height: 16, top: 0, left: 0, right: 16, bottom: 16, x: 0, y: 0, toJSON: () => ({}) });

    const w1 = auditSurface(el);
    expect(w1.map((w) => w.code)).toContain('TARGET_TOO_SMALL');
    expect(w1.map((w) => w.code)).toContain('TOUCH_ACTION_DIRECTIONAL_TRAP');
    expect(w1.map((w) => w.code)).toContain('NOT_KEYBOARD_FOCUSABLE');
    expect(w1.find((w) => w.code === 'TARGET_TOO_SMALL')?.severity).toBe('warn');
    expect(w1.find((w) => w.code === 'TOUCH_ACTION_DIRECTIONAL_TRAP')?.severity).toBe('error');

    el.style.setProperty('touch-action', 'pinch-zoom');
    el.setAttribute('tabindex', '0');
    const w2 = auditSurface(el);
    expect(w2.map((w) => w.code)).toContain('TOUCH_ACTION_STANDALONE_PINCH');
    expect(w2.find((w) => w.code === 'TOUCH_ACTION_STANDALONE_PINCH')?.message).toMatch(/Firefox|Gecko/i);
    expect(w2.map((w) => w.code)).not.toContain('NOT_KEYBOARD_FOCUSABLE');

    // Non-replaced inline <span> + pointer-events: none + tabindex=-1
    const span = document.createElement('span');
    span.style.display = 'inline';
    span.style.setProperty('touch-action', 'none');
    span.style.pointerEvents = 'none';
    span.setAttribute('tabindex', '-1');
    const spanCodes = auditSurface(span).map((w) => w.code);
    expect(spanCodes).toContain('TOUCH_ACTION_IGNORED_DISPLAY');
    expect(spanCodes).toContain('POINTER_EVENTS_NONE_TOUCH_ACTION');
    expect(spanCodes).toContain('NOT_KEYBOARD_FOCUSABLE');

    // Root <svg> with display: inline IS a replaced element (not flagged), while inner <rect> IS flagged
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.style.display = 'inline';
    svg.style.setProperty('touch-action', 'none');
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.style.setProperty('touch-action', 'none');
    svg.appendChild(rect);
    expect(auditSurface(svg).map((w) => w.code)).not.toContain('TOUCH_ACTION_IGNORED_DISPLAY');
    expect(auditSurface(rect).map((w) => w.code)).toContain('TOUCH_ACTION_IGNORED_DISPLAY');

    // Text <input> flags stylus trap, while <input type="range"> is not text-editable
    const textInput = document.createElement('input');
    textInput.type = 'text';
    textInput.style.setProperty('touch-action', 'pan-y');
    expect(auditSurface(textInput).map((w) => w.code)).toContain('TOUCH_ACTION_EDITABLE_STYLUS_TRAP');

    const rangeInput = document.createElement('input');
    rangeInput.type = 'range';
    rangeInput.style.setProperty('touch-action', 'none');
    rangeInput.style.setProperty('user-select', 'none');
    const rangeCodes = auditSurface(rangeInput).map((w) => w.code);
    expect(rangeCodes).not.toContain('TOUCH_ACTION_EDITABLE_STYLUS_TRAP');
    expect(rangeCodes).not.toContain('USER_SELECT_NONE_ON_EDITABLE');

    // <a> without href vs with href
    const anchor = document.createElement('a');
    expect(auditSurface(anchor).map((w) => w.code)).toContain('NOT_KEYBOARD_FOCUSABLE');
    anchor.setAttribute('href', '#top');
    expect(auditSurface(anchor).map((w) => w.code)).not.toContain('NOT_KEYBOARD_FOCUSABLE');

    // Descendant <img alt> satisfies accessible name
    const imgCard = document.createElement('div');
    imgCard.setAttribute('tabindex', '0');
    imgCard.setAttribute('role', 'button');
    const img = document.createElement('img');
    img.setAttribute('alt', 'Zoom photo');
    imgCard.appendChild(img);
    expect(auditSurface(imgCard).map((w) => w.code)).not.toContain('MISSING_ACCESSIBLE_NAME');

    // Viewport/selection/ARIA/stylus/inline-touch traps + no private book codes
    const wrapper = document.createElement('div');
    wrapper.setAttribute('ontouchstart', 'return false');
    const surface = document.createElement('div');
    surface.setAttribute('tabindex', '0');
    surface.setAttribute('aria-actions', 'act1');
    surface.setAttribute('style', 'height: 100dvh; user-select: none; overflow: hidden; touch-action: none;');
    wrapper.appendChild(surface);
    document.body.appendChild(wrapper);

    const surfaceWarnings = auditSurface(surface);
    const codes = surfaceWarnings.map((w) => w.code);
    expect(codes).toContain('DYNAMIC_VIEWPORT_UNIT_THRASH');
    expect(codes).toContain('USER_SELECT_MISSING_WEBKIT_PREFIX');
    expect(codes).toContain('MISSING_ACCESSIBLE_NAME');
    expect(codes).toContain('MISSING_INTERACTIVE_ROLE');
    expect(codes).toContain('OVERFLOW_HIDDEN_SCROLL_TRAP');
    expect(codes).toContain('INLINE_TOUCH_HANDLER_ANCESTOR');
    expect(codes).toContain('ARIA_ACTIONS_NO_ANDROID_FALLBACK');
    for (const w of surfaceWarnings) {
      expect(w.message).not.toMatch(/\b(W\d{2,3}|T\d{2}|WAT\d+)\b/);
    }

    // Custom slider, user-select: contain, keyboard-inset, editable user-select: none, canvas stylus trap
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

    wrapper.remove();
  });

  it('DomTraceRecorder captures bubble dragstart defaultPrevented from child handlers', () => {
    const host = document.createElement('div');
    const child = document.createElement('div');
    host.appendChild(child);
    document.body.appendChild(host);
    child.addEventListener('dragstart', (e) => e.preventDefault());
    const rec = new DomTraceRecorder();
    const stop = rec.start(host);
    child.dispatchEvent(new Event('dragstart', { bubbles: true, cancelable: true }));
    expect(rec.entries().at(-1)?.defaultPrevented).toBe(true);
    stop();
    host.remove();
  });

  it('auditSurface catches env(keyboard-inset-bottom) and analyzeAnomalies clears safariGestureOpen on visibility/blur & retains active tracking across lostpointercapture', () => {
    const box = document.createElement('div');
    box.setAttribute('tabindex', '0');
    box.setAttribute('role', 'button');
    box.setAttribute('aria-label', 'Sheet');
    box.setAttribute('style', 'padding-bottom: env(keyboard-inset-bottom, 0px);');
    expect(auditSurface(box).map((w) => w.code)).toContain('KEYBOARD_INSET_BOTTOM_TRAP');

    const afterVis = analyzeAnomalies([
      { type: 'gesturestart', timeStamp: 10, isTrusted: true, defaultPrevented: false, pointerId: 0, pointerType: '', clientX: 50, clientY: 50 },
      { type: 'visibilitychange', timeStamp: 20, isTrusted: true, defaultPrevented: false, pointerId: 0, pointerType: '', clientX: 0, clientY: 0 },
      { type: 'wheel', timeStamp: 5000, isTrusted: true, defaultPrevented: false, pointerId: 0, pointerType: '', clientX: 50, clientY: 50, ctrlKey: true },
    ]);
    expect(afterVis.some((a) => a.code === 'SAFARI_DOUBLE_ZOOM')).toBe(false);

    const afterLostCap = analyzeAnomalies([
      { type: 'pointerdown', timeStamp: 10, isTrusted: true, defaultPrevented: false, pointerId: 1, pointerType: 'touch', clientX: 10, clientY: 10 },
      { type: 'lostpointercapture', timeStamp: 15, isTrusted: true, defaultPrevented: false, pointerId: 1, pointerType: 'touch', clientX: 10, clientY: 10 },
      { type: 'pointermove', timeStamp: 20, isTrusted: false, defaultPrevented: false, pointerId: 1, pointerType: 'touch', clientX: 900, clientY: 10 },
    ]);
    expect(afterLostCap.map((a) => a.code)).toContain('UNTRUSTED_MUTATION');
    expect(afterLostCap.map((a) => a.code)).toContain('HIGH_DELTA_JUMP');
  });

  it('hasAccessibleName scans past decorative <img alt=""> and stale DomTraceRecorder stop() does not abort newer recording', () => {
    // decorative <img alt=""> preceding labelled <svg aria-label> must not warn MISSING_ACCESSIBLE_NAME
    const btn = document.createElement('div');
    btn.setAttribute('tabindex', '0');
    btn.setAttribute('role', 'button');
    btn.innerHTML = '<img alt=""><svg aria-label="Zoom in"></svg>';
    document.body.appendChild(btn);
    expect(auditSurface(btn).some((w) => w.code === 'MISSING_ACCESSIBLE_NAME')).toBe(false);
    btn.remove();

    // stale stop1() returned by earlier start() must not abort newer start(el2) recording
    const rec = new DomTraceRecorder();
    const el1 = document.createElement('div');
    const el2 = document.createElement('div');
    const stop1 = rec.start(el1);
    const stop2 = rec.start(el2);
    stop1();
    expect(rec.isRecording).toBe(true);
    stop2();
    expect(rec.isRecording).toBe(false);
  });

  it('strips prototype-polluting JSONL keys and validates frame enums, direct contact shapes, and DOM trace optional fields', () => {
    // 1. Prototype-polluting keys stripped in both parseTrace and parseDomTrace
    const pollutedTrace = `{"v":1,"__proto__":{"polluted":true},"frame":{"kind":"semantic","action":"tap","timeStamp":10,"isTrusted":true,"constructor":{"x":1},"prototype":{"y":2},"\\u005f_proto__":{"escaped":true}}}`;
    const frames = parseTrace(pollutedTrace, { mode: 'strict' });
    expect(frames).toHaveLength(1);
    expect(Object.prototype.hasOwnProperty.call(frames[0], 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(frames[0], 'prototype')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(frames[0], '__proto__')).toBe(false);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();

    const pollutedDom = `{"v":1,"meta":{"__proto__":{"evil":1},"ok":true}}\n{"type":"pointerdown","timeStamp":10,"isTrusted":true,"defaultPrevented":false,"constructor":{"bad":1}}`;
    const domParsed = parseDomTrace(pollutedDom, { mode: 'strict' });
    expect(domParsed.meta).toEqual({ ok: true });
    expect(Object.prototype.hasOwnProperty.call(domParsed.meta, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(domParsed.entries[0], 'constructor')).toBe(false);

    // 2. Malformed contact entries like changed:[null] and unknown phase/modality/action rejected in strict & skipped in lenient
    const badDirectNull = `{"v":1,"frame":{"kind":"direct","phase":"down","timeStamp":10,"isTrusted":true,"modifiers":0,"changed":[null],"active":[],"coalesced":[],"predicted":[]}}`;
    expect(() => parseTrace(badDirectNull, { mode: 'strict' })).toThrow(TraceParseError);
    expect(parseTrace(badDirectNull)).toHaveLength(0);

    const badPhase = `{"v":1,"frame":{"kind":"direct","phase":"bogus","timeStamp":10,"isTrusted":true,"modifiers":0,"changed":[],"active":[],"coalesced":[],"predicted":[]}}`;
    expect(() => parseTrace(badPhase, { mode: 'strict' })).toThrow(TraceParseError);

    const badIndirect = `{"v":1,"frame":{"kind":"indirect","modality":"teleport","phase":"start","timeStamp":10,"isTrusted":true,"modifiers":0}}`;
    expect(() => parseTrace(badIndirect, { mode: 'strict' })).toThrow(TraceParseError);

    const badSemantic = `{"v":1,"frame":{"kind":"semantic","action":"explode","timeStamp":10,"isTrusted":true}}`;
    expect(() => parseTrace(badSemantic, { mode: 'strict' })).toThrow(TraceParseError);

    // 3. DomTraceEntry optional numeric/string/boolean fields validated so malformed payloads cannot inject NaN/strings
    const badDomField = `{"v":1}\n{"type":"pointerdown","timeStamp":10,"isTrusted":true,"defaultPrevented":false,"clientX":"oops","pointerId":1}`;
    expect(() => parseDomTrace(badDomField, { mode: 'strict' })).toThrow(TraceParseError);
    expect(parseDomTrace(badDomField).entries).toHaveLength(0);

    const badDomType = `{"v":1}\n{"type":"pointerdown","timeStamp":10,"isTrusted":true,"defaultPrevented":false,"pointerType":123}`;
    expect(() => parseDomTrace(badDomType, { mode: 'strict' })).toThrow(TraceParseError);

    // 4. Unicode-escaped blocked keys (\u005f_proto__, \u005F_proto__, \u0063onstructor) are stripped via reviver
    const unicodePollutedTrace =
      `{"v":1,"frame":{"kind":"semantic","action":"tap","timeStamp":10,"isTrusted":true,"\\u005f_proto__":{"evil":1},"\\u005F_proto__":{"evil2":1},"\\u0063onstructor":{"bad":1}}}`;
    const uFrames = parseTrace(unicodePollutedTrace, { mode: 'strict' });
    expect(uFrames).toHaveLength(1);
    expect(Object.prototype.hasOwnProperty.call(uFrames[0], '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(uFrames[0], 'constructor')).toBe(false);

    const unicodeDom = `{"v":1,"meta":{"\\u005f_proto__":{"evil":1},"ok":true}}\n{"type":"pointerdown","timeStamp":10,"isTrusted":true,"defaultPrevented":false,"\\u0063onstructor":{"bad":1}}`;
    const uDom = parseDomTrace(unicodeDom, { mode: 'strict' });
    expect(uDom.meta).toEqual({ ok: true });
    expect(Object.prototype.hasOwnProperty.call(uDom.meta, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(uDom.entries[0], 'constructor')).toBe(false);

    // 5. Mid-stream {"v": ...} object after valid DOM trace entries must not be treated as a header
    const midStreamHeader = `{"type":"pointerdown","timeStamp":10,"isTrusted":true,"defaultPrevented":false}\n{"v":99}\n{"type":"pointerup","timeStamp":20,"isTrusted":true,"defaultPrevented":false}`;
    expect(parseDomTrace(midStreamHeader).entries).toHaveLength(2);
    expect(() => parseDomTrace(`{"type":"pointerdown","timeStamp":10,"isTrusted":true,"defaultPrevented":false}\n{"v":1,"meta":{"injected":true}}`, { mode: 'strict' })).toThrow(TraceParseError);

    // 6. Strict validateInputFrame validates IndirectForceFrame, IndirectRotateFrame, IndirectScrollFrame, and IndirectPinchFrame fields
    const forceFrame: InputFrame = {
      kind: 'indirect',
      modality: 'force',
      phase: 'move',
      stage: 1,
      stageProgress: 0.65,
      x: 12,
      y: 34,
      modifiers: 0,
      timeStamp: 15,
      isTrusted: true,
    };
    expect(parseTrace(serializeTrace([forceFrame]), { mode: 'strict' })).toEqual([forceFrame]);
    const badForceStage = `{"v":1,"frame":{"kind":"indirect","modality":"force","phase":"move","stage":3,"stageProgress":0.5,"x":0,"y":0,"modifiers":0,"timeStamp":10,"isTrusted":true}}`;
    expect(() => parseTrace(badForceStage, { mode: 'strict' })).toThrow(TraceParseError);
    const badForceProgress = `{"v":1,"frame":{"kind":"indirect","modality":"force","phase":"move","stage":1,"stageProgress":"bad","x":0,"y":0,"modifiers":0,"timeStamp":10,"isTrusted":true}}`;
    expect(() => parseTrace(badForceProgress, { mode: 'strict' })).toThrow(TraceParseError);

    const rotateFrame: InputFrame = {
      kind: 'indirect',
      modality: 'rotate',
      phase: 'move',
      rotationRad: 0.4,
      deltaRotationRad: 0.1,
      x: 50,
      y: 60,
      modifiers: 0,
      timeStamp: 16,
      isTrusted: true,
    };
    expect(parseTrace(serializeTrace([rotateFrame]), { mode: 'strict' })).toEqual([rotateFrame]);
    const missingRotateRad = `{"v":1,"frame":{"kind":"indirect","modality":"rotate","phase":"move","deltaRotationRad":0.1,"x":50,"y":60,"modifiers":0,"timeStamp":16,"isTrusted":true}}`;
    expect(() => parseTrace(missingRotateRad, { mode: 'strict' })).toThrow(TraceParseError);

    const missingScrollFlags = `{"v":1,"frame":{"kind":"indirect","modality":"scroll","phase":"move","deltaX":1,"deltaY":2,"x":10,"y":20,"modifiers":0,"timeStamp":16,"isTrusted":true}}`;
    expect(() => parseTrace(missingScrollFlags, { mode: 'strict' })).toThrow(TraceParseError);
    const missingPinchDiscrete = `{"v":1,"frame":{"kind":"indirect","modality":"pinch","phase":"move","scale":1.2,"deltaScale":1.1,"x":10,"y":20,"modifiers":0,"timeStamp":16,"isTrusted":true}}`;
    expect(() => parseTrace(missingPinchDiscrete, { mode: 'strict' })).toThrow(TraceParseError);

    const missingZoomFactor = `{"v":1,"frame":{"kind":"semantic","action":"zoom","timeStamp":10,"isTrusted":true}}`;
    expect(() => parseTrace(missingZoomFactor, { mode: 'strict' })).toThrow(TraceParseError);
    const missingScrollDeltas = `{"v":1,"frame":{"kind":"indirect","modality":"scroll","phase":"start","timeStamp":10,"isTrusted":true,"modifiers":0}}`;
    expect(() => parseTrace(missingScrollDeltas, { mode: 'strict' })).toThrow(TraceParseError);
  });

  it('handles pathological style attributes in linear time during auditSurface viewport-unit checks', () => {
    const bigDigitsEl = document.createElement('div');
    bigDigitsEl.setAttribute('style', `height: ${'1'.repeat(20000)}px;`);
    document.body.appendChild(bigDigitsEl);
    try {
      const t0 = performance.now();
      const bigWarnings = auditSurface(bigDigitsEl);
      expect(performance.now() - t0).toBeLessThan(250);
      expect(bigWarnings.some((w) => w.code === 'DYNAMIC_VIEWPORT_UNIT_THRASH')).toBe(false);
      bigDigitsEl.setAttribute('style', 'height: .5dvh;');
      expect(auditSurface(bigDigitsEl).some((w) => w.code === 'DYNAMIC_VIEWPORT_UNIT_THRASH')).toBe(true);
      bigDigitsEl.setAttribute('style', 'content: "foo100dvh";');
      expect(auditSurface(bigDigitsEl).some((w) => w.code === 'DYNAMIC_VIEWPORT_UNIT_THRASH')).toBe(false);
    } finally {
      bigDigitsEl.remove();
    }
  });

  it('records defaultPrevented on dragstart and selectstart when DomTraceRecorder starts before surface policy', () => {
    const targetEl = document.createElement('div');
    document.body.appendChild(targetEl);
    const rec = new DomTraceRecorder();
    rec.start(targetEl);
    // Register target-level dragstart and document-level selectstart prevention AFTER rec.start() (attachSurface pattern)
    const preventDrag = (ev: Event) => ev.preventDefault();
    const preventSelect = (ev: Event) => ev.preventDefault();
    targetEl.addEventListener('dragstart', preventDrag);
    document.addEventListener('selectstart', preventSelect);
    try {
      targetEl.dispatchEvent(new Event('dragstart', { bubbles: true, cancelable: true }));
      targetEl.dispatchEvent(new Event('selectstart', { bubbles: true, cancelable: true }));
      const entries = rec.entries();
      expect(entries.find((e) => e.type === 'dragstart')?.defaultPrevented).toBe(true);
      expect(entries.find((e) => e.type === 'selectstart')?.defaultPrevented).toBe(true);
      const anomalies = rec.analyze();
      expect(anomalies.some((a) => a.code === 'UNPREVENTED_DRAGSTART' || a.code === 'UNPREVENTED_SELECTSTART')).toBe(false);
    } finally {
      rec.stop();
      targetEl.removeEventListener('dragstart', preventDrag);
      document.removeEventListener('selectstart', preventSelect);
      targetEl.remove();
    }
  });

  it('auditSurface flags USER_SELECT_NONE_ON_EDITABLE when only -webkit-user-select: none is set', () => {
    const input = document.createElement('input');
    document.body.appendChild(input);
    const csSpy = vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      userSelect: '',
      touchAction: '',
      overflowX: 'visible',
      overflowY: 'visible',
      overscrollBehaviorX: 'auto',
      overscrollBehaviorY: 'auto',
      transform: 'none',
      getPropertyValue: (prop: string) => (prop === '-webkit-user-select' ? 'none' : ''),
    } as unknown as CSSStyleDeclaration);
    try {
      const warnings = auditSurface(input);
      expect(warnings.some((w) => w.code === 'USER_SELECT_NONE_ON_EDITABLE')).toBe(true);
    } finally {
      csSpy.mockRestore();
      input.remove();
    }
  });

  it('DomTraceRecorder reconciles non-composed selectstart defaultPrevented inside Shadow DOM', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const inner = document.createElement('div');
    shadow.appendChild(inner);

    const rec = new DomTraceRecorder();
    rec.start(inner);
    const preventSelect = (ev: Event) => ev.preventDefault();
    inner.addEventListener('selectstart', preventSelect);
    try {
      inner.dispatchEvent(new Event('selectstart', { bubbles: true, cancelable: true, composed: false }));
      const entry = rec.entries().find((e) => e.type === 'selectstart');
      expect(entry?.defaultPrevented).toBe(true);
      expect(rec.analyze().some((a) => a.code === 'UNPREVENTED_SELECTSTART')).toBe(false);
    } finally {
      rec.stop();
      inner.removeEventListener('selectstart', preventSelect);
      host.remove();
    }
  });

  it('analyzeAnomalies detects TOUCH_BOUNCE_RAPID_TAP even when the prior pointerdown was evicted', () => {
    const anomalies = analyzeAnomalies([
      { type: 'pointerup', timeStamp: 100, isTrusted: true, defaultPrevented: false, pointerId: 1, pointerType: 'touch', clientX: 50, clientY: 50 },
      { type: 'pointerdown', timeStamp: 112, isTrusted: true, defaultPrevented: false, pointerId: 2, pointerType: 'touch', clientX: 52, clientY: 51 },
    ]);
    expect(anomalies.some((a) => a.code === 'TOUCH_BOUNCE_RAPID_TAP')).toBe(true);
  });

  it('auditSurface flags TOUCH_ACTION_IGNORED_DISPLAY for display: contents elements', () => {
    const el = document.createElement('div');
    el.style.display = 'contents';
    el.style.touchAction = 'none';
    document.body.appendChild(el);
    try {
      const warnings = auditSurface(el);
      expect(warnings.some((w) => w.code === 'TOUCH_ACTION_IGNORED_DISPLAY')).toBe(true);
    } finally {
      el.remove();
    }
  });

  it('auditSurface detects directional touch-action, user-select: contain, and unprefixed user-select: none from raw style attributes even when CSSOM strips or aliases them', () => {
    const el = document.createElement('div');
    el.setAttribute('style', 'touch-action: pan-left; user-select: contain; user-select: none');
    document.body.appendChild(el);
    // Simulate a real browser whose CSSOM drops pan-left/contain and aliases -webkit-user-select to user-select
    const getPropSpy = vi.spyOn(el.style, 'getPropertyValue').mockImplementation((prop) => {
      if (prop === 'user-select' || prop === '-webkit-user-select') return 'none';
      return '';
    });
    try {
      const codes = auditSurface(el).map((w) => w.code);
      expect(codes).toContain('TOUCH_ACTION_DIRECTIONAL_TRAP');
      expect(codes).toContain('USER_SELECT_CONTAIN_UNSHIPPED');
      expect(codes).toContain('USER_SELECT_MISSING_WEBKIT_PREFIX');
    } finally {
      getPropSpy.mockRestore();
      el.remove();
    }

    // Blink/Gecko canonicalized style attribute (getAttribute('style') === style.cssText) after setting both properties must not false-positive
    const managed = document.createElement('div');
    managed.setAttribute('style', 'user-select: none;');
    document.body.appendChild(managed);
    const cssTextSpy = vi.spyOn(managed.style, 'cssText', 'get').mockReturnValue('user-select: none;');
    const propSpy = vi.spyOn(managed.style, 'getPropertyValue').mockImplementation((prop) => {
      if (prop === 'user-select' || prop === '-webkit-user-select') return 'none';
      return '';
    });
    try {
      expect(auditSurface(managed).some((w) => w.code === 'USER_SELECT_MISSING_WEBKIT_PREFIX')).toBe(false);
    } finally {
      cssTextSpy.mockRestore();
      propSpy.mockRestore();
      managed.remove();
    }
  });

  it('replayTrace honors flushMs via clock.set() when ReplayClock omits optional advance()', () => {
    const timestamps: number[] = [];
    const setOnlyClock = {
      set(nowMs: number) {
        timestamps.push(nowMs);
      },
    };
    const frames: InputFrame[] = [
      { kind: 'semantic', action: 'nudge', deltaX: 10, deltaY: 0, timeStamp: 100, isTrusted: true },
      { kind: 'semantic', action: 'nudge', deltaX: 10, deltaY: 0, timeStamp: 150, isTrusted: true },
    ];
    replayTrace(frames, { dispatch() {} }, setOnlyClock, { flushMs: 250 });
    expect(timestamps).toEqual([100, 150, 400]);
  });

  it('parseTrace rejects direct contacts missing or malforming deviceKind, booleans, or numeric metadata fields', () => {
    const baseContact = {
      epoch: 1,
      pointerId: 1,
      deviceKind: 'touch',
      isPrimary: true,
      x: 10,
      y: 20,
      width: 10,
      height: 10,
      pressure: 0.5,
      button: 0,
      buttons: 1,
      isEraser: false,
      timeStamp: 100,
      isTrusted: true,
    };
    const makeLine = (contact: Record<string, unknown>) =>
      JSON.stringify({
        v: TRACE_SCHEMA_VERSION,
        frame: {
          kind: 'direct',
          phase: 'down',
          timeStamp: 100,
          changed: [contact],
          active: [contact],
          coalesced: [],
          predicted: [],
          isTrusted: true,
          modifiers: 0,
        },
      });

    expect(parseTrace(makeLine(baseContact), { mode: 'strict' })).toHaveLength(1);
    const badCases: Array<Record<string, unknown>> = [
      { ...baseContact, deviceKind: '' },
      { ...baseContact, deviceKind: 42 },
      { ...baseContact, isPrimary: 'true' },
      { ...baseContact, isEraser: 0 },
      { ...baseContact, width: 'wide' },
      { ...baseContact, height: null },
      { ...baseContact, pressure: 'high' },
      { ...baseContact, button: undefined },
      { ...baseContact, buttons: '1' },
    ];
    for (const bad of badCases) {
      expect(() => parseTrace(makeLine(bad), { mode: 'strict' })).toThrow(TraceParseError);
    }
  });

  it('handles JSON objects with non-callable toString without throwing raw TypeError', () => {
    const badKind = '{"v":1,"frame":{"kind":{"toString":1},"timeStamp":0,"isTrusted":true}}';
    expect(parseTrace(badKind)).toEqual([]);
    expect(() => parseTrace(badKind, { mode: 'strict' })).toThrow(TraceParseError);

    const badVer = '{"v":{"toString":1}}';
    expect(() => parseTrace(badVer, { mode: 'strict' })).toThrow(TraceParseError);
    expect(() => parseDomTrace(badVer, { mode: 'strict' })).toThrow(TraceParseError);
  });
});


