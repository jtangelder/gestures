import fc from 'fast-check';
import type { FuzzPointerKind, TraceAction } from '../harness/trace-ir.js';

export type PanAxis = 'x' | 'y' | 'both' | 'lock';
export type SwipeDirection = 'left' | 'right' | 'up' | 'down';

/**
 * Wait durations heavily weighted toward `@gestures` timing boundaries:
 * 4ms coalescing, 16ms frame, 39/40/41ms touch bounce ITI, 80ms wheel stop,
 * 99/100/101ms hold highlight, 299/300/301ms tap/ITI, 399/400/401ms hold delay.
 */
const BOUNDARY_WAITS_MS = [
  0, 1, 2, 4, 8, 12, 16, 20, 39, 40, 41, 60, 80, 99, 100, 101, 150, 299, 300, 301, 399, 400, 401,
] as const;

export const arbBoundaryWaitMs: fc.Arbitrary<number> = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(...BOUNDARY_WAITS_MS) },
  { weight: 2, arbitrary: fc.integer({ min: 0, max: 420 }) },
);

export const arbSwipeDirection: fc.Arbitrary<SwipeDirection> = fc.constantFrom('left', 'right', 'up', 'down');
export const arbPanAxis: fc.Arbitrary<PanAxis> = fc.constantFrom('x', 'y', 'both', 'lock');

export interface ChaoticTraceOptions {
  readonly maxPointers?: number;
  readonly minSteps?: number;
  readonly maxSteps?: number;
  readonly pointerTypes?: readonly FuzzPointerKind[];
  readonly allowMalformed?: boolean;
  readonly includeWheel?: boolean;
  readonly includeSemantic?: boolean;
  /** Cap waits for real-time CDP/iOS runs so wall-clock sleeps stay fast. */
  readonly maxWaitMs?: number;
  readonly width?: number;
  readonly height?: number;
}

/** Generates weighted chaotic multi-modal traces (touch/pen/mouse + optional wheel/semantic/malformed). */
export function arbChaoticTrace(opts?: ChaoticTraceOptions): fc.Arbitrary<TraceAction[]> {
  const maxPointers = opts?.maxPointers ?? 4;
  const minSteps = opts?.minSteps ?? 4;
  const maxSteps = opts?.maxSteps ?? 28;
  const pointerTypes = opts?.pointerTypes ?? (['touch', 'pen', 'mouse'] as const);
  const allowMalformed = opts?.allowMalformed ?? false;
  const maxWaitMs = opts?.maxWaitMs;
  const width = opts?.width ?? 280;
  const height = opts?.height ?? 280;

  const arbCoordX = allowMalformed
    ? fc.oneof(
        { weight: 10, arbitrary: fc.double({ min: 10, max: width, noNaN: true, noDefaultInfinity: true }) },
        { weight: 1, arbitrary: fc.constantFrom(-500, 0, 12.34567, 10_000) },
      )
    : fc.integer({ min: 15, max: width - 15 });

  const arbCoordY = allowMalformed
    ? fc.oneof(
        { weight: 10, arbitrary: fc.double({ min: 10, max: height, noNaN: true, noDefaultInfinity: true }) },
        { weight: 1, arbitrary: fc.constantFrom(-500, 0, 12.34567, 10_000) },
      )
    : fc.integer({ min: 15, max: height - 15 });

  const arbWait = maxWaitMs !== undefined ? fc.integer({ min: 4, max: maxWaitMs }) : arbBoundaryWaitMs;
  const arbKind = fc.constantFrom(...pointerTypes);
  const arbId = fc.integer({ min: 1, max: maxPointers });

  const weighted: Array<{ weight: number; arbitrary: fc.Arbitrary<TraceAction> }> = [
    {
      weight: 4,
      arbitrary: fc
        .record({
          kind: fc.constant('down' as const),
          id: arbId,
          x: arbCoordX,
          y: arbCoordY,
          pointerType: arbKind,
          button: fc.constantFrom(0, 0, 0, 2),
          buttons: fc.constantFrom(1, 1, 1, 3, 2),
          pressure: fc.constantFrom(0.2, 0.5, 0.8, 1),
          ...(allowMalformed ? { isPrimary: fc.option(fc.boolean(), { nil: undefined }) } : {}),
        })
        .map(({ isPrimary, ...rest }) => (isPrimary !== undefined ? { ...rest, isPrimary } : rest)),
    },
    {
      weight: 6,
      arbitrary: fc
        .record({
          kind: fc.constant('move' as const),
          id: arbId,
          x: arbCoordX,
          y: arbCoordY,
          buttons: fc.constantFrom(1, 1, 1, 3, 2, 0),
          pressure: fc.constantFrom(0, 0.4, 0.7),
          ...(allowMalformed
            ? {
                coalesced: fc.option(
                  fc.array(
                    fc.record({
                      x: fc.double({ min: 10, max: width, noNaN: true, noDefaultInfinity: true }),
                      y: fc.double({ min: 10, max: height, noNaN: true, noDefaultInfinity: true }),
                      leadMs: fc.constantFrom(0, 1, 4, 8, 12, 16, 25),
                    }),
                    { minLength: 2, maxLength: 5 },
                  ),
                  { nil: undefined },
                ),
              }
            : {}),
        })
        .map(({ coalesced, ...rest }) => (coalesced !== undefined ? { ...rest, coalesced } : rest)),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant('up' as const),
        id: arbId,
        x: arbCoordX,
        y: arbCoordY,
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant('wait' as const),
        ms: arbWait,
      }),
    },
    {
      weight: 1,
      arbitrary: fc
        .record({
          kind: fc.constant('cancel' as const),
          id: allowMalformed ? fc.option(arbId, { nil: undefined }) : fc.constant(undefined),
        })
        .map(({ id, ...rest }) => (id !== undefined ? { ...rest, id } : rest)),
    },
  ];

  if (opts?.includeWheel) {
    weighted.push(
      {
        weight: 2,
        arbitrary: fc.record({
          kind: fc.constant('wheel' as const),
          x: arbCoordX,
          y: arbCoordY,
          deltaX: fc.integer({ min: -80, max: 80 }),
          deltaY: fc.integer({ min: -80, max: 80 }),
          ctrlKey: fc.boolean(),
          isMomentum: fc.boolean(),
        }),
      },
      { weight: 1, arbitrary: fc.constant<TraceAction>({ kind: 'wheel_end' }) },
    );
  }

  if (opts?.includeSemantic) {
    weighted.push({
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant('semantic' as const),
        action: fc.constantFrom<'tap' | 'nudge' | 'zoom' | 'rotate' | 'cancel'>('tap', 'nudge', 'zoom', 'rotate', 'cancel'),
        deltaX: fc.integer({ min: -40, max: 40 }),
        deltaY: fc.integer({ min: -40, max: 40 }),
        scaleFactor: fc.constantFrom(0.8, 1.25),
        deltaRotationRad: fc.constantFrom(-0.26, 0.26),
      }),
    });
  }

  if (allowMalformed) {
    weighted.push(
      { weight: 1, arbitrary: fc.constant<TraceAction>({ kind: 'blur' }) },
      { weight: 1, arbitrary: fc.constant<TraceAction>({ kind: 'visibility_hidden' }) },
      {
        weight: 1,
        arbitrary: fc.record({
          kind: fc.constant('time_jump' as const),
          deltaMs: fc.constantFrom(-50, -5, 0, 500, 10_000),
        }),
      },
    );
  }

  return fc.array(fc.oneof(...weighted), { minLength: minSteps, maxLength: maxSteps });
}

// ─── Intent-Driven Canonical Gesture Generators ────────────────────────────

export interface TapIntent {
  readonly positive: boolean;
  readonly reason: 'valid' | 'too_long' | 'moved_too_far' | 'gap_too_long' | 'bounce_too_fast' | 'wrong_pointers';
  readonly taps: number;
  readonly pointers: number;
  readonly pointerType: FuzzPointerKind;
  readonly actions: readonly TraceAction[];
}

