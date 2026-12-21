export function pe(
  type: string,
  init: PointerEventInit & {
    timeStamp?: number;
    altitudeAngle?: number;
    azimuthAngle?: number;
    persistentDeviceId?: number;
    coalesced?: PointerEvent[];
  } = {},
): PointerEvent {
  const { timeStamp, altitudeAngle, azimuthAngle, persistentDeviceId, coalesced, ...rest } = init;
  const ev = new PointerEvent(type, { bubbles: true, cancelable: true, ...rest });
  if (timeStamp !== undefined) Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
  if (altitudeAngle !== undefined) Object.defineProperty(ev, 'altitudeAngle', { value: altitudeAngle, configurable: true });
  if (azimuthAngle !== undefined) Object.defineProperty(ev, 'azimuthAngle', { value: azimuthAngle, configurable: true });
  if (persistentDeviceId !== undefined) {
    Object.defineProperty(ev, 'persistentDeviceId', { value: persistentDeviceId, configurable: true });
  }
  if (coalesced !== undefined) {
    Object.defineProperty(ev, 'getCoalescedEvents', { value: () => coalesced, configurable: true });
  }
  return ev;
}

export function touchPe(
  type: string,
  opts: PointerEventInit & { pointerId?: number; pointerType?: string } = {},
): PointerEvent {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: 'touch',
    buttons: 1,
    isPrimary: true,
    ...opts,
  });
}

export function makePointer(
  type: string,
  init: PointerEventInit & { timeStamp?: number; isTrusted?: boolean },
): PointerEvent {
  const { timeStamp, isTrusted, ...rest } = init;
  const ev = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true,
    buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
    button: 0,
    ...rest,
  });
  if (timeStamp !== undefined) Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
  if (isTrusted !== undefined) Object.defineProperty(ev, 'isTrusted', { value: isTrusted, configurable: true });
  return ev;
}

export function we(init: WheelEventInit & { timeStamp?: number; momentum?: unknown } = {}): WheelEvent {
  const { timeStamp, momentum, ...rest } = init;
  const ev = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...rest });
  if (init.ctrlKey !== undefined && ev.ctrlKey !== init.ctrlKey) {
    Object.defineProperty(ev, 'ctrlKey', { value: init.ctrlKey, configurable: true });
  }
  if (init.shiftKey !== undefined && ev.shiftKey !== init.shiftKey) {
    Object.defineProperty(ev, 'shiftKey', { value: init.shiftKey, configurable: true });
  }
  if (timeStamp !== undefined) Object.defineProperty(ev, 'timeStamp', { value: timeStamp, configurable: true });
  if (momentum !== undefined) Object.defineProperty(ev, 'momentum', { value: momentum, configurable: true });
  return ev;
}

export const makeWheel = we;
