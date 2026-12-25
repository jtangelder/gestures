import type { VelocityEstimate, VelocityStrategy } from './types.js';
export type { VelocityEstimate, VelocityStrategy };

const RING_CAPACITY = 32;
const RING_MASK = RING_CAPACITY - 1;
const ZERO_VELOCITY: VelocityEstimate = { vx: 0, vy: 0, speed: 0 };

const centralWeight = (ageMs: number): number =>
  ageMs <= 0 ? 0.5 : ageMs < 10 ? 0.5 + 0.05 * ageMs : ageMs <= 50 ? 1 : ageMs < 60 ? 1 - 0.05 * (ageMs - 50) : 0.5;

/**
 * Solves centered least-squares velocity at the newest sample (tRef = times[count - 1]).
 * Downgrades cleanly to linear OLS for count <= 4 (3-4 sample quadratic fits ring under capacitive digitizer
 * quantization) and uses squared weights (w_i^2) matching AOSP `VelocityTracker`.
 */
function solveLsq(
  times: Float64Array,
  values: Float64Array,
  count: number,
  weightForAge?: (ageMs: number) => number,
): number {
  if (count < 2) return 0;
  const latestTime = times[count - 1] as number;
  const useQuadratic = count > 4;
  let sumW = 0;
  let sumX = 0;
  let sumX2 = 0;
  let sumX3 = 0;
  let sumX4 = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumX2Y = 0;

  for (let i = 0; i < count; i++) {
    const ageMs = latestTime - (times[i] as number);
    const rawW = weightForAge ? weightForAge(ageMs) : 1;
    const weight = rawW * rawW;
    const dtSec = -ageMs * 0.001;
    const value = values[i] as number;
    const wx = weight * dtSec;
    const wx2 = wx * dtSec;
    sumW += weight;
    sumX += wx;
    sumX2 += wx2;
    sumY += weight * value;
    sumXY += wx * value;
    if (useQuadratic) {
      sumX3 += wx2 * dtSec;
      sumX4 += wx2 * dtSec * dtSec;
      sumX2Y += wx2 * value;
    }
  }

  const invW = 1 / sumW;
  const sxx = sumX2 - sumX * sumX * invW;
  const sxy = sumXY - sumX * sumY * invW;
  const linearSlope = sxx <= 1e-15 ? 0 : sxy / sxx;
  if (!useQuadratic) return Number.isFinite(linearSlope) ? linearSlope : 0;

  const sxx2 = sumX3 - sumX * sumX2 * invW;
  const sx2y = sumX2Y - sumX2 * sumY * invW;
  const sx2x2 = sumX4 - sumX2 * sumX2 * invW;
  const det = sxx * sx2x2 - sxx2 * sxx2;
  // Dimensionless Cauchy-Schwarz conditioning check (det / (sxx * sx2x2) <= 1e-12): an absolute threshold
  // underflows on 240-1000 Hz gaming mice & ProMotion coalesced streams where dtSec ~ 1e-3 (sxx * sx2x2 ~ 1e-18).
  const velocity = det <= 1e-12 * sxx * sx2x2 ? linearSlope : (sxy * sx2x2 - sx2y * sxx2) / det;
  return Number.isFinite(velocity) ? velocity : 0;
}

/** Centered 7-sum quadratic OLS with M <= 4 linear downgrade and 2D anti-whiplash dot-product guard. */
export function lsq2Restricted(): VelocityStrategy {
  return {
    name: 'lsq2-restricted',
    compute(times, values, count) {
      const velocity = solveLsq(times, values, count);
      const netDelta = (values[count - 1] as number) - (values[0] as number);
      return netDelta !== 0 && velocity * netDelta < 0 ? 0 : velocity;
    },
    compute2D(times, xs, ys, count) {
      const vx = solveLsq(times, xs, count);
      const vy = solveLsq(times, ys, count);
      const dx = (xs[count - 1] as number) - (xs[0] as number);
      const dy = (ys[count - 1] as number) - (ys[0] as number);
      return vx * dx + vy * dy < 0 ? ZERO_VELOCITY : { vx, vy };
    },
  };
}

/** AOSP unit-mass signed kinetic energy impulse estimator (ideal for differential/wheel streams). */
export function impulse(): VelocityStrategy {
  return {
    name: 'impulse',
    compute(times, values, count) {
      let work = 0;
      let isFirstStep = true;
      for (let i = 0; i < count - 1; i++) {
        const dtSec = ((times[i + 1] as number) - (times[i] as number)) * 0.001;
        if (dtSec <= 0) continue;
        const segmentVelocity = ((values[i + 1] as number) - (values[i] as number)) / dtSec;
        work += (segmentVelocity - Math.sign(work) * Math.sqrt(2 * Math.abs(work))) * Math.abs(segmentVelocity);
        if (isFirstStep) {
          work *= 0.5;
          isFirstStep = false;
        }
      }
      const velocity = Math.sign(work) * Math.sqrt(2 * Math.abs(work));
      return Number.isFinite(velocity) ? velocity : 0;
    },
  };
}

/** Trapezoidal central-weighted quadratic OLS (AOSP WLSQ2_CENTRAL). */
export function wlsq2Central(): VelocityStrategy {
  return {
    name: 'wlsq2-central',
    compute: (times, values, count) => solveLsq(times, values, count, centralWeight),
  };
}

export interface VelocityEngineOptions {
  readonly strategy?: VelocityStrategy;
  readonly horizonMs?: number;
  readonly assumeStoppedMs?: number;
  readonly mouseLiftGapMs?: number;
  readonly minSampleGapMs?: number;
  readonly minSpeedPxPerSec?: number;
  readonly maxSpeedPxPerSec?: number;
}