export function arbTapIntent(opts?: {
  readonly pointerTypes?: readonly FuzzPointerKind[];
  readonly maxPointers?: number;
  readonly maxTaps?: number;
  readonly maxDurationMs?: number;
  readonly maxIntervalMs?: number;
  readonly slopPx?: number;
}): fc.Arbitrary<TapIntent> {
  const pointerTypes = opts?.pointerTypes ?? (['touch', 'mouse', 'pen'] as const);
  const maxPointers = opts?.maxPointers ?? 3;
  const maxTaps = opts?.maxTaps ?? 2;
  const maxDur = opts?.maxDurationMs ?? 300;
  const maxIti = opts?.maxIntervalMs ?? 300;
  const slop = opts?.slopPx ?? 10;

  return fc.constantFrom(...pointerTypes).chain((pointerType) => {
    const arbPtrs = pointerType === 'touch' ? fc.integer({ min: 1, max: maxPointers }) : fc.constant(1);
    return fc.tuple(arbPtrs, fc.integer({ min: 1, max: maxTaps })).chain(([pointers, taps]) => {
      const negReasons: TapIntent['reason'][] = ['too_long', 'moved_too_far'];
      if (taps >= 2) {
        negReasons.push('gap_too_long');
        if (pointerType === 'touch') negReasons.push('bounce_too_fast');
      }
      if (pointerType === 'touch') negReasons.push('wrong_pointers');

      const minGap = pointerType === 'touch' ? 52 : 20;
      const maxGap = Math.max(minGap + 10, Math.min(110, maxIti - 80));

      return fc
        .record({
          reason: fc.oneof(
            { weight: 1, arbitrary: fc.constant<TapIntent['reason']>('valid') },
            { weight: 1, arbitrary: fc.constantFrom(...negReasons) },
          ),
          x: fc.integer({ min: 60, max: 200 }),
          y: fc.integer({ min: 60, max: 200 }),
          jitterX: fc.integer({ min: -2, max: 2 }),
          jitterY: fc.integer({ min: -2, max: 2 }),
          holdMs: fc.integer({ min: 10, max: Math.min(50, Math.floor(maxDur * 0.25)) }),
          gapMs: fc.integer({ min: minGap, max: maxGap }),
        })
        .map((cfg) => {
          const positive = cfg.reason === 'valid';
          const actualPointers =
            cfg.reason === 'wrong_pointers' ? (pointers === 1 ? 2 : pointers - 1) : pointers;
          const actions: TraceAction[] = [];
          let nextId = 1;

          for (let t = 0; t < taps; t++) {
            const ids: number[] = [];
            for (let p = 0; p < actualPointers; p++) {
              const id = nextId++;
              ids.push(id);
              actions.push({ kind: 'down', id, x: cfg.x + p * 26, y: cfg.y, pointerType });
              if (p < actualPointers - 1) actions.push({ kind: 'wait', ms: 6 });
            }

            if (cfg.reason === 'moved_too_far' && t === taps - 1) {
              actions.push({ kind: 'wait', ms: 10 });
              for (let p = 0; p < ids.length; p++) {
                const pid = ids[p];
                if (pid !== undefined) {
                  actions.push({ kind: 'move', id: pid, x: cfg.x + p * 26 + slop + 22, y: cfg.y, pointerType });
                }
              }
              actions.push({ kind: 'wait', ms: 10 });
            } else {
              const hold = cfg.reason === 'too_long' && t === taps - 1 ? maxDur + 60 : cfg.holdMs;
              const firstId = ids[0];
              if ((cfg.jitterX !== 0 || cfg.jitterY !== 0) && firstId !== undefined && actualPointers === 1) {
                actions.push({ kind: 'wait', ms: Math.floor(hold / 2) });
                actions.push({ kind: 'move', id: firstId, x: cfg.x + cfg.jitterX, y: cfg.y + cfg.jitterY, pointerType });
                actions.push({ kind: 'wait', ms: Math.ceil(hold / 2) });
              } else {
                actions.push({ kind: 'wait', ms: hold });
              }
            }

            for (let p = 0; p < ids.length; p++) {
              const pid = ids[p];
              if (pid !== undefined) {
                actions.push({
                  kind: 'up',
                  id: pid,
                  x: cfg.reason === 'moved_too_far' && t === taps - 1 ? cfg.x + p * 26 + slop + 22 : cfg.x + p * 26,
                  y: cfg.y,
                  pointerType,
                });
              }
              if (p < ids.length - 1) actions.push({ kind: 'wait', ms: 6 });
            }

            if (t < taps - 1) {
              const waitMs =
                cfg.reason === 'gap_too_long'
                  ? maxIti + 80
                  : cfg.reason === 'bounce_too_fast'
                    ? 12
                    : cfg.gapMs;
              actions.push({ kind: 'wait', ms: waitMs });
            }
          }

          return { positive, reason: cfg.reason, taps, pointers, pointerType, actions };
        });
    });
  });
}

export interface HoldIntent {
  readonly positive: boolean;
  readonly outcome: 'ended' | 'cancelled' | 'highlight_cancelled' | 'none';
  readonly delayMs: number;
  readonly highlightDelayMs: number;
  readonly allowableMovementPx: number;
  readonly pointerType: FuzzPointerKind;
  readonly actions: readonly TraceAction[];
}

