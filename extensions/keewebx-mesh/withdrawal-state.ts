import { ownerTag, type ShareSource } from '@keewebx/sync/catalog';
import type { VaultState } from './store';

// Offline, paused, missing or unreadable grants are not proof of withdrawal.
// A different member stopping a separately linked copy has no authority here.
export async function withdrawnByOwner(source: ShareSource, record: VaultState) {
    for (const peer of record.peers) {
        if (peer.removed === true && source.owner === await ownerTag(peer, source.id)) return true;
    }
    return false;
}
