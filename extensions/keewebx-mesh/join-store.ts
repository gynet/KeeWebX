import { check, isDigest, nonce } from '@keewebx/crypto';
import { isRosterMember } from './device-groups';
import { deviceNames } from './member-state';
import { maxRequestsPerMember, sameRequest, validateJoinRequest, type JoinEntry, type JoinRequest } from './join-request';
import { joinTransaction, type Device, type DeviceDirectory } from './store';

type Current = () => boolean;
interface StoredRequest extends JoinEntry {
    // A removed inviter cannot reuse a previous admission after rejoining.
    admission?: string;
    installed?: string;
    delivered?: true;
}

const updates = new EventTarget();
export function watchJoinRequests(listener: () => void) {
    updates.addEventListener('change', listener);
    return () => updates.removeEventListener('change', listener);
}

function matches({ network, devices }: DeviceDirectory, entry: StoredRequest) {
    const { request, role } = entry;
    const { applicantKey, networkId, ownerKey, inviterKey } = request;
    if (role === 'applicant') return network.phase === 'detached' && !devices.length;
    if (network.phase !== 'joined' || network.networkId !== networkId || network.ownerKey !== ownerKey) return false;
    const applicant = devices.find(device => device.key === applicantKey);
    if (role === 'inviter') return network.role === 'member' && !applicant &&
        devices.some(device => device.key === ownerKey && isRosterMember(device));
    if (role !== 'owner' || network.role !== 'owner') return false;
    if (entry.status === 'admitted') return !!applicant && !!entry.installed && applicant.admission === entry.installed;
    return !applicant && devices.some(device => device.key === inviterKey && isRosterMember(device) &&
        device.kind !== 'headless' && entry.admission && device.admission === entry.admission);
}

function read(records: unknown, directory: DeviceDirectory) {
    if (records === undefined) return [];
    check(Array.isArray(records), 'invalid request queue');
    return (records as StoredRequest[]).filter(entry => {
        const now = Date.now();
        if (entry.request.expiresAt <= now) return false;
        validateJoinRequest(entry.request, now);
        if (matches(directory, entry)) return true;
        // Retain a removal as a closed decision for the original invitation.
        // A late delivery cannot recreate a prompt after explicit removal.
        if (entry.role === 'owner' && entry.status === 'admitted' &&
            directory.network.role === 'owner' && entry.request.networkId === directory.network.networkId &&
            entry.request.ownerKey === directory.network.ownerKey) {
            entry.status = 'declined';
            entry.delivered = true;
            delete entry.installed;
            return true;
        }
        return false;
    });
}

type Update<T> = (queue: StoredRequest[], directory: DeviceDirectory, install: (device: Device) => void) => T;
async function update<T>(current: Current, change: Update<T>) {
    let changed = false;
    const result = await joinTransaction(current, (directory, records, install) => {
        const before = JSON.stringify(records ?? []);
        const queue = read(records, directory);
        const result = change(queue, directory, install);
        changed = before !== JSON.stringify(queue);
        return { result, records: changed ? queue : undefined };
    });
    if (changed) updates.dispatchEvent(new Event('change'));
    return result;
}

export function readJoinEntries({ includeDelivered = false } = {}): Promise<JoinEntry[]> {
    return update(() => true, queue => queue.filter(entry => includeDelivered || !entry.delivered));
}

function unique(queue: StoredRequest[], request: JoinRequest) {
    const active = queue.filter(entry => !entry.delivered);
    check(queue.length < 256 && active.length < 16 &&
        active.filter(entry => entry.request.inviterKey === request.inviterKey).length < maxRequestsPerMember &&
        !queue.some(entry => entry.request.secret === request.secret ||
            (entry.request.applicantKey === request.applicantKey && entry.status !== 'declined')), 'duplicate or full queue');
}

export function saveJoinRequest(request: JoinRequest, local: string, current: Current) {
    return update(current, (queue, directory) => {
        validateJoinRequest(request);
        const applying = request.applicantKey === local;
        check(applying ? queue.length === 0 : request.inviterKey === local, 'wrong endpoint');
        const entry: StoredRequest = { role: applying ? 'applicant' : 'inviter', request, status: 'pending' };
        check(matches(directory, entry), 'stale membership');
        unique(queue, request);
        queue.push(entry);
    });
}