export function arbHoldIntent(opts?: {
  readonly pointerTypes?: readonly FuzzPointerKind[];
  readonly delayMs?: number;
  readonly highlightDelayMs?: number;
  readonly allowBlur?: boolean;
  readonly includeHighlightAborts?: boolean;
}): fc.Arbitrary<HoldIntent> {
  const pointerTypes = opts?.pointerTypes ?? (['touch', 'mouse', 'pen'] as const);
  const delayMs = opts?.delayMs ?? 200;
  const highlightDelayMs = opts?.highlightDelayMs ?? 70;
  const allowableMovementPx = 18;
  const allowBlur = opts?.allowBlur ?? true;
  const includeHighlightAborts = opts?.includeHighlightAborts ?? false;

  return fc.constantFrom(...pointerTypes).chain((pointerType) => {
    type Mode =
      | 'up'
      | 'cancel_drag'
      | 'cancel_second_finger'
      | 'cancel_dom'
      | 'cancel_blur'
      | 'neg_short'
      | 'neg_moved'
      | 'hl_cancel'
      | 'hl_move'
      | 'hl_up';
    const cancelModes: Mode[] = ['cancel_drag', 'cancel_dom'];
    if (pointerType === 'touch') cancelModes.push('cancel_second_finger');
    if (allowBlur) cancelModes.push('cancel_blur');
    const hlAbortModes: Mode[] = pointerType === 'touch' ? ['hl_cancel', 'hl_move', 'hl_up'] : ['hl_move', 'hl_up'];

    return fc
      .record({
        mode: fc.oneof(
          { weight: 2, arbitrary: fc.constant<Mode>('up') },
          { weight: 2, arbitrary: fc.constantFrom(...cancelModes) },
          { weight: 2, arbitrary: fc.constantFrom<Mode>('neg_short', 'neg_moved') },
          ...(includeHighlightAborts ? [{ weight: 2, arbitrary: fc.constantFrom(...hlAbortModes) }] : []),
        ),
        x: fc.integer({ min: 60, max: 200 }),
        y: fc.integer({ min: 60, max: 200 }),
      })
      .map((cfg) => {
        const actions: TraceAction[] = [{ kind: 'down', id: 1, x: cfg.x, y: cfg.y, pointerType }];
        if (cfg.mode === 'neg_short') {
          actions.push({ kind: 'wait', ms: Math.max(10, Math.floor(highlightDelayMs * 0.5)) });
          actions.push({ kind: 'up', id: 1, x: cfg.x, y: cfg.y, pointerType });
          return { positive: false, outcome: 'none', delayMs, highlightDelayMs, allowableMovementPx, pointerType, actions };
        }
        if (cfg.mode === 'neg_moved') {
          actions.push({ kind: 'wait', ms: Math.max(10, Math.floor(highlightDelayMs * 0.4)) });
          actions.push({ kind: 'move', id: 1, x: cfg.x + 30, y: cfg.y, pointerType });
          actions.push({ kind: 'wait', ms: delayMs + 40 });
          actions.push({ kind: 'up', id: 1, x: cfg.x + 30, y: cfg.y, pointerType });
          return { positive: false, outcome: 'none', delayMs, highlightDelayMs, allowableMovementPx, pointerType, actions };
        }
        if (cfg.mode === 'hl_cancel' || cfg.mode === 'hl_move' || cfg.mode === 'hl_up') {
          const midWait = Math.floor((highlightDelayMs + delayMs) / 2);
          actions.push({ kind: 'wait', ms: midWait });
          if (cfg.mode === 'hl_cancel') {
            actions.push({ kind: 'cancel' });
          } else if (cfg.mode === 'hl_move') {
            actions.push({ kind: 'move', id: 1, x: cfg.x + 30, y: cfg.y, pointerType });
            actions.push({ kind: 'wait', ms: 20 });
            actions.push({ kind: 'up', id: 1, x: cfg.x + 30, y: cfg.y, pointerType });
          } else {
            actions.push({ kind: 'up', id: 1, x: cfg.x, y: cfg.y, pointerType });
          }
          actions.push({ kind: 'wait', ms: delayMs });
          return { positive: false, outcome: 'highlight_cancelled', delayMs, highlightDelayMs, allowableMovementPx, pointerType, actions };
        }

        actions.push({ kind: 'wait', ms: delayMs + 45 });
        if (cfg.mode === 'up') {
          actions.push({ kind: 'up', id: 1, x: cfg.x, y: cfg.y, pointerType });
          return { positive: true, outcome: 'ended', delayMs, highlightDelayMs, allowableMovementPx, pointerType, actions };
        }
        if (cfg.mode === 'cancel_drag') {
          actions.push({ kind: 'move', id: 1, x: cfg.x + allowableMovementPx + 20, y: cfg.y, pointerType });
          actions.push({ kind: 'wait', ms: 10 });
          actions.push({ kind: 'up', id: 1, x: cfg.x + allowableMovementPx + 20, y: cfg.y, pointerType });
        } else if (cfg.mode === 'cancel_second_finger') {
          actions.push({ kind: 'down', id: 2, x: cfg.x + 40, y: cfg.y, pointerType: 'touch' });
          actions.push({ kind: 'wait', ms: 10 });
          actions.push({ kind: 'up', id: 2, pointerType: 'touch' });
          actions.push({ kind: 'up', id: 1, pointerType: 'touch' });
        } else if (cfg.mode === 'cancel_dom') {
          actions.push({ kind: 'cancel' });
        } else {
          actions.push({ kind: 'blur' });
        }
        return { positive: true, outcome: 'cancelled', delayMs, highlightDelayMs, allowableMovementPx, pointerType, actions };
      });
  });
}

export interface PanIntent {
  readonly positive: boolean;
  readonly axis: PanAxis;
  readonly direction: SwipeDirection;
  readonly expectedTotalX: number;
  readonly expectedTotalY: number;
  readonly pointerType: FuzzPointerKind;
  readonly actions: readonly TraceAction[];
}

export function arbPanIntent(opts?: {
  readonly pointerTypes?: readonly FuzzPointerKind[];
  readonly axes?: readonly PanAxis[];
  readonly slopPx?: number;
  readonly stepMsRange?: readonly [number, number];
  readonly pauseBeforeUpMs?: number;
}): fc.Arbitrary<PanIntent> {
  const pointerTypes = opts?.pointerTypes ?? (['touch', 'mouse', 'pen'] as const);
  const axes = opts?.axes ?? (['x', 'y', 'both', 'lock'] as const);
  const slopPx = opts?.slopPx ?? 10;
  const [minStepMs, maxStepMs] = opts?.stepMsRange ?? [12, 22];
  const pauseBeforeUpMs = opts?.pauseBeforeUpMs ?? 60;

  return fc.constantFrom(...axes).chain((axis) => {
    const validDirs: SwipeDirection[] =
      axis === 'x' ? ['left', 'right'] : axis === 'y' ? ['up', 'down'] : ['left', 'right', 'up', 'down'];
    const invalidDirs: SwipeDirection[] =
      axis === 'x' ? ['up', 'down'] : axis === 'y' ? ['left', 'right'] : [];

    const negModes: Array<'short' | 'wrong_axis'> = ['short'];
    if (invalidDirs.length > 0) negModes.push('wrong_axis');

    return fc
      .record({
        mode: fc.oneof(
          { weight: 2, arbitrary: fc.constant<'positive'>('positive') },
          { weight: 2, arbitrary: fc.constantFrom(...negModes) },
        ),
        validDir: fc.constantFrom(...validDirs),
        invalidDir: invalidDirs.length > 0 ? fc.constantFrom(...invalidDirs) : fc.constant(validDirs[0] ?? 'right'),
        distance: fc.integer({ min: slopPx + 45, max: 135 }),
        steps: fc.integer({ min: 5, max: 9 }),
        stepMs: fc.integer({ min: minStepMs, max: maxStepMs }),
        shortDist: fc.integer({ min: 2, max: Math.max(2, slopPx - 3) }),
        pointerType: fc.constantFrom(...pointerTypes),
      })
      .map((cfg) => {
        const positive = cfg.mode === 'positive';
        const direction = cfg.mode === 'wrong_axis' ? cfg.invalidDir : cfg.validDir;
        const dist = cfg.mode === 'short' ? cfg.shortDist : cfg.distance;
        const dx = direction === 'right' ? dist : direction === 'left' ? -dist : 0;
        const dy = direction === 'down' ? dist : direction === 'up' ? -dist : 0;
        const x0 = 160;
        const y0 = 160;

        const actions: TraceAction[] = [{ kind: 'down', id: 1, x: x0, y: y0, pointerType: cfg.pointerType }];
        let finalX = x0;
        let finalY = y0;
        for (let i = 1; i <= cfg.steps; i++) {
          finalX = Math.round(x0 + (dx * i) / cfg.steps);
          finalY = Math.round(y0 + (dy * i) / cfg.steps);
          actions.push({ kind: 'wait', ms: cfg.stepMs });
          actions.push({ kind: 'move', id: 1, x: finalX, y: finalY, pointerType: cfg.pointerType });
        }
        if (pauseBeforeUpMs > 0) actions.push({ kind: 'wait', ms: pauseBeforeUpMs });
        actions.push({ kind: 'up', id: 1, x: finalX, y: finalY, pointerType: cfg.pointerType });

        return {
          positive,
          axis,
          direction,
          expectedTotalX: axis === 'y' ? 0 : finalX - x0,
          expectedTotalY: axis === 'x' ? 0 : finalY - y0,
          pointerType: cfg.pointerType,
          actions,
        };
      });
  });
}

export interface SwipeIntent {
  readonly positive: boolean;
  readonly reason: 'valid' | 'paused' | 'slow' | 'short' | 'wrong_axis' | 'reverse_flick' | 'too_long';
  readonly direction: SwipeDirection;
  readonly allowedDirections: readonly SwipeDirection[];
  readonly pointerType: FuzzPointerKind;
  readonly actions: readonly TraceAction[];
}

const SWIPE_DIR_SETS: readonly (readonly SwipeDirection[])[] = [
  ['left', 'right', 'up', 'down'],
  ['left', 'right'],
  ['up', 'down'],
  ['right'],
  ['left'],
  ['down'],
  ['up'],
];