/** Zero-alloc steady-state 2D velocity tracker backed by Float64Array ring buffers (CSS px/s). */
export class VelocityEngine {
  declare readonly addSample: (timeMs: number, x: number, y: number) => void;
  declare readonly endSample: (timeMs: number, isMouse?: boolean) => void;
  declare readonly compute: (nowMs?: number, isMouse?: boolean) => VelocityEstimate;
  declare readonly reset: () => void;

  constructor(options: VelocityEngineOptions = {}) {
    const minOr = (v: number | undefined, min: number, fallback: number) =>
      v !== undefined && v >= min ? v : fallback;
    const strategy = options.strategy ?? lsq2Restricted();
    const horizonMs = options.horizonMs !== undefined && options.horizonMs > 0 ? options.horizonMs : 100;
    const stopMs = minOr(options.assumeStoppedMs, 0, 40);
    // Optical mice stop emitting pointermove the instant the hand pauses before releasing the microswitch,
    // unlike capacitive touchscreens which stream continuous ~8-16ms frames until lift-off.
    const mouseStopMs = minOr(options.mouseLiftGapMs, 0, stopMs);
    const minGapMs = minOr(options.minSampleGapMs, 0, 1);
    const minSpeed = minOr(options.minSpeedPxPerSec, 0, 50);
    const maxSpeed = minOr(options.maxSpeedPxPerSec, minSpeed, Math.max(minSpeed, 8000));

    // Pre-allocated ring buffers + linear scratch slices (+1 for pending trailing sample) stay allocation-free
    const ringT = new Float64Array(RING_CAPACITY);
    const ringX = new Float64Array(RING_CAPACITY);
    const ringY = new Float64Array(RING_CAPACITY);
    const workT = new Float64Array(RING_CAPACITY + 1);
    const workX = new Float64Array(RING_CAPACITY + 1);
    const workY = new Float64Array(RING_CAPACITY + 1);
    let head = 0;
    let size = 0;
    let lastTime = -Infinity;
    let hasPending = false;
    let pendT = 0;
    let pendX = 0;
    let pendY = 0;

    const reset = () => {
      head = 0;
      size = 0;
      lastTime = -Infinity;
      hasPending = false;
    };

    const latestSampleTime = () => (hasPending ? pendT : lastTime);
    const isStale = (timeMs: number, isMouse: boolean) => timeMs - latestSampleTime() > (isMouse ? mouseStopMs : stopMs);

    return Object.setPrototypeOf(
      {
        addSample(timeMs: number, x: number, y: number) {
          if (!Number.isFinite(timeMs + x + y)) return;
          let slot = head;
          if (size > 0) {
            const latestT = latestSampleTime();
            if (timeMs < latestT) return;
            if (timeMs - latestT > stopMs) {
              reset();
              slot = 0;
            } else if (!hasPending && timeMs === lastTime) {
              // Firefox `privacy.resistFingerprinting` / `reduceTimerPrecision` quantizes `timeStamp` to 1-2ms steps,
              // collapsing 120-240 Hz coalesced samples onto `dt === 0`; overwrite in-place to avoid singular 0/0 intervals.
              slot = (head - 1) & RING_MASK;
              ringX[slot] = x;
              ringY[slot] = y;
              return;
            } else if (timeMs - lastTime < minGapMs) {
              // Keep the latest sub-minGapMs sample as a pending tail so high-Hz bursts neither starve nor drop final motion
              hasPending = true;
              pendT = timeMs;
              pendX = x;
              pendY = y;
              return;
            }
          }
          hasPending = false;
          ringT[slot] = timeMs;
          ringX[slot] = x;
          ringY[slot] = y;
          head = (slot + 1) & RING_MASK;
          if (size < RING_CAPACITY) size++;
          lastTime = timeMs;
        },
        endSample(timeMs: number, isMouse = false) {
          if (size > 0 && isStale(timeMs, isMouse)) reset();
        },
        compute(nowMs?: number, isMouse = false): VelocityEstimate {
          const totalSamples = size + (hasPending ? 1 : 0);
          if (totalSamples < 2 || (nowMs !== undefined && isStale(nowMs, isMouse))) return ZERO_VELOCITY;
          const latestT = latestSampleTime();
          const cutoff = latestT - horizonMs;
          const start = (head - size) & RING_MASK;
          let count = 0;
          for (let i = 0; i < size; i++) {
            const idx = (start + i) & RING_MASK;
            const sampleTime = ringT[idx] as number;
            if (sampleTime >= cutoff) {
              workT[count] = sampleTime;
              workX[count] = ringX[idx] as number;
              workY[count] = ringY[idx] as number;
              count++;
            }
          }
          if (hasPending && pendT >= cutoff) {
            workT[count] = pendT;
            workX[count] = pendX;
            workY[count] = pendY;
            count++;
          }
          if (count < 2) return ZERO_VELOCITY;
          const refTime = nowMs ?? latestT;
          let vx: number;
          let vy: number;
          if (strategy.compute2D) {
            const v2 = strategy.compute2D(workT, workX, workY, count, refTime);
            vx = v2.vx;
            vy = v2.vy;
          } else {
            vx = strategy.compute(workT, workX, count, refTime);
            vy = strategy.compute(workT, workY, count, refTime);
          }
          let speed = Math.hypot(vx, vy);
          if (!Number.isFinite(speed) || speed < minSpeed) return ZERO_VELOCITY;
          if (speed > maxSpeed) {
            const scale = maxSpeed / speed;
            vx *= scale;
            vy *= scale;
            speed = maxSpeed;
          }
          return { vx, vy, speed };
        },
        reset,
      },
      new.target.prototype,
    ) as VelocityEngine;
  }
}
