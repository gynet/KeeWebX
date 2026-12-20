import { isDigest } from '@keewebx/crypto';
import { maxRequestsPerMember, validateJoinRequest, type JoinEntry, type JoinRequest } from './join-request';
import { acknowledgeJoinRequest, readJoinEntries, receiveJoinRequest } from './join-store';
import type { Device, DeviceDirectory } from './store';

type Link = Pick<DeviceDirectory, 'network'> & { peer: Device };
type Status = 'delivered' | 'approved' | 'declined';
type Packet = { joinProtocol?: unknown; joinRequests?: unknown; joinReceipts?: unknown };

function role({ network, peer }: Link, local: string) {
    if (network.phase !== 'joined' || !network.ownerKey || !peer.roster || peer.kind === 'headless' ||
        peer.networkId !== network.networkId || peer.ownerKey !== network.ownerKey || peer.key === local) return;
    if (network.role === 'owner' && network.ownerKey === local && isDigest(peer.admission)) return 'owner';
    if (network.role === 'member' && network.ownerKey === peer.key) return 'inviter';
}

function matches(value: unknown, { network }: Link, inviter: string): value is JoinRequest {
    try { validateJoinRequest(value); }
    catch { return false; }
    return value.networkId === network.networkId && value.ownerKey === network.ownerKey && value.inviterKey === inviter;
}

function receipt(status: JoinEntry['status']): Status {
    if (status === 'declined') return status;
    return status === 'approved' || status === 'admitted' ? 'approved' : 'delivered';
}

// Scoped to a single authenticated catalog link. Only an owner advertises
// support. A member can reconnect and replay an unconfirmed delivery without
// exposing requests to the other recipients of the public roster.
export function joinForwarding(local: string, current: () => boolean) {
    let supported = false;
    const sent = new Map<string, JoinEntry['status']>();
    const saved = new Map<string, { status: Status; expiresAt: number; inviterKey: string; admission?: string }>();

    async function send(link: Link) {
        const endpoint = role(link, local);
        if (!endpoint || !current()) return;
        if (endpoint === 'owner') {
            // A decision can change after delivery. Only report requests
            // that this particular member submitted on the current link.
            if (saved.size) {
                const entries = await readJoinEntries({ includeDelivered: true }).catch(() => []);
                for (const { request, status, role } of entries) {
                    if (role !== 'owner' || !matches(request, link, link.peer.key)) continue;
                    const item = saved.get(request.secret);
                    if (item) item.status = receipt(status);
                }
            }
            const joinReceipts = [];
            for (const [secret, item] of saved) {
                if (Date.now() >= item.expiresAt) saved.delete(secret);
                else if (item.inviterKey === link.peer.key && item.admission === link.peer.admission) {
                    joinReceipts.push({ secret, status: item.status });
                }
            }
            if (!current()) return;
            return { joinProtocol: 1, joinReceipts: joinReceipts.length ? joinReceipts : undefined };
        }
        if (!supported) return;
        const entries = await readJoinEntries().catch(() => undefined);
        if (!entries || !current()) return;
        const joinRequests: JoinRequest[] = [];
        sent.clear();
        for (const { request, status, role } of entries) {
            if (role !== 'inviter' || (status !== 'pending' && status !== 'delivered') ||
                !matches(request, link, local) || sent.has(request.secret)) continue;
            sent.set(request.secret, status);
            joinRequests.push(request);
            if (joinRequests.length === maxRequestsPerMember) break;
        }
        if (joinRequests.length) return { joinRequests };
    }

    async function receive(link: Link, packet: Packet) {
        const endpoint = role(link, local);
        if (!endpoint || !current()) return false;
        const { peer } = link;
        if (endpoint === 'owner') {
            if (!Array.isArray(packet.joinRequests)) return false;
            const requests = packet.joinRequests.slice(0, maxRequestsPerMember);
            saved.clear();
            for (const request of requests) {
                if (!current() || !matches(request, link, peer.key) || saved.has(request.secret)) continue;
                try {
                    const status = await receiveJoinRequest(request, peer, current);
                    saved.set(request.secret, { status: receipt(status), expiresAt: request.expiresAt,
                        inviterKey: peer.key, admission: peer.admission });
                } catch { /* Keep an unsuccessful request unacknowledged without blocking the roster. */ }
            }
            return current() && saved.size > 0;
        }
        const advertised = packet.joinProtocol === 1;
        const ready = advertised && !supported;
        supported = advertised;
        if (supported && Array.isArray(packet.joinReceipts)) {
            for (const item of packet.joinReceipts.slice(0, maxRequestsPerMember)) {
                const previous = sent.get(item?.secret);
                if (!current() || (previous !== 'pending' && previous !== 'delivered')) continue;
                const { secret, status } = item;
                if (previous === status || (status !== 'delivered' && status !== 'approved' && status !== 'declined')) continue;
                try {
                    await acknowledgeJoinRequest(secret, status, peer, current);
                    sent.set(secret, status);
                } catch { /* A later synchronization can deliver the same receipt again. */ }
            }
        }
        return ready;
    }
    return { send, receive };
}
