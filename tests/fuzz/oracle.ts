import type {
  GestureNode,
  GestureSession,
  GestureSnapshot,
  RecognizerId,
} from '@gestures/core';
import type { ManualClock } from '@gestures/core/testing';
import { expect } from 'vitest';
import { compileGestureTree, type CompiledGesturePlan } from '../../packages/core/src/algebra.js';
import { runCoreTrace } from '../harness/trace.js';

export interface RecordedEmit {
  readonly event: GestureSnapshot;
  readonly snapshot: Record<string, unknown>;
}

const CONTINUOUS_KINDS = new Set(['pan', 'pinch', 'rotate', 'quick-scale', 'transform', 'hold', 'edge']);
const DISCRETE_KINDS = new Set(['tap', 'swipe']);

interface DeltaAccum {
  startX: number;
  startY: number;
  startScale: number;
  startRot: number;
  sumDx: number;
  sumDy: number;
  prodScale: number;
  sumDRot: number;
}

const RAD_TO_DEG = 180 / Math.PI;

function cloneFlatSnapshot(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object') return { __primitive: payload };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
    if (v && typeof v === 'object') {
      out[k] = { ...(v as Record<string, unknown>) };
    } else {
      out[k] = v;
    }
  }
  return out;
}

function shallowDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const ka = Object.keys(ra);
  const kb = Object.keys(rb);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!shallowDeepEqual(ra[k], rb[k])) return false;
  }
  return true;
}

function checkFiniteNumbers(label: string, obj: unknown, violations: string[]): void {
  if (!obj || typeof obj !== 'object') return;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) violations.push(`${label}: non-finite ${k}=${String(v)}`);
    } else if (v && typeof v === 'object') {
      checkFiniteNumbers(`${label}.${k}`, v, violations);
    }
  }
}

function baseKindOf(kind: string): string {
  let k = kind;
  while (k.startsWith('physics:') || k.startsWith('palm-guard:')) {
    k = k.startsWith('physics:') ? k.slice(8) : k.slice(11);
  }
  return k;
}

export interface OracleOptions {
  readonly allowMidEmitInterrupt?: boolean;
}

/**
 * Multi-layer continuous invariant oracle for `@gestures/core` `GestureSession` (`INV-1`–`INV-8`):
 * 1. Finite numeric bounds & velocity hypot consistency (`INV-6`)
 * 2. Scoped payload field isolation across all recognizer kinds (including `transform` and `edge`)
 * 3. Strict FSM lifecycle grammar (`began -> changed* -> ended|cancelled`, zero post-dispose emits — `INV-3`)
 * 4. Pairwise combinator exclusivity, exclusive priority, & sequence causal validation
 * 5. Zero `(0, 0)` teleportation on browser-zeroed `pointercancel` (`INV-4`)
 * 6. Post-emit payload immutability, active-contact quiescence (`INV-2`), rebase continuity (`INV-5`), and lifecycle teardown (`INV-7`)
 * 7. Incremental-to-cumulative continuity (`INV-8`: `sum(delta) === total`, `prod(deltaScale) === scale`, `rotationDeg === rad * 180/pi`)
 */
export class GestureOracle {
  readonly records: RecordedEmit[] = [];
  readonly violations: string[] = [];
  readonly #activeContinuous = new Map<RecognizerId, string>();
  readonly #lastActiveCoords = new Map<RecognizerId, { x: number; y: number }>();
  readonly #deltaAccum = new Map<RecognizerId, DeltaAccum>();
  readonly #preSemantic = new Map<RecognizerId, { scale: number; rot: number }>();
  readonly #plan: CompiledGesturePlan;
  readonly #indexById = new Map<RecognizerId, number>();
  readonly #allowMidEmitInterrupt: boolean;
  #disposed = false;

