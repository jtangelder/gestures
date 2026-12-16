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
  readonly onYieldReceive: (unconsumedDx: number, unconsumedDy: number, timeStamp?: number, isTrusted?: boolean) => void;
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

const COORD_SYMBOL = Symbol.for('@gestures/coord:v1');
const MAX_EPOCHS = 64;

/** Per-ownerDocument Transferable Ownership Coordinator (zero stopPropagation, GC-safe WeakRef surfaces, 64-epoch LRU). */
export class DocumentCoordinator {
  #byEl = new WeakMap<Element, Set<SurfaceEntry>>();
  #byId = new Map<SurfaceId, WeakRef<SurfaceEntry>>();
  #epochs = new Map<ContactEpoch, EpochRecord>();
  #finalizer =
    typeof FinalizationRegistry === 'function'
      ? new FinalizationRegistry<SurfaceId>((id) => {
          this.#byId.delete(id);
          this.#purgeSurfaceFromEpochs(id);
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

    return () => {
      this.#finalizer?.unregister(entry);
      const current = this.#byEl.get(el);
      if (current) {
        current.delete(entry);
        if (current.size === 0) this.#byEl.delete(el);
      }
      this.#byId.delete(id);
      this.#purgeSurfaceFromEpochs(id);
    };
  }

  observe(epoch: ContactEpoch, id: SurfaceId): void {
    const rec = this.#ensureEpoch(epoch);
    if (!rec.states.has(id)) rec.states.set(id, 'observing');
  }

  registerBarrier(epoch: ContactEpoch, id: SurfaceId): void {
    const rec = this.#ensureEpoch(epoch);
    rec.barriers.add(id);
    if (!rec.states.has(id)) rec.states.set(id, 'observing');
  }

  releaseBarrier(epoch: ContactEpoch, id: SurfaceId): void {
    this.#epochs.get(epoch)?.barriers.delete(id);
  }

  claim(epoch: ContactEpoch, id: SurfaceId, opts: { readonly minContacts?: number } = {}): OwnershipState {
    const rec = this.#ensureEpoch(epoch);
    const minC = opts.minContacts ?? 1;

    // Check active barriers from other peers
    for (const b of rec.barriers) {
      if (b !== id) {
        rec.states.set(id, 'waiting-barrier');
        return 'waiting-barrier';
      }
    }

    if (rec.owner === id) return 'claimed';

    if (rec.owner !== null) {
      // 1F -> 2F subtree escalation preempts existing 1F owner cleanly!
      if (minC >= 2 && rec.ownerMinContacts < 2) {
        const prevOwner = rec.owner;
        rec.states.set(prevOwner, 'preempted');
        this.#getEntry(prevOwner)?.cb.onPreempt(epoch);
      } else {
        rec.states.set(id, 'denied');
        return 'denied';
      }
    }

    rec.owner = id;
    rec.ownerMinContacts = minC;
    rec.states.set(id, 'claimed');
    for (const [peerId, st] of rec.states) {
      if (peerId !== id && (st === 'observing' || st === 'waiting-barrier')) {
        rec.states.set(peerId, 'denied');
        this.#getEntry(peerId)?.cb.onDeny(epoch);
      }
    }
    return 'claimed';
  }

  yieldBoundary(
    epoch: ContactEpoch,
    fromEl: Element,
    unconsumedDx: number,
    unconsumedDy: number,
    timeStamp?: number,
    isTrusted?: boolean,
  ): boolean {
    const rec = this.#epochs.get(epoch);
    const fromEntries = this.#byEl.get(fromEl);
    if (!rec || !fromEntries) return false;
    let fromEntry: SurfaceEntry | undefined;
    for (const candidate of fromEntries) {
      if (rec.owner === candidate.id) {
        fromEntry = candidate;
        break;
      }
    }
    if (!fromEntry) return false;

    let cur = flatParent(fromEl);
    while (cur) {
      const ancSet = this.#byEl.get(cur);
      if (ancSet) {
        for (const anc of ancSet) {
          if (!rec.states.has(anc.id)) continue;
          const st = rec.states.get(anc.id);
          if (st === 'observing' || st === 'denied' || st === 'waiting-barrier') {
            rec.states.set(fromEntry.id, 'yielded');
            rec.owner = anc.id;
            rec.states.set(anc.id, 'claimed');
            anc.cb.onYieldReceive(unconsumedDx, unconsumedDy, timeStamp, isTrusted);
            return true;
          }
        }
      }
      cur = flatParent(cur);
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

  endEpoch(epoch: ContactEpoch): void {
    this.#epochs.delete(epoch);
  }

  #getEntry(id: SurfaceId): SurfaceEntry | undefined {
    const entry = this.#byId.get(id)?.deref();
    if (!entry) this.#byId.delete(id);
    return entry;
  }

  #purgeSurfaceFromEpochs(id: SurfaceId): void {
    // T51: Auto-release all pending barriers & claims held by a disposing/GC'd surface
    for (const [epoch, rec] of this.#epochs) {
      rec.barriers.delete(id);
      rec.states.delete(id);
      if (rec.owner === id) {
        rec.owner = null;
        rec.ownerMinContacts = 0;
      }
      if (rec.states.size === 0 && rec.barriers.size === 0) this.#epochs.delete(epoch);
    }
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
  const host = doc as unknown as Record<symbol, DocumentCoordinator | undefined>;
  let coord = host[COORD_SYMBOL];
  if (!coord) {
    coord = new DocumentCoordinator();
    host[COORD_SYMBOL] = coord;
  }
  return coord;
}
