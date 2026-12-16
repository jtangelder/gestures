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
 * Lit 3 ReactiveController supporting SSR, Shadow DOM lazy targets (`hostUpdated`),
 * and atomic DOM `moveBefore()` reparenting.
 * Keeps active gestures alive if host remains connected during connectedMoveCallback.
 */
export class GestureController implements ReactiveController {
  #host: GestureLitHost;
  #options: AttachOptions;
  #getTarget: (() => Element | null) | undefined;
  #handle: GestureHandle | null = null;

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
    if (typeof document === 'undefined') return;
    const el = this.#getTarget ? this.#getTarget() : this.#host;
    if (!el || !el.ownerDocument) {
      if (this.#handle) {
        this.#handle.dispose();
        this.#handle = null;
      }
      return;
    }
    if (this.#handle && !this.#handle.isDisposed && this.#handle.element === el) return;
    this.#handle?.dispose();
    this.#handle = attach(el, this.#options);
  }

  hostConnected(): void {
    this.#sync();
  }

  hostUpdated(): void {
    this.#sync();
  }

  hostDisconnected(): void {
    // Preserve active gesture if host was atomically moved via moveBefore() and remains connected
    if (this.#host.isConnected) return;
    this.#handle?.dispose();
    this.#handle = null;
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
  }
}
