import type { AttachPlugin } from './attach.js';

/** Attaches a stable deduplication `id` to an `AttachPlugin` without creating circular imports. */
export function tagPlugin(id: string, fn: AttachPlugin): AttachPlugin {
  return Object.assign(fn, { id });
}
