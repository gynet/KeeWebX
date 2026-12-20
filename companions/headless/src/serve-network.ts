import { check } from '@keewebx/crypto';
import { applyOwnerTransfer, receiveRoster, verifyTransfer, type DeviceRoster, type RosterPeer } from '@keewebx/mesh';
import { storageError } from './errors';
import { watchOwnerRemoval } from './owner-removal';
import { rosterCheckpoint } from './roster-checkpoint';
import { servePeer, type PeerOptions } from './serve';

export class RemovedFromNetwork extends Error {}

/** Follow committed rosters only. Headless never initiates or accepts ownership. */
export async function serveNetwork(options: PeerOptions & { directory: string }) {
    const { directory, peer: initial, local, current, signal } = options;
    if (!initial.roster) return servePeer(options);
    check(initial.ownerKey === initial.key && initial.networkId, 'missing network owner');
    const networkId = initial.networkId;
    const checkpoint = await rosterCheckpoint(directory, initial, current);
    const previous = checkpoint.previous;
    if (previous && ('removed' in previous || previous.admission === null)) throw new RemovedFromNetwork();
    const saved = previous;
    let owner = saved?.handoff?.owner ?? initial;
    let devices: RosterPeer[] = [owner, ...(saved?.handoff?.members ?? [])];
    check(!devices.some(peer => peer.key === local.publicKey), 'invalid local peer');
    let transferred = !!saved?.handoff;
    let roster: DeviceRoster | undefined;

    const stop = new AbortController();
    const lifetime = AbortSignal.any([signal, stop.signal]);
    const changes = new EventTarget();
    const sessions = new Map<string, { peer: RosterPeer; controller: AbortController }>();
    const tasks = new Set<Promise<void>>();
    let notices: AbortController | undefined;
    let queue = Promise.resolve();

    function track(work: Promise<void>, active: AbortSignal) {
        const task = work.catch(error => { if (!active.aborted) stop.abort(error); })
            .finally(() => tasks.delete(task));
        tasks.add(task);
    }

    async function readUpdate(peer: RosterPeer, message: string, canTransferOwnership: boolean) {
        const pin = { ownerKey: owner.key, networkId };
        if (canTransferOwnership) {
            const packet = JSON.parse(message);
            if (packet?.ownership === 'commit') {
                if (packet.transfer?.offer?.from !== owner.key) return;
                if (packet.introductions !== undefined && peer.key !== owner.key) return;
                const transfer = await verifyTransfer(packet.transfer, pin, roster ?? saved);
                const target = transfer.next.ownerKey;
                if (target === local.publicKey || devices.some(p => p.key === target && p.kind === 'headless')) return;
                const next = applyOwnerTransfer(local.publicKey, devices, roster, transfer, packet.introductions);
                return next && { ...next, roster: transfer.next };
            }
            // Other ownership messages require a browser with a consenting user.
            if (packet?.ownership !== 'sync' || packet.ownerKey !== pin.ownerKey ||
                typeof packet.message !== 'string' || !packet.message) return;
            message = packet.message;
        }
        return receiveRoster(pin, local.publicKey, peer, devices, roster, message);
    }

    async function applyUpdate(key: string, active: AbortSignal, message: string, canTransferOwnership: boolean) {
        if (active.aborted) return;
        const peer = devices.find(device => device.key === key);
        if (!peer) return;
        const next = await readUpdate(peer, message, canTransferOwnership);
        if (!next || active.aborted) return;
        const { version, signature, ownerKey, members } = next.roster;
        if (saved && (version < saved.version || (version === saved.version && signature !== saved.signature))) return;
        const admission = members.find(member => member.key === local.publicKey)?.admission;
        const removed = next.removed || !admission || (saved && saved.admission !== admission);
        try {
            current();
            if (removed) {
                checkpoint.save({ version, signature, admission: null });
                return stop.abort(new RemovedFromNetwork());
            }

            const nextOwner = next.devices.find(device => device.key === ownerKey);
            check(nextOwner && nextOwner.kind !== 'headless' && nextOwner.key !== local.publicKey,
                'missing network owner');
            const changed = nextOwner.key !== owner.key;
            transferred ||= changed;
            // A late introduction can fill a missing binding even
            // when the public version has already been committed.
            if (transferred || version !== roster?.version) {
                checkpoint.save({ version, signature, admission, handoff: transferred ? {
                    owner: nextOwner, members: next.devices.filter(device => device.key !== ownerKey)
                } : undefined });
            }
            roster = next.roster;
            devices = next.devices;
            owner = nextOwner;
            if (changed) watchRemoval();
            reconcile(devices);
            changes.dispatchEvent(new Event('change'));
        } catch (error) {
            // A failed write must not leave the old directory serving backups.
            stop.abort(error);
            throw error;
        }
    }

    function catalogFor(key: string, active: AbortSignal) {
        return {
            changes,
            ownerTransfer: true,
            admitted: () => !!roster && !active.aborted,
            async send(canTransferOwnership: boolean) {
                if (active.aborted) return;
                const message = roster && key !== owner.key ? JSON.stringify({ roster }) : undefined;
                return canTransferOwnership ? JSON.stringify({
                    ownership: 'sync', ownerKey: owner.key, version: roster?.version ?? saved?.version ?? 0, message
                }) : message;
            },
            receive(message: string, canTransferOwnership: boolean) {
                // Resolve the peer inside the queue. A previous commit may have
                // changed its role without interrupting an ongoing backup.
                const work = queue.then(() => applyUpdate(key, active, message, canTransferOwnership));
                queue = work.catch(() => {});
                return work;
            }
        };
    }

    function reconcile(members: readonly RosterPeer[]) {
        const desired = new Map(members.filter(member => member.kind !== 'headless')
            .map(member => [member.key, member]));
        for (const [key, session] of sessions) {
            const { peer, controller } = session;
            const replacement = desired.get(key);
            // The owner has no member admission. Promotion and demotion
            // preserve the pairing, while readmission starts a new session.
            if (replacement && peer.secret === replacement.secret &&
                (peer.admission === replacement.admission || peer.ownerKey === key || replacement.ownerKey === key)) {
                session.peer = replacement;
                continue;
            }
            sessions.delete(key);
            controller.abort();
        }
        for (const [key, peer] of desired) {
            if (sessions.has(key)) continue;
            const controller = new AbortController();
            const active = AbortSignal.any([lifetime, controller.signal]);
            sessions.set(key, { peer, controller });
            track(servePeer({ ...options, peer, signal: active, roster: catalogFor(key, active) }), active);
        }
    }

    function watchRemoval() {
        notices?.abort();
        notices = new AbortController();
        const active = AbortSignal.any([lifetime, notices.signal]);
        // The owner can remove this admission before sending any roster.
        // Retire synchronously so a pending verification cannot undo removal.
        track(watchOwnerRemoval({ ...options, peer: owner, signal: active }, () => {
            active.throwIfAborted();
            current();
            try { checkpoint.save({ removed: true }); }
            catch (error) {
                const failure = storageError(error);
                stop.abort(failure);
                throw failure;
            }
            stop.abort(new RemovedFromNetwork());
        }), active);
    }

    try {
        if (lifetime.aborted) return;
        const stopped = new Promise<void>(resolve => lifetime.addEventListener('abort', () => resolve(), { once: true }));
        watchRemoval();
        // Bindings restored from disk are dormant until the owner supplies
        // a verified roster that still includes the saved local admission.
        reconcile([owner]);
        await stopped;
        if (stop.signal.aborted) throw stop.signal.reason;
    } finally {
        stop.abort();
        await Promise.allSettled([queue, ...tasks]);
    }
}