function isCurrentPeer(directory: DeviceDirectory, peer: Device, key: string) {
    return peer.key === key && directory.devices.some(device => device.key === key && device.secret === peer.secret &&
        device.admission === peer.admission && device.kind !== 'headless' && isRosterMember(device) &&
        device.networkId === directory.network.networkId && device.ownerKey === directory.network.ownerKey);
}

export function receiveJoinRequest(request: JoinRequest, peer: Device, current: Current): Promise<JoinEntry['status']> {
    return update(current, (queue, directory) => {
        validateJoinRequest(request);
        check(isCurrentPeer(directory, peer, request.inviterKey), 'stale inviter');
        const existing = queue.find(entry => entry.request.secret === request.secret);
        if (existing) {
            check(existing.role === 'owner' && sameRequest(existing.request, request), 'request changed');
            return existing.status;
        }
        const entry: StoredRequest = { role: 'owner', request, status: 'pending', admission: peer.admission };
        check(matches(directory, entry), 'stale membership');
        unique(queue, request);
        queue.push(entry);
        return entry.status;
    });
}

export function acknowledgeJoinRequest(secret: string, status: JoinEntry['status'], peer: Device, current: Current) {
    return update(current, (queue, directory) => {
        const entry = queue.find(item => item.request.secret === secret && item.role === 'inviter');
        if (!entry) return;
        check(isCurrentPeer(directory, peer, entry.request.ownerKey), 'stale owner');
        if (entry.status !== 'pending' && entry.status !== 'delivered') return;
        entry.status = status === 'approved' || status === 'admitted' ? 'approved' :
            status === 'declined' ? 'declined' : 'delivered';
    });
}

function requireEntry(queue: StoredRequest[], entry: JoinEntry) {
    const saved = queue.find(item => item.role === entry.role && sameRequest(entry.request, item.request));
    check(saved && !saved.delivered, 'stale join request');
    return saved;
}

export function decideJoin(entry: JoinEntry, approve: boolean, current: Current) {
    return update(current, queue => {
        const saved = requireEntry(queue, entry);
        check(saved.role === 'owner' && saved.status === 'pending', 'not awaiting approval');
        saved.status = approve ? 'approved' : 'declined';
    });
}

export function cancelJoin(entry: JoinEntry, current: Current) {
    return update(current, queue => {
        const saved = requireEntry(queue, entry);
        check(saved.role === 'applicant' || (saved.role === 'inviter' &&
            (saved.status === 'pending' || saved.status === 'declined')), 'cannot cancel');
        queue.splice(queue.indexOf(saved), 1);
    });
}

// Only called inside a direct channel pinned to both approved identities.
// The final device link is fresh, never the inviter's rendezvous secret.
export function admitApplicant(entry: JoinEntry, current: Current) {
    return update(current, (queue, { devices }, install) => {
        const saved = requireEntry(queue, entry);
        const { networkId, ownerKey, applicantKey, applicantName } = saved.request;
        check(saved.role === 'owner', 'not owner');
        if (saved.status === 'admitted') {
            const existing = devices.find(peer => peer.key === applicantKey && peer.admission === saved.installed);
            check(existing, 'admission removed');
            return existing.secret;
        }
        check(saved.status === 'approved', 'approval required');
        const secret = nonce(), admission = nonce();
        install({ networkId, ownerKey, key: applicantKey, secret, admission, roster: true, ...deviceNames('', applicantName) });
        saved.status = 'admitted';
        saved.installed = admission;
        return secret;
    });
}

export function receiveDecision(entry: JoinEntry, result: { secret: string; name: string } | undefined, current: Current) {
    return update(current, (queue, _, install) => {
        const saved = requireEntry(queue, entry);
        check(saved.role === 'applicant' && saved.status === 'pending', 'not waiting');
        if (!result) {
            saved.status = 'declined';
            return;
        }
        const { networkId, ownerKey, secret } = saved.request;
        check(isDigest(result.secret) && secret !== result.secret && networkId !== result.secret, 'invalid device link');
        install({ networkId, ownerKey, key: ownerKey, secret: result.secret, roster: true, ...deviceNames('', result.name) });
        queue.splice(queue.indexOf(saved), 1);
    });
}

// A delivery receipt stops retries. Keep the decision until expiry so a
// delayed request cannot prompt the owner for the same admission twice.
export function deliveredJoin(entry: JoinEntry, current: Current) {
    return update(current, queue => {
        const saved = requireEntry(queue, entry);
        check(saved.role === 'owner' && (saved.status === 'admitted' || saved.status === 'declined'), 'no decision');
        saved.delivered = true;
    });
}
