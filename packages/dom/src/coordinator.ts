import type { ContactEpoch, SurfaceId } from '@gestures/core';
import { flatParent } from './sensor-state.js';

export type OwnershipState =
  | 'observing'
  | 'waiting-barrier'
  | 'claimed'
  | 'denied'
  | 'yielded'
  | 'preempted';

export interface SurfaceCallbacks {
  readonly onDeny: (epoch: ContactEpoch) => void;
  readonly onPreempt: (epoch: ContactEpoch) => void;
  readonly onYieldReceive:
    | ((unconsumedDx: number, unconsumedDy: number, timeStamp?: number, isTrusted?: boolean) => boolean)
    | ((unconsumedDx: number, unconsumedDy: number, timeStamp?: number, isTrusted?: boolean) => void);
}

interface SurfaceEntry {
  readonly id: SurfaceId;
  readonly el: Element;
  readonly cb: SurfaceCallbacks;
}

interface EpochRecord {
  owner: SurfaceId | null;
  ownerMinContacts: number;
  states: Map<SurfaceId, OwnershipState>;
  barriers: Set<SurfaceId>;
}

const MAX_EPOCHS = 64;

function findOwnedEntry(entries: ReadonlySet<SurfaceEntry>, owner: SurfaceId | null): SurfaceEntry | undefined {
  for (const candidate of entries) {
    if (owner === candidate.id) return candidate;
  }
  return undefined;
}

function hasThirdPartyBarrier(barriers: ReadonlySet<SurfaceId>, ownerId: SurfaceId, ancestorId: SurfaceId): boolean {
  for (const b of barriers) {
    if (b !== ancestorId && b !== ownerId) return true;
  }
  return false;
}

/** Per-ownerDocument Transferable Ownership Coordinator (zero stopPropagation, GC-safe WeakRef surfaces, 64-epoch FIFO). */
export class DocumentCoordinator {
  #byEl = new WeakMap<Element, Set<SurfaceEntry>>();
  #byId = new Map<SurfaceId, WeakRef<SurfaceEntry>>();
  #epochs = new Map<ContactEpoch, EpochRecord>();
  #finalizer =
    typeof FinalizationRegistry === 'function'
      ? new FinalizationRegistry<SurfaceId>((id) => {
          if (!this.#byId.get(id)?.deref()) {
            this.#byId.delete(id);
            this.#purgeSurfaceFromEpochs(id);
          }
        })
      : null;

  get activeEpochCount(): number {
    return this.#epochs.size;
  }

  registerSurface(el: Element, id: SurfaceId, cb: SurfaceCallbacks): () => void {
    const entry: SurfaceEntry = { id, el, cb };
    let set = this.#byEl.get(el);
    if (!set) this.#byEl.set(el, (set = new Set()));
    set.add(entry);
    this.#byId.set(id, new WeakRef(entry));
    this.#finalizer?.register(entry, id, entry);

    let unregistered = false;
    return () => {
      if (unregistered) return;
      unregistered = true;
      this.#finalizer?.unregister(entry);
      const current = this.#byEl.get(el);
      if (current) {
        current.delete(entry);
        if (current.size === 0) this.#byEl.delete(el);
      }
      const live = this.#byId.get(id)?.deref();
      if (live === entry || live === undefined) {
        this.#byId.delete(id);
        this.#purgeSurfaceFromEpochs(id);
      }
    };
  }

  observe(epoch: ContactEpoch, id: SurfaceId): void {
    const rec = this.#ensureEpoch(epoch);
    if (!rec.states.has(id)) rec.states.set(id, 'observing');
  }

  /** Low-level capture barrier blocking competing claims on `epoch` until `releaseBarrier` (cancels blocked `coordinatorPlugin` surfaces). */
  registerBarrier(epoch: ContactEpoch, id: SurfaceId): void {
    const rec = this.#ensureEpoch(epoch);
    rec.barriers.add(id);
    if (!rec.states.has(id)) rec.states.set(id, 'observing');
  }

  releaseBarrier(epoch: ContactEpoch, id: SurfaceId): void {
    this.#epochs.get(epoch)?.barriers.delete(id);
  }

