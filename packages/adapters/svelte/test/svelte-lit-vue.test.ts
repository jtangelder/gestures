// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { effectScope, ref as vueRef } from 'vue';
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
    dispose();
    expect(el.style.getPropertyValue('touch-action')).toBe('auto');
    el.remove();
  });

  it('T53: Vue vGesture directive stores handles in WeakMap and cleans up in beforeUnmount', () => {
    const el = document.createElement('div');
    el.style.setProperty('touch-action', 'manipulation', 'important');
    document.body.appendChild(el);

    const binding = { value: { sensors: [pointerSensor()], gestures: [pan({ axis: 'x' })] } } as Parameters<NonNullable<typeof vGesture.mounted>>[1];
    const vnode = {} as Parameters<NonNullable<typeof vGesture.mounted>>[2];
    vGesture.mounted?.(el, binding, vnode, null);
    expect(el.style.getPropertyValue('touch-action')).toBe('pan-y');

    vGesture.updated?.(
      el,
      { ...binding, value: { sensors: [pointerSensor()], gestures: [pan({ axis: 'both' })] } },
      vnode,
      vnode,
    );
    expect(el.style.getPropertyValue('touch-action')).toBe('none');

    vGesture.beforeUnmount?.(el, binding, vnode, null);
    expect(el.style.getPropertyValue('touch-action')).toBe('manipulation');
    expect(el.style.getPropertyPriority('touch-action')).toBe('important');

    // Vue composable inside effectScope cleans up with zero warnings
    const scope = effectScope();
    const r = vueRef<Element | null>(el);
    let getHandle: (() => { readonly isDisposed: boolean } | null) | undefined;
    scope.run(() => {
      getHandle = useVueGestures(r, () => ({ sensors: [pointerSensor()], gestures: [tap()] })).getHandle;
    });
    expect(getHandle?.()?.isDisposed).toBe(false);
    scope.stop();
    expect(getHandle?.()).toBeNull();
    el.remove();
  });

  it('Lit GestureController preserves active handle across moveBefore() and disposes on disconnect', () => {
    const host = document.createElement('div') as unknown as GestureLitHost & { addController(c: unknown): void };
    host.addController = () => {};
    document.body.appendChild(host);

    const hits: number[] = [];
    const ctrl = new GestureController(host, {
      sensors: [pointerSensor()],
      gestures: [tap({ onRecognize: (p) => hits.push(p.taps) })],
    });
    ctrl.hostConnected();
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
});
