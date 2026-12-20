import { check, isDigest } from '@keewebx/crypto';
import { offerId } from '@keewebx/sync/catalog';
import type { Device, Peer, VaultState } from './store';
import { isRosterMember } from './device-groups';

interface Confirmation {
    head?: string;
    confirmed?: number;
}

export interface Recipient extends Confirmation {
    device: Device;
    id: string;
}

export interface Audience {
    ownerKey: string;
    members: Map<string, Confirmation & { admission?: string }>;
}

// A network membership never implies a vault grant. Project the *committed*
// per-recipient grants for this root, never manual links or received copies.
export async function vaultAudience(root: string, record: VaultState, directory: readonly Device[],
    live: (peer: Peer) => boolean): Promise<Recipient[]> {
    const grants = new Map(record.copyGrants?.filter(g => g.sync).map(g => [g.key, g.id]));
    const peers = new Map(record.peers.map(peer => [peer.key, peer]));
    const members: Recipient[] = [];
    for (const device of directory) {
        const id = grants.get(device.key);
        const peer = peers.get(device.key);
        if (!id || !isRosterMember(device) || !peer || peer.source || peer.removed || peer.paused ||
            peer.awaitingConsent || (device.key !== device.ownerKey && !isDigest(device.admission)) ||
            id !== await offerId(device, root)) continue;
        const member: Recipient = { device, id };
        // A seed/base exists before the first exchange. Only a committed
        // receipt from the current live editor grant proves a confirmed head.
        if (device.kind !== 'headless' && !peer.pending && peer.confirmed && isDigest(peer.head) && live(peer)) {
            member.head = peer.head;
            member.confirmed = peer.confirmed;
        }
        members.push(member);
    }
    return members;
}

// The envelope is scoped to the authenticated sender and recipient-specific
// offer ID. Names (including local aliases), file IDs and other grants stay local.
export function describeAudience(target: Device, members: readonly Recipient[]) {
    const rows = [];
    for (const { device, head, confirmed } of members) {
        if (target.key === device.key || device.networkId !== target.networkId || device.ownerKey !== target.ownerKey) continue;
        const admission = device.admission ?? null;
        rows.push(head && confirmed ? [device.key, admission, head, confirmed] : [device.key, admission]);
    }
    return JSON.stringify([target.ownerKey, rows]);
}

const decoder = new TextDecoder('utf-8', { fatal: true });
const deviceKey = (value: unknown): value is string => typeof value === 'string' && /^04[0-9a-f]{128}$/.test(value);

// Decode a complete replacement, never a patch. This also permits withdrawal
// of the last peer without giving a receiver access to any other vault.
export function readAudience(bytes: ArrayBuffer): Audience {
    let value: unknown;
    try { value = JSON.parse(decoder.decode(bytes)); }
    catch { throw Error('invalid vault report'); }
    check(Array.isArray(value) && value.length === 2 && deviceKey(value[0]), 'invalid vault report');
    const [ownerKey, rows] = value;
    check(Array.isArray(rows) && rows.length <= 64, 'invalid vault members');
    const members: Audience['members'] = new Map();
    for (const row of rows) {
        check(Array.isArray(row) && (row.length === 2 || row.length === 4), 'invalid vault member');
        const [key, admission, head, confirmed] = row;
        check(deviceKey(key) && !members.has(key) && (key === ownerKey ? admission === null : isDigest(admission)),
            'invalid member admission');
        if (row.length === 4) {
            check(isDigest(head) && Number.isSafeInteger(confirmed) && confirmed > 0 && confirmed <= 8.64e15,
                'invalid vault receipt');
        }
        members.set(key, { admission: admission ?? undefined, head, confirmed });
    }
    return { ownerKey, members };
}
