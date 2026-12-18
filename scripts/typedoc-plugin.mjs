/**
 * TypeDoc plugin that maps monorepo source module names (e.g. `core/src/geometry`)
 * to their published npm specifiers (e.g. `@gestures/core/geometry`).
 */
export function load(app) {
  app.converter.on('resolveEnd', (context) => {
    for (const mod of context.project.children ?? []) {
      const m = /^([a-z]+)\/src(?:\/(.+))?$/.exec(mod.name);
      if (!m) continue;
      const [, pkg, sub] = m;
      mod.name = sub ? `@gestures/${pkg}/${sub}` : `@gestures/${pkg}`;
    }
  });
}
