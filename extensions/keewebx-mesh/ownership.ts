import { check, nonce, type Identity } from '@keewebx/crypto';
import { acceptTransfer, authorizeTransfer, makeTransferOffer, validateTransferOffer,
    type DeviceRoster, type OwnerTransfer, type TransferOffer } from '@keewebx/mesh';
import { networkDevices } from './device-groups';
import { browserKind, selfName } from './device-name';
import type { Device, DeviceDirectory, StoredRoster } from './store';

type Phase = 'offering' | 'incoming' | 'accepted' | 'declined' | 'expired' | 'failed' | 'complete';
type Pending = { device: Device; offer?: TransferOffer; acceptance?: DeviceRoster; recorded?: boolean };
type Control = { ownership: 'offer'; offer: TransferOffer } |
    { ownership: 'accept'; id: string; next: DeviceRoster } |
    { ownership: 'decline'; id: string };

function liveMember(device: Device, expected: Device) {
    return device.key === expected.key && device.secret === expected.secret &&
        device.networkId === expected.networkId && device.ownerKey === expected.ownerKey;
}

function completeDirectory({ devices }: DeviceDirectory, roster: DeviceRoster, localKey: string) {
    const links = networkDevices(devices);
    if (links.length !== roster.members.length) return false;
    // The roster omits the owner while the local directory omits this device.
    // Every other member must have the expected admission in this Mesh.
    const expected = new Map<string, string | undefined>(
        roster.members.map(member => [member.key, member.admission]));
    expected.set(roster.ownerKey, undefined);
    if (!expected.delete(localKey)) return false;
    for (const device of links) {
        if (!device.roster || device.networkId !== roster.networkId || device.ownerKey !== roster.ownerKey ||
            expected.get(device.key) !== device.admission || !expected.delete(device.key)) return false;
    }
    return !expected.size;
}

/** Live prompts belong to a session. A recorded acceptance survives the
 * session until the directory resolves it as committed or withdrawn. */
export class OwnershipExchange {
    private pending?: Pending;
    private awaiting?: { peerKey: string; id: string; phase: 'commit' | 'receipt' };
    private decline?: { device: Device; id: string };
    private timer?: ReturnType<typeof setTimeout>;
    private outcome?: Readonly<{ kind: Phase; peerKey: string }>;

    constructor(private online: (peer: Device) => boolean, private refresh: (key: string) => void,
        private changed: () => void, private now: () => number = Date.now) {}

    get state() { return this.outcome; }

    reset() {
        clearTimeout(this.timer);
        this.awaiting = undefined;
        this.pending = undefined;
        this.decline = undefined;
        this.outcome = undefined;
    }

    // A different tab can finish the handoff while this tab is asleep.
    // Only reconcile persisted IDs, never a prompt still awaiting a click.
    reconcile(snapshot?: StoredRoster) {
        const active = this.awaiting;
        const pending = this.pending;
        if (pending?.recorded && pending.offer?.id !== snapshot?.pendingOffer?.id) {
            this.finish('failed', pending.device.key);
        }
        if (!active || active.id === snapshot?.awaitingReceipt || active.id === snapshot?.pendingOffer?.id) return;
        this.awaiting = undefined;
        this.finish(snapshot?.transfers?.some(item => item.transfer.offer.id === active.id)
            ? 'complete' : 'declined', active.peerKey);
    }

    canOffer(device: Device) {
        return !this.pending && !this.awaiting && !!device.roster && !!device.admission && !!device.ownerKey &&
            device.kind !== 'headless' && device.key !== device.ownerKey && this.online(device);
    }

    private show(kind: Phase, peerKey: string) {
        this.outcome = { kind, peerKey };
        this.changed();
    }

    private finish(kind: Phase, peerKey: string) {
        clearTimeout(this.timer);
        this.pending = undefined;
        this.show(kind, peerKey);
    }

