import { hash, isDigest, type Identity } from '@keewebx/crypto';
import type { Pair } from '@keewebx/p2p/pairing';
import { maxBytes } from '@keewebx/p2p/transport';
import { ownerTag, type Offer } from '@keewebx/sync/catalog';
import { revisionGraph, signRevision } from '@keewebx/sync/revision';
import { StorageError } from './errors';
import type { KdbxBackup } from './kdbx-backups';
import type { HeadlessStore } from './store';

type Delivery = 'saved' | 'unchanged';
const deliveries = new WeakMap<HeadlessStore, Map<string, Promise<Delivery>>>();

// A catalog transfer carries an encrypted copy without the sender's revision
// graph. Record a local observation under the paired owner's opaque offer ID.
export async function saveCatalogCopy(store: HeadlessStore, local: Identity, peer: Pair, offer: Offer,
    bytes: ArrayBuffer, current: () => void, backup?: KdbxBackup): Promise<Delivery> {
    current();
    if (!isDigest(offer.id) || !bytes.byteLength || bytes.byteLength > maxBytes) {
        throw new StorageError('invalid-snapshot');
    }
    const copy = bytes.slice(0);
    const { name, id } = offer;
    const key = peer.key;
    // Register before the first await. A replacement session can arrive
    // while the previous transfer is still resolving its owner or flushing.
    return serialCatalogWrite(store, key + '/' + id,
        async () => persist(store, local, await ownerTag(peer, id), name, copy, current, backup));
}

export async function serialCatalogWrite(store: HeadlessStore, lane: string, run: () => Promise<Delivery>) {
    const queue = deliveries.get(store) ?? new Map<string, Promise<Delivery>>();
    deliveries.set(store, queue);
    const previous = queue.get(lane);
    const pending = previous ? previous.then(run, run) : run();
    queue.set(lane, pending);
    try { return await pending; }
    finally { if (queue.get(lane) === pending) queue.delete(lane); }
}

export async function catalogHistory(store: HeadlessStore, local: Identity, vaultId: string, current: () => void) {
    current();
    const graph = await revisionGraph(vaultId, await store.list(vaultId), current);
    if (graph.missing.length) throw new StorageError('incomplete');
    if (graph.revisions.some(record => record.deviceId !== local.publicKey)) throw new StorageError('access-denied');
    if (graph.heads.length > 1 || graph.revisions.some(record => record.parents.length > 1)) {
        throw new StorageError('ambiguous');
    }
    return graph;
}

// An offline grant identifies content, never a storage key or a historical
// revision. The same provenance and single-head checks apply in both directions.
export async function readCatalogCopy(store: HeadlessStore, local: Identity, owner: Pair,
    sourceId: string, head: string, current: () => void) {
    const vaultId = await ownerTag(owner, sourceId);
    const graph = await catalogHistory(store, local, vaultId, current);
    const [latest] = graph.heads;
    if (!latest || graph.revisions.find(r => r.revisionId === latest)?.contentHash !== head) return;
    const snapshot = await store.read(vaultId, latest);
    current();
    if (!snapshot || snapshot.revision.revisionId !== latest || await hash(snapshot.bytes) !== head) return;
    current();
    return snapshot.bytes;
}

async function persist(store: HeadlessStore, local: Identity, vaultId: string, name: string, copy: ArrayBuffer,
    current: () => void, backup?: KdbxBackup): Promise<Delivery> {
    const graph = await catalogHistory(store, local, vaultId, current);

    async function matches(revisionId: string) {
        const stored = await store.read(vaultId, revisionId);
        current();
        if (!stored) throw new StorageError('integrity');
        return Buffer.from(stored.bytes).equals(Buffer.from(copy));
    }

    const [head] = graph.heads;
    const unchanged = head && await matches(head);
    if (!unchanged) {
        const revision = await signRevision(local, { vaultId, parents: graph.heads, timestamp: Date.now() }, copy);
        current();
        await store.putIfAbsent({ revision, bytes: copy }, current);
        current();
        if (!await matches(revision.revisionId)) throw new StorageError('integrity');
    }
    // A retry after a crash may already be in SQLite but missing on disk.
    await backup?.({ vaultId, name, bytes: copy, current,
        known: hash => graph.revisions.some(revision => revision.contentHash === hash) });
    current();
    return unchanged ? 'unchanged' : 'saved';
}
