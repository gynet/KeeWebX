import { check, isDigest } from '@keewebx/crypto';
import { vaultMembership, verifyDeviceRoster, type VerifiedMembership } from '@keewebx/mesh';
import { offerId, ownerTag, type ShareSource } from '@keewebx/sync/catalog';
import { isRosterMember, sameLink } from './device-groups';
import { grantSecret, type ConnectSnapshot, type Device, type VaultState } from './store';

interface Share {
    readonly device: Device;
    readonly grantId: string;
}

export interface ConnectProfile {
    readonly role: 'owner' | 'member';
    readonly networkId: string;
    readonly ownerKey: string;
    readonly revision: number;
    readonly rosterSignature: string;
    readonly membership?: VerifiedMembership;
    readonly nodes: Map<string, Device>;
    readonly shares: Map<string, Share>;
    readonly devices: readonly { readonly key: string }[];
}

// A valid signature alone is insufficient. Pin a two-way grant to the current
// KDBX root, pairing secret and direction. Manual links cannot authorize a fill.
export async function verifiedShare(record: VaultState, device: Device, vaultId: string, root: string, source?: ShareSource) {
    const peers = record.peers.filter(p => p.key === device.key);
    const [peer] = peers;
    if (peers.length !== 1 || !peer || peer.scope !== vaultId || !isDigest(peer.grantId) ||
        peer.paused || peer.removed || peer.awaitingConsent || peer.editor ||
        peer.secret !== await grantSecret(vaultId, device.secret)) return;
    const id = await offerId(device, root);
    if (source) {
        if (source.id !== id || source.owner !== await ownerTag(device, id) ||
            peer.source?.id !== source.id || peer.source.owner !== source.owner) return;
    } else if (peer.source || !record.copyGrants?.some(g => g.sync === true && g.key === device.key && g.id === id)) return;
    return { device, grantId: peer.grantId };
}

function permits(membership: VerifiedMembership | undefined, member: string) {
    // Any existing vault ACL is an additional ceiling. Its absence still
    // requires a separate signed Connect enrollment on both devices.
    if (!membership) return true;
    try {
        const guard = membership.guard(member);
        guard('read');
        guard('forward');
        return true;
    } catch { return false; }
}

export async function verifyConnectProfile(snapshot: ConnectSnapshot, vaultId: string, root: string,
    source?: ShareSource): Promise<ConnectProfile> {
    const { network, identity, devices, record, head } = snapshot;
    const { role, networkId, ownerKey, revision } = network;
    const local = identity.publicKey;
    check(network.phase === 'joined' && networkId && ownerKey && (role === 'owner' || role === 'member'),
        'Active Mesh required');
    check(role === 'owner' ? !source && local === ownerKey : !!source && local !== ownerKey,
        'Connect requires the original Mesh owner or their shared copy');
    const roster = await verifyDeviceRoster(snapshot.roster, { networkId, ownerKey });
    const admissions = new Map(roster.members.map(member => [member.key, member]));
    const self = admissions.get(local);
    check(role === 'owner' ? roster.version === revision : self && self.kind !== 'headless', 'Stale Connect roster');

    let membership: VerifiedMembership | undefined;
    if (head !== undefined) {
        check(head?.checkpoint && head.list, 'Missing vault membership');
        membership = await vaultMembership(vaultId, ownerKey, head.checkpoint).accept(head.list);
        check(membership.checkpoint.digest === head.checkpoint.digest, 'Changed vault membership');
    }
    const nodes = new Map<string, Device>();
    const shares = new Map<string, Share>();
    for (const device of devices) {
        if (!isRosterMember(device) || device.networkId !== networkId || device.ownerKey !== ownerKey ||
            device.key === local || !isDigest(device.secret)) continue;
        const member = admissions.get(device.key);
        if (device.key === ownerKey) {
            if (device.admission !== undefined || device.kind === 'headless') continue;
        } else if (!member || member.admission !== device.admission ||
            (member.kind === 'headless') !== (device.kind === 'headless')) continue;
        if (device.kind === 'headless') {
            nodes.set(device.key, device);
            continue;
        }
        if (role === 'member' && device.key !== ownerKey) continue;
        const memberKey = role === 'owner' ? device.key : local;
        if (!permits(membership, memberKey)) continue;
        const link = await verifiedShare(record, device, vaultId, root, source);
        if (link) shares.set(memberKey, link);
    }
    if (role === 'member') check(shares.has(local), 'No active shared copy');
    // Include every pinned device in the collision check, even if its local
    // introduction has not yet arrived or it cannot access this vault.
    const keys = new Set([...devices.map(d => d.key), ...admissions.keys(), ownerKey]);
    return {
        role, networkId, ownerKey, revision, rosterSignature: roster.signature, membership, nodes, shares,
        devices: Object.freeze([...keys].map(key => Object.freeze({ key })))
    };
}

export function assertSameProfile(before: ConnectProfile, after: ConnectProfile) {
    check(before.role === after.role && before.networkId === after.networkId && before.ownerKey === after.ownerKey &&
        before.revision === after.revision && before.rosterSignature === after.rosterSignature &&
        before.membership?.checkpoint.digest === after.membership?.checkpoint.digest &&
        before.devices.length === after.devices.length &&
        before.devices.every(d => after.devices.some(other => d.key === other.key)), 'Connect authority changed');
    for (const [key, device] of before.nodes) {
        const next = after.nodes.get(key);
        check(next && sameLink(device, next), 'Connect node changed');
    }
    for (const [key, link] of before.shares) {
        const next = after.shares.get(key);
        check(next && link.grantId === next.grantId && sameLink(link.device, next.device), 'Connect share changed');
    }
}
