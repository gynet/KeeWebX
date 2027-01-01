import { check, isDigest, type Identity } from '@keewebx/crypto';
import { sameProfileCursor, withProfileDelta, type OwnerTransfer, type ProfileCursor } from '@keewebx/mesh';
import { browserDelta, localProfile, receiveBrowserDelta, recordPeerProfile } from './client-profiles';
import { headlessSubscriptions } from './headless-subscriptions';
import { networkDevices, sameLink } from './device-groups';
import { browserForm } from './device-name';
import { joinForwarding } from './join-forwarding';
import { publishRoster, receiveRoster, rosterMessage } from './roster-delivery';
import type { OwnershipExchange } from './ownership';
import { acknowledgeOwnership, commitOwnership, deviceDirectory, recordDeviceActivity, storedRoster, storeRoster, updatePendingOffer,
    type Device, type DeviceDirectory, type StoredRoster } from './store';

declare const __KW_CONNECT_MESH_BETA__: boolean;
declare function require(module: './autofill-records'): typeof import('./autofill-records');
function accessChannel() {
    return typeof __KW_CONNECT_MESH_BETA__ !== 'undefined' && __KW_CONNECT_MESH_BETA__ &&
        location.origin === 'https://beta.keewebx.app' ? require('./autofill-records') : undefined;
}

type Pinned = DeviceDirectory & { network: { ownerKey: string; networkId: string }; peer: Device };
interface Cursor { ownerKey: string; version: number; profileProtocol?: 1; profileGossip?: 1 }
export type RosterChanged = (withdrawn: string[], removed: boolean, displayOnly?: boolean) => void;

function boundedFrame(packet: object) {
    const frame = JSON.stringify(packet);
    return new TextEncoder().encode(frame).length <= 64 * 1024 ? frame : undefined;
}

// Keep local display metadata out of the shared roster and off the critical
// delivery path. A delayed write must never label a replacement pairing.
function reportForm(peer: Device, form: unknown, current: () => boolean, changed: RosterChanged) {
    if (peer.kind === 'headless' || peer.reportedForm === form ||
        (form !== 'mobile' && form !== 'tablet' && form !== 'desktop')) return;
    let saved = false;
    void recordDeviceActivity(list => {
        const existing = list.find(device => device.key === peer.key && device.secret === peer.secret);
        if (!current() || !existing?.roster || existing.kind === 'headless' || existing.reportedForm === form) return false;
        existing.reportedForm = form;
        saved = true;
        return true;
    }).then(() => {
        if (saved && current()) changed([], false, true);
    }).catch(() => { /* A later sync can retry this optional display hint. */ });
}

// Multiple links can come up in the same turn. Serialize roster edits in this
// tab and use the store's compare-and-set when another tab wins the commit.
let next = Promise.resolve();
function serialized<T>(operation: () => Promise<T>) {
    const result = next.then(operation);
    next = result.then(() => {}, () => {});
    return result;
}

// A cursor is only a hint for choosing which committed change to replay.
// It can never update a local owner or cause a new introduction to be issued.
function catchUp(snapshot: StoredRoster, remote: Cursor, peer: Device, localKey: string) {
    const change = snapshot.transfers?.find(({ transfer: { offer } }) =>
        offer.from === remote.ownerKey && offer.previousVersion >= remote.version);
    if (!change) return;
    const { transfer, prior } = change;
    const recipient = prior?.roster.members.find(member => member.key === peer.key);
    let introductions;
    if (prior && recipient && localKey === transfer.offer.from && recipient.admission === peer.admission) {
        // Only an original owner's authenticated link can finish delivering
        // that recipient's tickets after it missed an earlier roster.
        const original = { ...peer, ownerKey: localKey };
        introductions = JSON.parse(rosterMessage(prior, original)).introductions;
    }
    return JSON.stringify({ ownership: 'commit', transfer, introductions });
}

// Scoped to one authenticated Headless channel. Its public roster cursor can
// advance through another member before it receives the private introductions.
class HeadlessDelivery {
    private dispatched?: string;
    private installed?: string;
    private retried?: string;
    private timer?: ReturnType<typeof setTimeout>;

    constructor(private readonly current: () => boolean, private readonly refresh: (() => void) | undefined,
        private readonly report: (waiting: boolean) => void) {}

    private cancelRetry() {
        clearTimeout(this.timer);
        this.timer = undefined;
    }

    private waiting() {
        // Older nodes omit the field. An explicit empty string means the
        // node supports receipts but has not installed the bindings yet.
        return !!this.dispatched && this.installed !== undefined && this.installed !== this.dispatched;
    }

