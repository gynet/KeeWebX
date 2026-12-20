import { check } from '@keewebx/crypto';
import { receiveRoster, type DeviceRoster, type RosterPeer } from '@keewebx/mesh';
import { storageError } from './errors';
import { watchOwnerRemoval } from './owner-removal';
import { rosterCheckpoint } from './roster-checkpoint';
import { servePeer, type PeerOptions } from './serve';

export class RemovedFromNetwork extends Error {}

/** Keep the direct owner session independent of the temporary sessions that
 * it authorizes. A member may forward a new public list, never a ticket. */
export async function serveNetwork(options: PeerOptions & { directory: string }) {
    const { directory, peer: owner, local, current, signal } = options;
    if (!owner.roster) return servePeer(options);
    check(owner.ownerKey === owner.key && owner.networkId, 'missing network owner');
    const pin = { ownerKey: owner.key, networkId: owner.networkId };
    const checkpoint = await rosterCheckpoint(directory, owner, current);
    const saved = checkpoint.previous;
    if (saved && ('removed' in saved || saved.admission === null)) throw new RemovedFromNetwork();
    const floor = saved;

    const stop = new AbortController();
    const lifetime = AbortSignal.any([signal, stop.signal]);
    const changes = new EventTarget();
    const sessions = new Map<string, { peer: RosterPeer; controller: AbortController }>();
    const tasks = new Set<Promise<void>>();
    let roster: DeviceRoster | undefined;
    let queue = Promise.resolve();

    function catalogFor(peer: RosterPeer, active: AbortSignal) {
        return {
            changes,
            admitted: () => !!roster,
            async send() {
                if (roster && peer !== owner && !active.aborted) return JSON.stringify({ roster });
            },
            receive(message: string) {
                // Different data channels can deliver concurrently. Validate
                // against the last committed list, not an earlier snapshot.
                const work = queue.then(async () => {
                    if (active.aborted) return;
                    const members = [owner, ...Array.from(sessions.values(), session => session.peer)];
                    const next = await receiveRoster(pin, local.publicKey, peer, members, roster, message);
                    if (!next || active.aborted) return;
                    const { version, signature } = next.roster;
                    if (floor && (version < floor.version || (version === floor.version && signature !== floor.signature))) return;
                    const localAdmission = next.roster.members.find(member => member.key === local.publicKey)?.admission;
                    const admission = next.removed || (floor && floor.admission !== localAdmission) ? null : localAdmission ?? null;
                    try {
                        current();
                        if (version !== roster?.version || !admission) {
                            checkpoint.save({ version, signature, admission });
                        }
                        if (!admission) return stop.abort(new RemovedFromNetwork());
                        roster = next.roster;
                        reconcile(next.devices);
                        changes.dispatchEvent(new Event('change'));
                    } catch (error) {
                        // Never keep serving the old set after failing to
                        // persist a verified removal.
                        stop.abort(error);
                        throw error;
                    }
                });
                queue = work.catch(() => {});
                return work;
            }
        };
    }

    function reconcile(members: readonly RosterPeer[]) {
        const desired = new Map(members.filter(member => member.key !== owner.key && member.kind !== 'headless')
            .map(member => [member.key, member]));
        for (const [key, { peer, controller }] of sessions) {
            const replacement = desired.get(key);
            if (replacement && peer.admission === replacement.admission && peer.secret === replacement.secret) continue;
            sessions.delete(key);
            controller.abort();
        }
        for (const [key, peer] of desired) {
            if (sessions.has(key)) continue;
            const controller = new AbortController();
            const active = AbortSignal.any([lifetime, controller.signal]);
            sessions.set(key, { peer, controller });
            const task = servePeer({ ...options, peer, signal: active, roster: catalogFor(peer, active) })
                .catch(error => { if (!active.aborted) stop.abort(error); })
                .finally(() => tasks.delete(task));
            tasks.add(task);
        }
    }

    // An owner can remove this admission before it has sent a single roster.
    // Saving and stopping are synchronous, so an in-flight list cannot
    // overwrite the removal after its asynchronous validation returns.
    const notices = watchOwnerRemoval({ ...options, signal: lifetime }, () => {
        lifetime.throwIfAborted();
        current();
        try { checkpoint.save({ removed: true }); }
        catch (error) {
            // Do not accept another backup while the failed notice closes.
            const failure = storageError(error);
            stop.abort(failure);
            throw failure;
        }
        stop.abort(new RemovedFromNetwork());
    }).catch(error => stop.abort(error));
    try {
        await servePeer({ ...options, signal: lifetime, roster: catalogFor(owner, lifetime) });
        if (stop.signal.aborted) throw stop.signal.reason;
    } finally {
        stop.abort();
        await Promise.allSettled([queue, notices, ...tasks]);
    }
}
