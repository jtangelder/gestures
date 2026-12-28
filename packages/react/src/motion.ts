import { useEffect, useLayoutEffect, useRef } from 'react';
import { createMotion, type MotionController, type MotionOptions } from '@gestures/physics';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

function buildOptionsPatch(prev: MotionOptions, next: MotionOptions): Omit<MotionOptions, 'initial'> | null {
  const prevRec = prev as Record<string, unknown>;
  const nextRec = next as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  let changed = false;
  for (const key of Object.keys(prev)) {
    if (key !== 'initial' && !(key in next)) {
      patch[key] = undefined;
      changed = true;
    }
  }
  for (const key of Object.keys(next)) {
    if (key !== 'initial' && !Object.is(prevRec[key], nextRec[key])) {
      patch[key] = nextRec[key];
      changed = true;
    }
  }
  return changed ? (patch as Omit<MotionOptions, 'initial'>) : null;
}

/**
 * React hook creating and maintaining a stable `MotionController` across re-renders.
 * Syncs option updates (and clears removed keys, excluding `initial`) inside layout commit effects
 * without attaching `signal` during render, and detaches `signal`/`onUpdate`/`onSettle` on unmount
 * so the controller stays recoverable across `<StrictMode>` and React 19 `<Activity>` hide/reveal.
 */
export function useMotion(options: MotionOptions = {}): MotionController {
  const motionRef = useRef<MotionController | null>(null);
  const prevOptionsRef = useRef<MotionOptions>(options);
  const boundSignalRef = useRef<MotionOptions['signal']>(undefined);
  const wasHiddenRef = useRef(false);
  if (
    !motionRef.current ||
    (boundSignalRef.current?.aborted && options.signal !== boundSignalRef.current && !options.signal?.aborted)
  ) {
    motionRef.current?.stop();
    const { signal: _initialSignal, ...initialOpts } = options;
    motionRef.current = createMotion(initialOpts);
    prevOptionsRef.current = initialOpts;
    boundSignalRef.current = undefined;
    wasHiddenRef.current = false;
  }
  const motion = motionRef.current;

  // Declared before cleanup effect so StrictMode / Activity reveal re-syncs detached signal & callbacks
  useIsomorphicLayoutEffect(() => {
    const wasHidden = wasHiddenRef.current;
    wasHiddenRef.current = false;
    let patch = prevOptionsRef.current !== options ? buildOptionsPatch(prevOptionsRef.current, options) : null;
    prevOptionsRef.current = options;
    if (wasHidden && options.bounds !== undefined && (!patch || !('bounds' in patch))) {
      patch = { ...(patch ?? {}), bounds: options.bounds };
    }
    if (patch) motion.updateOptions(patch);
    boundSignalRef.current = options.signal;
  });

  useIsomorphicLayoutEffect(() => {
    return () => {
      wasHiddenRef.current = true;
      motion.stop();
      if (!boundSignalRef.current?.aborted) boundSignalRef.current = undefined;
      motion.updateOptions({ signal: undefined, onUpdate: undefined, onSettle: undefined } as unknown as Omit<
        MotionOptions,
        'initial'
      >);
      const { signal: _s, onUpdate: _u, onSettle: _st, ...rest } = prevOptionsRef.current;
      prevOptionsRef.current = rest;
    };
  }, [motion]);

  useEffect(() => () => motion.stop(), [motion]);

  return motion;
}