export function arbSwipeIntent(opts?: {
  readonly pointerTypes?: readonly FuzzPointerKind[];
  readonly minDistancePx?: number;
  readonly stepMsRange?: readonly [number, number];
}): fc.Arbitrary<SwipeIntent> {
  const pointerTypes = opts?.pointerTypes ?? (['touch', 'mouse', 'pen'] as const);
  const minDist = opts?.minDistancePx ?? 30;
  const [minStepMs, maxStepMs] = opts?.stepMsRange ?? [8, 14];
  const allDirs: readonly SwipeDirection[] = ['left', 'right', 'up', 'down'];

  return fc.constantFrom(...SWIPE_DIR_SETS).chain((allowedDirections) => {
    const invalidDirs = allDirs.filter((d) => !allowedDirections.includes(d));
    const negReasons: SwipeIntent['reason'][] = ['paused', 'slow', 'short', 'reverse_flick', 'too_long'];
    if (invalidDirs.length > 0) negReasons.push('wrong_axis');

    return fc
      .record({
        reason: fc.oneof(
          { weight: 2, arbitrary: fc.constant<SwipeIntent['reason']>('valid') },
          { weight: 2, arbitrary: fc.constantFrom(...negReasons) },
        ),
        validDir: fc.constantFrom(...allowedDirections),
        invalidDir:
          invalidDirs.length > 0 ? fc.constantFrom(...invalidDirs) : fc.constant(allowedDirections[0] ?? 'right'),
        distance: fc.integer({ min: minDist + 65, max: 145 }),
        steps: fc.integer({ min: 3, max: 4 }),
        stepMs: fc.integer({ min: minStepMs, max: maxStepMs }),
        wobbleDeg: fc.integer({ min: -12, max: 12 }),
        pointerType: fc.constantFrom(...pointerTypes),
      })
      .map((cfg) => {
        const direction = cfg.reason === 'wrong_axis' ? cfg.invalidDir : cfg.validDir;
        const baseAngleDeg = direction === 'right' ? 0 : direction === 'left' ? 180 : direction === 'down' ? 90 : -90;
        const rad = ((baseAngleDeg + cfg.wobbleDeg) * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const x0 = 160;
        const y0 = 160;
        const actions: TraceAction[] = [{ kind: 'down', id: 1, x: x0, y: y0, pointerType: cfg.pointerType }];

        if (cfg.reason === 'reverse_flick') {
          // Two realistic forward steps + three reverse steps keep net displacement >= minDist
          // while ensuring impulse() kinetic energy flips strongly negative even under CI timer jitter.
          actions.push({ kind: 'wait', ms: 24 });
          actions.push({ kind: 'move', id: 1, x: Math.round(x0 + 65 * cos), y: Math.round(y0 + 65 * sin), pointerType: cfg.pointerType });
          actions.push({ kind: 'wait', ms: 24 });
          actions.push({ kind: 'move', id: 1, x: Math.round(x0 + 135 * cos), y: Math.round(y0 + 135 * sin), pointerType: cfg.pointerType });
          actions.push({ kind: 'wait', ms: 16 });
          actions.push({ kind: 'move', id: 1, x: Math.round(x0 + 105 * cos), y: Math.round(y0 + 105 * sin), pointerType: cfg.pointerType });
          actions.push({ kind: 'wait', ms: 16 });
          actions.push({ kind: 'move', id: 1, x: Math.round(x0 + 75 * cos), y: Math.round(y0 + 75 * sin), pointerType: cfg.pointerType });
          actions.push({ kind: 'wait', ms: 16 });
          actions.push({ kind: 'move', id: 1, x: Math.round(x0 + 45 * cos), y: Math.round(y0 + 45 * sin), pointerType: cfg.pointerType });
          actions.push({ kind: 'up', id: 1, x: Math.round(x0 + 45 * cos), y: Math.round(y0 + 45 * sin), pointerType: cfg.pointerType });
        } else {
          const dist =
            cfg.reason === 'short'
              ? Math.max(5, minDist - 12)
              : cfg.reason === 'slow'
                ? 36
                : cfg.distance;
          const steps = cfg.reason === 'slow' ? 8 : cfg.reason === 'too_long' ? 6 : cfg.steps;
          const stepMs = cfg.reason === 'slow' ? 40 : cfg.reason === 'too_long' ? 105 : cfg.stepMs;
          let lx = x0;
          let ly = y0;
          for (let i = 1; i <= steps; i++) {
            const d = (dist * i) / steps;
            lx = Math.round(x0 + d * cos);
            ly = Math.round(y0 + d * sin);
            actions.push({ kind: 'wait', ms: stepMs });
            actions.push({ kind: 'move', id: 1, x: lx, y: ly, pointerType: cfg.pointerType });
          }
          if (cfg.reason === 'paused') actions.push({ kind: 'wait', ms: 120 });
          actions.push({ kind: 'up', id: 1, x: lx, y: ly, pointerType: cfg.pointerType });
        }

        return {
          positive: cfg.reason === 'valid',
          reason: cfg.reason,
          direction,
          allowedDirections,
          pointerType: cfg.pointerType,
          actions,
        };
      });
  });
}

export interface PinchIntent {
  readonly positive: boolean;
  readonly expectedScale: number;
  readonly actions: readonly TraceAction[];
}

export function arbPinchIntent(opts?: { readonly stepMs?: number }): fc.Arbitrary<PinchIntent> {
  const stepMs = opts?.stepMs ?? 14;
  return fc
    .record({
      positive: fc.boolean(),
      zoomIn: fc.boolean(),
      fromRadius: fc.integer({ min: 40, max: 55 }),
      factor: fc.double({ min: 1.45, max: 2.2, noNaN: true, noDefaultInfinity: true }),
      steps: fc.integer({ min: 5, max: 8 }),
      angleDeg: fc.integer({ min: 0, max: 179 }),
    })
    .map((cfg) => {
      const cx = 160;
      const cy = 160;
      const rad = (cfg.angleDeg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);

      const toRadius = cfg.positive
        ? cfg.zoomIn
          ? Math.min(125, cfg.fromRadius * cfg.factor)
          : Math.max(18, cfg.fromRadius / cfg.factor)
        : cfg.fromRadius;
      const expectedScale = toRadius / cfg.fromRadius;

      const pt = (r: number, sign: 1 | -1, perpShift = 0) => ({
        x: Math.round(cx - perpShift * sin + sign * r * cos),
        y: Math.round(cy + perpShift * cos + sign * r * sin),
      });

      const p1Start = pt(cfg.fromRadius, -1);
      const p2Start = pt(cfg.fromRadius, 1);
      const actions: TraceAction[] = [
        { kind: 'down', id: 1, x: p1Start.x, y: p1Start.y, pointerType: 'touch' },
        { kind: 'wait', ms: stepMs },
        { kind: 'down', id: 2, x: p2Start.x, y: p2Start.y, pointerType: 'touch' },
      ];

      for (let i = 1; i <= cfg.steps; i++) {
        const t = i / cfg.steps;
        const r = cfg.fromRadius + (toRadius - cfg.fromRadius) * t;
        const shift = cfg.positive ? 0 : 20 * t;
        const p1 = pt(r, -1, shift);
        const p2 = pt(r, 1, shift);
        actions.push({ kind: 'wait', ms: stepMs });
        actions.push({ kind: 'move', id: 1, x: p1.x, y: p1.y, pointerType: 'touch' });
        actions.push({ kind: 'move', id: 2, x: p2.x, y: p2.y, pointerType: 'touch' });
      }
      actions.push({ kind: 'wait', ms: stepMs });
      actions.push({ kind: 'up', id: 1, pointerType: 'touch' });
      actions.push({ kind: 'wait', ms: stepMs });
      actions.push({ kind: 'up', id: 2, pointerType: 'touch' });

      return { positive: cfg.positive, expectedScale, actions };
    });
}

export interface RotateIntent {
  readonly positive: boolean;
  readonly expectedDegrees: number;
  readonly actions: readonly TraceAction[];
}

export function arbRotateIntent(opts?: { readonly stepMs?: number; readonly maxSweep?: number }): fc.Arbitrary<RotateIntent> {
  const stepMs = opts?.stepMs ?? 14;
  const maxSweep = opts?.maxSweep ?? 270;
  return fc
    .record({
      positive: fc.boolean(),
      startDeg: fc.oneof(
        fc.constantFrom(-175, -170, 170, 175, 0, 90),
        fc.integer({ min: -180, max: 180 }),
      ),
      sweepMag: fc.integer({ min: 45, max: maxSweep }),
      clockwise: fc.boolean(),
      radius: fc.integer({ min: 55, max: 85 }),
    })
    .map((cfg) => {
      const cx = 160;
      const cy = 160;
      const sweep = cfg.positive ? (cfg.clockwise ? cfg.sweepMag : -cfg.sweepMag) : 0;
      const steps = cfg.positive ? Math.max(6, Math.ceil(Math.abs(sweep) / 20)) : 5;

      const pt = (deg: number, r: number) => {
        const rad = (deg * Math.PI) / 180;
        return { x: Math.round(cx + r * Math.cos(rad)), y: Math.round(cy + r * Math.sin(rad)) };
      };

      const p1Start = pt(cfg.startDeg, cfg.radius);
      const p2Start = pt(cfg.startDeg + 180, cfg.radius);
      const actions: TraceAction[] = [
        { kind: 'down', id: 1, x: p1Start.x, y: p1Start.y, pointerType: 'touch' },
        { kind: 'wait', ms: stepMs },
        { kind: 'down', id: 2, x: p2Start.x, y: p2Start.y, pointerType: 'touch' },
      ];

      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const deg = cfg.startDeg + sweep * t;
        const r = cfg.positive ? cfg.radius : cfg.radius + Math.round(25 * t);
        const p1 = pt(deg, r);
        const p2 = pt(deg + 180, r);
        actions.push({ kind: 'wait', ms: stepMs });
        actions.push({ kind: 'move', id: 1, x: p1.x, y: p1.y, pointerType: 'touch' });
        actions.push({ kind: 'move', id: 2, x: p2.x, y: p2.y, pointerType: 'touch' });
      }
      actions.push({ kind: 'wait', ms: stepMs });
      actions.push({ kind: 'up', id: 1, pointerType: 'touch' });
      actions.push({ kind: 'wait', ms: stepMs });
      actions.push({ kind: 'up', id: 2, pointerType: 'touch' });

      return { positive: cfg.positive, expectedDegrees: sweep, actions };
    });
}

