import type {
  ActivationSeed,
  DeviceKind,
  DirectContactFrame,
  GestureHandlers,
  IndirectManipulationFrame,
  IndirectPinchFrame,
  IndirectRotateFrame,
  IndirectScrollFrame,
  InputFrame,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
  SurfacePolicyRequirements,
} from '@gestures/core';
import { MultiTouchGeometry, type GeometrySnapshot } from '@gestures/core/geometry';
import { isDirectFrameTrusted, makeRecognizerId } from './shared.js';

function resolveTwoFingerDownReset(
  frame: DirectContactFrame,
  phase: 'idle' | 'possible' | 'active',
  reset: () => void,
): 'cancelled' | null {
  if (frame.active.length === frame.changed.length) {
    if (phase === 'active') {
      reset();
      return 'cancelled';
    }
    if (phase === 'possible') reset();
  }
  return null;
}

function settleTwoFingerEnd(
  frame: DirectContactFrame,
  wasActive: boolean,
  reset: () => void,
): 'emit-end' | 'cancelled' | 'failed' {
  if (frame.phase === 'up' && wasActive) return 'emit-end';
  reset();
  if (frame.phase === 'cancel') return wasActive ? 'cancelled' : 'failed';
  return 'failed';
}

export interface TwoFingerState {
  phase: 'idle' | 'possible' | 'active';
  source: null | 'direct' | 'indirect';
  lastFocalX: number;
  lastFocalY: number;
  lastModifiers: number;
  deviceKind: DeviceKind;
  streamTrusted: boolean;
}

export interface TwoFingerBaseOptions<TPayload = unknown> extends GestureHandlers<TPayload> {
  readonly id?: string;
  readonly minSpanPx?: number;
}

export interface TwoFingerSpec<TOpts extends TwoFingerBaseOptions<TPayload>, TPayload> {
  readonly kind: string;
  readonly initialCfg: TOpts;
  readonly policy: (cfg: TOpts) => SurfacePolicyRequirements;
  readonly shouldInterceptWheel?: (
    frame: IndirectScrollFrame | IndirectPinchFrame,
    cfg: TOpts,
  ) => 'intercept' | 'passthrough';
  readonly matchesIndirect: (
    frame: IndirectManipulationFrame,
    cfg: TOpts,
    state: TwoFingerState,
  ) => boolean;
  readonly onReset: () => void;
  readonly onSeed?: (snap: GeometrySnapshot, state: TwoFingerState) => void;
  readonly onSemantic: (
    frame: Extract<InputFrame, { kind: 'semantic' }>,
    ctx: RecognizerContext,
    cfg: TOpts,
    state: TwoFingerState,
    holdState: () => RecognizerResult<TPayload>,
  ) => RecognizerResult<TPayload>;
  readonly onIndirect: (
    frame: IndirectPinchFrame | IndirectRotateFrame,
    state: TwoFingerState,
    holdState: () => RecognizerResult<TPayload>,
    reset: () => void,
    cfg: TOpts,
  ) => RecognizerResult<TPayload>;
  readonly onDirectDown: (snap: GeometrySnapshot, state: TwoFingerState) => void;
  readonly onDirectMove: (
    frame: DirectContactFrame,
    ctx: RecognizerContext,
    snap: GeometrySnapshot,
    first: boolean,
    cfg: TOpts,
    state: TwoFingerState,
  ) => RecognizerResult<TPayload>;
  readonly onDirectRemaining?: (snap: GeometrySnapshot, state: TwoFingerState) => void;
  readonly buildDirectEndPayload: (frame: DirectContactFrame, state: TwoFingerState) => TPayload;
}

