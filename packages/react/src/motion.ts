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
  if (!motionRef.current) {
    const { signal: _initialSignal, ...initialOpts } = options;
    motionRef.current = createMotion(initialOpts);
    prevOptionsRef.current = initialOpts;
  }
  const motion = motionRef.current;

  // Declared before cleanup effect so StrictMode / Activity reveal re-syncs detached signal & callbacks
  useIsomorphicLayoutEffect(() => {
    if (prevOptionsRef.current !== options) {
      const patch = buildOptionsPatch(prevOptionsRef.current, options);
      prevOptionsRef.current = options;
      if (patch) motion.updateOptions(patch);
    }
  });

  useIsomorphicLayoutEffect(() => {
    return () => {
      motion.stop();
      motion.updateOptions({ signal: undefined, onUpdate: undefined, onSettle: undefined } as unknown as Omit<
        MotionOptions,
        'initial'
      >);
      const { signal: _s, onUpdate: _u, onSettle: _st, ...rest } = prevOptionsRef.current;
      prevOptionsRef.current = rest;
    };
  }, [motion]);

  return motion;
}
