import { check, encode, hash } from '@keewebx/crypto';
import { applyOwnerTransfer, readProfileDelta, receiveRoster, sameProfileCursor, verifyTransfer, withProfileDelta,
    type DeviceRoster, type ProfileCursor, type RosterPeer } from '@keewebx/mesh';
import { openProfileRelay } from './profile-relay';
import type { HeadlessPush } from './web-push';
import { ConnectQueryService } from './connect-query';
import { storageError } from './errors';
import { offlineIndex } from './offline-index';
import { offlineVaults } from './offline-vaults';
import { watchOwnerRemoval } from './owner-removal';
import { rosterCheckpoint, type Checkpoint } from './roster-checkpoint';
import { servePeer, type PeerOptions } from './serve';

export class RemovedFromNetwork extends Error {}

type NetworkOptions = PeerOptions & { directory: string; connectQuery?: boolean; push?: HeadlessPush };
type RosterCheckpoint = Awaited<ReturnType<typeof rosterCheckpoint>>;

/** Follow committed rosters only. Headless never initiates or accepts ownership. */
export async function serveNetwork(options: NetworkOptions) {
    const { directory, peer: initial, current } = options;
    if (!initial.roster) return servePeer(options);
    check(initial.ownerKey === initial.key && initial.networkId, 'missing network owner');
    const networkId = initial.networkId;
    const checkpoint = await rosterCheckpoint(directory, initial, current);
    const previous = checkpoint.previous;
    if (previous && ('removed' in previous || previous.admission === null)) throw new RemovedFromNetwork();
    return new NetworkService(options, networkId, checkpoint, previous).run();
}

// Network state survives individual peer sessions. Only the serialized roster
// queue may change the owner, bound devices or installed roster receipt.
class NetworkService {
    private owner: PeerOptions['peer'];
    private devices: RosterPeer[];
    private roster?: DeviceRoster;
    private installedRoster = '';
    private readonly stop = new AbortController();
    private readonly lifetime: AbortSignal;
    private readonly offline: PeerOptions['offline'];
    private readonly changes = new EventTarget();
    private readonly sessions = new Map<string, { peer: RosterPeer; controller: AbortController }>();
    private readonly tasks = new Set<Promise<void>>();
    private queries?: AbortController;
    private pushLease?: AbortController;
    private profiles?: Awaited<ReturnType<typeof openProfileRelay>>;
    private notices?: AbortController;
    private queue = Promise.resolve();

    constructor(private readonly options: NetworkOptions, private readonly networkId: string,
        private readonly checkpoint: RosterCheckpoint, private readonly saved?: Checkpoint) {
        const { local, signal, directory, current, store, diagnostic, backup } = options;
        this.owner = saved?.handoff?.owner ?? options.peer;
        this.devices = [this.owner, ...(saved?.handoff?.members ?? [])];
        check(!this.devices.some(peer => peer.key === local.publicKey), 'invalid local peer');
        this.lifetime = AbortSignal.any([signal, this.stop.signal]);
        this.offline = store && offlineVaults(store, local, offlineIndex(directory, current), this.lifetime, diagnostic, backup);
    }

    async run() {
        const { lifetime, stop } = this;
        try {
            if (lifetime.aborted) return;
            const stopped = new Promise<void>(resolve => lifetime.addEventListener('abort', () => resolve(), { once: true }));
            this.watchRemoval();
            // An established browser can forward the owner's signed roster
            // without new introductions. Until it verifies, admitted() stays
            // false and the offline index is never opened.
            this.reconcile();
            await stopped;
            if (stop.signal.aborted) throw stop.signal.reason;
        } finally {
            stop.abort();
            await Promise.allSettled([this.queue, ...this.tasks]);
        }
    }

    private track(work: Promise<void>, active: AbortSignal) {
        const task = work.catch(error => { if (!active.aborted) this.stop.abort(error); })
            .finally(() => this.tasks.delete(task));
        this.tasks.add(task);
    }

