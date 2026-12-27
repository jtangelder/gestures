// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { useMotion } from '../src/motion.js';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  document.body.innerHTML = '';
});

describe('react review regressions', () => {
  it('recreates MotionController when previous bound signal aborted and a fresh signal is provided', () => {
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    let latest: ReturnType<typeof useMotion> | undefined;
    function Probe({ signal }: { signal: AbortSignal }) {
      latest = useMotion({ initial: { x: 0 }, signal });
      return null;
    }
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanups.push(() => act(() => root.unmount()));

    act(() => root.render(createElement(Probe, { signal: ac1.signal })));
    const first = latest;
    expect(first).toBeDefined();

    ac1.abort();
    act(() => root.render(createElement(Probe, { signal: ac2.signal })));
    expect(latest).not.toBe(first);
  });

  it('recreates MotionController after signal abort followed by Activity hide/reveal with a fresh signal', async () => {
    const reactMod = await import('react');
    const Activity = (reactMod as { Activity?: React.ComponentType<{ mode: 'visible' | 'hidden'; children: React.ReactNode }> }).Activity;
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    let latest: ReturnType<typeof useMotion> | undefined;
    function Probe({ signal }: { signal: AbortSignal }) {
      latest = useMotion({ initial: { x: 0 }, signal });
      return null;
    }
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanups.push(() => act(() => root.unmount()));

    if (Activity) {
      act(() =>
        root.render(createElement(Activity, { mode: 'visible', children: createElement(Probe, { signal: ac1.signal }) })),
      );
      const first = latest;
      expect(first).toBeDefined();

      // Abort ac1 while visible, then hide (runs layout cleanup) and reveal with fresh ac2
      ac1.abort();
      act(() =>
        root.render(createElement(Activity, { mode: 'hidden', children: createElement(Probe, { signal: ac1.signal }) })),
      );
      act(() =>
        root.render(createElement(Activity, { mode: 'visible', children: createElement(Probe, { signal: ac2.signal }) })),
      );
      expect(latest).not.toBe(first);
    } else {
      // Fallback if React runtime lacks Activity: verify hook source still preserves aborted boundSignalRef on cleanup
      expect(Activity).toBeDefined();
    }
  });
});