  /** Read-only pre-check for atomic multi-epoch claim loops (avoids partial onDeny side effects). */
  canClaim(epoch: ContactEpoch, id: SurfaceId, opts: { readonly minContacts?: number } = {}): boolean {
    const rec = this.#epochs.get(epoch);
    if (!rec) return true;
    for (const b of rec.barriers) {
      if (b !== id) return false;
    }
    if (rec.owner === null || rec.owner === id) return true;
    return (opts.minContacts ?? 1) >= 2 && rec.ownerMinContacts < 2;
  }

  claim(epoch: ContactEpoch, id: SurfaceId, opts: { readonly minContacts?: number } = {}): OwnershipState {
    const rec = this.#ensureEpoch(epoch);
    const minC = opts.minContacts ?? 1;

    // Check active barriers from other peers
    for (const b of rec.barriers) {
      if (b !== id) {
        if (rec.owner !== id) {
          rec.states.set(id, 'waiting-barrier');
          return 'waiting-barrier';
        }
        rec.ownerMinContacts = Math.max(rec.ownerMinContacts, minC);
        rec.states.set(id, 'claimed');
        this.#denyPeers(epoch, rec, id);
        return this.#epochs.get(epoch) === rec && rec.owner === id
          ? 'claimed'
          : (rec.states.get(id) ?? 'denied');
      }
    }

    if (rec.owner === id) {
      rec.ownerMinContacts = Math.max(rec.ownerMinContacts, minC);
      return 'claimed';
    }

    let preemptedOwner: SurfaceId | null = null;
    if (rec.owner !== null) {
      // 1F -> 2F subtree escalation preempts the existing 1F owner.
      if (minC >= 2 && rec.ownerMinContacts < 2) {
        preemptedOwner = rec.owner;
        rec.states.set(preemptedOwner, 'preempted');
      } else {
        rec.states.set(id, 'denied');
        return 'denied';
      }
    }

    // Commit ownership BEFORE invoking re-entrant onPreempt/onDeny callbacks so synchronous dispose/leaveEpoch
    // inside a callback cannot be overwritten and resurrected.
    rec.owner = id;
    rec.ownerMinContacts = minC;
    rec.states.set(id, 'claimed');
    if (preemptedOwner !== null) {
      this.#getEntry(preemptedOwner)?.cb.onPreempt(epoch);
    }
    this.#denyPeers(epoch, rec, id);
    return this.#epochs.get(epoch) === rec && rec.owner === id
      ? 'claimed'
      : (rec.states.get(id) ?? 'denied');
  }

