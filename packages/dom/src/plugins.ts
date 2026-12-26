import type { AttachPlugin } from './attach.js';
import { observeReducedMotion } from './motion.js';
import { tagPlugin } from './plugin-util.js';
import { coordinatorPlugin } from './plugins/coordinator-plugin.js';
import { inputGuardsPlugin } from './plugins/input-guards.js';
import { surfacePolicyPlugin } from './plugins/surface-policy.js';
import { viewportMetricsPlugin } from './plugins/viewport-metrics.js';
import type { SurfacePolicyOptions } from './policy.js';

export {
  coordinatorPlugin,
  inputGuardsPlugin,
  surfacePolicyPlugin,
  viewportMetricsPlugin,
};

/** Observes prefers-reduced-motion: reduce and keeps GestureSession surface metrics synced. */
export function reducedMotionPlugin(): AttachPlugin {
  return tagPlugin('reduced-motion', (ctx) => {
    const unsub = observeReducedMotion(ctx.target.ownerDocument.defaultView, (reducedMotion) => {
      ctx.session.updateMetrics({ reducedMotion });
    });
    if (ctx.signal.aborted) unsub();
    else ctx.signal.addEventListener('abort', unsub, { once: true });
  });
}

export interface StandardPluginsOptions {
  readonly coordinator?: boolean;
  readonly viewportMetrics?: boolean;
  readonly surfacePolicy?: boolean | SurfacePolicyOptions;
  readonly reducedMotion?: boolean;
  readonly inputGuards?: boolean;
}

/**
 * Standard full-featured browser plugin preset (reads computed styles via viewportMetrics before surfacePolicy writes inline styles).
 * Pass options to customize or toggle individual plugins without manual spreading.
 */
export function standardPlugins(options: StandardPluginsOptions = {}): readonly AttachPlugin[] {
  const list: AttachPlugin[] = [];
  if (options.coordinator !== false) list.push(coordinatorPlugin());
  if (options.viewportMetrics !== false) list.push(viewportMetricsPlugin());
  if (options.surfacePolicy !== false) {
    list.push(surfacePolicyPlugin(typeof options.surfacePolicy === 'object' ? options.surfacePolicy : undefined));
  }
  if (options.reducedMotion !== false) list.push(reducedMotionPlugin());
  if (options.inputGuards !== false) list.push(inputGuardsPlugin());
  return list;
}