    private update() {
        if (!this.current()) return;
        const waiting = this.waiting();
        this.report(waiting);
        if (!waiting) return this.cancelRetry();
        const { refresh } = this;
        if (!refresh || this.retried === this.dispatched || this.timer !== undefined) return;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            if (!this.current() || !this.waiting()) return;
            this.retried = this.dispatched;
            refresh();
        }, 5000);
    }

    clear() {
        this.cancelRetry();
        this.dispatched = this.installed = this.retried = undefined;
        if (this.current()) this.report(false);
    }

    sent(signature?: string) {
        if (signature === this.dispatched) return;
        this.cancelRetry();
        this.dispatched = signature;
        this.update();
    }

    received(value: unknown, expected?: string) {
        if (typeof value !== 'string' || (value && !/^[0-9a-f]{128}$/.test(value))) return;
        if (value && value === expected) this.installed = value;
        else if (this.installed === undefined) this.installed = '';
        this.update();
    }

    // Keep this flag stable after one retry so identical refreshes are
    // coalesced by the catalog, even if the node repeats an empty receipt.
    retry(signature: string) { return this.retried === signature || undefined; }
}

// Each authenticated link has its own cursor and pending dispatch. The queue
// stays shared because every link edits the same directory in this tab.
class RosterChannel {
    private readonly joins: ReturnType<typeof joinForwarding>;
    private readonly delivery?: HeadlessDelivery;
    private remote?: Cursor;
    private profileCursor?: ProfileCursor;
    private pushKey?: string;
    private withdrawn?: string;
    private outgoing?: { signature: string; introductions: boolean };
    supplement?: string;

    constructor(private readonly me: Identity, private readonly link: Device, private readonly current: () => boolean,
        private readonly changed: RosterChanged, private readonly ownership?: OwnershipExchange,
        private readonly refresh?: () => void, private readonly rosterSent?: (signature: string) => void,
        pendingConnections?: (waiting: boolean) => void,
        private readonly fileForOffer: (offer: string) => string | undefined = () => undefined) {
        this.joins = joinForwarding(me.publicKey, current);
        if (link.kind === 'headless' && pendingConnections) {
            this.delivery = new HeadlessDelivery(current, refresh, pendingConnections);
        }
    }

    private ownerLink(network: DeviceDirectory['network'], peer: Device) {
        return network.role === 'owner' && this.me.publicKey === network.ownerKey &&
            peer.kind === 'headless' && peer.admission === this.link.admission;
    }

    private async read(): Promise<Pinned> {
        const { link, current, delivery } = this;
        const { network, devices } = await deviceDirectory();
        // Role changes preserve the session. Resolve its current directory
        // record instead of trusting the owner at the time the link opened.
        const peer = devices.find(d => d.key === link.key && d.secret === link.secret);
        check(current() && network.phase === 'joined' && network.ownerKey && peer?.roster &&
            network.networkId === link.networkId && network.ownerKey === peer.ownerKey, 'stale membership');
        if (delivery && !this.ownerLink(network, peer)) delivery.clear();
        return { devices, peer, network: { ...network, ownerKey: network.ownerKey } };
    }

    private async snapshotFor(directory: Pinned) {
        const { me, current } = this;
        const { network, devices } = directory;
        let snapshot = await storedRoster();
        if (network.role === 'owner') {
            check(me.publicKey === network.ownerKey, 'owner required');
            if (snapshot?.roster.version !== network.revision) {
                const issued = await publishRoster(me, network.networkId, network.revision, devices, snapshot);
                if (await storeRoster(directory, snapshot, issued, current)) accessChannel()?.notifyAccess();
                snapshot = await storedRoster();
            }
            check(snapshot?.roster.version === network.revision, 'stale roster');
        }
        check(current() && (!snapshot || (snapshot.roster.networkId === network.networkId &&
            snapshot.roster.ownerKey === network.ownerKey)), 'stale roster');
        return snapshot;
    }

    // The catalog serializes sends and skips duplicate envelopes. Only
    // a dispatched roster can precede grants for its new membership.
    sent() {
        const { outgoing, current, rosterSent } = this;
        this.outgoing = undefined;
        if (!outgoing?.signature || !current()) return;
        this.delivery?.sent(outgoing.introductions ? outgoing.signature : undefined);
        rosterSent?.(outgoing.signature);
    }

