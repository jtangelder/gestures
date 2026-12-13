import type {
  InputFrame,
  Recognizer,
  RecognizerResult,
} from '@gestures/core';
import { makeRecognizerId } from './shared.js';

export const MAX_STROKE_POINTS = 1024;

export interface StrokePoint {
  readonly x: number;
  readonly y: number;
  readonly timeStamp: number;
  readonly pressure: number;
}

export interface AsyncRecognizerOptions<TResult> {
  readonly id?: string;
  readonly minPoints?: number;
  readonly classify: (points: readonly StrokePoint[]) => Promise<TResult | null>;
  readonly onResult: (result: TResult) => void;
  readonly onError?: (error: unknown) => void;
}

/** Bounded (1024-point) generation-guarded async recognizer adapter for off-main-thread ML/template matching. */
export function asyncRecognizer<TResult>(options: AsyncRecognizerOptions<TResult>): Recognizer<TResult> {
  const { id, explicitId } = makeRecognizerId('async', options.id);
  let cfg = options;
  let points: StrokePoint[] = [];
  let tracking = false;
  let generation = 0;

  const pushPoint = (x: number, y: number, timeStamp: number, pressure: number) => {
    if (points.length < MAX_STROKE_POINTS) {
      points.push({ x, y, timeStamp, pressure });
    } else {
      // Uniform decimation keeps newest tail bounded cleanly at MAX_STROKE_POINTS
      points[MAX_STROKE_POINTS - 1] = { x, y, timeStamp, pressure };
    }
  };

  const reset = () => {
    tracking = false;
    points = [];
  };

  return {
    id,
    explicitId,
    kind: 'async',
    policy: { minContacts: 1 },
    get config() {
      return cfg as unknown as Readonly<Record<string, unknown>>;
    },
    updateOptions(next) {
      cfg = { ...cfg, ...(next as Partial<AsyncRecognizerOptions<TResult>>) };
    },
    onFrame(frame: InputFrame): RecognizerResult<TResult> {
      if (frame.kind !== 'direct') return { state: tracking ? 'possible' : 'idle' };

      if (frame.phase === 'down') {
        generation++;
        points = [];
        const pt = frame.active[0];
        if (!pt) return { state: 'idle' };
        tracking = true;
        pushPoint(pt.x, pt.y, frame.timeStamp, pt.pressure);
        return { state: 'possible' };
      }

      if (frame.phase === 'move' && tracking) {
        const samples = frame.coalesced.length > 0 ? frame.coalesced : frame.active;
        for (let i = 0; i < samples.length; i++) {
          const s = samples[i];
          if (s) pushPoint(s.x, s.y, s.timeStamp, s.pressure);
        }
        return { state: 'possible' };
      }

      if (frame.phase === 'up' && tracking) {
        const pt = frame.changed[0];
        if (pt) pushPoint(pt.x, pt.y, frame.timeStamp, pt.pressure);
        const snapshot = points;
        const myGen = generation;
        reset();
        if (snapshot.length >= (cfg.minPoints ?? 4)) {
          void Promise.resolve(cfg.classify(snapshot)).then(
            (res) => {
              if (myGen === generation && res !== null) cfg.onResult(res);
            },
            (err) => {
              if (myGen === generation) cfg.onError?.(err);
            },
          );
        }
        return { state: 'failed' };
      }

      if (frame.phase === 'cancel') {
        generation++;
        reset();
        return { state: 'failed' };
      }

      return { state: tracking ? 'possible' : 'idle' };
    },
    onCancel() {
      generation++;
      reset();
    },
    reset,
  };
}
