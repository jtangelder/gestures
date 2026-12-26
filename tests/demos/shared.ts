export type DemoCleanup = () => void;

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

const logLines: string[] = [];

function demoState(): Record<string, unknown> {
  const win = window as unknown as { __demoState?: Record<string, unknown> };
  return (win.__demoState ??= {});
}

export function setStatus(text: string): void {
  const statusEl = document.getElementById('demo-status');
  if (statusEl) statusEl.textContent = text;
  demoState()['status'] = text;
}

export function log(msg: string): void {
  logLines.unshift(msg);
  if (logLines.length > 30) logLines.length = 30;
  const logEl = document.getElementById('demo-log');
  if (logEl) logEl.textContent = logLines.join('\n');
  const state = demoState();
  const history = (state['log'] as string[] | undefined) ?? [];
  history.push(msg);
  state['log'] = history;
}

export function report(patch: Record<string, unknown>): void {
  Object.assign(demoState(), patch);
}

export function autoMount(mountFn: (stage: HTMLElement, controls: HTMLElement) => DemoCleanup): void {
  const boot = () => {
    const stage = document.getElementById('demo-stage');
    const controls = document.getElementById('demo-controls');
    if (!stage || !controls) return;
    logLines.length = 0;
    (window as unknown as { __demoState?: Record<string, unknown> }).__demoState = {};
    stage.replaceChildren();
    controls.replaceChildren();
    const cleanup = mountFn(stage, controls);
    const onPageHide = (ev: PageTransitionEvent) => {
      if (!ev.persisted) {
        window.removeEventListener('pagehide', onPageHide);
        cleanup();
      }
    };
    window.addEventListener('pagehide', onPageHide);
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
}