    async send(supported: boolean) {
        this.outgoing = undefined;
        this.supplement = undefined;
        const directory = await this.read();
        const { peer, network } = directory;
        const snapshot = await this.snapshotFor(directory);
        const { me, current, remote, delivery } = this;
        const ownership = supported ? this.ownership : undefined;
        const resolving = network.role === 'member' ? snapshot?.pendingOffer : undefined;
        if (ownership) {
            ownership.reconcile(snapshot);
            if (snapshot?.awaitingReceipt) ownership.waitForReceipt(network.ownerKey, snapshot.awaitingReceipt);
            if (resolving) ownership.waitForCommit(resolving.peerKey, resolving.id);
        }
        if (ownership && remote && snapshot && remote.ownerKey !== network.ownerKey) {
            const commit = catchUp(snapshot, remote, peer, me.publicKey);
            if (commit) return commit;
        }
        if (ownership && snapshot && remote?.ownerKey === network.ownerKey) {
            if (this.withdrawn) {
                const id = this.withdrawn;
                this.withdrawn = undefined;
                return JSON.stringify({ ownership: 'withdrawn', id });
            }
            const control = await ownership.outgoing(me, peer, directory, snapshot.roster, (offer, live) =>
                updatePendingOffer(directory, snapshot, peer, offer.id, 'record', () => current() && live(), offer.expiresAt));
            if (control?.ownership === 'decline' && network.role === 'owner') {
                await updatePendingOffer(directory, snapshot, peer, control.id, 'withdraw', current);
            }
            if (control) return JSON.stringify(control);
        }
        // A newly connected device may still know the previous owner.
        // Exchange cursors before forwarding a list from a changed pin.
        let message: string | undefined;
        const latest = snapshot?.transfers?.at(-1)?.transfer;
        const admittedSince = !ownership && network.role === 'owner' &&
            !latest?.next.members.some(item => item.admission === peer.admission);
        if (snapshot && (!latest || admittedSince || remote?.ownerKey === network.ownerKey)) {
            let introductions = false;
            if (network.role === 'owner') {
                message = rosterMessage(snapshot, peer);
                introductions = !!(delivery && ownership && this.ownerLink(network, peer) &&
                    snapshot.roster.members.some(member => member.kind !== 'headless'));
            } else if (peer.key !== network.ownerKey) message = JSON.stringify({ roster: snapshot.roster });
            if (message) this.outgoing = { signature: snapshot.roster.signature, introductions };
        }
        if (!ownership) return message;
        const receipt = latest?.offer.from === peer.key && network.role === 'owner' ? latest.offer.id : undefined;
        // The catalog coalesces identical messages. A query at the
        // deadline must still follow an early query from a second tab.
        const query = resolving?.peerKey === peer.key ? resolving : undefined;
        const forwarding = !remote || remote.ownerKey === network.ownerKey ? await this.joins.send(directory) : undefined;
        const retry = this.outgoing?.introductions && this.outgoing.signature;
        const packet = { ownership: 'sync', ownerKey: network.ownerKey, form: browserForm(),
            version: snapshot?.roster.version ?? 0, receipt, message,
            retryIntroductions: retry ? delivery?.retry(retry) : undefined,
            resolving: query?.id, afterDeadline: query && Date.now() >= query.expiresAt, ...forwarding };
        const access = await accessChannel()?.sendAccess(me.publicKey, peer).catch(() => undefined);
        let frame: object = packet;
        if (access) {
            const joined = { ...packet, access };
            if (boundedFrame(joined)) frame = joined;
            else {
                // Do not repeat join requests, transfer receipts or private tickets.
                this.supplement = JSON.stringify({ ownership: 'sync', ownerKey: network.ownerKey,
                    version: packet.version, access });
            }
        }
        // Optional metadata must never crowd out introductions or withdrawals.
        const supportedFrame = { ...frame, profileProtocol: 1, profileGossip: 1 };
        if (remote?.profileGossip && remote.ownerKey === network.ownerKey && snapshot &&
            remote.version === snapshot.roster.version) {
            // This optional field is addressed directly to this node on the
            // authenticated channel. Nothing from it enters the gossip cache.
            const push = peer.kind === 'headless' && this.pushKey && this.profileCursor?.roster === snapshot.roster.signature ?
                await headlessSubscriptions.send(peer).catch(() => undefined) : undefined;
            const delta = await browserDelta(me, network, snapshot.roster, peer, directory.devices,
                current, this.profileCursor).catch(() => undefined);
            if (delta && current()) {
                const fresh = await this.read();
                if (sameLink(fresh.peer, peer) && fresh.network.revision === network.revision &&
                    (await storedRoster())?.roster.signature === snapshot.roster.signature) {
                    const output = push?.pushSubscription && push.pushSubscription.vapidPublicKey === this.pushKey ?
                        { ...supportedFrame, pushSubscription: push.pushSubscription } : supportedFrame;
                    const result = withProfileDelta(output, delta);
                    if (result) return result;
                }
            }
            return boundedFrame(supportedFrame) ?? JSON.stringify(frame);
        }
        if (peer.kind === 'headless') return boundedFrame(supportedFrame) ?? JSON.stringify(frame);
        if (remote?.profileProtocol && remote.ownerKey === network.ownerKey && remote.version && snapshot) {
            const profile = await localProfile(me, network, snapshot.roster, current).catch(() => undefined);
            const complete = profile && boundedFrame({ ...supportedFrame, profile });
            if (complete) return complete;
        }
        return boundedFrame(supportedFrame) ?? JSON.stringify(frame);
    }

