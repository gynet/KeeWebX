import { check, isDigest, type Identity } from '@keewebx/crypto';
import type { OwnerTransfer } from '@keewebx/mesh';
import { networkDevices } from './device-groups';
import { browserForm } from './device-name';
import { joinForwarding } from './join-forwarding';
import { publishRoster, receiveRoster, rosterMessage } from './roster-delivery';
import type { OwnershipExchange } from './ownership';
import { acknowledgeOwnership, commitOwnership, deviceDirectory, recordDeviceActivity, storedRoster, storeRoster, updatePendingOffer,
    type Device, type DeviceDirectory, type StoredRoster } from './store';

type Pinned = DeviceDirectory & { network: { ownerKey: string; networkId: string }; peer: Device };
interface Cursor { ownerKey: string; version: number }
export type RosterChanged = (withdrawn: string[], removed: boolean, displayOnly?: boolean) => void;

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

export function rosterSync(me: Identity, link: Device, current: () => boolean,
    changed: RosterChanged, ownership?: OwnershipExchange, refresh?: () => void,
    rosterSent?: (signature: string) => void, pendingConnections?: (waiting: boolean) => void) {
    if (!link.roster) return;
    const joins = joinForwarding(me.publicKey, current);
    const delivery = link.kind === 'headless' && pendingConnections ?
        new HeadlessDelivery(current, refresh, pendingConnections) : undefined;
    let remote: Cursor | undefined;
    let withdrawn: string | undefined;
    let outgoingRoster: string | undefined;
    let introductions = false;
    function ownerLink(network: DeviceDirectory['network'], peer: Device) {
        return network.role === 'owner' && me.publicKey === network.ownerKey &&
            peer.kind === 'headless' && peer.admission === link.admission;
    }
    async function read(): Promise<Pinned> {
        const { network, devices } = await deviceDirectory();
        // Role changes preserve the session. Resolve its current directory
        // record instead of trusting the owner at the time the link opened.
        const peer = devices.find(d => d.key === link.key && d.secret === link.secret);
        check(current() && network.phase === 'joined' && network.ownerKey && peer?.roster &&
            network.networkId === link.networkId && network.ownerKey === peer.ownerKey, 'stale membership');
        if (delivery && !ownerLink(network, peer)) delivery.clear();
        return { devices, peer, network: { ...network, ownerKey: network.ownerKey } };
    }

    async function snapshotFor(directory: Pinned) {
        const { network, devices } = directory;
        let snapshot = await storedRoster();
        if (network.role === 'owner') {
            check(me.publicKey === network.ownerKey, 'owner required');
            if (snapshot?.roster.version !== network.revision) {
                const issued = await publishRoster(me, network.networkId, network.revision, devices, snapshot);
                await storeRoster(directory, snapshot, issued, current);
                snapshot = await storedRoster();
            }
            check(snapshot?.roster.version === network.revision, 'stale roster');
        }
        check(current() && (!snapshot || (snapshot.roster.networkId === network.networkId &&
            snapshot.roster.ownerKey === network.ownerKey)), 'stale roster');
        return snapshot;
    }

    return {
        ownerTransfer: !!ownership,
        // The catalog serializes sends and skips duplicate envelopes. Only
        // a dispatched roster can precede grants for its new membership.
        sent() {
            const signature = outgoingRoster;
            outgoingRoster = undefined;
            if (signature && current()) {
                delivery?.sent(introductions ? signature : undefined);
                rosterSent?.(signature);
            }
        },
        send: (supported: boolean) => serialized(async () => {
            outgoingRoster = undefined;
            introductions = false;
            const directory = await read();
            const { peer, network } = directory;
            const snapshot = await snapshotFor(directory);
            const capable = supported && ownership;
            if (capable) ownership.reconcile(snapshot);
            if (capable && snapshot?.awaitingReceipt) ownership.waitForReceipt(network.ownerKey, snapshot.awaitingReceipt);
            const resolving = network.role === 'member' ? snapshot?.pendingOffer : undefined;
            if (capable && resolving) ownership.waitForCommit(resolving.peerKey, resolving.id);
            if (capable && remote && snapshot && remote.ownerKey !== network.ownerKey) {
                const commit = catchUp(snapshot, remote, peer, me.publicKey);
                if (commit) return commit;
            }
            if (capable && snapshot && remote?.ownerKey === network.ownerKey) {
                if (withdrawn) {
                    const id = withdrawn;
                    withdrawn = undefined;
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
            const admittedSince = !capable && network.role === 'owner' &&
                !latest?.next.members.some(item => item.admission === peer.admission);
            if (snapshot && (!latest || admittedSince || remote?.ownerKey === network.ownerKey)) {
                if (network.role === 'owner') {
                    message = rosterMessage(snapshot, peer);
                    introductions = !!(delivery && capable && ownerLink(network, peer) &&
                        snapshot.roster.members.some(member => member.kind !== 'headless'));
                } else if (peer.key !== network.ownerKey) message = JSON.stringify({ roster: snapshot.roster });
                if (message) outgoingRoster = snapshot.roster.signature;
            }
            if (!capable) return message;
            const receipt = latest?.offer.from === peer.key && network.role === 'owner' ? latest.offer.id : undefined;
            // The catalog coalesces identical messages. A query at the
            // deadline must still follow an early query from a second tab.
            const query = resolving?.peerKey === peer.key ? resolving : undefined;
            const forwarding = !remote || remote.ownerKey === network.ownerKey ? await joins.send(directory) : undefined;
            return JSON.stringify({ ownership: 'sync', ownerKey: network.ownerKey, form: browserForm(),
                version: snapshot?.roster.version ?? 0, receipt, message,
                retryIntroductions: introductions && outgoingRoster ? delivery?.retry(outgoingRoster) : undefined,
                resolving: query?.id, afterDeadline: query && Date.now() >= query.expiresAt, ...forwarding });
        }),
        receive: (message: string, supported: boolean) => serialized(async () => {
            const directory = await read();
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
                        remote = { ownerKey: transfer.next.ownerKey, version: transfer.next.version };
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
                check(typeof packet.ownerKey === 'string' && Number.isSafeInteger(packet.version) &&
                    packet.version >= 0, 'invalid membership cursor');
                reportForm(peer, packet.form, current, changed);
                const moved = remote?.ownerKey !== packet.ownerKey || remote?.version !== packet.version;
                remote = { ownerKey: packet.ownerKey, version: packet.version };
                if (delivery && ownerLink(network, peer) && remote.ownerKey === network.ownerKey &&
                    remote.version <= network.revision) {
                    const expected = previous?.roster;
                    delivery.received(packet.installedRoster, remote.version === network.revision &&
                        expected?.version === network.revision && expected.ownerKey === network.ownerKey &&
                        expected.networkId === network.networkId ? expected.signature : undefined);
                }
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
                        withdrawn = packet.resolving;
                    }
                }
                const respond = remote.ownerKey === network.ownerKey && await joins.receive(directory, packet);
                if (moved || withdrawn || respond) refresh?.();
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
        })
    };
}
