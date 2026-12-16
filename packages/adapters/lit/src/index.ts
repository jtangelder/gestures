import type { ReactiveController, ReactiveControllerHost } from 'lit';
import {
  attach,
  type AttachOptions,
  type GestureHandle,
  type UpdateAttachOptions,
} from '@gestures/dom';

export type { AttachOptions, GestureHandle, UpdateAttachOptions } from '@gestures/dom';

export type GestureLitHost = ReactiveControllerHost & Element;
export type LitSemanticAction = Parameters<GestureHandle['trigger']>[0];

/**
 * Lit 3 ReactiveController supporting Node 22+ SSR (`typeof window !== 'undefined' && typeof document !== 'undefined'`),
 * Shadow DOM lazy targets (`hostUpdated`), atomic DOM `moveBefore()` reparenting (`hostMoved` from
 * `connectedMoveCallback`), and cross-document adoption (`hostAdopted` from `adoptedCallback`, W119 / W121 / T78 / T80).
 */
export class GestureController implements ReactiveController {
  #host: GestureLitHost;
  #options: AttachOptions;
  #getTarget: (() => Element | null) | undefined;
  #handle: GestureHandle | null = null;
  #boundDoc: Document | null = null;

  constructor(host: GestureLitHost, options: AttachOptions, getTarget?: () => Element | null) {
    this.#host = host;
    this.#options = options;
    this.#getTarget = getTarget;
    host.addController(this);
  }

  get handle(): GestureHandle | null {
    return this.#handle;
  }

  #sync(): void {
    // W120: Strict browser environment check safe under Node 22+ SSR (where global navigator exists)
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const el = this.#getTarget ? this.#getTarget() : this.#host;
    if (!el || !el.ownerDocument?.defaultView) {
      if (this.#handle) {
        this.#handle.dispose();
        this.#handle = null;
        this.#boundDoc = null;
      }
      return;
    }
    if (this.#handle && !this.#handle.isDisposed && this.#handle.element === el) {
      if (el.ownerDocument !== this.#boundDoc) {
        this.#boundDoc = el.ownerDocument;
        this.#handle.adopt();
      }
      return;
    }
    this.#handle?.dispose();
    this.#handle = attach(el, this.#options);
    this.#boundDoc = el.ownerDocument;
  }

  hostConnected(): void {
    this.#sync();
  }

  hostUpdated(): void {
    this.#sync();
  }

  /**
   * Call from the host element's `connectedMoveCallback()` when atomically reparented via `Element.moveBefore()`.
   * Preserves active gestures without teardown, adopting automatically if ownerDocument changed (W121 / T80).
   */
  hostMoved(): void {
    if (!this.#handle || this.#handle.isDisposed) {
      this.#sync();
      return;
    }
    const el = this.#handle.element;
    if (el.ownerDocument && el.ownerDocument !== this.#boundDoc) {
      this.#boundDoc = el.ownerDocument;
      this.#handle.adopt();
    }
  }

  /**
   * Call from the host element's `adoptedCallback()` after `document.adoptNode()` moves the element into
   * another window/iframe/Document PiP realm (W119 / T78).
   */
  hostAdopted(): void {
    if (!this.#handle || this.#handle.isDisposed) {
      this.#sync();
      return;
    }
    this.#boundDoc = this.#handle.element.ownerDocument ?? null;
    this.#handle.adopt();
  }

  hostDisconnected(): void {
    // Preserve active gesture if host was atomically moved via moveBefore() and remains connected
    if (this.#host.isConnected) return;
    this.#handle?.dispose();
    this.#handle = null;
    this.#boundDoc = null;
  }

  update(patch: UpdateAttachOptions): void {
    this.#options = { ...this.#options, ...patch };
    if (this.#handle && !this.#handle.isDisposed) {
      this.#handle.update(patch);
    }
  }

  trigger(action: LitSemanticAction): void {
    this.#handle?.trigger(action);
  }

  dispose(): void {
    this.#handle?.dispose();
    this.#handle = null;
    this.#boundDoc = null;
  }
}
