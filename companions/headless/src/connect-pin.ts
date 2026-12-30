import { check, isDigest, type Identity } from '@keewebx/crypto';
import type { RosterPeer } from '@keewebx/mesh';
import { validateCatalogCopy } from '@keewebx/sync/catalog';
import { readCatalogCopy } from './catalog-backup';
import type { HeadlessStore } from './store';

interface Target {
    readonly networkId: string;
    readonly sourceId: string;
    readonly head: string;
}

/** Bind an offline fill to the current encrypted backup of the network owner.
 * The service supplies the authenticated owner pairing and live roster guard.
 * No KDBX data or store handles are returned to the client.
 */
export async function pinConnectBackup(store: HeadlessStore, local: Identity, owner: RosterPeer,
    target: Target, current: () => void): Promise<() => void> {
    const { networkId, sourceId, head } = target;
    const { key, secret } = owner;
    const node = local.publicKey;
    check(isDigest(networkId) && isDigest(sourceId) && isDigest(head) && isDigest(secret) &&
        /^04[0-9a-f]{128}$/.test(key) && key !== node && store.pinChanges && store.memberEdits,
        'Connect backup unavailable');

    // Take the fence before the first asynchronous read. A competing write,
    // including replacement followed by a return to identical bytes, expires it.
    const unchanged = store.pinChanges();
    let valid = true;
    const assertCurrent = () => {
        check(valid, 'Connect backup expired');
        try {
            const result: unknown = current();
            if (result instanceof Promise) void result.catch(() => {});
            check(result === undefined && owner.roster === true && owner.networkId === networkId &&
                owner.ownerKey === key && owner.key === key && owner.secret === secret &&
                owner.kind !== 'headless' && local.publicKey === node && target.networkId === networkId &&
                target.sourceId === sourceId && target.head === head, 'Connect backup expired');
            unchanged();
        } catch (error) {
            valid = false;
            throw error;
        }
    };
    assertCurrent();
    // A member may have published a newer edit or queued a competing branch.
    const source = { networkId, sourceId, node, owner: key };
    check(!store.memberEdits.tip(source, head) && !store.memberEdits.pending(source, head), 'Connect backup unavailable');
    const ciphertext = await readCatalogCopy(store, local, owner, sourceId, head, assertCurrent);
    check(ciphertext, 'Connect backup unavailable');
    validateCatalogCopy(ciphertext);
    assertCurrent();
    return assertCurrent;
}
