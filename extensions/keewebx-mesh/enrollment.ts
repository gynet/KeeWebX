import { vaultRoot } from 'app/vault-sync-host';
import { offerId, ownerTag, type ShareSource } from '@keewebx/sync/catalog';
import { check, encode, hash, nonce } from '@keewebx/crypto';
import type { FileModel } from 'models/file-model';
import { receivedStatusKey, vaultStateKey } from './records';
import type { Operation } from './revisions/transaction';
import { grantSecret, removalId, withdrawalKey, withdrawals, type Device, type Peer, type VaultState, type Withdrawals } from './store';

export const scope = (file: FileModel) => hash(encode('vault', vaultRoot(file)).buffer);

// Only the live import owns this snapshot. Do not add it to the file's
// persistent provenance or pass internal grant data through the host API.
const requests = new WeakMap<ShareSource, Withdrawals>();

export async function prepareImport(device: Device, id: string): Promise<ShareSource> {
    const [owner, snapshot] = await Promise.all([ownerTag(device, id), withdrawals(device.key)]);
    const source = { id, owner };
    requests.set(source, snapshot);
    return source;
}

// The owner can stop sharing between the download and the first unlock.
// Read the marker in the enrollment transaction. Its request callback runs
// after update() queues the initial record, but before that write can commit.
export function trackImportedPeer(store: IDBObjectStore, read: Operation<void>['read'], fileId: string,
    record: VaultState, peer: Peer, source: ShareSource) {
    const vault = peer.scope;
    check(vault, 'missing scope');
    peer.source = { id: source.id, owner: source.owner };
    const before = requests.get(source)?.get(vault);
    read(store.get(withdrawalKey(peer.key)), (history?: Withdrawals) => {
        const stopped = history?.get(vault) !== before;
        store.put(stopped, receivedStatusKey(fileId, source));
        if (!stopped) return;
        peer.paused = peer.removed = true;
        store.put(record, vaultStateKey(fileId));
    });
}

// A received vault is bound to the specific pairing and the decrypted root.
// Neither a matching filename nor a previous pairing with the same key suffices.
export async function sourceDevice(source: ShareSource, root: string, devices: Device[]) {
    for (const device of devices) {
        if (source.owner === await ownerTag(device, source.id) &&
            source.id === await offerId(device, root)) return device;
    }
    throw Error('stale offer');
}

export async function syncGrant(file: FileModel, device: Device) {
    const vault = await scope(file);
    return { key: device.key, name: device.name, scope: vault, secret: await grantSecret(vault, device.secret) };
}

export function enablePeer(record: VaultState, store: IDBObjectStore, grant: Awaited<ReturnType<typeof syncGrant>>): Peer {
    const existing = record.peers.find(peer => peer.key === grant.key);
    store.delete(removalId(grant.key, grant.scope));
    if (!existing) {
        const peer = { ...grant, grantId: nonce() };
        record.peers.push(peer);
        return peer;
    }
    check(existing.secret === grant.secret && (!existing.scope || existing.scope === grant.scope), 'invalid device');
    existing.scope = grant.scope;
    // Resuming here must not override a pause on the other device.
    if (existing.paused || existing.removed) {
        existing.awaitingConsent = true;
        existing.grantId = nonce();
    }
    delete existing.removed;
    delete existing.paused;
    return existing;
}

// This is a merge ancestor, not a receipt. A receipt still requires both
// devices to finish the authenticated exchange and commit that exact head.
export function seedBase(peer: Peer, bytes: ArrayBuffer, head: string) {
    check(!peer.paused, 'paused');
    if (peer.head || peer.base || peer.pending || peer.confirmed) return;
    peer.head = head;
    peer.base = bytes;
}
