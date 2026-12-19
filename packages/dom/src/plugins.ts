import type { AttachPlugin } from './attach.js';
import { observeReducedMotion } from './motion.js';
import { tagPlugin } from './plugin-util.js';
import { coordinatorPlugin } from './plugins/coordinator-plugin.js';
import { bindInputGuards, inputGuardsPlugin } from './plugins/input-guards.js';
import { rafSchedulePlugin } from './plugins/raf-schedule.js';
import { surfacePolicyPlugin } from './plugins/surface-policy.js';
import { viewportMetricsPlugin } from './plugins/viewport-metrics.js';
import type { SurfacePolicyOptions } from './policy.js';
import { selectionArbiterPlugin, type SelectionArbiterOptions } from './selection.js';
import { viewportStabilizerPlugin, type ViewportStabilizerOptions } from './viewport-stabilizer.js';

export {
  bindInputGuards,
  coordinatorPlugin,
  inputGuardsPlugin,
  rafSchedulePlugin,
  surfacePolicyPlugin,
  viewportMetricsPlugin,
};

/** Observes prefers-reduced-motion: reduce and keeps GestureSession surface metrics synced. */
export function reducedMotionPlugin(): AttachPlugin {
  return tagPlugin('reduced-motion', (ctx) => {
    const unsub = observeReducedMotion(ctx.target.ownerDocument.defaultView, (reducedMotion) => {
      ctx.session.updateMetrics({ reducedMotion });
    });
    ctx.signal.addEventListener('abort', unsub, { once: true });
  });
}

export interface StandardPluginsOptions {
  readonly coordinator?: boolean;
  readonly viewportMetrics?: boolean;
  readonly surfacePolicy?: boolean | SurfacePolicyOptions;
  readonly reducedMotion?: boolean;
  readonly inputGuards?: boolean;
  readonly selectionArbiter?: boolean | SelectionArbiterOptions;
  readonly viewportStabilizer?: boolean | Omit<ViewportStabilizerOptions, 'signal'>;
  readonly rafSchedule?: boolean;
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
  if (options.selectionArbiter) {
    list.push(selectionArbiterPlugin(typeof options.selectionArbiter === 'object' ? options.selectionArbiter : undefined));
  }
  if (options.viewportStabilizer) {
    list.push(viewportStabilizerPlugin(typeof options.viewportStabilizer === 'object' ? options.viewportStabilizer : undefined));
  }
  if (options.rafSchedule) list.push(rafSchedulePlugin());
  return list;
}
