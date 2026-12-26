import { useEffect, useRef } from 'react';
import { createMotion, type MotionController, type MotionOptions } from '@gestures/physics/motion';

function buildOptionsPatch(prev: MotionOptions, next: MotionOptions): MotionOptions {
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(prev)) {
    if (key !== 'initial' && !(key in next)) patch[key] = undefined;
  }
  for (const key of Object.keys(next)) {
    if (key !== 'initial') patch[key] = (next as Record<string, unknown>)[key];
  }
  return patch as MotionOptions;
}

/**
 * React hook creating and maintaining a stable `MotionController` across re-renders.
 * Syncs option updates (and clears removed keys, excluding `initial`) without interrupting
 * active gestures or decay, and defers `dispose()` by one microtask to survive `<StrictMode>`.
 */
export function useMotion(options: MotionOptions = {}): MotionController {
  const motionRef = useRef<MotionController | null>(null);
  motionRef.current ??= createMotion(options);
  const motion = motionRef.current;

  const mountedRef = useRef(false);
  const pendingDisposeRef = useRef(false);
  const prevOptionsRef = useRef<MotionOptions>(options);

  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true;
      prevOptionsRef.current = options;
      return;
    }
    if (prevOptionsRef.current !== options) {
      const patch = buildOptionsPatch(prevOptionsRef.current, options);
      prevOptionsRef.current = options;
      motion.updateOptions(patch);
    }
  });

  useEffect(() => {
    pendingDisposeRef.current = false;
    return () => {
      motion.stop();
      pendingDisposeRef.current = true;
      queueMicrotask(() => {
        if (pendingDisposeRef.current) motion.dispose();
      });
    };
  }, [motion]);

  return motion;
}