export interface MultiPointerRebaseIntent {
  readonly firstScale: number;
  readonly secondScale: number;
  readonly firstRotDeg: number;
  readonly secondRotDeg: number;
  readonly actions: readonly TraceAction[];
}

/** 2-finger pinch+rotate -> 3rd finger join -> drop one original finger -> continue pinch+rotate. */
export function arbMultiPointerRebaseIntent(): fc.Arbitrary<MultiPointerRebaseIntent> {
  return fc
    .record({
      firstScale: fc.double({ min: 1.25, max: 1.6, noNaN: true, noDefaultInfinity: true }),
      secondScale: fc.double({ min: 1.2, max: 1.5, noNaN: true, noDefaultInfinity: true }),
      firstRotDeg: fc.integer({ min: 25, max: 65 }),
      secondRotDeg: fc.integer({ min: 25, max: 65 }),
      sign: fc.constantFrom(1, -1),
      dropPrimary: fc.boolean(),
    })
    .map((cfg) => {
      const cx = 160;
      const cy = 160;
      const r0 = 40;
      const r1 = r0 * cfg.firstScale;
      const deg1 = cfg.sign * cfg.firstRotDeg;
      const deg2 = cfg.sign * cfg.secondRotDeg;
      const pt = (deg: number, r: number) => {
        const rad = (deg * Math.PI) / 180;
        return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
      };

      const actions: TraceAction[] = [
        { kind: 'down', id: 1, ...pt(0, r0), pointerType: 'touch' },
        { kind: 'wait', ms: 12 },
        { kind: 'down', id: 2, ...pt(180, r0), pointerType: 'touch' },
      ];

      for (let i = 1; i <= 5; i++) {
        const t = i / 5;
        const r = r0 + (r1 - r0) * t;
        const d = deg1 * t;
        actions.push({ kind: 'wait', ms: 12 });
        actions.push({ kind: 'move', id: 1, ...pt(d, r), pointerType: 'touch' });
        actions.push({ kind: 'move', id: 2, ...pt(d + 180, r), pointerType: 'touch' });
      }

      // Join 3rd finger at orthogonal angle, then drop finger 1 or 2
      actions.push({ kind: 'wait', ms: 12 });
      actions.push({ kind: 'down', id: 3, ...pt(deg1 + 90, r1), pointerType: 'touch' });
      actions.push({ kind: 'wait', ms: 12 });
      const droppedId = cfg.dropPrimary ? 1 : 2;
      const keptId = cfg.dropPrimary ? 2 : 1;
      const keptAngle = cfg.dropPrimary ? deg1 + 180 : deg1;
      actions.push({ kind: 'up', id: droppedId, pointerType: 'touch' });

      // Continue scaling + rotating with remaining pair (keptId, 3)
      const r2 = r1 * cfg.secondScale;
      for (let i = 1; i <= 5; i++) {
        const t = i / 5;
        const r = r1 + (r2 - r1) * t;
        const d = deg2 * t;
        actions.push({ kind: 'wait', ms: 12 });
        actions.push({ kind: 'move', id: keptId, ...pt(keptAngle + d, r), pointerType: 'touch' });
        actions.push({ kind: 'move', id: 3, ...pt(deg1 + 90 + d, r), pointerType: 'touch' });
      }

      actions.push({ kind: 'wait', ms: 12 });
      actions.push({ kind: 'up', id: keptId, pointerType: 'touch' });
      actions.push({ kind: 'wait', ms: 12 });
      actions.push({ kind: 'up', id: 3, pointerType: 'touch' });

      return {
        firstScale: cfg.firstScale,
        secondScale: cfg.secondScale,
        firstRotDeg: deg1,
        secondRotDeg: deg2,
        actions,
      };
    });
}

export interface QuickScaleIntent {
  readonly positive: boolean;
  readonly reason: 'valid' | 'tap_only' | 'gap_too_long' | 'second_finger_cancel';
  readonly anchorX: number;
  readonly anchorY: number;
  readonly sensitivity: number;
  readonly expectedScale: number;
  readonly pointerType: FuzzPointerKind;
  readonly actions: readonly TraceAction[];
}