/** Shared direct/indirect/semantic two-finger recognizer engine backing `pinch` and `rotate`. */
export function createTwoFingerRecognizer<TOpts extends TwoFingerBaseOptions<TPayload>, TPayload>(
  spec: TwoFingerSpec<TOpts, TPayload>,
): Recognizer<TPayload> {
  const { id, explicitId } = makeRecognizerId(spec.kind, spec.initialCfg.id);
  let cfg: TOpts = spec.initialCfg;
  const geom = new MultiTouchGeometry({ minSpanPx: cfg.minSpanPx ?? 16 });
  const state: TwoFingerState = {
    phase: 'idle',
    source: null,
    lastFocalX: 0,
    lastFocalY: 0,
    lastModifiers: 0,
    deviceKind: 'touch',
    streamTrusted: true,
  };

  const reset = () => {
    geom.reset();
    state.phase = 'idle';
    state.source = null;
    state.lastFocalX = state.lastFocalY = state.lastModifiers = 0;
    state.deviceKind = 'touch';
    state.streamTrusted = true;
    spec.onReset();
  };

  const holdState = (): RecognizerResult<TPayload> => ({
    state: state.phase === 'idle' ? 'idle' : 'unchanged',
  });

  const onDirectDown = (frame: DirectContactFrame): RecognizerResult<TPayload> => {
    if (resolveTwoFingerDownReset(frame, state.phase, reset) === 'cancelled') return { state: 'cancelled' };
    if (frame.active.length >= 2) {
      state.streamTrusted = state.streamTrusted && isDirectFrameTrusted(frame);
      state.deviceKind = frame.active[0]?.deviceKind ?? 'touch';
      const snap = geom.update(frame.active);
      spec.onDirectDown(snap, state);
      state.lastFocalX = snap.centroidX;
      state.lastFocalY = snap.centroidY;
    }
    return { state: state.phase === 'active' ? 'unchanged' : state.phase };
  };

  const onDirectMove = (frame: DirectContactFrame, ctx: RecognizerContext): RecognizerResult<TPayload> => {
    if (frame.active.length < 2) return holdState();
    state.streamTrusted = state.streamTrusted && isDirectFrameTrusted(frame);
    if (state.phase === 'idle') state.deviceKind = frame.active[0]?.deviceKind ?? 'touch';
    const snap = geom.update(frame.active);
    state.lastFocalX = snap.centroidX;
    state.lastFocalY = snap.centroidY;

    if (state.phase === 'idle') {
      state.phase = 'possible';
      state.source = 'direct';
      spec.onSeed?.(snap, state);
      return { state: 'possible' };
    }
    return spec.onDirectMove(frame, ctx, snap, state.phase === 'possible', cfg, state);
  };

  const onDirectUpOrCancel = (frame: DirectContactFrame): RecognizerResult<TPayload> => {
    if (state.phase === 'idle') return { state: 'idle' };
    if (frame.active.length >= 2) {
      const snap = geom.update(frame.active);
      state.lastFocalX = snap.centroidX;
      state.lastFocalY = snap.centroidY;
      state.streamTrusted = state.streamTrusted && isDirectFrameTrusted(frame);
      spec.onDirectRemaining?.(snap, state);
      return { state: state.phase === 'active' ? 'unchanged' : 'possible' };
    }
    const outcome = settleTwoFingerEnd(frame, state.phase === 'active', reset);
    if (outcome !== 'emit-end') return { state: outcome };
    const payload = spec.buildDirectEndPayload(frame, state);
    reset();
    return { state: 'ended', payload };
  };

  const recognizer: Recognizer<TPayload> = {
    id,
    explicitId,
    kind: spec.kind,
    get policy(): SurfacePolicyRequirements {
      return spec.policy(cfg);
    },
    get handlers() {
      return cfg;
    },
    get config() {
      return cfg as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...(next as TOpts) };
      geom.setMinSpanPx(cfg.minSpanPx ?? 16);
    },
    ...(spec.shouldInterceptWheel
      ? {
          shouldInterceptWheel(frame: IndirectScrollFrame | IndirectPinchFrame) {
            return spec.shouldInterceptWheel?.(frame, cfg) ?? 'passthrough';
          },
        }
      : undefined),
    onActivate(seed: ActivationSeed) {
      reset();
      if (seed.activeContacts.length >= 2) {
        const snap = geom.update(seed.activeContacts);
        state.phase = 'possible';
        state.source = 'direct';
        state.deviceKind = seed.activeContacts[0]?.deviceKind ?? 'touch';
        state.lastFocalX = snap.centroidX;
        state.lastFocalY = snap.centroidY;
        state.streamTrusted = seed.activeContacts.every((c) => c.isTrusted);
        spec.onSeed?.(snap, state);
      }
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<TPayload> {
      if (frame.kind === 'semantic') return spec.onSemantic(frame, ctx, cfg, state, holdState);
      if (frame.kind === 'indirect' && spec.matchesIndirect(frame, cfg, state)) {
        if (state.source === 'direct') return holdState();
        const indFrame = frame as IndirectPinchFrame | IndirectRotateFrame;
        state.lastModifiers = indFrame.modifiers;
        const indirectActive = state.source === 'indirect' && state.phase === 'active';
        if (indFrame.phase === 'cancel') {
          if (state.source !== 'indirect') return holdState();
          reset();
          return { state: indirectActive ? 'cancelled' : 'failed' };
        }
        if (indFrame.phase === 'end' && !indirectActive) {
          const wasPossible = state.source === 'indirect';
          if (wasPossible) reset();
          return { state: wasPossible ? 'failed' : 'idle' };
        }
        return spec.onIndirect(indFrame, state, holdState, reset, cfg);
      }
      if (frame.kind !== 'direct' || frame.phase === 'hover' || state.source === 'indirect') return holdState();
      state.lastModifiers = frame.modifiers;

      if (frame.phase === 'down') return onDirectDown(frame);
      if (frame.phase === 'move' || frame.phase === 'chord') return onDirectMove(frame, ctx);
      if (frame.phase === 'up' || frame.phase === 'cancel') return onDirectUpOrCancel(frame);
      return holdState();
    },
    onCancel() {
      reset();
    },
    reset,
  };

  return recognizer;
}
