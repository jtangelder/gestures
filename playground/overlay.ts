import type { DirectContact } from '@gestures/core';
import { Spring, SPRING_SNAPPY } from '@gestures/physics';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PALETTE = [
  'var(--ov-0, #c2410c)',
  'var(--ov-1, #166534)',
  'var(--ov-2, #0369a1)',
  'var(--ov-3, #854d0e)',
  'var(--ov-4, #7e22ce)',
];

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

/** Renders active pointers, pressure rings, centroid, and 2F+ RMS span overlay without reflowing. */
export function renderPointerOverlay(
  svg: SVGSVGElement,
  width: number,
  height: number,
  contacts: readonly DirectContact[],
): void {
  svg.replaceChildren();
  if (contacts.length === 0 || width <= 0 || height <= 0) return;

  svg.setAttribute('viewBox', `0 0 ${Math.max(1, width)} ${Math.max(1, height)}`);

  let sx = 0;
  let sy = 0;
  for (const c of contacts) {
    sx += c.x;
    sy += c.y;
  }
  const cx = sx / contacts.length;
  const cy = sy / contacts.length;

  if (contacts.length >= 2) {
    let spp = 0;
    for (const c of contacts) {
      const dx = c.x - cx;
      const dy = c.y - cy;
      spp += dx * dx + dy * dy;
      svg.appendChild(
        svgEl('line', {
          x1: cx,
          y1: cy,
          x2: c.x,
          y2: c.y,
          stroke: 'currentColor',
          'stroke-opacity': 0.35,
          'stroke-dasharray': '4 4',
        }),
      );
    }
    const rmsRadius = Math.sqrt(spp / contacts.length);
    svg.appendChild(
      svgEl('circle', {
        cx,
        cy,
        r: Math.max(6, rmsRadius),
        fill: 'none',
        stroke: 'currentColor',
        'stroke-opacity': 0.28,
      }),
    );
  }

  svg.appendChild(
    svgEl('circle', {
      cx,
      cy,
      r: 4.5,
      fill: 'currentColor',
      'fill-opacity': 0.65,
    }),
  );

  for (const c of contacts) {
    const color = PALETTE[Math.abs(c.pointerId) % PALETTE.length] ?? 'var(--ov-2, #0369a1)';
    const radius = 16 + Math.min(1, Math.max(0, c.pressure)) * 12;
    svg.appendChild(
      svgEl('circle', {
        cx: c.x,
        cy: c.y,
        r: radius,
        fill: color,
        'fill-opacity': 0.2,
        stroke: color,
        'stroke-width': 2,
      }),
    );
    const label = svgEl('text', {
      x: c.x + radius + 6,
      y: c.y - 6,
      fill: 'currentColor',
      stroke: 'var(--stage-halo, transparent)',
      'stroke-width': 3,
      'stroke-linejoin': 'round',
      style: 'paint-order: stroke',
      'font-size': 11,
      'font-family': 'ui-monospace, monospace',
      'font-weight': 600,
    });
    label.textContent = `#${c.pointerId} ${c.deviceKind}`;
    svg.appendChild(label);
  }
}

export interface CardTransform {
  tx: number;
  ty: number;
  scale: number;
  rotDeg: number;
}

/** Drives smooth 3D-composited card transforms with @gestures/physics WWDC23 Spring return. */
export class TransformStageController {
  #card: HTMLElement;
  #metaEl: HTMLElement;
  #state: CardTransform = { tx: 0, ty: 0, scale: 1, rotDeg: 0 };
  #rafId: number | null = null;
  #reducedMotion = false;

  constructor(card: HTMLElement, metaEl: HTMLElement) {
    this.#card = card;
    this.#metaEl = metaEl;
    this.#paint();
  }

  get current(): Readonly<CardTransform> {
    return this.#state;
  }

  setReducedMotion(reduced: boolean): void {
    this.#reducedMotion = reduced;
  }

  stopSpring(): void {
    if (this.#rafId !== null) {
      cancelAnimationFrame(this.#rafId);
      this.#rafId = null;
    }
  }

  apply(patch: Partial<CardTransform>): void {
    this.stopSpring();
    if (patch.tx !== undefined) this.#state.tx = Math.max(-360, Math.min(360, patch.tx));
    if (patch.ty !== undefined) this.#state.ty = Math.max(-240, Math.min(240, patch.ty));
    if (patch.scale !== undefined) this.#state.scale = Math.max(0.35, Math.min(4, patch.scale));
    if (patch.rotDeg !== undefined) this.#state.rotDeg = patch.rotDeg;
    this.#paint();
  }

  springTo(target: CardTransform, vx = 0, vy = 0): void {
    this.stopSpring();
    const opts = { ...SPRING_SNAPPY, reducedMotion: this.#reducedMotion };
    const sx = new Spring({ ...opts, from: this.#state.tx, to: target.tx, velocity: vx });
    const sy = new Spring({ ...opts, from: this.#state.ty, to: target.ty, velocity: vy });
    const ss = new Spring({ ...opts, from: this.#state.scale, to: target.scale, precision: 1e-3, velocityPrecision: 1e-2 });
    const sr = new Spring({ ...opts, from: this.#state.rotDeg, to: target.rotDeg });

    const t0 = performance.now();
    const tick = (now: number) => {
      const elapsedMs = Math.max(0, now - t0);
      const rx = sx.evaluate(elapsedMs);
      const ry = sy.evaluate(elapsedMs);
      const rs = ss.evaluate(elapsedMs);
      const rr = sr.evaluate(elapsedMs);
      this.#state = { tx: rx.value, ty: ry.value, scale: rs.value, rotDeg: rr.value };
      this.#paint();
      if (rx.done && ry.done && rs.done && rr.done) {
        this.#rafId = null;
        return;
      }
      this.#rafId = requestAnimationFrame(tick);
    };
    this.#rafId = requestAnimationFrame(tick);
  }

  reset(animate = true): void {
    if (animate) this.springTo({ tx: 0, ty: 0, scale: 1, rotDeg: 0 });
    else this.apply({ tx: 0, ty: 0, scale: 1, rotDeg: 0 });
  }

  #paint(): void {
    const { tx, ty, scale, rotDeg } = this.#state;
    this.#card.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${scale.toFixed(3)}) rotate(${rotDeg.toFixed(1)}deg)`;
    this.#metaEl.textContent = `(${Math.round(tx)}, ${Math.round(ty)}) px · ${scale.toFixed(2)}× · ${rotDeg.toFixed(1)}°`;
  }
}

/** Progressive `document.ariaNotify` announcer with dual-slot polite live-region fallback. */
export function createPoliteAnnouncer(rawSlots: readonly (HTMLElement | null)[]): (message: string) => void {
  const slots = rawSlots.filter((el): el is HTMLElement => el !== null);
  let idx = 0;
  return (message: string) => {
    const docNotify = document as Document & { ariaNotify?: (msg: string, opts?: { priority?: string }) => void };
    if (typeof docNotify.ariaNotify === 'function') {
      try {
        docNotify.ariaNotify(message, { priority: 'normal' });
        return;
      } catch {
        // Fall through to dual-slot live region
      }
    }
    if (slots.length === 0) return;
    const slot = slots[idx % slots.length] as HTMLElement;
    const other = slots[(idx + 1) % slots.length];
    idx++;
    if (other && other !== slot) other.textContent = '';
    slot.textContent = message;
  };
}