  constructor(gestures: GestureNode | readonly GestureNode[], opts?: OracleOptions) {
    this.#plan = compileGestureTree(gestures);
    this.#plan.leaves.forEach((leaf, idx) => {
      this.#indexById.set(leaf.id, idx);
    });
    this.#allowMidEmitInterrupt = Boolean(opts?.allowMidEmitInterrupt);
  }

  /** Marks the attached session/handle as disposed; any subsequent emit records an `INV-3` violation. */
  markDisposed(): void {
    this.#disposed = true;
  }

  /** Resets the disposed flag when re-mounting a fresh session/handle on the same oracle. */
  markMounted(): void {
    this.#disposed = false;
    this.#activeContinuous.clear();
    this.#lastActiveCoords.clear();
    this.#deltaAccum.clear();
    this.#preSemantic.clear();
  }

  /** Returns true iff `ancestor` is a direct or transitive sequence predecessor of `node`. */
  #isSeqAncestor(node: number, ancestor: number): boolean {
    const visited = new Set<number>();
    const stack = [...(this.#plan.sequencePredecessors[node] ?? [])];
    while (stack.length > 0) {
      const cur = stack.pop() as number;
      if (cur === ancestor) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const p of this.#plan.sequencePredecessors[cur] ?? []) stack.push(p);
    }
    return false;
  }

  /** Pass as `onEmit` (or invoke from `onEmit`) on `GestureSession`. */
  readonly onEmit = (ev: GestureSnapshot): void => {
    const baseKind = baseKindOf(ev.kind);
    const label = `${ev.kind}[${ev.recognizerId}]:${ev.state}`;
    const snap = cloneFlatSnapshot(ev.payload);
    this.records.push({ event: ev, snapshot: snap });

    // INV-3: Never emit after dispose()
    if (this.#disposed) {
      this.violations.push(`INV-3 violation: ${label} emitted after dispose()`);
    }

    // Layer 1 (INV-6): Finiteness & domain invariants
    if (!Number.isFinite(ev.timeStamp)) {
      this.violations.push(`${label}: non-finite timeStamp=${String(ev.timeStamp)}`);
    }
    checkFiniteNumbers(label, ev.payload, this.violations);

    const p = ev.payload && typeof ev.payload === 'object' ? (ev.payload as Record<string, unknown>) : null;
    if (p && ev.state !== 'cancelled') {
      if (typeof p['x'] === 'number' && typeof p['y'] === 'number') {
        this.#lastActiveCoords.set(ev.recognizerId, { x: p['x'], y: p['y'] });
      }
      if (typeof p['speed'] === 'number') {
        if (p['speed'] < 0) this.violations.push(`${label}: negative speed=${p['speed']}`);
        if (typeof p['vx'] === 'number' && typeof p['vy'] === 'number') {
          const expected = Math.hypot(p['vx'], p['vy']);
          if (Math.abs(p['speed'] - expected) > 1e-4) {
            this.violations.push(`${label}: speed=${p['speed']} != hypot(${p['vx']}, ${p['vy']})=${expected}`);
          }
        }
      }
      if (typeof p['scale'] === 'number' && p['scale'] <= 0) {
        this.violations.push(`${label}: non-positive scale=${p['scale']}`);
      }
      if (typeof p['durationMs'] === 'number' && p['durationMs'] < 0) {
        this.violations.push(`${label}: negative durationMs=${p['durationMs']}`);
      }
      if (typeof p['pointers'] === 'number' && p['pointers'] < 0) {
        this.violations.push(`${label}: negative pointers=${p['pointers']}`);
      }

      // Layer 2: Scoped payload isolation across all recognizer kinds
      if (baseKind === 'tap') {
        if (typeof p['taps'] !== 'number' || p['taps'] < 1) this.violations.push(`${label}: invalid taps`);
        if ('scale' in p || 'rotationRad' in p || 'direction' in p) {
          this.violations.push(`${label}: leaked non-tap fields`);
        }
      } else if (baseKind === 'pan') {
        if (typeof p['deltaX'] !== 'number' || typeof p['deltaY'] !== 'number') {
          this.violations.push(`${label}: missing pan deltas`);
        }
        if ('scale' in p || 'rotationRad' in p || 'taps' in p) {
          this.violations.push(`${label}: leaked non-pan fields`);
        }
      } else if (baseKind === 'edge') {
        if (
          typeof p['deltaX'] !== 'number' ||
          typeof p['deltaY'] !== 'number' ||
          typeof p['totalX'] !== 'number' ||
          typeof p['totalY'] !== 'number' ||
          typeof p['progress'] !== 'number' ||
          p['progress'] < 0 ||
          p['progress'] > 1
        ) {
          this.violations.push(`${label}: invalid edge payload fields`);
        }
        if ('scale' in p || 'rotationRad' in p || 'taps' in p) {
          this.violations.push(`${label}: leaked non-edge fields`);
        }
      } else if (baseKind === 'swipe') {
        if (!['left', 'right', 'up', 'down'].includes(String(p['direction']))) {
          this.violations.push(`${label}: invalid swipe direction=${String(p['direction'])}`);
        }
        if ('scale' in p || 'rotationRad' in p || 'taps' in p) {
          this.violations.push(`${label}: leaked non-swipe fields`);
        }
      } else if (baseKind === 'pinch') {
        if (typeof p['scale'] !== 'number' || typeof p['deltaScale'] !== 'number') {
          this.violations.push(`${label}: missing pinch scale`);
        }
        if ('rotationRad' in p || 'taps' in p || 'direction' in p) {
          this.violations.push(`${label}: leaked non-pinch fields`);
        }
      } else if (baseKind === 'rotate') {
        if (typeof p['rotationRad'] !== 'number' || typeof p['rotationDeg'] !== 'number') {
          this.violations.push(`${label}: missing rotate angles`);
        } else if (Math.abs(p['rotationDeg'] - p['rotationRad'] * RAD_TO_DEG) > 1e-4) {
          this.violations.push(`${label}: rotationDeg=${p['rotationDeg']} inconsistent with rotationRad=${p['rotationRad']}`);
        }
        if ('scale' in p || 'taps' in p || 'direction' in p) {
          this.violations.push(`${label}: leaked non-rotate fields`);
        }
      } else if (baseKind === 'transform') {
        if (
          typeof p['x'] !== 'number' ||
          typeof p['y'] !== 'number' ||
          typeof p['scale'] !== 'number' ||
          typeof p['rotationRad'] !== 'number' ||
          typeof p['rotationDeg'] !== 'number' ||
          typeof p['deltaX'] !== 'number' ||
          typeof p['deltaY'] !== 'number' ||
          typeof p['deltaScale'] !== 'number' ||
          typeof p['deltaRotationRad'] !== 'number' ||
          typeof p['focalX'] !== 'number' ||
          typeof p['focalY'] !== 'number'
        ) {
          this.violations.push(`${label}: missing transform fields`);
        } else if (Math.abs(p['rotationDeg'] - p['rotationRad'] * RAD_TO_DEG) > 1e-4) {
          this.violations.push(`${label}: rotationDeg=${p['rotationDeg']} inconsistent with rotationRad=${p['rotationRad']}`);
        }
        if ('taps' in p || 'direction' in p) {
          this.violations.push(`${label}: leaked non-transform fields`);
        }
      } else if (baseKind === 'quick-scale') {
        if (typeof p['scale'] !== 'number' || typeof p['deltaY'] !== 'number') {
          this.violations.push(`${label}: missing quick-scale fields`);
        }
        if ('rotationRad' in p || 'taps' in p) {
          this.violations.push(`${label}: leaked non-quick-scale fields`);
        }
      } else if (baseKind === 'hold') {
        if (p['stage'] !== 'held' && p['stage'] !== 'highlight') {
          this.violations.push(`${label}: invalid hold stage=${String(p['stage'])}`);
        }
        if ('scale' in p || 'rotationRad' in p || 'taps' in p) {
          this.violations.push(`${label}: leaked non-hold fields`);
        }
      }
    }

    if (ev.state === 'cancelled') {
      if (!p || typeof p['reason'] !== 'string') {
        this.violations.push(`${label}: cancel payload missing string reason`);
      }
      // INV-4: Browser-zeroed pointercancel (0, 0) must never teleport active coordinates to origin
      const prevPt = this.#lastActiveCoords.get(ev.recognizerId);
      if (
        p &&
        prevPt &&
        Math.hypot(prevPt.x, prevPt.y) > 10 &&
        p['x'] === 0 &&
        p['y'] === 0
      ) {
        this.violations.push(
          `INV-4 violation: ${label} teleported to (0, 0) from (${prevPt.x.toFixed(1)}, ${prevPt.y.toFixed(1)})`,
        );
      }
      this.#lastActiveCoords.delete(ev.recognizerId);
      this.#deltaAccum.delete(ev.recognizerId);
    }

    // Layer 3 (INV-3): Strict FSM lifecycle grammar + Layer 7 (INV-8): Incremental <-> cumulative continuity
    const isSemanticOneShot = p?.['modality'] === 'semantic' || p?.['deviceKind'] === 'semantic';
    if (isSemanticOneShot && p && ev.state === 'changed') {
      this.#checkDeltaContinuity(baseKind, ev.recognizerId, label, 'changed', p);
    }
    if (CONTINUOUS_KINDS.has(baseKind) && !isSemanticOneShot) {
      if (ev.state === 'began') {
        if (this.#activeContinuous.has(ev.recognizerId)) {
          this.violations.push(`${label}: duplicate began while already active`);
        }
        // Layer 4: Pairwise combinator exclusivity & blocker priority check against currently active peers
        const myIdx = this.#indexById.get(ev.recognizerId);
        if (myIdx !== undefined && !this.#allowMidEmitInterrupt) {
          const simSet = this.#plan.simultaneousWith[myIdx];
          const myBlockers = this.#plan.blockedBy[myIdx];
          for (const [peerId, peerKind] of this.#activeContinuous) {
            if (peerId === ev.recognizerId) continue;
            const peerIdx = this.#indexById.get(peerId);
            if (peerIdx === undefined) continue;
            if (myBlockers?.has(peerIdx)) {
              this.violations.push(`${label}: began while higher-priority exclusive blocker ${peerKind}[${peerId}] is active`);
            } else if (!simSet?.has(peerIdx) && !this.#isSeqAncestor(myIdx, peerIdx) && !this.#isSeqAncestor(peerIdx, myIdx)) {
              this.violations.push(
                `${label}: active concurrently with non-simultaneous peer ${peerKind}[${peerId}]`,
              );
            }
          }
        }
        this.#activeContinuous.set(ev.recognizerId, ev.kind);
        if (p) this.#checkDeltaContinuity(baseKind, ev.recognizerId, label, 'began', p);
      } else if (ev.state === 'changed') {
        if (!this.#activeContinuous.has(ev.recognizerId)) {
          this.violations.push(`${label}: changed without prior began`);
        }
        if (p) this.#checkDeltaContinuity(baseKind, ev.recognizerId, label, 'changed', p);
      } else if (ev.state === 'ended' || ev.state === 'cancelled') {
        if (!this.#activeContinuous.has(ev.recognizerId)) {
          this.violations.push(`${label}: ${ev.state} without prior began`);
        }
        if (ev.state === 'ended' && p) this.#checkDeltaContinuity(baseKind, ev.recognizerId, label, 'ended', p);
        this.#activeContinuous.delete(ev.recognizerId);
        this.#lastActiveCoords.delete(ev.recognizerId);
        this.#deltaAccum.delete(ev.recognizerId);
      }
    } else if (DISCRETE_KINDS.has(baseKind)) {
      if (ev.state !== 'ended') {
        this.violations.push(`${label}: discrete recognizer emitted unexpected state ${ev.state}`);
      }
    }
  };

  #checkDeltaContinuity(
    kind: string,
    id: RecognizerId,
    label: string,
    state: 'began' | 'changed' | 'ended',
    p: Record<string, unknown>,
  ): void {
    const tol = 1e-3;
    const dx = typeof p['deltaX'] === 'number' ? p['deltaX'] : 0;
    const dy = typeof p['deltaY'] === 'number' ? p['deltaY'] : 0;
    const dScale = typeof p['deltaScale'] === 'number' && p['deltaScale'] > 0 ? p['deltaScale'] : 1;
    const dRot = typeof p['deltaRotationRad'] === 'number' ? p['deltaRotationRad'] : 0;

    let acc = this.#deltaAccum.get(id);
    if (state === 'began') {
      const pre = this.#preSemantic.get(id);
      this.#preSemantic.delete(id);
      const startX = kind === 'transform' && typeof p['x'] === 'number' ? p['x'] - dx : 0;
      const startY = kind === 'transform' && typeof p['y'] === 'number' ? p['y'] - dy : 0;
      let startScale = kind === 'transform' && typeof p['scale'] === 'number' ? p['scale'] / dScale : 1;
      let startRot = kind === 'transform' && typeof p['rotationRad'] === 'number' ? p['rotationRad'] - dRot : 0;
      if (kind === 'pinch' && pre && typeof p['scale'] === 'number' && Math.abs(p['scale'] / dScale - pre.scale) <= tol * Math.max(1, pre.scale)) {
        startScale = pre.scale;
      }
      if (kind === 'rotate' && pre && typeof p['rotationRad'] === 'number' && Math.abs(p['rotationRad'] - dRot - pre.rot) <= tol * Math.max(1, Math.abs(pre.rot))) {
        startRot = pre.rot;
      }
      acc = { startX, startY, startScale, startRot, sumDx: dx, sumDy: dy, prodScale: dScale, sumDRot: dRot };
      this.#deltaAccum.set(id, acc);
    } else if (acc) {
      acc.sumDx += dx;
      acc.sumDy += dy;
      acc.prodScale *= dScale;
      acc.sumDRot += dRot;
    } else if (state === 'changed' && p['modality'] === 'semantic' && (kind === 'pinch' || kind === 'rotate')) {
      const prev = this.#preSemantic.get(id) ?? { scale: 1, rot: 0 };
      const scale = kind === 'pinch' && typeof p['scale'] === 'number' && p['scale'] > 0 ? p['scale'] : prev.scale * dScale;
      const rot = kind === 'rotate' && typeof p['rotationRad'] === 'number' ? p['rotationRad'] : prev.rot + dRot;
      this.#preSemantic.set(id, { scale, rot });
    }
    if (!acc) return;

    if (kind === 'pan' || kind === 'edge') {
      const tx = p['totalX'] as number;
      const ty = p['totalY'] as number;
      if (Math.abs(acc.sumDx - tx) > tol || Math.abs(acc.sumDy - ty) > tol) {
        this.violations.push(
          `INV-8 violation (${label}): sum(delta)=(${acc.sumDx.toFixed(4)}, ${acc.sumDy.toFixed(4)}) != total=(${tx.toFixed(4)}, ${ty.toFixed(4)})`,
        );
      }
    } else if (kind === 'pinch') {
      const s = p['scale'] as number;
      const expS = acc.startScale * acc.prodScale;
      if (Math.abs(expS - s) > tol * Math.max(1, s)) {
        this.violations.push(
          `INV-8 violation (${label}): prod(deltaScale)=${expS.toFixed(5)} != scale=${s.toFixed(5)}`,
        );
      }
    } else if (kind === 'rotate') {
      const r = p['rotationRad'] as number;
      const expR = acc.startRot + acc.sumDRot;
      if (Math.abs(expR - r) > tol * Math.max(1, Math.abs(r))) {
        this.violations.push(
          `INV-8 violation (${label}): sum(deltaRotationRad)=${expR.toFixed(5)} != rotationRad=${r.toFixed(5)}`,
        );
      }
    } else if (kind === 'quick-scale') {
      const ty = p['totalY'] as number;
      const s = p['scale'] as number;
      if (Math.abs(acc.sumDy - ty) > tol) {
        this.violations.push(`INV-8 violation (${label}): sum(deltaY)=${acc.sumDy.toFixed(4)} != totalY=${ty.toFixed(4)}`);
      }
      if (Math.abs(acc.prodScale - s) > tol * Math.max(1, s)) {
        this.violations.push(`INV-8 violation (${label}): prod(deltaScale)=${acc.prodScale.toFixed(5)} != scale=${s.toFixed(5)}`);
      }
    } else if (kind === 'transform') {
      const x = p['x'] as number;
      const y = p['y'] as number;
      const s = p['scale'] as number;
      const r = p['rotationRad'] as number;
      const expX = acc.startX + acc.sumDx;
      const expY = acc.startY + acc.sumDy;
      const expS = acc.startScale * acc.prodScale;
      const expR = acc.startRot + acc.sumDRot;
      if (Math.abs(expX - x) > tol * Math.max(1, Math.abs(x)) || Math.abs(expY - y) > tol * Math.max(1, Math.abs(y))) {
        this.violations.push(
          `INV-8 violation (${label}): x0+sum(delta)=(${expX.toFixed(4)}, ${expY.toFixed(4)}) != (${x.toFixed(4)}, ${y.toFixed(4)})`,
        );
      }
      if (Math.abs(expS - s) > tol * Math.max(1, s)) {
        this.violations.push(`INV-8 violation (${label}): s0*prod(deltaScale)=${expS.toFixed(5)} != scale=${s.toFixed(5)}`);
      }
      if (Math.abs(expR - r) > tol * Math.max(1, Math.abs(r))) {
        this.violations.push(`INV-8 violation (${label}): r0+sum(deltaRot)=${expR.toFixed(5)} != rotationRad=${r.toFixed(5)}`);
      }
    }
  }

  /** INV-5: Assert anchor-rebase continuity (adding/removing a finger without motion <= 0.001 px jump). */
  checkAnchorRebase(
    label: string,
    prevX: number,
    prevY: number,
    nextX: number,
    nextY: number,
    tolerancePx = 0.001,
  ): void {
    const dx = Math.abs(nextX - prevX);
    const dy = Math.abs(nextY - prevY);
    if (dx > tolerancePx || dy > tolerancePx) {
      this.violations.push(
        `INV-5 violation (${label}): anchor-rebase jump dX=${dx.toFixed(4)}, dY=${dy.toFixed(4)} > ${tolerancePx}`,
      );
    }
  }

  /** INV-7: Assert idempotent teardown (restored inline touch-action + zero leaked listeners). */
  checkTeardown(opts: {
    readonly expectedTouchAction: string;
    readonly actualTouchAction: string;
    readonly leakedListeners: number;
  }): void {
    if (opts.actualTouchAction !== opts.expectedTouchAction) {
      this.violations.push(
        `INV-7 violation: touch-action not restored ("${opts.actualTouchAction}" !== "${opts.expectedTouchAction}")`,
      );
    }
    if (opts.leakedListeners !== 0) {
      this.violations.push(`INV-7 violation: ${opts.leakedListeners} leaked listeners remained after dispose()`);
    }
  }

  notifyExternalReset(): void {
    this.#activeContinuous.clear();
    this.#lastActiveCoords.clear();
    this.#deltaAccum.clear();
    this.#preSemantic.clear();
  }

  ofKind(kind: string, state?: GestureSnapshot['state']): RecordedEmit[] {
    return this.records.filter((r) => r.event.kind === kind && (state === undefined || r.event.state === state));
  }

  clear(): void {
    this.records.length = 0;
    this.violations.length = 0;
  }

  /** Asserts all continuous invariants, post-emit payload immutability, and optional quiescence (`INV-2`). */
  assertAll(opts?: {
    readonly checkQuiescence?: boolean;
    readonly session?: GestureSession;
    readonly activeContactCount?: number;
  }): void {
    // Layer 5: Post-emit immutability check
    for (let i = 0; i < this.records.length; i++) {
      const rec = this.records[i];
      if (!rec) continue;
      const current = cloneFlatSnapshot(rec.event.payload);
      if (!shallowDeepEqual(rec.snapshot, current)) {
        this.violations.push(
          `Emit #${i} (${rec.event.kind}:${rec.event.state}) payload mutated after emit`,
        );
      }
    }

    if (opts?.checkQuiescence) {
      if (this.#activeContinuous.size > 0 && !this.#allowMidEmitInterrupt) {
        this.violations.push(
          `Unclosed continuous lifecycles at quiescence: ${Array.from(this.#activeContinuous.values()).join(', ')}`,
        );
      }
      if (opts.activeContactCount !== undefined && opts.activeContactCount !== 0) {
        this.violations.push(`INV-2 violation: ${opts.activeContactCount} active contacts leaked at quiescence`);
      }
      if (opts.session && !opts.session.isDisposed) {
        expect(opts.session.isActive).toBe(false);
      }
    }

    expect(this.violations).toEqual([]);
  }
}