    private async readUpdate(peer: RosterPeer, message: string, canTransferOwnership: boolean) {
        const { networkId, owner, roster, saved, devices } = this;
        const { local } = this.options;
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

    private async applyUpdate(key: string, active: AbortSignal, message: string, canTransferOwnership: boolean) {
        if (active.aborted) return;
        const peer = this.devices.find(device => device.key === key);
        if (!peer) return;
        const next = await this.readUpdate(peer, message, canTransferOwnership);
        if (!next || active.aborted) return;
        const { owner, saved, checkpoint } = this;
        const { local, current } = this.options;
        const { version, signature, ownerKey, members } = next.roster;
        if (saved && (version < saved.version || (version === saved.version && signature !== saved.signature))) return;
        if (key !== owner.key && key !== ownerKey && !members.some(member =>
            member.key === key && member.admission === peer.admission && member.kind !== 'headless')) return;
        const admission = members.find(member => member.key === local.publicKey)?.admission;
        const removed = next.removed || !admission || (saved && saved.admission !== admission);
        try {
            current();
            if (removed) {
                checkpoint.save({ version, signature, admission: null });
                return this.stop.abort(new RemovedFromNetwork());
            }

            const nextOwner = next.devices.find(device => device.key === ownerKey);
            check(nextOwner && nextOwner.kind !== 'headless' && nextOwner.key !== local.publicKey,
                'missing network owner');
            const changed = nextOwner.key !== owner.key;
            // A late introduction can fill a missing binding even
            // when the public version has already been committed.
            const browsers = next.devices.filter(device =>
                device.key !== ownerKey && device.kind !== 'headless' && device.admission);
            checkpoint.save({ version, signature, admission, handoff: { owner: nextOwner, members: browsers } });
            // A public roster can advance the cursor before the owner sends
            // private introductions. Acknowledge only durable, exact bindings.
            this.installedRoster = members.every(member => member.kind === 'headless' || browsers.some(device =>
                device.key === member.key && device.admission === member.admission)) ? signature : '';
            const refreshQueries = this.roster?.signature !== signature || !this.queries;
            this.roster = next.roster;
            this.devices = next.devices;
            this.owner = nextOwner;
            if (this.profiles?.roster.signature !== signature) this.profiles = undefined;
            if (this.options.push) {
                this.pushLease?.abort();
                this.pushLease = new AbortController();
                this.options.push.bind(next.roster, this.devices, AbortSignal.any([this.lifetime, this.pushLease.signal]));
            }
            if (refreshQueries && this.options.connectQuery === true) this.bindQueries(next.roster);
            void this.offline?.admitted(this.roster, this.devices)?.catch(error => {
                this.options.diagnostic?.('storage.failed', { reason: storageError(error).code });
            });
            if (changed) this.watchRemoval();
            this.reconcile();
            this.changes.dispatchEvent(new Event('change'));
        } catch (error) {
            // A failed write must not leave the old directory serving backups.
            this.stop.abort(error);
            throw error;
        }
    }

    // A roster change cancels every in-flight query. Never resume consent from a checkpoint.
    private bindQueries(roster: DeviceRoster) {
        this.queries?.abort();
        this.queries = undefined;
        const { network, local, transport, current } = this.options;
        if (!network || !this.installedRoster) return;
        const active = this.queries = new AbortController();
        const signal = AbortSignal.any([this.lifetime, active.signal]);
        void ConnectQueryService.start({
            network, local, transport, current, roster, devices: this.devices, owner: this.owner, signal,
            push: this.options.push
        }).catch(() => {
            // Optional query setup must fail closed without stopping unrelated backups.
            active.abort();
            if (this.queries === active) this.queries = undefined;
        });
    }

    private catalogFor(key: string, active: AbortSignal): NonNullable<PeerOptions['roster']> {
        let supported: string | undefined, cursor: ProfileCursor | undefined, receipt: string | undefined;
        const { push, local, current, directory, deviceName } = this.options;
        const receiveProfiles = async (message: string) => {
            const roster = this.roster;
            if (active.aborted || !roster || !this.devices.some(peer => peer.key === key)) return;
            const packet = JSON.parse(message);
            if (packet?.ownership !== 'sync' || packet.ownerKey !== roster.ownerKey ||
                packet.version !== roster.version || packet.profileGossip !== 1) return;
            const guard = () => { active.throwIfAborted(); current(); };
            guard();
            // The cache belongs to this network, not the first transport that opened it.
            this.profiles ??= await openProfileRelay(directory, this.checkpoint.binding, local, roster, () => {
                this.lifetime.throwIfAborted();
                current();
            }, deviceName);
            guard();
            let refresh = supported !== roster.signature;
            if (refresh) {
                cursor = undefined;
                receipt = undefined;
                supported = roster.signature;
            }
            if (packet.profileDelta) {
                const result = await readProfileDelta(roster, local.publicKey, key, packet.profileDelta);
                guard();
                if (this.profiles.install(result.updates) || !sameProfileCursor(cursor, result.cursor)) refresh = true;
                cursor = result.cursor;
                // Only this authenticated link may supply the private endpoint.
                // Neither the endpoint nor its receipt enters the profile cache.
                const subscription = packet.pushSubscription;
                if (subscription && push?.subscribe(key, subscription)) {
                    const next = await hash(encode('kwx/push-subscription/1',
                        subscription.vapidPublicKey, subscription.endpoint).buffer);
                    if (next !== receipt) refresh = true;
                    receipt = next;
                }
            }
            if (refresh && !active.aborted) this.changes.dispatchEvent(new Event('change'));
        };
        return {
            changes: this.changes,
            ownerTransfer: true,
            admitted: () => !!this.roster && !active.aborted,
            send: async canTransferOwnership => {
                if (active.aborted) return;
                const { roster, owner, saved, installedRoster, profiles } = this;
                const message = roster && key !== owner.key ? JSON.stringify({ roster }) : undefined;
                if (!canTransferOwnership) return message;
                const packet = {
                    ownership: 'sync', ownerKey: owner.key, version: roster?.version ?? saved?.version ?? 0, message,
                    installedRoster: key === owner.key ? installedRoster : undefined
                };
                if (roster && profiles && supported === roster.signature) {
                    const delta = await profiles.send(key, cursor).catch(() => undefined);
                    if (active.aborted || this.roster !== roster) return;
                    if (delta) {
                        const frame = withProfileDelta({ ...packet, profileGossip: 1,
                            pushKey: push?.publicKeyFor(key) ?? undefined, pushReceipt: receipt }, delta);
                        if (frame) return frame;
                    }
                }
                return JSON.stringify(packet);
            },
            receive: (message, canTransferOwnership) => {
                // Install authority first. Invalid optional metadata cannot
                // interrupt a backup or roll back a durable roster change.
                const work = this.queue.then(async () => {
                    await this.applyUpdate(key, active, message, canTransferOwnership);
                    if (canTransferOwnership) await receiveProfiles(message).catch(() => {});
                });
                this.queue = work.catch(() => {});
                return work;
            }
        };
    }

    private reconcile() {
        const { sessions, lifetime, options, offline } = this;
        const desired = new Map(this.devices.filter(member => member.kind !== 'headless')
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
            this.track(servePeer({ ...options, peer, signal: active, roster: this.catalogFor(key, active), offline }), active);
        }
    }

    private watchRemoval() {
        const { lifetime, owner, options, stop, checkpoint } = this;
        const { current } = options;
        this.notices?.abort();
        this.notices = new AbortController();
        const active = AbortSignal.any([lifetime, this.notices.signal]);
        // The owner can remove this admission before sending any roster.
        // Retire synchronously so a pending verification cannot undo removal.
        this.track(watchOwnerRemoval({ ...options, peer: owner, signal: active }, () => {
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
}