    private receiveCursor({ network, peer }: Pinned, previous: StoredRoster | undefined,
        packet: Cursor & { form?: unknown; installedRoster?: unknown }) {
        const { current, changed, delivery } = this;
        check(typeof packet.ownerKey === 'string' && Number.isSafeInteger(packet.version) &&
            packet.version >= 0, 'invalid membership cursor');
        reportForm(peer, packet.form, current, changed);
        const protocol = packet.profileProtocol === 1 ? 1 : undefined;
        const gossip = packet.profileGossip === 1 ? 1 : undefined;
        const changedRoster = this.remote?.ownerKey !== packet.ownerKey || this.remote?.version !== packet.version;
        if (changedRoster) {
            this.profileCursor = undefined;
            this.pushKey = undefined;
        }
        const moved = changedRoster || (!!protocol && !this.remote?.profileProtocol) ||
            (!!gossip && !this.remote?.profileGossip);
        const remote: Cursor = { ownerKey: packet.ownerKey, version: packet.version,
            profileProtocol: protocol ?? this.remote?.profileProtocol,
            profileGossip: gossip ?? this.remote?.profileGossip };
        this.remote = remote;
        if (delivery && this.ownerLink(network, peer) && remote.ownerKey === network.ownerKey &&
            remote.version <= network.revision) {
            const expected = previous?.roster;
            delivery.received(packet.installedRoster, remote.version === network.revision &&
                expected?.version === network.revision && expected.ownerKey === network.ownerKey &&
                expected.networkId === network.networkId ? expected.signature : undefined);
        }
        return { moved, remote };
    }