export function arbQuickScaleIntent(opts?: {
  readonly pointerTypes?: readonly FuzzPointerKind[];
  readonly maxIntervalMs?: number;
  readonly stepMs?: number;
}): fc.Arbitrary<QuickScaleIntent> {
  const pointerTypes = opts?.pointerTypes ?? (['touch', 'mouse'] as const);
  const maxIti = opts?.maxIntervalMs ?? 300;
  const stepMs = opts?.stepMs ?? 16;

  return fc
    .record({
      reason: fc.oneof(
        { weight: 2, arbitrary: fc.constant<QuickScaleIntent['reason']>('valid') },
        {
          weight: 2,
          arbitrary: fc.constantFrom<QuickScaleIntent['reason']>('tap_only', 'gap_too_long', 'second_finger_cancel'),
        },
      ),
      pointerType: fc.constantFrom(...pointerTypes),
      anchorX: fc.integer({ min: 80, max: 200 }),
      anchorY: fc.integer({ min: 110, max: 170 }),
      deltaY: fc.oneof(fc.integer({ min: 45, max: 110 }), fc.integer({ min: -100, max: -45 })),
      sensitivity: fc.double({ min: 0.005, max: 0.012, noNaN: true, noDefaultInfinity: true }),
      steps: fc.integer({ min: 5, max: 8 }),
    })
    .map((cfg) => {
      const effectiveMaxIti =
        opts?.maxIntervalMs ?? (cfg.pointerType === 'mouse' ? 500 : cfg.pointerType === 'pen' ? 400 : maxIti);
      const gapMs = cfg.reason === 'gap_too_long' ? effectiveMaxIti + 80 : 65;
      const actions: TraceAction[] = [
        { kind: 'down', id: 1, x: cfg.anchorX, y: cfg.anchorY, pointerType: cfg.pointerType },
        { kind: 'wait', ms: 25 },
        { kind: 'up', id: 1, x: cfg.anchorX, y: cfg.anchorY, pointerType: cfg.pointerType },
        { kind: 'wait', ms: gapMs },
        { kind: 'down', id: 2, x: cfg.anchorX, y: cfg.anchorY, pointerType: cfg.pointerType },
      ];

      if (cfg.reason === 'tap_only') {
        actions.push({ kind: 'wait', ms: 25 });
        actions.push({ kind: 'up', id: 2, x: cfg.anchorX, y: cfg.anchorY, pointerType: cfg.pointerType });
      } else {
        let ly = cfg.anchorY;
        for (let i = 1; i <= cfg.steps; i++) {
          ly = Math.round(cfg.anchorY + (cfg.deltaY * i) / cfg.steps);
          actions.push({ kind: 'wait', ms: stepMs });
          actions.push({ kind: 'move', id: 2, x: cfg.anchorX, y: ly, pointerType: cfg.pointerType });
          if (cfg.reason === 'second_finger_cancel' && i === Math.ceil(cfg.steps / 2)) {
            actions.push({ kind: 'down', id: 3, x: cfg.anchorX + 40, y: ly, pointerType: 'touch' });
            actions.push({ kind: 'wait', ms: 16 });
            actions.push({ kind: 'up', id: 3, pointerType: 'touch' });
            break;
          }
        }
        actions.push({ kind: 'wait', ms: stepMs });
        actions.push({ kind: 'up', id: 2, x: cfg.anchorX, y: ly, pointerType: cfg.pointerType });
      }

      const expectedScale = Math.exp(cfg.deltaY * cfg.sensitivity);
      return {
        positive: cfg.reason === 'valid',
        reason: cfg.reason,
        anchorX: cfg.anchorX,
        anchorY: cfg.anchorY,
        sensitivity: cfg.sensitivity,
        expectedScale,
        pointerType: cfg.pointerType,
        actions,
      };
    });
}

export type MultiTouchPhaseKind = 'pinch' | 'rotate' | 'both';

export interface LongMultiTouchSessionIntent {
  readonly phases: readonly MultiTouchPhaseKind[];
  readonly expectedPinches: number;
  readonly expectedRotates: number;
  readonly startWithSinglePan: boolean;
  readonly actions: readonly TraceAction[];
}

/**
 * Generates an uninterrupted multi-phase touch session (never dropping to 0 contacts until the end):
 * optional 1F pan -> 2F (pinch/rotate/both) -> drop 1 finger (finger-walking) -> 1F pan ->
 * land a new 2nd finger -> 2F (pinch/rotate/both) -> ... -> lift all.
 * All coordinates stay strictly inside [30, 290]x[30, 290] for both Core and real-Chromium CDP fuzzing.
 */
export function arbLongMultiTouchSessionIntent(opts?: {
  readonly minPhases?: number;
  readonly maxPhases?: number;
  readonly stepMs?: number;
}): fc.Arbitrary<LongMultiTouchSessionIntent> {
  const minPhases = opts?.minPhases ?? 2;
  const maxPhases = opts?.maxPhases ?? 4;
  const stepMs = opts?.stepMs ?? 14;

  const arbPhase = fc.record({
    kind: fc.constantFrom<MultiTouchPhaseKind>('pinch', 'rotate', 'both'),
    zoomIn: fc.boolean(),
    clockwise: fc.boolean(),
    sweepDeg: fc.integer({ min: 45, max: 85 }),
    dropFirst: fc.boolean(),
    panOffsetX: fc.integer({ min: -24, max: 24 }),
    panOffsetY: fc.integer({ min: -24, max: 24 }),
  });

  return fc
    .record({
      startWithSinglePan: fc.boolean(),
      phases: fc.array(arbPhase, { minLength: minPhases, maxLength: maxPhases }),
    })
    .map((cfg) => {
      const actions: TraceAction[] = [];
      let nextId = 1;
      let idA = nextId++;
      let ax = 120;
      let ay = 160;
      actions.push({ kind: 'down', id: idA, x: ax, y: ay, pointerType: 'touch' });

      if (cfg.startWithSinglePan) {
        const x0 = ax;
        for (let i = 1; i <= 4; i++) {
          actions.push({ kind: 'wait', ms: stepMs });
          ax = Math.round(x0 + (26 * i) / 4);
          actions.push({ kind: 'move', id: idA, x: ax, y: ay, pointerType: 'touch' });
        }
      }

      let expectedPinches = 0;
      let expectedRotates = 0;

      cfg.phases.forEach((phase, phaseIdx) => {
        const doPinch = phase.kind === 'pinch' || phase.kind === 'both';
        const doRotate = phase.kind === 'rotate' || phase.kind === 'both';
        if (doPinch) expectedPinches++;
        if (doRotate) expectedRotates++;

        const rStart = doPinch ? (phase.zoomIn ? 40 : 68) : 52;
        const rTarget = doPinch ? (phase.zoomIn ? 70 : 38) : 52;
        const sweep = doRotate ? (phase.clockwise ? phase.sweepDeg : -phase.sweepDeg) : 0;

        // Place partner finger inward toward stage center (160, 160) so the 2F gesture stays well inside bounds
        const toCx = 160 - ax;
        const toCy = 160 - ay;
        const distToCenter = Math.hypot(toCx, toCy);
        const ux = distToCenter > 1 ? toCx / distToCenter : 1;
        const uy = distToCenter > 1 ? toCy / distToCenter : 0;

        const cx = ax + ux * rStart;
        const cy = ay + uy * rStart;
        const startAng = Math.atan2(ay - cy, ax - cx);

        const idB = nextId++;
        let bx = Math.round(cx - Math.cos(startAng) * rStart);
        let by = Math.round(cy - Math.sin(startAng) * rStart);
        actions.push({ kind: 'wait', ms: stepMs });
        actions.push({ kind: 'down', id: idB, x: bx, y: by, pointerType: 'touch' });

        // Animate 2-finger pinch/rotate with gentle centroid translation so simultaneous pan also tracks
        const steps = 6;
        const driftX = (160 - cx) * 0.25 + (phaseIdx % 2 === 0 ? 10 : -10);
        const driftY = (160 - cy) * 0.25 + (phaseIdx % 2 === 0 ? 8 : -8);
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          const ang = startAng + ((sweep * Math.PI) / 180) * t;
          const r = rStart + (rTarget - rStart) * t;
          const curCx = cx + driftX * t;
          const curCy = cy + driftY * t;
          ax = Math.round(curCx + Math.cos(ang) * r);
          ay = Math.round(curCy + Math.sin(ang) * r);
          bx = Math.round(curCx - Math.cos(ang) * r);
          by = Math.round(curCy - Math.sin(ang) * r);
          actions.push({ kind: 'wait', ms: stepMs });
          actions.push({ kind: 'move', id: idA, x: ax, y: ay, pointerType: 'touch' });
          actions.push({ kind: 'move', id: idB, x: bx, y: by, pointerType: 'touch' });
        }

        if (phaseIdx < cfg.phases.length - 1) {
          // Drop one finger (alternating/random finger-walking) -> 1F pan -> next 2F phase without lifting all fingers
          const droppedId = phase.dropFirst ? idA : idB;
          const keptId = phase.dropFirst ? idB : idA;
          let kx = phase.dropFirst ? bx : ax;
          let ky = phase.dropFirst ? by : ay;
          actions.push({ kind: 'wait', ms: stepMs });
          actions.push({ kind: 'up', id: droppedId, pointerType: 'touch' });

          // Move surviving 1 finger back into interior [112, 208] with >= 22px single-touch pan travel
          let targetX = Math.max(112, Math.min(208, 160 + phase.panOffsetX));
          const targetY = Math.max(112, Math.min(208, 160 + phase.panOffsetY));
          if (Math.hypot(targetX - kx, targetY - ky) < 24) {
            targetX = kx <= 160 ? Math.min(208, kx + 28) : Math.max(112, kx - 28);
          }
          const x0 = kx;
          const y0 = ky;
          for (let i = 1; i <= 4; i++) {
            const t = i / 4;
            kx = Math.round(x0 + (targetX - x0) * t);
            ky = Math.round(y0 + (targetY - y0) * t);
            actions.push({ kind: 'wait', ms: stepMs });
            actions.push({ kind: 'move', id: keptId, x: kx, y: ky, pointerType: 'touch' });
          }

          idA = keptId;
          ax = kx;
          ay = ky;
        } else {
          actions.push({ kind: 'wait', ms: stepMs });
          actions.push({ kind: 'up', id: idB, pointerType: 'touch' });
          actions.push({ kind: 'wait', ms: stepMs });
          actions.push({ kind: 'up', id: idA, pointerType: 'touch' });
        }
      });

      return {
        phases: cfg.phases.map((p) => p.kind),
        expectedPinches,
        expectedRotates,
        startWithSinglePan: cfg.startWithSinglePan,
        actions,
      };
    });
}

