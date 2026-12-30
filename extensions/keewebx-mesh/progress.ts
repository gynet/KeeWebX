import type { DisplayPresence, Presence } from './member-state';
import type { Device, Peer } from './store';
import type { OfflineOffer, OfflineVaults } from './offline-vaults';
import type { ReportedMember } from './vault-reports';
import { isRosterMember, sameLink } from './device-groups';

export type Receipt = Pick<Peer, 'name' | 'key' | 'head' | 'pendingHead' | 'paused' | 'removed' | 'confirmed'> &
    Pick<Device, 'kind' | 'reportedForm'> & { pending: boolean; editor?: boolean };
export type ConnectionState = 'waiting' | 'syncing' | 'confirmed' | 'review' | 'failed';

// Presence and two-way sync receipts cannot attest to a copy stored on a node.
export function backupState(ready: boolean, current: boolean, confirmed: boolean) {
    if (!ready) return 'unsaved';
    return current && confirmed ? 'confirmed' : 'unconfirmed';
}

// The node can hold an owner's published snapshot and a recipient's separate
// backup. A member receipt is scoped to the current offer and connection.
export function receivedBackupState(ready: boolean, status: Presence, head: string, offered: string | undefined,
    memberStatus: () => ReturnType<OfflineVaults['memberStatus']>) {
    if (!ready) return 'unsaved';
    if (status !== 'online' || !head || !offered) return 'unconfirmed';
    if (head === offered) return 'confirmed';
    return memberStatus() ?? 'different';
}

export interface BackupReceipt {
    key: string;
    name: string;
    status: DisplayPresence;
    backup: ReturnType<typeof receivedBackupState>;
}

export function backupConfirmed(state: BackupReceipt['backup']) {
    return state === 'confirmed' || state === 'stored';
}

// A report from the original owner is read-only. It neither selects a new
// editor in this browser nor establishes a route for retrying sync.
export interface MemberReceipt extends Pick<Device, 'key' | 'name' | 'kind' | 'reportedForm'> {
    date?: Date;
    version?: 'same' | 'different';
}

// Use only the current node's offer for this recipient. The picker can hide
// an already-open vault and the source and recipient use different offer IDs.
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
        const editors = directory.filter(peer => offer.editors?.includes(peer.key) && peer.kind !== 'headless' &&
            isRosterMember(peer) && peer.networkId === owner.networkId && peer.ownerKey === owner.ownerKey &&
            peer.key !== owner.key && peer.key !== offer.grant.recipient);
        return [{ node, head: offer.grant.head, editors }];
    });
}

export function receivedMembers(reports: readonly ReportedMember[], peers: readonly Receipt[],
    backups: readonly { node: Device; head: string; editors?: readonly Device[] }[], head: string) {
    const known = new Set([...peers.map(peer => peer.key), ...backups.map(({ node }) => node.key)]);
    const members: MemberReceipt[] = [];
    const nodes: { node: Device; head?: string }[] = [...backups];
    for (const report of reports) {
        const { device, confirmed } = report;
        if (known.has(device.key)) continue;
        known.add(device.key);
        if (device.kind === 'headless') {
            // Only the node's own offer above can confirm a stored snapshot.
            nodes.push({ node: device });
            continue;
        }
        const { key, name, kind, reportedForm } = device;
        const date = report.head ? confirmationDate(confirmed) : undefined;
        const version = date && head ? report.head === head ? 'same' : 'different' : undefined;
        members.push({ key, name, kind, reportedForm, date, version });
    }
    // A node can identify other editors, but it cannot report their versions.
    // Keep these names out of both sides of the confirmation fraction.
    const presenceOnly: MemberReceipt[] = [];
    for (const backup of backups) {
        for (const { key, name, kind, reportedForm } of backup.editors ?? []) {
            if (known.has(key)) continue;
            known.add(key);
            presenceOnly.push({ key, name, kind, reportedForm });
        }
    }
    return { members, nodes, presenceOnly };
}

// A backup receipt can never satisfy (or block) a two-way sync. A legacy
// editor link on a node still needs its own row details for conflict review.
export function vaultDeviceProgress(selected: readonly Receipt[], confirmed: readonly Receipt[], nodes: readonly BackupReceipt[],
    members: readonly MemberReceipt[] = []) {
    const editors = new Map(selected.map(peer => [peer.key, peer]));
    const synced = new Set(confirmed);
    const backups = nodes.map(node => {
        const peer = editors.get(node.key);
        editors.delete(node.key);
        return { node, peer };
    });
    const peers = [...editors.values()];
    const confirmedCount = peers.filter(peer => synced.has(peer)).length +
        members.filter(member => member.version === 'same').length;
    const confirmedBackups = backups.filter(({ node }) => backupConfirmed(node.backup)).length;
    return { peers, backups, members, confirmedCount, total: peers.length + members.length, confirmedBackups };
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
