import { describe, expect, it } from 'vitest';
import { asContactEpoch, GestureSession } from '@gestures/core';
import { createDirectContact, createManualClock } from '@gestures/core/testing';
import { edge, pan, type EdgePayload, type PanPayload } from '../../src/index.js';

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

describe('Edge-swipe safe-area, logical writing-mode, and RTL physical-axis quirks', () => {
  it('excludes system safe-area insets from the edge activation band by default and allows opt-out via excludeSafeArea: false', () => {
    const clock = createManualClock();
    const defaultEvents: EdgePayload[] = [];
    const defaultEnded: EdgePayload[] = [];

    const sessionDefault = new GestureSession({
      clock,
      metrics: {
        width: 400,
        height: 800,
        safeInsets: { top: 0, right: 0, bottom: 0, left: 44 },
      },
      gestures: edge({
        edge: 'left',
        edgeWidthPx: 24,
        onStart: (e) => defaultEvents.push(e),
        onChange: (e) => defaultEvents.push(e),
        onEnd: (e) => defaultEnded.push(e),
      }),
    });

    // 1. Touch down inside the 44 px safe-area inset (x=20) is ignored so OS back/notch zones stay uncontested
    sessionDefault.dispatch(directFrame('down', 0, touch(1, 20, 200)));
    sessionDefault.dispatch(directFrame('move', 16, touch(1, 90, 200)));
    sessionDefault.dispatch(directFrame('up', 32, touch(1, 90, 200)));
    expect(defaultEvents).toHaveLength(0);

    // 2. Touch down just outside the safe-area inset (x=50, inside [44, 68]) but swiping vertically fails
    sessionDefault.dispatch(directFrame('down', 50, touch(2, 50, 200)));
    sessionDefault.dispatch(directFrame('move', 66, touch(2, 52, 260)));
    sessionDefault.dispatch(directFrame('up', 82, touch(2, 52, 260)));
    expect(defaultEvents).toHaveLength(0);

    // 3. Touch down inside [44, 68] and swiping inward activates and reports progress
    sessionDefault.dispatch(directFrame('down', 100, touch(3, 50, 200)));
    sessionDefault.dispatch(directFrame('move', 116, touch(3, 120, 200)));
    sessionDefault.dispatch(directFrame('move', 132, touch(3, 180, 200)));
    sessionDefault.dispatch(directFrame('up', 148, touch(3, 180, 200)));

    expect(defaultEvents.length).toBeGreaterThanOrEqual(2);
    expect(defaultEvents[0]?.resolvedEdge).toBe('left');
    expect(defaultEvents.at(-1)?.progress).toBeGreaterThan(0.25);
    expect(defaultEnded).toHaveLength(1);
    sessionDefault.dispose();

    // 4. Opting out with excludeSafeArea: false allows activation starting from x=10 inside the inset
    const optOutStarts: EdgePayload[] = [];
    const sessionOptOut = new GestureSession({
      clock,
      metrics: {
        width: 400,
        height: 800,
        safeInsets: { top: 0, right: 0, bottom: 0, left: 44 },
      },
      gestures: edge({
        edge: 'left',
        edgeWidthPx: 24,
        excludeSafeArea: false,
        onStart: (e) => optOutStarts.push(e),
      }),
    });

    sessionOptOut.dispatch(directFrame('down', 200, touch(4, 10, 200)));
    sessionOptOut.dispatch(directFrame('move', 216, touch(4, 80, 200)));
    sessionOptOut.dispatch(directFrame('up', 232, touch(4, 80, 200)));
    expect(optOutStarts).toHaveLength(1);
    expect(optOutStarts[0]?.resolvedEdge).toBe('left');
    sessionOptOut.dispose();
  });

  it('resolves logical edge sides against RTL direction and vertical-rl writing-mode and updates surface policy axes', () => {
    const clock = createManualClock();

    // 1. RTL horizontal-tb: inline-start resolves to physical right, inline-end to physical left
    const rtlStartEvents: EdgePayload[] = [];
    const rtlEndEvents: EdgePayload[] = [];
    const rtlSession = new GestureSession({
      clock,
      metrics: { width: 400, height: 800, direction: 'rtl', writingMode: 'horizontal-tb' },
      gestures: [
        edge({ edge: 'inline-start', edgeWidthPx: 24, onStart: (e) => rtlStartEvents.push(e) }),
        edge({ edge: 'inline-end', edgeWidthPx: 24, onStart: (e) => rtlEndEvents.push(e) }),
      ],
    });

    // Swipe inward from right edge -> activates inline-start (resolvedEdge === 'right'), NOT inline-end
    rtlSession.dispatch(directFrame('down', 0, touch(1, 390, 200)));
    rtlSession.dispatch(directFrame('move', 16, touch(1, 320, 200)));
    rtlSession.dispatch(directFrame('up', 32, touch(1, 320, 200)));
    expect(rtlStartEvents).toHaveLength(1);
    expect(rtlStartEvents[0]?.resolvedEdge).toBe('right');
    expect(rtlEndEvents).toHaveLength(0);

    // Swipe inward from left edge -> activates inline-end (resolvedEdge === 'left')
    rtlSession.dispatch(directFrame('down', 50, touch(2, 10, 200)));
    rtlSession.dispatch(directFrame('move', 66, touch(2, 80, 200)));
    rtlSession.dispatch(directFrame('up', 82, touch(2, 80, 200)));
    expect(rtlEndEvents).toHaveLength(1);
    expect(rtlEndEvents[0]?.resolvedEdge).toBe('left');
    rtlSession.dispose();

    // 2. vertical-rl: inline-start resolves to physical top, block-start to right, block-end to left
    const inlineStartRec = edge({ edge: 'inline-start', edgeWidthPx: 24, onStart: (e) => vInlineStarts.push(e) });
    const blockStartRec = edge({ edge: 'block-start', edgeWidthPx: 24, onStart: (e) => vBlockStarts.push(e) });
    const blockEndRec = edge({ edge: 'block-end', edgeWidthPx: 24, onStart: (e) => vBlockEnds.push(e) });
    const vInlineStarts: EdgePayload[] = [];
    const vBlockStarts: EdgePayload[] = [];
    const vBlockEnds: EdgePayload[] = [];

    // Before vertical-rl metrics arrive, inline-start claims pan-x
    expect(inlineStartRec.policy.claimPanX).toBe(true);
    expect(inlineStartRec.policy.claimPanY).toBe(false);

    const verticalSession = new GestureSession({
      clock,
      metrics: { width: 400, height: 800, direction: 'ltr', writingMode: 'vertical-rl' },
      gestures: [inlineStartRec, blockStartRec, blockEndRec],
    });

    // After switching to vertical-rl, inline-start claims pan-y and resolves to physical top
    verticalSession.dispatch(directFrame('down', 100, touch(3, 200, 10)));
    verticalSession.dispatch(directFrame('move', 116, touch(3, 200, 90)));
    verticalSession.dispatch(directFrame('up', 132, touch(3, 200, 90)));
    expect(vInlineStarts).toHaveLength(1);
    expect(vInlineStarts[0]?.resolvedEdge).toBe('top');
    expect(inlineStartRec.policy.claimPanX).toBe(false);
    expect(inlineStartRec.policy.claimPanY).toBe(true);

    // block-start in vertical-rl is physical right
    verticalSession.dispatch(directFrame('down', 150, touch(4, 390, 200)));
    verticalSession.dispatch(directFrame('move', 166, touch(4, 310, 200)));
    verticalSession.dispatch(directFrame('up', 182, touch(4, 310, 200)));
    expect(vBlockStarts).toHaveLength(1);
    expect(vBlockStarts[0]?.resolvedEdge).toBe('right');

    // block-end in vertical-rl is physical left
    verticalSession.dispatch(directFrame('down', 200, touch(5, 10, 200)));
    verticalSession.dispatch(directFrame('move', 216, touch(5, 90, 200)));
    verticalSession.dispatch(directFrame('up', 232, touch(5, 90, 200)));
    expect(vBlockEnds).toHaveLength(1);
    expect(vBlockEnds[0]?.resolvedEdge).toBe('left');

    // Semantic keyboard nudge inward also emits progress on logical edges
    const semanticChanges: EdgePayload[] = [];
    const semSession = new GestureSession({
      clock,
      metrics: { width: 400, height: 800, direction: 'rtl', writingMode: 'horizontal-tb' },
      gestures: edge({ edge: 'inline-start', onChange: (e) => semanticChanges.push(e) }),
    });
    semSession.dispatch({
      kind: 'semantic',
      action: 'nudge',
      deltaX: -100,
      deltaY: 0,
      timeStamp: 250,
      isTrusted: true,
    });
    expect(semanticChanges).toHaveLength(1);
    expect(semanticChanges[0]?.resolvedEdge).toBe('right');
    expect(semanticChanges[0]?.progress).toBeCloseTo(0.25, 3);

    verticalSession.dispose();
    semSession.dispose();
  });

  it('keeps pan({ physical: true }) media scrubbers physically left-to-right in RTL while default pan mirrors logical inlineHandle', () => {
    const clock = createManualClock();
    const logicalEvents: PanPayload[] = [];
    const physicalEvents: PanPayload[] = [];

    const logicalSession = new GestureSession({
      clock,
      metrics: { width: 400, height: 200, direction: 'rtl', writingMode: 'horizontal-tb' },
      gestures: pan({
        axis: 'x',
        onChange: (e) => logicalEvents.push(e),
      }),
    });

    const physicalSession = new GestureSession({
      clock,
      metrics: { width: 400, height: 200, direction: 'rtl', writingMode: 'horizontal-tb' },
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
