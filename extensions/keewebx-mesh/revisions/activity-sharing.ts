import { check, isDigest } from '@keewebx/crypto';
import { maxBytes } from '@keewebx/p2p/transport';
import { verifyRevision } from '@keewebx/sync/revision';
import type { Device, Peer, VaultState } from '../store';
import { isRosterMember } from '../device-groups';
import { activityByteLimit, activityLimit, type Activity } from './activity';

export function confirmedEditor(record: VaultState, device: Device, link: Peer, vaultId: string) {
    if (!isRosterMember(device) || device.kind === 'headless' || link.key !== device.key ||
        link.scope !== vaultId || !isDigest(link.grantId)) return;
    return record.peers.find(peer => peer.key === link.key && peer.secret === link.secret &&
        peer.scope === vaultId && peer.grantId === link.grantId && !peer.removed && !peer.paused &&
        !peer.pending && !peer.awaitingConsent && !!peer.confirmed && isDigest(peer.head));
}

export function canOfferHistory(record: VaultState, device: Device, link: Peer, offerId: string, vaultId: string) {
    const share = record.historyShare;
    const peer = confirmedEditor(record, device, link, vaultId);
    return !!share && share.vaultId === vaultId && share.networkId === device.networkId && isDigest(share.id) &&
        !!peer && !peer.source && isDigest(offerId) && !!record.copyGrants?.some(grant =>
            grant.key === device.key && grant.id === offerId && grant.sync);
}

// No local names, keys for IndexedDB or computed changes travel with the list.
// The owner supplies order. Only a verified origin supplies editor and edit time.
export function encodeHistory(vaultId: string, rows: readonly Activity[]): ArrayBuffer {
    return new TextEncoder().encode(JSON.stringify([1, vaultId, rows.map(row => [
        row.head, row.prior, row.size, row.recorded, row.kind === 'merge', row.origin ?? null
    ])])).buffer;
}

const decoder = new TextDecoder('utf-8', { fatal: true });
const validTime = (time: number) => Number.isSafeInteger(time) && time > 0 && time <= 8.64e15;

export async function decodeHistory(vaultId: string, confirmed: string, manifest: ArrayBuffer): Promise<Activity[]> {
    check(manifest.byteLength <= 65536, 'large history');
    let value: unknown;
    try { value = JSON.parse(decoder.decode(manifest)); }
    catch { throw Error('invalid history'); }
    check(Array.isArray(value) && value.length === 3 && value[0] === 1 && value[1] === vaultId &&
        isDigest(vaultId) && isDigest(confirmed), 'invalid history scope');
    const rows = value[2];
    check(Array.isArray(rows) && rows.length && rows.length <= activityLimit, 'invalid history length');
    const result: Activity[] = [];
    let total = 0, expected = confirmed;
    for (const row of rows) {
        check(Array.isArray(row) && row.length === 6, 'invalid history row');
        const [head, prior, size, recorded, merge, metadata] = row;
        check(head === expected && isDigest(prior) && prior !== head && validTime(recorded) &&
            typeof merge === 'boolean' && Number.isSafeInteger(size) && size > 0 && size <= maxBytes &&
            (total += size) <= activityByteLimit, 'invalid history predecessor');
        const origin = metadata === null ? undefined : await verifyRevision(vaultId, metadata);
        if (origin) check(origin.contentHash === head && validTime(origin.timestamp), 'wrong version author');
        result.push({ head, prior, size, recorded, kind: merge ? 'merge' : 'receive', origin });
        expected = prior;
    }
    return result;
}
