import { asContactEpoch, type DirectContact, type DirectContactFrame } from '@gestures/core';
import { createDirectContact } from '@gestures/core/testing';

/** Creates a normalized DirectContact with compact test defaults (10x10 touch, no hardware pressure). */
export function makeContact(
  x: number,
  y: number,
  t: number,
  epoch = 1,
  overrides: Partial<DirectContact> = {},
): DirectContact {
  return createDirectContact({
    epoch: asContactEpoch(epoch),
    pointerId: epoch,
    isPrimary: epoch === 1,
    x,
    y,
    width: 10,
    height: 10,
    pressure: 0.5,
    hasPressure: false,
    timeStamp: t,
    ...overrides,
  });
}

/** Creates a DirectContactFrame defaulting `changed` and `coalesced` to `active`. */
export function makeDirectFrame(
  phase: DirectContactFrame['phase'],
  t: number,
  active: readonly DirectContact[],
  changed: readonly DirectContact[] = active,
  overrides: Partial<DirectContactFrame> = {},
): DirectContactFrame {
  return {
    kind: 'direct',
    phase,
    timeStamp: t,
    active,
    changed,
    coalesced: changed,
    predicted: [],
    isTrusted: true,
    modifiers: 0,
    ...overrides,
  };
}