export interface TransformSessionStroke {
  readonly kind: 'pan1f' | 'centered_pinch_rotate' | 'offcenter_transform' | 'wheel_zoom' | 'semantic_zoom';
  readonly resetBefore: boolean;
  readonly expectedScaleRatio: number;
  readonly expectedRotDeg: number;
  readonly startFocalX: number;
  readonly startFocalY: number;
  readonly endFocalX: number;
  readonly endFocalY: number;
  readonly actions: readonly TraceAction[];
}

export interface TransformSessionIntent {
  readonly width: number;
  readonly height: number;
  readonly originMode: 'center' | 'top-left' | 'custom';
  readonly originX: number;
  readonly originY: number;
  readonly strokes: readonly TransformSessionStroke[];
}

/**
 * Real-life multi-stroke 2D Canvas `transform()` generator:
 * combines 1F drags, centered pinch/rotate (must keep `(x, y)` pinned at `(0, 0)`),
 * off-center pan+pinch+rotate (must satisfy the exact Sticky-Finger focal invariant),
 * `ctrl+wheel` zoom, semantic zoom, and external spring-back resets (`getState()`).
 */
export function arbTransformSessionIntent(opts?: {
  readonly stepMs?: number;
  readonly minStrokes?: number;
  readonly maxStrokes?: number;
}): fc.Arbitrary<TransformSessionIntent> {
  const stepMs = opts?.stepMs ?? 16;
  const minStrokes = opts?.minStrokes ?? 2;
  const maxStrokes = opts?.maxStrokes ?? 4;

  const arbStrokeSpec = fc.record({
    kind: fc.constantFrom<TransformSessionStroke['kind']>(
      'pan1f',
      'centered_pinch_rotate',
      'offcenter_transform',
      'wheel_zoom',
      'semantic_zoom',
    ),
    resetBefore: fc.boolean(),
    dx: fc.integer({ min: -80, max: 80 }),
    dy: fc.integer({ min: -60, max: 60 }),
    scaleRatio: fc.double({ min: 0.65, max: 1.85, noNaN: true, noDefaultInfinity: true }).filter((s) => Math.abs(s - 1) > 0.12),
    rotDeg: fc.integer({ min: -90, max: 90 }).filter((d) => Math.abs(d) >= 12),
    offX: fc.integer({ min: -90, max: 90 }),
    offY: fc.integer({ min: -60, max: 60 }),
  });

  return fc
    .record({
      width: fc.integer({ min: 420, max: 760 }),
      height: fc.integer({ min: 300, max: 520 }),
      originMode: fc.constantFrom<'center' | 'top-left' | 'custom'>('center', 'center', 'top-left', 'custom'),
      customShiftX: fc.integer({ min: -24, max: 24 }),
      customShiftY: fc.integer({ min: -24, max: 24 }),
      specs: fc.array(arbStrokeSpec, { minLength: minStrokes, maxLength: maxStrokes }),
    })
    .map((cfg) => {
      const originX =
        cfg.originMode === 'top-left'
          ? 0
          : cfg.originMode === 'custom'
            ? Math.round(cfg.width * 0.5 + cfg.customShiftX)
            : cfg.width * 0.5;
      const originY =
        cfg.originMode === 'top-left'
          ? 0
          : cfg.originMode === 'custom'
            ? Math.round(cfg.height * 0.5 + cfg.customShiftY)
            : cfg.height * 0.5;

      let nextId = 1;
      const strokes: TransformSessionStroke[] = cfg.specs.map((spec) => {
        const actions: TraceAction[] = [];
        const steps = 5;

        if (spec.kind === 'pan1f') {
          const id = nextId++;
          const sx = Math.round(cfg.width * 0.5 + spec.offX * 0.5);
          const sy = Math.round(cfg.height * 0.5 + spec.offY * 0.5);
          const ex = sx + spec.dx;
          const ey = sy + spec.dy;
          actions.push({ kind: 'down', id, x: sx, y: sy, pointerType: 'touch' });
          for (let i = 1; i <= steps; i++) {
            actions.push({ kind: 'wait', ms: stepMs });
            actions.push({
              kind: 'move',
              id,
              x: sx + (spec.dx * i) / steps,
              y: sy + (spec.dy * i) / steps,
              pointerType: 'touch',
            });
          }
          actions.push({ kind: 'wait', ms: stepMs });
          actions.push({ kind: 'up', id, x: ex, y: ey, pointerType: 'touch' });
          return {
            kind: spec.kind,
            resetBefore: spec.resetBefore,
            expectedScaleRatio: 1,
            expectedRotDeg: 0,
            startFocalX: sx,
            startFocalY: sy,
            endFocalX: ex,
            endFocalY: ey,
            actions,
          };
        }

        if (spec.kind === 'centered_pinch_rotate' || spec.kind === 'offcenter_transform') {
          const idA = nextId++;
          const idB = nextId++;
          const isCentered = spec.kind === 'centered_pinch_rotate';
          const sx = isCentered ? originX : Math.max(135, Math.min(cfg.width - 135, Math.round(cfg.width * 0.5 + spec.offX)));
          const sy = isCentered ? originY : Math.max(125, Math.min(cfg.height - 125, Math.round(cfg.height * 0.5 + spec.offY)));
          const moveDx = isCentered ? 0 : spec.dx * 0.5;
          const moveDy = isCentered ? 0 : spec.dy * 0.5;
          const r0 = 48;
          const r1 = r0 * spec.scaleRatio;
          const rotRad = (spec.rotDeg * Math.PI) / 180;

          actions.push({ kind: 'down', id: idA, x: sx - r0, y: sy, pointerType: 'touch' });
          actions.push({ kind: 'down', id: idB, x: sx + r0, y: sy, pointerType: 'touch' });
          for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            const r = r0 + (r1 - r0) * t;
            const ang = rotRad * t;
            const fx = sx + moveDx * t;
            const fy = sy + moveDy * t;
            actions.push({ kind: 'wait', ms: stepMs });
            actions.push({ kind: 'move', id: idA, x: fx - Math.cos(ang) * r, y: fy - Math.sin(ang) * r, pointerType: 'touch' });
            actions.push({ kind: 'move', id: idB, x: fx + Math.cos(ang) * r, y: fy + Math.sin(ang) * r, pointerType: 'touch' });
          }
          actions.push({ kind: 'wait', ms: stepMs });
          actions.push({ kind: 'up', id: idB, pointerType: 'touch' });
          actions.push({ kind: 'up', id: idA, pointerType: 'touch' });
          return {
            kind: spec.kind,
            resetBefore: isCentered ? true : spec.resetBefore,
            expectedScaleRatio: spec.scaleRatio,
            expectedRotDeg: spec.rotDeg,
            startFocalX: sx,
            startFocalY: sy,
            endFocalX: sx + moveDx,
            endFocalY: sy + moveDy,
            actions,
          };
        }

        if (spec.kind === 'wheel_zoom') {
          const fx = Math.max(40, Math.min(cfg.width - 40, Math.round(originX + spec.offX * 0.5)));
          const fy = Math.max(40, Math.min(cfg.height - 40, Math.round(originY + spec.offY * 0.5)));
          const dy = spec.scaleRatio > 1 ? -60 : 60;
          actions.push({ kind: 'wheel', x: fx, y: fy, deltaX: 0, deltaY: dy, ctrlKey: true });
          actions.push({ kind: 'wait', ms: stepMs });
          actions.push({ kind: 'wheel', x: fx, y: fy, deltaX: 0, deltaY: dy, ctrlKey: true });
          return {
            kind: spec.kind,
            resetBefore: spec.resetBefore,
            expectedScaleRatio: Math.exp(-dy * 2 * 0.01),
            expectedRotDeg: 0,
            startFocalX: fx,
            startFocalY: fy,
            endFocalX: fx,
            endFocalY: fy,
            actions,
          };
        }

        // semantic_zoom
        actions.push({ kind: 'semantic', action: 'zoom', scaleFactor: spec.scaleRatio });
        return {
          kind: spec.kind,
          resetBefore: spec.resetBefore,
          expectedScaleRatio: spec.scaleRatio,
          expectedRotDeg: 0,
          startFocalX: cfg.originMode === 'custom' ? originX : cfg.width * 0.5,
          startFocalY: cfg.originMode === 'custom' ? originY : cfg.height * 0.5,
          endFocalX: cfg.originMode === 'custom' ? originX : cfg.width * 0.5,
          endFocalY: cfg.originMode === 'custom' ? originY : cfg.height * 0.5,
          actions,
        };
      });

      return {
        width: cfg.width,
        height: cfg.height,
        originMode: cfg.originMode,
        originX,
        originY,
        strokes,
      };
    });
}

