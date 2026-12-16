export type ContactEpoch = number & { readonly __brand: 'ContactEpoch' };
export type TimerId = number & { readonly __brand: 'TimerId' };
export type SurfaceId = number & { readonly __brand: 'SurfaceId' };
export type RecognizerId = string & { readonly __brand: 'RecognizerId' };

const identity = <T>(v: T): T => v;
export const asContactEpoch: (n: number) => ContactEpoch = identity as (n: number) => ContactEpoch;
export const asTimerId: (n: number) => TimerId = identity as (n: number) => TimerId;
export const asSurfaceId: (n: number) => SurfaceId = identity as (n: number) => SurfaceId;
export const asRecognizerId: (s: string) => RecognizerId = identity as (s: string) => RecognizerId;

export type DeviceKind = 'touch' | 'pen' | 'mouse' | 'xr' | 'tuio' | (string & {});

/** Bitmask: 1=Shift, 2=Control, 4=Alt, 8=Meta */
export type ModifierMask = number;
export const MOD_SHIFT = 1;
export const MOD_CTRL = 2;
export const MOD_ALT = 4;
export const MOD_META = 8;

/** Reads Shift/Ctrl/Alt/Meta booleans from any pointer/wheel/keyboard event into a ModifierMask. */
export const readModifiers = (ev: {
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
}): ModifierMask =>
  (ev.shiftKey ? MOD_SHIFT : 0) |
  (ev.ctrlKey ? MOD_CTRL : 0) |
  (ev.altKey ? MOD_ALT : 0) |
  (ev.metaKey ? MOD_META : 0);

export type WritingMode =
  | 'horizontal-tb'
  | 'vertical-rl'
  | 'vertical-lr'
  | 'sideways-rl'
  | 'sideways-lr';

export type TextDirection = 'ltr' | 'rtl';

export interface LogicalDeltas {
  readonly inlineHandle: number;
  readonly blockHandle: number;
  readonly inlineAdvance: number;
  readonly blockAdvance: number;
  readonly writingMode: WritingMode;
  readonly direction: TextDirection;
}