    async receive(message: string, supported: boolean) {
        const { me, current, changed, ownership, refresh } = this;
        const directory = await this.read();
        const { peer, network } = directory;
        const previous = await storedRoster();
        if (supported && ownership) {
            const packet = JSON.parse(message);
            const apply = async (transfer: OwnerTransfer, guard: () => boolean,
                introductions?: { key: string; secret: string }[]) => {
                const result = await commitOwnership(directory, previous, me.publicKey, transfer,
                    () => current() && guard(), introductions);
                if (!result) return;
                // A sender forwarding a durable handoff has already
                // crossed this boundary. Do not echo its own commit in
                // place of the successor's installation receipt.
                if (packet.ownership === 'commit') {
                    this.remote = { ownerKey: transfer.next.ownerKey, version: transfer.next.version };
                }
                ownership.committed(transfer, me.publicKey);
                changed(result.revoked, result.removed);
            };
            if (packet.ownership === 'commit') {
                check(network.role === 'member' && (peer.key === network.ownerKey ||
                    packet.introductions === undefined), 'invalid ownership delivery');
                if (previous && packet.transfer?.next?.version <= previous.roster.version) return;
                await apply(packet.transfer, current, packet.introductions);
                return;
            }
            if (packet.ownership === 'withdrawn') {
                if (network.role !== 'member' || network.ownerKey !== peer.key ||
                    !previous?.pendingOffer || packet.id !== previous.pendingOffer.id) return;
                await updatePendingOffer(directory, previous, peer, packet.id, 'withdraw', current);
                ownership.withdrawn(peer.key, packet.id);
                changed([], false);
                return;
            }
            if (packet.ownership !== 'sync') {
                check(previous, 'missing member list');
                if (packet.ownership === 'decline' && network.role === 'owner' &&
                    previous.pendingOffer?.id === packet.id && previous.pendingOffer?.peerKey === peer.key) {
                    await updatePendingOffer(directory, previous, peer, packet.id, 'withdraw', current);
                }
                await ownership.receive(me, peer, directory, previous.roster, packet, apply);
                return;
            }
            const { remote, moved } = this.receiveCursor(directory, previous, packet);
            if (packet.resolving !== undefined && network.role === 'owner' &&
                remote.ownerKey === network.ownerKey && previous) {
                // A replay after demotion goes through catchUp. Still the
                // owner? Retire this attempt before allowing a peer to exit.
                check(isDigest(packet.resolving), 'invalid pending offer');
                // A second tab may reconnect before the accepting tab's
                // response arrives. Do not turn that query into a veto.
                const active = previous.pendingOffer;
                if (!active || active.id !== packet.resolving || active.expiresAt <= Date.now()) {
                    await updatePendingOffer(directory, previous, peer, packet.resolving, 'withdraw', current);
                    ownership.withdrawn(peer.key, packet.resolving);
                    this.withdrawn = packet.resolving;
                }
            }
            if (packet.profileGossip === 1 && previous && remote.ownerKey === network.ownerKey &&
                remote.version === previous.roster.version && packet.profileDelta) {
                const result = await receiveBrowserDelta(me, network, previous.roster, peer,
                    packet.profileDelta, current).catch(() => undefined);
                if (result && current()) {
                    const advanced = !sameProfileCursor(result.cursor, this.profileCursor);
                    this.profileCursor = result.cursor;
                    // A previously approved endpoint stays private until this
                    // connection advertises its own matching sender key.
                    this.pushKey = peer.kind === 'headless' && typeof packet.pushKey === 'string' &&
                        /^04[0-9a-f]{128}$/.test(packet.pushKey) ? packet.pushKey : undefined;
                    const pushChanged = peer.kind === 'headless' &&
                        await headlessSubscriptions.receive(peer, packet, current).catch(() => false);
                    if (result.changed) changed([], false, true);
                    if (advanced || pushChanged) refresh?.();
                }
            } else if (packet.profileProtocol === 1 && packet.profile && previous && remote.ownerKey === network.ownerKey) {
                // Keep an invalid or delayed optional update off the grant and sync paths.
                void recordPeerProfile(peer, network, previous.roster, packet.profile, current).then(saved => {
                    if (saved && current()) changed([], false, true);
                }).catch(() => {});
            }
            if (packet.access && remote.ownerKey === network.ownerKey && peer.kind !== 'headless') {
                // A rejected optional frame must never interrupt ordinary sync.
                await accessChannel()?.receiveAccess(me.publicKey, peer, packet.access, current, this.fileForOffer).catch(() => {});
            }
            const respond = remote.ownerKey === network.ownerKey && await this.joins.receive(directory, packet);
            if (moved || this.withdrawn || respond) refresh?.();
            if (previous?.awaitingReceipt && peer.key === network.ownerKey && remote.ownerKey === peer.key &&
                remote.version >= previous.roster.version && packet.receipt === previous.awaitingReceipt &&
                await acknowledgeOwnership(peer, packet.receipt, current)) {
                ownership.acknowledged(peer.key, packet.receipt);
                changed([], false);
            }
            if (remote.ownerKey !== network.ownerKey || packet.message === undefined) return;
            check(typeof packet.message === 'string', 'invalid roster');
            message = packet.message;
        }
        check(network.role === 'member', 'owner does not accept roster updates');
        const members = networkDevices(directory.devices);
        const result = await receiveRoster(network, me.publicKey, peer, members,
            previous?.roster, message);
        if (!result) return;
        const snapshot = { roster: result.roster, tickets: [] };
        check(await storeRoster(directory, previous, snapshot, current, result), 'concurrent roster edit');
        if (previous?.pendingOffer && previous.roster.signature !== result.roster.signature) {
            ownership?.withdrawn(previous.pendingOffer.peerKey, previous.pendingOffer.id);
        }
        const revoked = members.filter(old => !result.devices.some(d =>
            d.key === old.key && d.secret === old.secret));
        changed(revoked.map(device => device.key), result.removed);
    }
}

export function rosterSync(me: Identity, link: Device, current: () => boolean,
    changed: RosterChanged, ownership?: OwnershipExchange, refresh?: () => void,
    rosterSent?: (signature: string) => void, pendingConnections?: (waiting: boolean) => void,
    fileForOffer?: (offer: string) => string | undefined) {
    if (!link.roster) return;
    const channel = new RosterChannel(me, link, current, changed, ownership, refresh, rosterSent, pendingConnections, fileForOffer);
    return {
        ownerTransfer: !!ownership,
        supplement: () => channel.supplement,
        sent() { channel.sent(); },
        send: (supported: boolean) => serialized(() => channel.send(supported)),
        receive: (message: string, supported: boolean) => serialized(() => channel.receive(message, supported))
    };
}
