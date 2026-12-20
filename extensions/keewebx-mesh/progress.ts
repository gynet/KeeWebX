import type { Presence } from './member-state';
import type { Device, Peer } from './store';
import type { OfflineOffer } from './offline-vaults';
import { isRosterMember, sameLink } from './device-groups';

export type Receipt = Pick<Peer, 'name' | 'key' | 'head' | 'pendingHead' | 'paused' | 'removed' | 'confirmed'> &
    Pick<Device, 'kind' | 'reportedForm'> & { pending: boolean };
export type ConnectionState = 'waiting' | 'syncing' | 'confirmed' | 'review' | 'failed';

// Presence and two-way sync receipts cannot attest to a copy stored on a node.
export function backupState(ready: boolean, current: boolean, confirmed: boolean) {
    if (!ready) return 'unsaved';
    return current && confirmed ? 'confirmed' : 'unconfirmed';
}

export interface BackupReceipt {
    key: string;
    name: string;
    status: Presence;
    backup: ReturnType<typeof backupState> | 'different';
}

// The recipient never uploads this copy. Its evidence is the snapshot the
// node currently offers to this browser, even when the picker hides an
// already-open vault. The source and recipient use different offer IDs.
export function receivedBackups(id: string, owner: Device, directory: readonly Device[], offers: readonly OfflineOffer[]) {
    const reports = new Map<string, OfflineOffer>();
    for (const offer of offers) {
        const { grant } = offer;
        if (grant.id === id && grant.owner === owner.key && grant.networkId === owner.networkId &&
            sameLink(owner, offer.owner)) reports.set(grant.node, offer);
    }
    return directory.flatMap(node => {
        const offer = reports.get(node.key);
        if (!offer || node.kind !== 'headless' || !isRosterMember(node) || !sameLink(node, offer.node) ||
            node.networkId !== owner.networkId || node.ownerKey !== owner.ownerKey) return [];
        return [{ node, head: offer.grant.head }];
    });
}

// Count devices, not sessions. A legacy node can also have a separate editor
// link. Keep both outcomes on its row and require both receipts to count it.
export function vaultDeviceProgress(selected: readonly Receipt[], confirmed: readonly Receipt[], nodes: readonly BackupReceipt[]) {
    const editors = new Map(selected.map(peer => [peer.key, peer]));
    const synced = new Set(confirmed);
    const backups = nodes.map(node => {
        const peer = editors.get(node.key);
        editors.delete(node.key);
        return { node, peer };
    });
    const peers = [...editors.values()];
    const confirmedCount = peers.filter(peer => synced.has(peer)).length +
        backups.filter(({ node, peer }) => node.backup === 'confirmed' && (!peer || synced.has(peer))).length;
    return { peers, backups, confirmedCount, total: peers.length + backups.length };
}

export function confirmationDate(timestamp: number | undefined): Date | undefined {
    if (timestamp === undefined || timestamp <= 0 || !Number.isSafeInteger(timestamp)) return;
    const date = new Date(timestamp);
    return Number.isFinite(date.getTime()) ? date : undefined;
}

// A receipt is history. Only a live session that has confirmed this exact
// revision can count towards the current status.
export function progressFor(peers: readonly Receipt[], head: string, status: (peer: Receipt) => ConnectionState | undefined,
    sharing?: { backups: Pick<ReadonlySet<string>, 'has'>; linked: ReadonlySet<string> }) {
    const selected: Receipt[] = [];
    const confirmed: Receipt[] = [];
    const states = new Map<Receipt, ConnectionState | undefined>();
    const lastVersion = new Map<Receipt, 'same' | 'different'>();
    let synced = 0;
    let waiting = true;
    let reviewCount = 0;
    const branches = new Set<string>();
    let branchesKnown = true;
    for (const peer of peers) {
        if (peer.paused || peer.removed) continue;
        const state = peer.pending ? 'review' : status(peer);
        // Exclude only the editor link created by sharing with a node. A
        // legacy copy grant can coexist with an independent manual sync.
        if (sharing?.backups.has(peer.key) && sharing.linked.has(peer.key) && state !== 'review') continue;
        selected.push(peer);
        states.set(peer, state);
        if (state && state !== 'failed' && state !== 'waiting') waiting = false;
        if (state === 'review') {
            reviewCount++;
            if (peer.pending && peer.pendingHead) branches.add(peer.pendingHead);
            else branchesKnown = false;
        }
        if (!confirmationDate(peer.confirmed)) continue;
        synced++;
        if (!head || !peer.head) continue;
        const matches = peer.head === head;
        lastVersion.set(peer, matches ? 'same' : 'different');
        if (matches && state === 'confirmed') confirmed.push(peer);
    }
    // These are device counts. An absent confirmation does not imply a queued write.
    const awaiting = selected.length - reviewCount - confirmed.length;
    const branchCount = branchesKnown ? branches.size : undefined;
    return {
        selected, confirmed, waiting, synced, review: reviewCount > 0, reviewCount,
        branchCount, awaiting, states, lastVersion
    };
}
