// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import {
  asContactEpoch,
  GestureSession,
  type DirectContactFrame,
  type InputFrame,
} from '@gestures/core';
import { createManualClock } from '@gestures/core/testing';
import { hold, tap } from '@gestures/recognizers';
import {
  DomTraceRecorder,
  parseTrace,
  replayTrace,
  serializeTrace,
  TRACE_SCHEMA_VERSION,
  TraceParseError,
} from '../src/index.js';
import * as traceSubpath from '../src/trace.js';

describe('@gestures/devtools', () => {
  it('serializes zero-PII JSONL, validates strict/lenient modes, and replays with flushMs', () => {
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

    const jsonl = serializeTrace([down, up]);
    expect(jsonl).not.toContain('secretPii');
    expect(jsonl).not.toContain('nativeEvent');

    const parsed: InputFrame[] = parseTrace(jsonl, { mode: 'strict' });
    expect(parsed).toHaveLength(2);

    // Pure-Node trace subpath exposes identical functions
    expect(traceSubpath.parseTrace).toBe(parseTrace);
    expect(traceSubpath.replayTrace).toBe(replayTrace);
    expect(traceSubpath.serializeTrace).toBe(serializeTrace);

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

  it('DomTraceRecorder supports configurable maxEntries, droppedCount, document/window lifecycle capture, signal cleanup, and JSONL export', () => {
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

    // exportJsonl ALWAYS writes versioned header even without meta
    const bareLines = rec.exportJsonl().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(bareLines[0]).toEqual({ v: TRACE_SCHEMA_VERSION });
    expect(bareLines.slice(1)).toHaveLength(3);

    const metaLines = rec.exportJsonl({ surface: 'demo' }).split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(metaLines[0]).toEqual({ v: TRACE_SCHEMA_VERSION, meta: { surface: 'demo' } });
    expect(metaLines.at(-1)?.['type']).toBe('selectstart');

    stop();
    expect(rec.isRecording).toBe(false);
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    rec.clear();
    expect(rec.entries()).toHaveLength(0);
    expect(rec.droppedCount).toBe(0);
    el.remove();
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

  it('stale DomTraceRecorder stop() does not abort newer recording', () => {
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

  it('strips prototype-polluting JSONL keys and validates frame enums and direct contact shapes', () => {
    // 1. Prototype-polluting keys stripped in parseTrace
    const pollutedTrace = `{"v":1,"__proto__":{"polluted":true},"frame":{"kind":"semantic","action":"tap","timeStamp":10,"isTrusted":true,"constructor":{"x":1},"prototype":{"y":2},"\\u005f_proto__":{"escaped":true}}}`;
    const frames = parseTrace(pollutedTrace, { mode: 'strict' });
    expect(frames).toHaveLength(1);
    expect(Object.prototype.hasOwnProperty.call(frames[0], 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(frames[0], 'prototype')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(frames[0], '__proto__')).toBe(false);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();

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

    // 3. Unicode-escaped blocked keys (\u005f_proto__, \u005F_proto__, \u0063onstructor) are stripped via reviver
    const unicodePollutedTrace =
      `{"v":1,"frame":{"kind":"semantic","action":"tap","timeStamp":10,"isTrusted":true,"\\u005f_proto__":{"evil":1},"\\u005F_proto__":{"evil2":1},"\\u0063onstructor":{"bad":1}}}`;
    const uFrames = parseTrace(unicodePollutedTrace, { mode: 'strict' });
    expect(uFrames).toHaveLength(1);
    expect(Object.prototype.hasOwnProperty.call(uFrames[0], '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(uFrames[0], 'constructor')).toBe(false);

    // 4. Strict validateInputFrame validates IndirectRotateFrame, IndirectScrollFrame, and IndirectPinchFrame fields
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
    } finally {
      rec.stop();
      targetEl.removeEventListener('dragstart', preventDrag);
      document.removeEventListener('selectstart', preventSelect);
      targetEl.remove();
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
    } finally {
      rec.stop();
      inner.removeEventListener('selectstart', preventSelect);
      host.remove();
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

  it('DomTraceRecorder captures wheel payloads (reading deltaMode before deltaX/deltaY) and reconciles defaultPrevented', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const rec = new DomTraceRecorder();
    rec.start(el);
    const preventWheel = (ev: Event) => ev.preventDefault();
    el.addEventListener('wheel', preventWheel, { passive: false });
    try {
      const readOrder: string[] = [];
      const wheelEv = new Event('wheel', { bubbles: true, cancelable: true });
      Object.defineProperties(wheelEv, {
        deltaMode: {
          get: () => {
            readOrder.push('deltaMode');
            return 1;
          },
        },
        deltaX: {
          get: () => {
            readOrder.push('deltaX');
            return 12;
          },
        },
        deltaY: {
          get: () => {
            readOrder.push('deltaY');
            return -24;
          },
        },
        ctrlKey: { value: true },
      });
      el.dispatchEvent(wheelEv);
      const entry = rec.entries().find((e) => e.type === 'wheel');
      expect(readOrder.indexOf('deltaMode')).toBeLessThan(readOrder.indexOf('deltaX'));
      expect(entry?.deltaMode).toBe(1);
      expect(entry?.deltaX).toBe(12);
      expect(entry?.deltaY).toBe(-24);
      expect(entry?.ctrlKey).toBe(true);
      expect(entry?.defaultPrevented).toBe(true);
    } finally {
      rec.stop();
      el.removeEventListener('wheel', preventWheel);
      el.remove();
    }
  });

  it('DomTraceRecorder captures Safari GestureEvent scale/rotation and reconciles defaultPrevented', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const rec = new DomTraceRecorder();
    rec.start(el);
    const preventGesture = (ev: Event) => ev.preventDefault();
    el.addEventListener('gesturechange', preventGesture, { passive: false });
    try {
      const ge = Object.assign(new Event('gesturechange', { bubbles: true, cancelable: true }), {
        scale: 1.5,
        rotation: 22.5,
      });
      el.dispatchEvent(ge);
      const entry = rec.entries().find((e) => e.type === 'gesturechange');
      expect(entry?.scale).toBe(1.5);
      expect(entry?.rotation).toBe(22.5);
      expect(entry?.defaultPrevented).toBe(true);
    } finally {
      rec.stop();
      el.removeEventListener('gesturechange', preventGesture);
      el.remove();
    }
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
      { ...baseContact, hasPressure: 'no' },
      { ...baseContact, altitudeAngle: undefined },
      { ...baseContact, azimuthAngle: null },
      { ...baseContact, tiltX: '0' },
      { ...baseContact, tiltY: undefined },
      { ...baseContact, twist: 'bad' },
      { ...baseContact, tangentialPressure: null },
      { ...baseContact, persistentDeviceId: 'dev-1' },
      { ...baseContact, button: undefined },
      { ...baseContact, buttons: '1' },
    ];
    for (const bad of badCases) {
      expect(() => parseTrace(makeLine(bad), { mode: 'strict' })).toThrow(TraceParseError);
    }

    // Optional frame-level fields validated when present
    const badCancelReason = JSON.stringify({
      v: TRACE_SCHEMA_VERSION,
      frame: {
        kind: 'direct',
        phase: 'cancel',
        cancelReason: 'bogus-reason',
        timeStamp: 100,
        changed: [baseContact],
        active: [],
        coalesced: [],
        predicted: [],
        isTrusted: true,
        modifiers: 0,
      },
    });
    expect(() => parseTrace(badCancelReason, { mode: 'strict' })).toThrow(TraceParseError);

    const badPinchRot = JSON.stringify({
      v: TRACE_SCHEMA_VERSION,
      frame: {
        kind: 'indirect',
        modality: 'pinch',
        phase: 'move',
        scale: 1.2,
        deltaScale: 1.1,
        deltaRotationRad: 'nope',
        x: 10,
        y: 20,
        isDiscrete: false,
        modifiers: 0,
        timeStamp: 100,
        isTrusted: true,
      },
    });
    expect(() => parseTrace(badPinchRot, { mode: 'strict' })).toThrow(TraceParseError);

    const badSemanticBoundary = JSON.stringify({
      v: TRACE_SCHEMA_VERSION,
      frame: { kind: 'semantic', action: 'nudge', deltaX: 1, deltaY: 0, boundary: 'mid', timeStamp: 10, isTrusted: true },
    });
    expect(() => parseTrace(badSemanticBoundary, { mode: 'strict' })).toThrow(TraceParseError);

    const badSemanticCoords = JSON.stringify({
      v: TRACE_SCHEMA_VERSION,
      frame: { kind: 'semantic', action: 'tap', x: 'bad', y: 10, timeStamp: 10, isTrusted: true },
    });
    expect(() => parseTrace(badSemanticCoords, { mode: 'strict' })).toThrow(TraceParseError);
  });

  it('DomTraceRecorder exposes size getter, reconciles pointer/contextmenu defaultPrevented, and records stylus/modifiers', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const rec = new DomTraceRecorder();
    expect(rec.size).toBe(0);
    rec.start(el);
    const prevent = (ev: Event) => ev.preventDefault();
    el.addEventListener('pointerdown', prevent);
    el.addEventListener('pointermove', prevent);
    el.addEventListener('pointerup', prevent);
    el.addEventListener('contextmenu', prevent);
    try {
      const pd = Object.assign(new Event('pointerdown', { bubbles: true, cancelable: true }), {
        pointerId: 1,
        pointerType: 'pen',
        twist: 45,
        tangentialPressure: 0.25,
        shiftKey: true,
        altKey: true,
        metaKey: true,
      });
      el.dispatchEvent(pd);
      el.dispatchEvent(new Event('pointermove', { bubbles: true, cancelable: true }));
      el.dispatchEvent(new Event('pointerup', { bubbles: true, cancelable: true }));
      el.dispatchEvent(new Event('contextmenu', { bubbles: true, cancelable: true }));

      expect(rec.size).toBe(4);
      const entries = rec.entries();
      const down = entries[0];
      expect(down?.defaultPrevented).toBe(true);
      expect(down?.twist).toBe(45);
      expect(down?.tangentialPressure).toBe(0.25);
      expect(down?.shiftKey).toBe(true);
      expect(down?.altKey).toBe(true);
      expect(down?.metaKey).toBe(true);
      expect(entries[1]?.defaultPrevented).toBe(true);
      expect(entries[2]?.defaultPrevented).toBe(true);
      expect(entries[3]?.type).toBe('contextmenu');
      expect(entries[3]?.defaultPrevented).toBe(true);
    } finally {
      rec.stop();
      el.removeEventListener('pointerdown', prevent);
      el.removeEventListener('pointermove', prevent);
      el.removeEventListener('pointerup', prevent);
      el.removeEventListener('contextmenu', prevent);
      el.remove();
    }
    rec.clear();
    expect(rec.size).toBe(0);
  });

  it('handles JSON objects with non-callable toString without throwing raw TypeError', () => {
    const badKind = '{"v":1,"frame":{"kind":{"toString":1},"timeStamp":0,"isTrusted":true}}';
    expect(parseTrace(badKind)).toEqual([]);
    expect(() => parseTrace(badKind, { mode: 'strict' })).toThrow(TraceParseError);

    const badVer = '{"v":{"toString":1}}';
    expect(() => parseTrace(badVer, { mode: 'strict' })).toThrow(TraceParseError);
  });

  it('preserves and validates optional reason on semantic cancel frames during replay', () => {
    const down: InputFrame = {
      kind: 'direct',
      phase: 'down',
      timeStamp: 0,
      changed: [{
        epoch: asContactEpoch(1),
        pointerId: 1,
        deviceKind: 'touch',
        isPrimary: true,
        x: 0,
        y: 0,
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
        timeStamp: 0,
        isTrusted: true,
      }],
      active: [{
        epoch: asContactEpoch(1),
        pointerId: 1,
        deviceKind: 'touch',
        isPrimary: true,
        x: 0,
        y: 0,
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
        timeStamp: 0,
        isTrusted: true,
      }],
      coalesced: [],
      predicted: [],
      isTrusted: true,
      modifiers: 0,
    };
    const cancel: InputFrame = {
      kind: 'semantic',
      action: 'cancel',
      reason: 'escalated',
      timeStamp: 100,
      isTrusted: true,
    };
    const jsonl = serializeTrace([down, cancel]);
    const parsed = parseTrace(jsonl, { mode: 'strict' });
    expect(parsed).toHaveLength(2);

    const badReason = JSON.stringify({ v: 1, frame: { kind: 'semantic', action: 'cancel', reason: 'not-a-reason', timeStamp: 1, isTrusted: true } });
    expect(() => parseTrace(badReason, { mode: 'strict' })).toThrow(TraceParseError);

    const clock = createManualClock(0);
    const events: string[] = [];
    const session = new GestureSession({
      clock,
      gestures: hold({
        delayMs: 50,
        onStart: () => events.push('start'),
        onCancel: (p) => events.push(`cancel:${p.reason}`),
      }),
    });
    replayTrace(parsed, session, clock, { flushMs: 100 });
    expect(events).toEqual(['start', 'cancel:escalated']);
    session.dispose();
  });
});
