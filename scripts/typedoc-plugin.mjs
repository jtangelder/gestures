/**
 * TypeDoc plugin that:
 * 1. Maps monorepo source module names (e.g. `core/src/geometry`) to published npm specifiers (`@gestures/core/geometry`).
 * 2. Adjusts relative `../index.html` and `../playground.html` header links on nested pages (`api/<kind>/<name>.html`).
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

  app.renderer.on('endPage', (page) => {
    if (!page.contents || !page.url.includes('/')) return;
    const prefix = '../'.repeat(page.url.split('/').length);
    page.contents = page.contents.replaceAll('href="../index.html"', `href="${prefix}index.html"`).replaceAll(
      'href="../playground.html"',
      `href="${prefix}playground.html"`,
    );
  });
}
