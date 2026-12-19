export type DemoCleanup = () => void;

/** Plain-language description shown above every demo: what it is, and which gestures to try. */
export interface DemoIntro {
  readonly about: string;
  readonly gestures: ReadonlyArray<{ readonly name: string; readonly how: string }>;
}

export interface DemoShell {
  readonly root: HTMLElement;
  readonly stage: HTMLElement;
  readonly controls: HTMLElement;
  readonly statusEl: HTMLElement;
  readonly logEl: HTMLElement;
  setStatus(text: string): void;
  log(msg: string): void;
  setState(patch: Record<string, unknown>): void;
}

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | number | boolean>,
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'className') node.className = String(v);
      else if (k === 'textContent') node.textContent = String(v);
      else if (typeof v === 'boolean') {
        if (v) node.setAttribute(k, '');
      } else {
        node.setAttribute(k, String(v));
      }
    }
  }
  for (const child of children) {
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

export function mountDemoShell(container: HTMLElement, title: string, subtitle: string, intro?: DemoIntro): DemoShell {
  container.replaceChildren();
  const state: Record<string, unknown> = {};
  (window as unknown as { __demoState?: Record<string, unknown> }).__demoState = state;

  const statusEl = el('div', { className: 'demo-status', id: 'demo-status' }, 'Ready');
  const controls = el('div', { className: 'demo-controls', id: 'demo-controls' });
  const stage = el('div', { className: 'demo-stage', id: 'demo-stage' });
  const logEl = el('pre', { className: 'demo-log', id: 'demo-log' }, '');
  const logLines: string[] = [];

  const backLink = el('a', { className: 'demo-back', href: 'index.html' }, '← All Demos');
  const demoId = /\/(\d\d-[^/]+)\.html$/.exec(location.pathname)?.[1];
  const sourceLink = demoId
    ? el(
        'a',
        {
          className: 'demo-source',
          id: 'demo-source',
          href: `https://github.com/jtangelder/gestures/blob/main/tests/demos/${demoId}.ts`,
          target: '_blank',
          rel: 'noopener noreferrer',
        },
        '</> View source on GitHub ↗',
      )
    : null;
  const header = el(
    'header',
    { className: 'demo-header' },
    el('div', {}, backLink, el('h1', {}, title), el('p', { className: 'demo-sub' }, subtitle)),
    el('div', { className: 'demo-header-aside' }, statusEl, ...(sourceLink ? [sourceLink] : [])),
  );
  const introEl = intro
    ? el(
        'section',
        { className: 'demo-intro', id: 'demo-intro', 'aria-label': 'About this demo' },
        el('p', { className: 'demo-about' }, intro.about),
        el('h2', {}, 'Gestures to try'),
        el('ul', { className: 'demo-gestures' }, ...intro.gestures.map((g) => el('li', {}, el('strong', {}, g.name), ' — ', g.how))),
      )
    : null;
  container.append(header, ...(introEl ? [introEl] : []), controls, stage, logEl);

  return {
    root: container,
    stage,
    controls,
    statusEl,
    logEl,
    setStatus(text: string) {
      statusEl.textContent = text;
      state['status'] = text;
    },
    log(msg: string) {
      logLines.unshift(msg);
      if (logLines.length > 30) logLines.length = 30;
      logEl.textContent = logLines.join('\n');
      const history = (state['log'] as string[] | undefined) ?? [];
      history.push(msg);
      state['log'] = history;
    },
    setState(patch: Record<string, unknown>) {
      Object.assign(state, patch);
    },
  };
}

export function autoMount(mountFn: (root: HTMLElement) => DemoCleanup): void {
  const boot = () => {
    const root = document.getElementById('demo-root');
    if (root) mountFn(root);
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
}