    private expire(pending: Pending, delay: number) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            if (this.pending === pending) this.finish('expired', pending.device.key);
        }, delay);
    }

    offer(device: Device) {
        if (!this.canOffer(device)) return;
        this.pending = { device };
        this.expire(this.pending, 120_000);
        this.show('offering', device.key);
        this.refresh(device.key);
    }

    accept() {
        const pending = this.pending;
        if (this.state?.kind !== 'incoming' || !pending?.offer) return;
        if (!this.online(pending.device)) return this.finish('failed', pending.device.key);
        if (this.now() >= pending.offer.expiresAt) return this.finish('expired', pending.device.key);
        this.show('accepted', pending.device.key);
        this.refresh(pending.device.key);
    }

    cancel() {
        if (!this.pending || this.state?.kind === 'accepted') return;
        const { device, offer } = this.pending;
        if (offer) this.decline = { device, id: offer.id };
        this.finish('declined', device.key);
        this.refresh(device.key);
    }

    dismiss() {
        if (this.pending || this.awaiting) return;
        this.outcome = undefined;
        this.changed();
    }

    disconnected(key: string) {
        if (this.decline?.device.key === key) this.decline = undefined;
        if (this.pending?.device.key === key) this.finish('failed', key);
    }

    committed(transfer: OwnerTransfer, localKey: string) {
        const { from, to, id } = transfer.offer;
        if (localKey === from) return this.waitForReceipt(to, id);
        const previous = this.awaiting;
        this.awaiting = undefined;
        if (localKey === to) this.finish('complete', from);
        else if (previous) this.finish(previous.phase === 'receipt' ? 'complete' : 'declined', previous.peerKey);
        else if (this.pending) this.finish('failed', this.pending.device.key);
    }

    waitForCommit(peerKey: string, id: string) {
        if (this.awaiting?.id === id) return;
        this.awaiting = { peerKey, id, phase: 'commit' };
        this.finish('accepted', peerKey);
        this.timer = setTimeout(() => {
            if (this.awaiting?.id === id) this.refresh(peerKey);
        }, 120_000);
    }

    withdrawn(peerKey: string, id: string) {
        if (this.awaiting?.phase === 'commit' && this.awaiting.peerKey === peerKey && this.awaiting.id === id) {
            this.awaiting = undefined;
            this.finish('declined', peerKey);
        } else if (this.pending?.offer?.id === id && this.pending.device.key === peerKey) {
            this.finish('declined', peerKey);
        }
    }

    waitForReceipt(peerKey: string, id: string) {
        if (this.awaiting?.id === id) return;
        this.awaiting = { peerKey, id, phase: 'receipt' };
        this.finish('accepted', peerKey);
    }

    acknowledged(peerKey: string, id: string) {
        if (this.awaiting?.phase !== 'receipt' || this.awaiting.peerKey !== peerKey || this.awaiting.id !== id) return;
        this.awaiting = undefined;
        this.finish('complete', peerKey);
    }

    async outgoing(me: Identity, peer: Device, directory: DeviceDirectory, roster: DeviceRoster,
        record?: (offer: TransferOffer, current: () => boolean) => Promise<void>): Promise<Control | undefined> {
        if (this.decline && liveMember(peer, this.decline.device)) {
            const { id } = this.decline;
            this.decline = undefined;
            if (this.pending) this.refresh(peer.key);
            return { ownership: 'decline', id };
        }
        const pending = this.pending;
        if (!pending || !liveMember(peer, pending.device)) return;
        try {
            check(this.online(peer) && completeDirectory(directory, roster, me.publicKey), 'incomplete membership');
            if (this.state?.kind === 'offering') {
                check(directory.network.role === 'owner' && roster.ownerKey === me.publicKey &&
                    roster.version === directory.network.revision, 'owner required');
                pending.offer ??= makeTransferOffer(roster, peer.key, {
                    key: me.publicKey, name: selfName(), kind: browserKind(), admission: nonce()
                }, this.now());
                validateTransferOffer(roster, pending.offer, this.now());
                if (record && !pending.recorded) {
                    await record(pending.offer, () => this.pending === pending && this.online(peer));
                    pending.recorded = true;
                    if (this.pending !== pending || !this.online(peer)) return;
                }
                return { ownership: 'offer', offer: pending.offer };
            }
            if (this.state?.kind === 'accepted' && pending.offer) {
                check(directory.network.role === 'member' && roster.ownerKey === peer.key, 'owner required');
                pending.acceptance ??= await acceptTransfer(me, roster, pending.offer, this.now());
                if (this.pending !== pending || !this.online(peer)) return;
                if (record) {
                    await record(pending.offer, () => this.pending === pending && this.online(peer));
                    this.waitForCommit(peer.key, pending.offer.id);
                    if (!this.online(peer)) return;
                }
                return { ownership: 'accept', id: pending.offer.id, next: pending.acceptance };
            }
        } catch {
            if (this.pending === pending) this.finish('failed', peer.key);
        }
    }

    async receive(me: Identity, peer: Device, directory: DeviceDirectory, roster: DeviceRoster, message: Control,
        commit: (transfer: OwnerTransfer, current: () => boolean) => Promise<void>) {
        const { network } = directory;
        if (message.ownership === 'offer') {
            const { offer } = message;
            check(network.role === 'member' && network.ownerKey === peer.key && offer.from === peer.key &&
                offer.to === me.publicKey && peer.kind !== 'headless', 'owner required');
            if (this.pending?.offer?.id === offer.id && liveMember(peer, this.pending.device)) return;
            if (this.awaiting?.id === offer.id && this.awaiting.peerKey === peer.key) return;
            if (this.pending || this.awaiting || !this.online(peer) || !completeDirectory(directory, roster, me.publicKey) ||
                offer.previousSignature !== roster.signature || offer.expiresAt <= this.now()) {
                this.decline = { device: peer, id: offer.id };
                this.refresh(peer.key);
                return;
            }
            validateTransferOffer(roster, offer, this.now());
            this.pending = { device: peer, offer };
            this.expire(this.pending, offer.expiresAt - this.now());
            this.show('incoming', peer.key);
            return;
        }
        const pending = this.pending;
        if (!pending?.offer || message.id !== pending.offer.id || !liveMember(peer, pending.device)) return;
        if (message.ownership === 'decline') return this.finish('declined', peer.key);
        const { offer } = pending;
        const current = () => this.pending === pending && this.online(peer) && this.now() < offer.expiresAt;
        check(message.ownership === 'accept' && this.state?.kind === 'offering' && current() &&
            network.role === 'owner' && network.ownerKey === me.publicKey && peer.kind !== 'headless' &&
            peer.key === offer.to && peer.admission === offer.toAdmission, 'unexpected acceptance');
        try {
            const transfer = await authorizeTransfer(me, roster, offer, message.next, this.now());
            if (current()) await commit(transfer, current);
        } catch (error) {
            if (this.pending === pending) this.finish('failed', peer.key);
            throw error;
        }
    }
}
