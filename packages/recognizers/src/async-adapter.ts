import type {
  ContactEpoch,
  DirectContact,
  GestureEmitState,
  InputFrame,
  Recognizer,
  RecognizerContext,
  RecognizerResult,
} from '@gestures/core';
import { isDirectFrameTrusted, isMouseBlocked, makeRecognizerId } from './shared.js';

const MAX_STROKE_POINTS = 1024;

export interface StrokePoint {
  readonly x: number;
  readonly y: number;
  readonly timeStamp: number;
  readonly pressure: number;
  readonly isTrusted?: boolean;
  readonly tiltX?: number;
  readonly tiltY?: number;
  readonly twist?: number;
  readonly isEraser?: boolean;
}

export interface AsyncRecognizerOptions<TResult> {
  readonly id?: string;
  readonly enabled?: boolean;
  readonly minPoints?: number;
  readonly buttons?: readonly number[];
  readonly allowCtrlPrimary?: boolean;
  readonly classify: (points: readonly StrokePoint[]) => Promise<TResult | null>;
  readonly onRecognize?: (result: TResult) => void;
  readonly onSync?: (result: TResult, state: GestureEmitState) => void;
  readonly onError?: (error: unknown) => void;
}

/** Bounded (1024-point) generation-guarded async recognizer adapter for off-main-thread ML/template matching. */
export function asyncRecognizer<TResult>(options: AsyncRecognizerOptions<TResult>): Recognizer<TResult> {
  const { id, explicitId } = makeRecognizerId('async', options.id);
  let cfg: AsyncRecognizerOptions<TResult> = { ...options };
  let points: StrokePoint[] = [];
  let activeEpoch: ContactEpoch | undefined;
  let streamTrusted = true;
  let generation = 0;

  const pushPoint = (c: DirectContact, timeStamp: number, frameTrusted: boolean) => {
    if (points.length >= MAX_STROKE_POINTS) {
      const next: StrokePoint[] = [];
      for (let i = 0; i < points.length; i += 2) {
        const p = points[i];
        if (p) next.push(p);
      }
      points = next;
    }
    points.push({
      x: c.x,
      y: c.y,
      timeStamp,
      pressure: c.pressure,
      isTrusted: frameTrusted && c.isTrusted,
      tiltX: c.tiltX,
      tiltY: c.tiltY,
      twist: c.twist,
      isEraser: c.isEraser,
    });
  };

  const clearStroke = () => {
    activeEpoch = undefined;
    points = [];
    streamTrusted = true;
  };

  return {
    id,
    explicitId,
    kind: 'async',
    get policy() {
      return {
        minContacts: 1,
        suppressMiddleClickAutoscroll: Boolean(cfg.buttons?.includes(1)),
      };
    },
    get handlers() {
      return cfg;
    },
    get config() {
      return cfg as unknown as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      const raw = next as Partial<AsyncRecognizerOptions<TResult>>;
      cfg = { ...raw, classify: raw.classify ?? cfg.classify };
      if (cfg.enabled === false) {
        generation++;
        clearStroke();
      }
    },
    onFrame(frame: InputFrame, ctx: RecognizerContext): RecognizerResult<TResult> {
      if (frame.kind !== 'direct') return { state: activeEpoch !== undefined ? 'possible' : 'idle' };

      if (frame.phase === 'down') {
        if (activeEpoch !== undefined) {
          const trackedStillActive =
            frame.active.length !== frame.changed.length && frame.active.some((c) => c.epoch === activeEpoch);
          if (trackedStillActive) return { state: 'possible' };
          clearStroke();
        }
        if (isMouseBlocked(frame, cfg.buttons, cfg.allowCtrlPrimary)) return { state: 'failed' };
        generation++;
        points = [];
        const pt = frame.active[0];
        if (!pt) return { state: 'idle' };
        activeEpoch = pt.epoch;
        streamTrusted = isDirectFrameTrusted(frame);
        pushPoint(pt, frame.timeStamp, frame.isTrusted);
        return { state: 'possible' };
      }

      if ((frame.phase === 'move' || frame.phase === 'chord') && activeEpoch !== undefined) {
        streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
        const samples = frame.coalesced.length > 0 ? frame.coalesced : frame.changed;
        for (let i = 0; i < samples.length; i++) {
          const s = samples[i];
          if (s && s.epoch === activeEpoch) pushPoint(s, s.timeStamp, frame.isTrusted);
        }
        return { state: 'possible' };
      }

      if (frame.phase === 'up' && activeEpoch !== undefined) {
        const pt = frame.changed.find((c) => c.epoch === activeEpoch);
        if (!pt) return { state: 'possible' };
        streamTrusted = streamTrusted && isDirectFrameTrusted(frame);
        pushPoint(pt, frame.timeStamp, frame.isTrusted);
        const snapshot = points;
        const trusted = streamTrusted;
        const myGen = generation;
        clearStroke();
        if (snapshot.length >= (cfg.minPoints ?? 4)) {
          let pending: Promise<TResult | null>;
          try {
            pending = Promise.resolve(cfg.classify(snapshot));
          } catch (err) {
            pending = Promise.reject(err);
          }
          void pending.then(
            (res) => {
              if (myGen === generation && cfg.enabled !== false && res !== null) ctx.emit(res, trusted);
            },
            (err) => {
              if (myGen === generation && cfg.enabled !== false) cfg.onError?.(err);
            },
          );
        }
        return { state: 'failed' };
      }

      if (frame.phase === 'cancel') {
        if (activeEpoch !== undefined && frame.active.some((c) => c.epoch === activeEpoch)) {
          return { state: 'possible' };
        }
        generation++;
        clearStroke();
        return { state: 'failed' };
      }

      return { state: activeEpoch !== undefined ? 'possible' : 'idle' };
    },
    onCancel() {
      generation++;
      clearStroke();
    },
    reset: clearStroke,
    onDispose() {
      generation++;
      clearStroke();
    },
  };
}
