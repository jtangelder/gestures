// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { effectScope, nextTick, ref as vueRef } from 'vue';
import { pointerSensor } from '@gestures/dom';
import { pan, tap } from '@gestures/recognizers';
import { GestureController, type GestureLitHost } from '../../lit/src/index.js';
import { createGestureAttachment, gestures } from '../../svelte/src/index.js';
import { useGestures as useVueGestures, vGesture } from '../../vue/src/index.js';

describe('Svelte, Vue & Lit adapters (Tasks 19–20)', () => {
  it('Svelte action & Svelte 5 attachment attach, update in place, and restore styles on destroy', () => {
    const el = document.createElement('div');
    el.style.touchAction = 'auto';
    document.body.appendChild(el);

    const action = gestures(el, { sensors: [pointerSensor()], gestures: [pan({ axis: 'x' })] });
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');

    action.update({ sensors: [pointerSensor()], gestures: [pan({ axis: 'both' })] });
    expect(el.style.getPropertyValue('touch-action')).toBe('none');

    action.destroy();
    expect(el.style.getPropertyValue('touch-action')).toBe('auto');

    const dispose = createGestureAttachment({ sensors: [pointerSensor()], gestures: [pan({ axis: 'y' })] })(el);
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-x');
    if (typeof dispose === 'function') dispose();
    expect(el.style.getPropertyValue('touch-action')).toBe('auto');

    // Reactive getter overload produces a Svelte 5 attachment via fromAction
    const reactiveAttachment = createGestureAttachment(() => ({ sensors: [pointerSensor()], gestures: [pan({ axis: 'x' })] }));
    expect(typeof reactiveAttachment).toBe('function');
    el.remove();
  });

  it('T53: Vue vGesture handles nullable values & oldValue bailout, and useGestures uses flush: post', async () => {
    const el = document.createElement('div');
    el.style.setProperty('touch-action', 'manipulation', 'important');
    document.body.appendChild(el);

    const optsX = { sensors: [pointerSensor()], gestures: [pan({ axis: 'x' })] };
    const binding = { value: optsX, oldValue: undefined } as unknown as Parameters<NonNullable<typeof vGesture.mounted>>[1];
    const vnode = {} as Parameters<NonNullable<typeof vGesture.mounted>>[2];

    // Mounting with null value is a clean no-op (no crash)
    vGesture.mounted?.(el, { ...binding, value: null }, vnode, null);
    expect(el.style.getPropertyValue('touch-action')).toBe('manipulation');

    vGesture.mounted?.(el, binding, vnode, null);
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');

    // Same reference oldValue === value bails out without redundant updates
    vGesture.updated?.(el, { ...binding, value: optsX, oldValue: optsX }, vnode, vnode);
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');

    vGesture.updated?.(
      el,
      { ...binding, value: { sensors: [pointerSensor()], gestures: [pan({ axis: 'both' })] }, oldValue: optsX },
      vnode,
      vnode,
    );
    expect(el.style.getPropertyValue('touch-action')).toBe('none');

    // Updating to null disposes & restores original style
    vGesture.updated?.(el, { ...binding, value: null, oldValue: optsX }, vnode, vnode);
    expect(el.style.getPropertyValue('touch-action')).toBe('manipulation');
    expect(el.style.getPropertyPriority('touch-action')).toBe('important');

    vGesture.beforeUnmount?.(el, binding, vnode, null);

    // Vue composable inside effectScope uses flush: 'post' (attaches after nextTick)
    const scope = effectScope();
    const r = vueRef<Element | null>(el);
    let getHandle: (() => { readonly isDisposed: boolean } | null) | undefined;
    scope.run(() => {
      getHandle = useVueGestures(r, () => ({ sensors: [pointerSensor()], gestures: [tap()] })).getHandle;
    });
    expect(getHandle?.()).toBeNull();
    await nextTick();
    expect(getHandle?.()?.isDisposed).toBe(false);
    scope.stop();
    expect(getHandle?.()).toBeNull();
    el.remove();
  });

  it('Lit GestureController preserves active handle across moveBefore(), attaches lazily in hostUpdated(), and disposes on disconnect', () => {
    const host = document.createElement('div') as unknown as GestureLitHost & { addController(c: unknown): void };
    host.addController = () => {};
    document.body.appendChild(host);

    const hits: number[] = [];
    let shadowTarget: HTMLDivElement | null = null;
    const ctrl = new GestureController(
      host,
      {
        sensors: [pointerSensor()],
        gestures: [tap({ onRecognize: (p) => hits.push(p.taps) })],
      },
      () => shadowTarget,
    );

    // Before Lit's first render, shadowTarget is null
    ctrl.hostConnected();
    expect(ctrl.handle).toBeNull();

    // First render creates shadow target -> hostUpdated() MUST attach!
    shadowTarget = document.createElement('div');
    host.appendChild(shadowTarget);
    ctrl.hostUpdated();
    const firstHandle = ctrl.handle;
    expect(firstHandle).not.toBeNull();

    // Atomic moveBefore() leaves host.isConnected === true -> handle stays alive!
    ctrl.hostDisconnected();
    expect(ctrl.handle).toBe(firstHandle);
    expect(ctrl.handle?.isDisposed).toBe(false);

    ctrl.trigger({ kind: 'semantic', action: 'tap', timeStamp: 10, isTrusted: true });
    expect(hits).toEqual([1]);

    // Real removal from DOM -> disposes cleanly!
    host.remove();
    ctrl.hostDisconnected();
    expect(firstHandle?.isDisposed).toBe(true);
    expect(ctrl.handle).toBeNull();
  });

  it('Round 2 (W119/W120/W121): Lit hostMoved()/hostAdopted(), Vue vGesture & Svelte gestures re-attach on AbortSignal change', () => {
    // 1. Svelte gestures() re-attaches when AbortSignal changes
    const sEl = document.createElement('div');
    document.body.appendChild(sEl);
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const sAct = gestures(sEl, { sensors: [pointerSensor()], gestures: [pan({ axis: 'x' })], signal: ac1.signal });
    expect(sEl.style.getPropertyValue('touch-action')).toBe('pan-y');
    sAct.update({ sensors: [pointerSensor()], gestures: [pan({ axis: 'both' })], signal: ac2.signal });
    // Aborting old ac1 MUST NOT dispose the new handle bound to ac2!
    ac1.abort();
    expect(sEl.style.getPropertyValue('touch-action')).toBe('none');
    ac2.abort();
    expect(sEl.style.getPropertyValue('touch-action')).toBe('');
    sAct.destroy();
    sEl.remove();

    // 2. Vue vGesture re-attaches when AbortSignal changes
    const vEl = document.createElement('div');
    document.body.appendChild(vEl);
    const vac1 = new AbortController();
    const vac2 = new AbortController();
    const vnode = {} as Parameters<NonNullable<typeof vGesture.mounted>>[2];
    const bindBase = { value: { sensors: [pointerSensor()], gestures: [pan({ axis: 'x' })], signal: vac1.signal }, oldValue: undefined } as unknown as Parameters<NonNullable<typeof vGesture.mounted>>[1];
    vGesture.mounted?.(vEl, bindBase, vnode, null);
    vGesture.updated?.(
      vEl,
      { ...bindBase, value: { sensors: [pointerSensor()], gestures: [pan({ axis: 'both' })], signal: vac2.signal }, oldValue: bindBase.value },
      vnode,
      vnode,
    );
    vac1.abort();
    expect(vEl.style.getPropertyValue('touch-action')).toBe('none');
    vac2.abort();
    expect(vEl.style.getPropertyValue('touch-action')).toBe('');
    vGesture.beforeUnmount?.(vEl, bindBase, vnode, null);
    vEl.remove();

    // 3. Lit GestureController hostMoved() & hostAdopted() preserve/adopt handle across realms
    const lHost = document.createElement('div') as unknown as GestureLitHost & { addController(c: unknown): void };
    lHost.addController = () => {};
    document.body.appendChild(lHost);
    const ctrl = new GestureController(lHost, { sensors: [pointerSensor()], gestures: [pan({ axis: 'x' })] });
    ctrl.hostConnected();
    const h = ctrl.handle;
    expect(h).not.toBeNull();
    ctrl.hostMoved();
    expect(ctrl.handle).toBe(h);
    expect(ctrl.handle?.isDisposed).toBe(false);

    const doc2 = document.implementation.createHTMLDocument('lit-adopt');
    doc2.adoptNode(lHost);
    doc2.body.appendChild(lHost);
    ctrl.hostAdopted();
    expect(ctrl.handle).toBe(h);
    expect(ctrl.handle?.isDisposed).toBe(false);
    ctrl.dispose();
  });
});