  #denyPeers(epoch: ContactEpoch, rec: EpochRecord, ownerId: SurfaceId): void {
    if (this.#epochs.get(epoch) !== rec || rec.owner !== ownerId) return;
    const peersToDeny: SurfaceId[] = [];
    for (const [peerId, st] of rec.states) {
      if (peerId !== ownerId && (st === 'observing' || st === 'waiting-barrier')) {
        peersToDeny.push(peerId);
      }
    }
    for (const peerId of peersToDeny) {
      if (this.#epochs.get(epoch) !== rec || rec.owner !== ownerId) break;
      const cur = rec.states.get(peerId);
      if (cur !== 'observing' && cur !== 'waiting-barrier') continue;
      rec.states.set(peerId, 'denied');
      this.#getEntry(peerId)?.cb.onDeny(epoch);
    }
  }

  #transferSecondaryEpochs(primaryEpoch: ContactEpoch, fromId: SurfaceId, ancId: SurfaceId): void {
    // Atomically transfer any secondary epochs owned by fromId where the accepting ancestor participates
    this.#epochs.forEach((otherRec, otherEpoch) => {
      if (otherEpoch === primaryEpoch || otherRec.owner !== fromId) return;
      if (!otherRec.states.has(ancId) || hasThirdPartyBarrier(otherRec.barriers, fromId, ancId)) return;
      otherRec.states.set(fromId, 'yielded');
      otherRec.owner = ancId;
      otherRec.ownerMinContacts = Math.min(otherRec.ownerMinContacts, 1);
      otherRec.states.set(ancId, 'claimed');
    });
  }

  yieldBoundary(
    epoch: ContactEpoch,
    fromEl: Element,
    unconsumedDx: number,
    unconsumedDy: number,
    timeStamp?: number,
    isTrusted?: boolean,
    fromId?: SurfaceId,
  ): boolean {
    const rec = this.#epochs.get(epoch);
    const fromEntries = this.#byEl.get(fromEl);
    if (!rec || !fromEntries) return false;

    const fromEntry = findOwnedEntry(fromEntries, fromId !== undefined ? (rec.owner === fromId ? fromId : null) : rec.owner);
    if (!fromEntry) return false;

    for (let cur = flatParent(fromEl); cur; cur = flatParent(cur)) {
      const ancSet = this.#byEl.get(cur);
      if (!ancSet) continue;

      for (const anc of ancSet) {
        const prevAncState = rec.states.get(anc.id);
        if (!prevAncState || prevAncState === 'claimed' || prevAncState === 'yielded') continue;
        if (hasThirdPartyBarrier(rec.barriers, fromEntry.id, anc.id)) continue;

        const prevOwner = rec.owner;
        const prevMin = rec.ownerMinContacts;
        const prevFromState = rec.states.get(fromEntry.id);
        rec.states.set(fromEntry.id, 'yielded');
        rec.owner = anc.id;
        // Reset ownerMinContacts to 1 so a yielded ancestor can still be escalated by 2F gestures
        rec.ownerMinContacts = Math.min(rec.ownerMinContacts, 1);
        rec.states.set(anc.id, 'claimed');
        const accepted = anc.cb.onYieldReceive(unconsumedDx, unconsumedDy, timeStamp, isTrusted);
        if (accepted === false) {
          if (this.#epochs.get(epoch) === rec && rec.owner === anc.id) {
            rec.owner = prevOwner;
            rec.ownerMinContacts = prevMin;
            if (prevFromState !== undefined) rec.states.set(fromEntry.id, prevFromState);
            rec.states.set(anc.id, prevAncState);
          }
          continue;
        }
        if (this.#epochs.get(epoch) === rec && rec.owner === anc.id) {
          this.#transferSecondaryEpochs(epoch, fromEntry.id, anc.id);
        }
        return true;
      }
    }
    return false;
  }

  /** Removes a single surface from an epoch, reaping the epoch record once no surfaces remain. */
  leaveEpoch(epoch: ContactEpoch, id: SurfaceId): void {
    const rec = this.#epochs.get(epoch);
    if (!rec) return;
    rec.barriers.delete(id);
    rec.states.delete(id);
    if (rec.owner === id) {
      rec.owner = null;
      rec.ownerMinContacts = 0;
    }
    if (rec.states.size === 0 && rec.barriers.size === 0) this.#epochs.delete(epoch);
  }

  #getEntry(id: SurfaceId): SurfaceEntry | undefined {
    const entry = this.#byId.get(id)?.deref();
    if (!entry) this.#byId.delete(id);
    return entry;
  }

  #purgeSurfaceFromEpochs(id: SurfaceId): void {
    // Auto-release all pending barriers & claims held by a disposing/GC'd surface
    for (const epoch of this.#epochs.keys()) this.leaveEpoch(epoch, id);
  }

  #ensureEpoch(epoch: ContactEpoch): EpochRecord {
    let rec = this.#epochs.get(epoch);
    if (!rec) {
      if (this.#epochs.size >= MAX_EPOCHS) {
        const oldest = this.#epochs.keys().next().value;
        if (oldest !== undefined) this.#epochs.delete(oldest);
      }
      rec = { owner: null, ownerMinContacts: 0, states: new Map(), barriers: new Set() };
      this.#epochs.set(epoch, rec);
    }
    return rec;
  }
}

export function getDocumentCoordinator(doc: Document): DocumentCoordinator {
  const key = Symbol.for('@gestures/coord:v1');
  const host = doc as unknown as Record<symbol, DocumentCoordinator | undefined>;
  let coord = host[key];
  if (!coord) {
    coord = new DocumentCoordinator();
    host[key] = coord;
  }
  return coord;
}