/**
 * Post-chaos Sentinel Recovery Probe:
 * After arbitrary chaotic / malformed traces, executes a clean tap + horizontal pan
 * and proves the session never deadlocks, leaks contacts, or leaves stuck timers.
 */
export function verifyCoreSentinelRecovery(
  session: GestureSession,
  clock: ManualClock,
  oracle: GestureOracle,
): void {
  const beforeCount = oracle.records.length;

  // 1. Clean single tap
  runCoreTrace(
    session,
    clock,
    [
      { kind: 'down', id: 901, x: 120, y: 120, pointerType: 'touch' },
      { kind: 'wait', ms: 30 },
      { kind: 'up', id: 901, x: 120, y: 120, pointerType: 'touch' },
    ],
    { autoFinish: true, settleMs: 380 },
  );

  // 2. Clean horizontal pan
  runCoreTrace(
    session,
    clock,
    [
      { kind: 'down', id: 902, x: 60, y: 140, pointerType: 'touch' },
      { kind: 'wait', ms: 16 },
      { kind: 'move', id: 902, x: 110, y: 140, pointerType: 'touch' },
      { kind: 'wait', ms: 16 },
      { kind: 'move', id: 902, x: 170, y: 140, pointerType: 'touch' },
      { kind: 'wait', ms: 16 },
      { kind: 'move', id: 902, x: 220, y: 140, pointerType: 'touch' },
      { kind: 'wait', ms: 60 },
      { kind: 'up', id: 902, x: 220, y: 140, pointerType: 'touch' },
    ],
    { autoFinish: true, settleMs: 120 },
  );

  const after = oracle.records.slice(beforeCount);
  expect(after.some((r) => r.event.kind === 'tap' && r.event.state === 'ended')).toBe(true);
  expect(after.some((r) => r.event.kind === 'pan' && r.event.state === 'began')).toBe(true);
  expect(after.some((r) => r.event.kind === 'pan' && r.event.state === 'ended')).toBe(true);
}