export type EdgeSideName = 'left' | 'right' | 'top' | 'bottom' | 'inline-start' | 'inline-end';

export interface EdgeIntent {
  readonly edge: EdgeSideName;
  readonly direction: 'ltr' | 'rtl';
  readonly safeInset: number;
  readonly width: number;
  readonly height: number;
  readonly positive: boolean;
  readonly reason: 'valid' | 'outside_zone' | 'wrong_direction' | 'two_finger_abort';
  readonly actions: readonly TraceAction[];
}

/** Real-life screen-edge drawer swipe generator covering physical/RTL edges, safe-area insets, and negative aborts. */
export function arbEdgeIntent(opts?: {
  readonly stepMs?: number;
  readonly width?: number;
  readonly height?: number;
}): fc.Arbitrary<EdgeIntent> {
  const stepMs = opts?.stepMs ?? 14;
  const width = opts?.width ?? 320;
  const height = opts?.height ?? 320;
  const edgeWidthPx = 28;

  return fc
    .record({
      edge: fc.constantFrom<EdgeSideName>('left', 'right', 'top', 'bottom', 'inline-start', 'inline-end'),
      direction: fc.constantFrom<'ltr' | 'rtl'>('ltr', 'rtl'),
      safeInset: fc.constantFrom(0, 16),
      reason: fc.constantFrom<EdgeIntent['reason']>('valid', 'valid', 'valid', 'outside_zone', 'wrong_direction', 'two_finger_abort'),
      travel: fc.integer({ min: 48, max: 110 }),
      upDrift: fc.integer({ min: 0, max: 6 }),
    })
    .map((cfg) => {
      const phys =
        cfg.edge === 'inline-start'
          ? cfg.direction === 'rtl'
            ? 'right'
            : 'left'
          : cfg.edge === 'inline-end'
            ? cfg.direction === 'rtl'
              ? 'left'
              : 'right'
            : cfg.edge;

      const midX = Math.round(width * 0.5);
      const midY = Math.round(height * 0.5);
      const inset = cfg.safeInset;

      let startX = midX;
      let startY = midY;
      let dirX = 0;
      let dirY = 0;
      if (phys === 'left') {
        startX = cfg.reason === 'outside_zone' ? inset + edgeWidthPx + 24 : inset + 10;
        dirX = 1;
      } else if (phys === 'right') {
        startX = cfg.reason === 'outside_zone' ? width - inset - edgeWidthPx - 24 : width - inset - 10;
        dirX = -1;
      } else if (phys === 'top') {
        startY = cfg.reason === 'outside_zone' ? inset + edgeWidthPx + 24 : inset + 10;
        dirY = 1;
      } else {
        startY = cfg.reason === 'outside_zone' ? height - inset - edgeWidthPx - 24 : height - inset - 10;
        dirY = -1;
      }

      // Wrong direction pulls orthogonally along the edge rather than inward
      const moveDx = cfg.reason === 'wrong_direction' ? dirY * cfg.travel : dirX * cfg.travel;
      const moveDy = cfg.reason === 'wrong_direction' ? dirX * cfg.travel : dirY * cfg.travel;

      const actions: TraceAction[] = [{ kind: 'down', id: 1, x: startX, y: startY, pointerType: 'touch' }];
      const steps = 5;
      for (let i = 1; i <= steps; i++) {
        actions.push({ kind: 'wait', ms: stepMs });
        actions.push({
          kind: 'move',
          id: 1,
          x: startX + (moveDx * i) / steps,
          y: startY + (moveDy * i) / steps,
          pointerType: 'touch',
        });
        if (cfg.reason === 'two_finger_abort' && i === 3) {
          actions.push({ kind: 'down', id: 2, x: midX, y: midY, pointerType: 'touch' });
          actions.push({ kind: 'wait', ms: stepMs });
          actions.push({ kind: 'up', id: 2, x: midX, y: midY, pointerType: 'touch' });
          actions.push({ kind: 'up', id: 1, x: startX + (moveDx * i) / steps, y: startY + (moveDy * i) / steps, pointerType: 'touch' });
          return {
            edge: cfg.edge,
            direction: cfg.direction,
            safeInset: cfg.safeInset,
            width,
            height,
            positive: false,
            reason: cfg.reason,
            actions,
          };
        }
      }
      actions.push({ kind: 'wait', ms: stepMs });
      // Include slight finger drift on liftoff to verify INV-8 (sum(delta) === ended.total)
      actions.push({
        kind: 'up',
        id: 1,
        x: startX + moveDx + dirX * cfg.upDrift,
        y: startY + moveDy + dirY * cfg.upDrift,
        pointerType: 'touch',
      });

      return {
        edge: cfg.edge,
        direction: cfg.direction,
        safeInset: cfg.safeInset,
        width,
        height,
        positive: cfg.reason === 'valid',
        reason: cfg.reason,
        actions,
      };
    });
}

export interface PhysicsMotionIntent {
  readonly boundX: number;
  readonly rubberDim: number;
  readonly overPullPx: number;
  readonly reboundAdvanceFrames: number;
  readonly catchStepPx: number;
  readonly flingVelocity: number;
  readonly snapStops: readonly number[] | null;
}

/** Real-life overscroll -> release -> mid-rebound re-grab -> drag -> fling -> settle generator for `withPhysics`/`createMotion`. */
export function arbPhysicsMotionIntent(): fc.Arbitrary<PhysicsMotionIntent> {
  return fc.record({
    boundX: fc.integer({ min: 80, max: 200 }),
    rubberDim: fc.integer({ min: 40, max: 120 }),
    overPullPx: fc.integer({ min: 40, max: 180 }),
    reboundAdvanceFrames: fc.integer({ min: 1, max: 4 }),
    catchStepPx: fc.integer({ min: 1, max: 12 }),
    flingVelocity: fc.integer({ min: -2400, max: 2400 }),
    snapStops: fc.constantFrom<readonly number[] | null>(null, [-100, 0, 100], [-80, 0, 80]),
  });
}