export interface SafeInsets {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface SurfaceMetrics {
  readonly width: number;
  readonly height: number;
  readonly visualScale: number;
  readonly safeInsets: SafeInsets;
  readonly reducedMotion: boolean;
  readonly writingMode: WritingMode;
  readonly direction: TextDirection;
}

export const DEFAULT_SURFACE_METRICS: SurfaceMetrics = {
  width: 0,
  height: 0,
  visualScale: 1,
  safeInsets: { top: 0, right: 0, bottom: 0, left: 0 },
  reducedMotion: false,
  writingMode: 'horizontal-tb',
  direction: 'ltr',
};

export interface DirectContact {
  readonly epoch: ContactEpoch;
  readonly pointerId: number;
  readonly deviceKind: DeviceKind;
  readonly isPrimary: boolean;
  readonly x: number;
  readonly y: number;
  readonly z?: number;
  readonly width: number;
  readonly height: number;
  readonly pressure: number;
  readonly hasPressure: boolean;
  /** Radians in [0, pi/2]; defaults to pi/2 (perpendicular), never 0. */
  readonly altitudeAngle: number;
  /** Radians in [0, 2*pi], CW from +X. */
  readonly azimuthAngle: number;
  readonly tiltX: number;
  readonly tiltY: number;
  readonly twist: number;
  readonly tangentialPressure: number;
  readonly button: number;
  readonly buttons: number;
  readonly isEraser: boolean;
  /** Persistent stylus/device hardware ID (> 0 on Chromium; undefined when unsupported or Firefox hardcoded 0). */
  readonly persistentDeviceId?: number;
  readonly timeStamp: number;
  readonly isTrusted: boolean;
}

export interface DirectContactFrame {
  readonly kind: 'direct';
  readonly phase: 'hover' | 'down' | 'move' | 'chord' | 'up' | 'cancel';
  readonly timeStamp: number;
  readonly changed: readonly DirectContact[];
  readonly active: readonly DirectContact[];
  readonly coalesced: readonly DirectContact[];
  readonly predicted: readonly DirectContact[];
  readonly isTrusted: boolean;
  readonly modifiers: ModifierMask;
  /** True during mid-drag viewport/keyboard shifts so velocity engines flush instead of spiking (W113). */
  readonly suppressVelocity?: boolean;
  readonly cancelReason?: CancelReason;
  readonly nativeEvent?: unknown;
}

export interface IndirectScrollFrame {
  readonly kind: 'indirect';
  readonly modality: 'scroll';
  readonly phase: 'start' | 'move' | 'end' | 'cancel';
  readonly timeStamp: number;
  readonly x: number;
  readonly y: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly isMomentum: boolean;
  readonly isDiscrete: boolean;
  readonly isTrusted: boolean;
  readonly modifiers: ModifierMask;
  readonly nativeEvent?: unknown;
}

export interface IndirectPinchFrame {
  readonly kind: 'indirect';
  readonly modality: 'pinch';
  readonly phase: 'start' | 'move' | 'end' | 'cancel';
  readonly timeStamp: number;
  readonly x: number;
  readonly y: number;
  readonly deltaScale: number;
  readonly scale: number;
  readonly deltaRotationRad?: number;
  readonly isDiscrete: boolean;
  readonly isTrusted: boolean;
  readonly modifiers: ModifierMask;
  readonly nativeEvent?: unknown;
}

export interface IndirectRotateFrame {
  readonly kind: 'indirect';
  readonly modality: 'rotate';
  readonly phase: 'start' | 'move' | 'end' | 'cancel';
  readonly timeStamp: number;
  readonly x: number;
  readonly y: number;
  readonly deltaRotationRad: number;
  readonly rotationRad: number;
  readonly isTrusted: boolean;
  readonly modifiers: ModifierMask;
  readonly nativeEvent?: unknown;
}

export interface IndirectForceFrame {
  readonly kind: 'indirect';
  readonly modality: 'force';
  readonly phase: 'start' | 'move' | 'end' | 'cancel';
  readonly timeStamp: number;
  readonly x: number;
  readonly y: number;
  readonly stage: 0 | 1 | 2;
  readonly stageProgress: number;
  readonly isTrusted: boolean;
  readonly modifiers: ModifierMask;
  readonly nativeEvent?: unknown;
}

export interface IndirectDeltaFrame {
  readonly kind: 'indirect';
  readonly modality: 'delta';
  readonly phase: 'move' | 'end' | 'cancel';
  readonly timeStamp: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly isTrusted: boolean;
  readonly modifiers: ModifierMask;
  readonly nativeEvent?: unknown;
}

export type IndirectManipulationFrame =
  | IndirectScrollFrame
  | IndirectPinchFrame
  | IndirectRotateFrame
  | IndirectForceFrame
  | IndirectDeltaFrame;

export type SemanticActionFrame =
  | {
      readonly kind: 'semantic';
      readonly action: 'tap';
      readonly timeStamp: number;
      readonly isTrusted: boolean;
    }
  | {
      readonly kind: 'semantic';
      readonly action: 'nudge';
      readonly deltaX: number;
      readonly deltaY: number;
      readonly boundary?: 'min' | 'max';
      readonly timeStamp: number;
      readonly isTrusted: boolean;
    }
  | {
      readonly kind: 'semantic';
      readonly action: 'zoom';
      readonly scaleFactor: number;
      readonly x?: number;
      readonly y?: number;
      readonly timeStamp: number;
      readonly isTrusted: boolean;
    }
  | {
      readonly kind: 'semantic';
      readonly action: 'rotate';
      readonly deltaRotationRad: number;
      readonly timeStamp: number;
      readonly isTrusted: boolean;
    }
  | {
      readonly kind: 'semantic';
      readonly action: 'cancel';
      readonly timeStamp: number;
      readonly isTrusted: boolean;
    };

export interface CustomSensorFrame<TType extends string = string, TData = unknown> {
  readonly kind: 'custom';
  readonly sensorType: TType;
  readonly timeStamp: number;
  readonly data: TData;
  readonly isTrusted: boolean;
}

export type InputFrame =
  | DirectContactFrame
  | IndirectManipulationFrame
  | SemanticActionFrame
  | CustomSensorFrame;

export type RecognizerState =
  | 'idle'
  | 'possible'
  | 'began'
  | 'changed'
  | 'ended'
  | 'cancelled'
  | 'failed';

export type CancelReason =
  | 'platform-cancel'
  | 'lost-capture'
  | 'drag-start'
  | 'window-blur'
  | 'environment-change'
  | 'arbitration-denied'
  | 'escalated'
  | 'yielded'
  | 'disposed'
  | 'ime-composition';

export interface SurfacePolicyRequirements {
  readonly claimPanX?: boolean;
  readonly claimPanY?: boolean;
  readonly claimPinchZoom?: boolean;
  readonly preservePinchZoom?: boolean;
  readonly suppressDoubleTapZoom?: boolean;
  readonly suppressSelection?: 'never' | 'while-active' | 'surface';
  readonly suppressCallout?: boolean;
  readonly suppressNativeDrag?: 'none' | 'surface' | 'all';
  readonly suppressTouchContextMenu?: boolean;
  readonly suppressMiddleClickAutoscroll?: boolean;
  readonly requireTick1Wheel?: boolean;
  readonly requireSafariGesture?: boolean;
  readonly requireHoverFrames?: boolean;
  readonly requirePointerLock?: boolean;
  readonly minContacts?: number;
}

export interface ActivationSeed {
  readonly activeContacts: readonly DirectContact[];
  readonly timeStamp: number;
}

export interface RecognizerContext {
  readonly surfaceId: SurfaceId;
  readonly metrics: SurfaceMetrics;
  scheduleTimer(delayMs: number): TimerId;
  cancelTimer(id: TimerId): void;
  yieldBoundary(unconsumedDx: number, unconsumedDy: number): boolean;
  requestCapture(epoch: ContactEpoch): void;
  projectLogical(dx: number, dy: number): LogicalDeltas;
}

export interface RecognizerResult<TPayload = unknown> {
  readonly state: RecognizerState;
  readonly payload?: TPayload;
  readonly cancelReason?: CancelReason;
  readonly wheelDecision?: 'intercept' | 'passthrough';
}

export interface GestureHandlers<TPayload = unknown> {
  onStart?(payload: TPayload): void;
  onMove?(payload: TPayload): void;
  onEnd?(payload: TPayload): void;
  onCancel?(payload: { readonly reason: CancelReason }): void;
  onRecognize?(payload: TPayload): void;
  onSync?(payload: TPayload, state: RecognizerState): void;
}

export interface Recognizer<TPayload = unknown> {
  readonly id: RecognizerId;
  readonly explicitId?: boolean;
  readonly kind: string;
  readonly policy: SurfacePolicyRequirements;
  readonly handlers?: GestureHandlers<TPayload>;
  readonly config?: Readonly<Record<string, unknown>>;
  shouldInterceptWheel?(
    frame: IndirectScrollFrame | IndirectPinchFrame,
    ctx: RecognizerContext,
  ): 'intercept' | 'passthrough';
  onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<TPayload>;
  onTimer?(timerId: TimerId, now: number, ctx: RecognizerContext): RecognizerResult<TPayload>;
  onActivate?(seed: ActivationSeed, ctx: RecognizerContext): void;
  updateOptions?(options: Readonly<Record<string, unknown>>): void;
  onCancel(reason: CancelReason, ctx: RecognizerContext): void;
  reset(): void;
}

export type CombinatorKind = 'simultaneous' | 'exclusive' | 'sequence' | 'race';

export interface GestureCombinatorNode {
  readonly combinator: CombinatorKind;
  readonly children: readonly GestureNode[];
}

export type GestureNode = Recognizer<unknown> | GestureCombinatorNode;

/**
 * Shared monotonic rank table covering both suppression enums:
 * - suppressSelection: 'never' (0) < 'while-active' (1) < 'surface' (2)
 * - suppressNativeDrag: 'none' (0) < 'surface' (2) < 'all' (3)
 */
const POLICY_RANK: Record<string, number> = {
  'while-active': 1,
  surface: 2,
  all: 3,
};

const policyRankOf = (value: unknown): number =>
  typeof value === 'number' ? value : (POLICY_RANK[value as string] ?? 0);

/**
 * Conservatively merges multiple SurfacePolicyRequirements into one lattice value:
 * boolean capabilities OR together, while suppression enums and minContacts take the maximum rank.
 */
export function mergePolicies(policies: readonly SurfacePolicyRequirements[]): SurfacePolicyRequirements {
  const merged: Record<string, unknown> = {
    suppressSelection: 'never',
    suppressNativeDrag: 'none',
    minContacts: 1,
  };
  for (const policy of policies) {
    for (const [key, value] of Object.entries(policy)) {
      if (key in merged) {
        if (policyRankOf(value) > policyRankOf(merged[key])) merged[key] = value;
      } else if (value) {
        merged[key] = true;
      }
    }
  }
  return merged as SurfacePolicyRequirements;
}

export interface VelocityEstimate {
  readonly vx: number;
  readonly vy: number;
  readonly speed: number;
}

export interface VelocityStrategy {
  readonly name: string;
  compute(times: Float64Array, values: Float64Array, count: number, now: number): number;
}

export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener(type: 'abort', listener: () => void, options?: { readonly once?: boolean }): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

export interface Sensor<TTarget = unknown> {
  readonly id: string;
  connect(target: TTarget, sink: (frame: InputFrame) => void, signal: AbortSignalLike): void;
}

export interface ProjectedPoint {
  readonly x: number;
  readonly y: number;
}

export interface ProjectedDelta {
  readonly dx: number;
  readonly dy: number;
}

export interface CoordinateProjector {
  readonly id: string;
  invalidate(): void;
  projectPoint(clientX: number, clientY: number, clamp?: boolean): ProjectedPoint | null;
  projectDelta(
    prevClientX: number,
    prevClientY: number,
    currClientX: number,
    currClientY: number,
  ): ProjectedDelta;
}
