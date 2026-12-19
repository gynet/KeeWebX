import { check, hash, encode, isDigest, type Identity } from '@keewebx/crypto';
import { type Pair, route } from '@keewebx/p2p/pairing';
import { connect, type DeviceNameEvents } from '@keewebx/p2p/session';
import { maxBytes, type Network, type PairTransport } from '@keewebx/p2p/transport';
import { peerSession, type PeerSessionEvents } from './peer-session';
export { presenceStaleMs, type HeartbeatEvent, type PeerRole } from './heartbeat';

export interface Offer { id: string; name: string }
export interface CatalogState {
    available: Offer[];
    requested?: Offer;
    declined?: boolean;
    ready: boolean;
}

// The receiver starts this budget when requesting a copy. The sender starts
// its own budget when the request arrives, inclusive of the storage receipt.
export const catalogTransferTimeoutMs = 90_000;
interface PendingCopy {
    offer: Offer;
    head?: string;
    expiresAt: number;
    timer: ReturnType<typeof setTimeout>;
}

// Never disclose a local storage ID or root UUID to a peer or a relay.
export const offerId = (peer: Pair, root: string) => hash(encode('offer', peer.secret, root).buffer);
// Local-only provenance. The original offer salts the device fingerprint.
// Re-pairing rotates the transport secret and all grants, not the owner's identity.
export interface ShareSource { id: string; owner: string }
export const ownerTag = (peer: Pair, id: string) => hash(encode('copy-owner', id, peer.key).buffer);

export function validName(name: string) {
    return name.length > 0 && name.length <= 120 && !!name.trim() &&
        !/[\x00-\x1f\x7f/\\:\u202a-\u202e\u2066-\u2069]/.test(name);
}
function validate(bytes: ArrayBuffer) {
    check(bytes.byteLength >= 12 && bytes.byteLength <= maxBytes, 'size');
    const header = new DataView(bytes);
    check(header.getUint32(0, true) === 0x9aa2d903 && header.getUint32(4, true) === 0xb54bfb67, 'KDBX');
}

// Only list vaults the owner has explicitly authorized this peer to copy.
// The host rechecks the grant and the vault before releasing encrypted bytes.
export async function catalog(transport: PairTransport, me: Identity, network: Network, peer: Pair,
    events: DeviceNameEvents & PeerSessionEvents & {
        current(): boolean;
        unreachable?(reason: 'relay' | 'peer'): void;
        requestTimeout?(): void;
        /** Update an open picker without requesting a copy or tracking backup receipts. */
        interactive?: boolean;
        /** Optional streaming updates. Older peers continue using single-use listings. */
        offered?(offer: Offer): void;
        stored?(offer: Offer, head: string): void;
        list(): Promise<Offer[]>;
        read(offer: Offer): Promise<ArrayBuffer>;
        changed(value: CatalogState): void;
        received(offer: Offer, bytes: ArrayBuffer): void;
        closed(): void;
    }) {
    const address = await route(peer.secret, network, 'catalog');
    let active = true;
    const guard = () => check(active && events.current(), 'inactive');
    guard();
    const local = new Map<string, Offer>(), remote = new Map<string, Offer>();
    const pending = new Map<string, PendingCopy>();
    const dirty = new Set<string>();
    const interactive = events.interactive === true;
    const backup = interactive ? undefined : events;
    let received: Offer | undefined;
    let requested: { offer: Offer; expiresAt: number } | undefined;
    const interrupt = () => finish('interrupted');
    const lifecycle = peerSession(network, events, interrupt);
    const notify = (declined = false) => events.changed({
        available: [...remote.values()], requested: requested?.offer, declined, ready: lifecycle.ready
    });
    // The selected device type can change locally. Only use streaming when
    // both peers agree on the same protocol, otherwise keep single-use offers.
    const live = () => lifecycle.ready &&
        (interactive ? session.interactiveCatalog : session.liveCatalog) === true;
    function finish(reason: 'closed' | 'interrupted' | 'stopped') {
        if (!active) return;
        active = false;
        lifecycle.stop();
        for (const copy of pending.values()) clearTimeout(copy.timer);
        pending.clear();
        dirty.clear();
        if (reason !== 'closed') void session.close().catch(() => {});
        if (reason !== 'stopped') events.closed();
    }
    // A save during a transfer is coalesced until its exact predecessor has
    // been acknowledged. Never issue a second request for an outstanding offer.
    async function refresh(id: string) {
        guard();
        check(live() && (interactive || backup?.stored) && isDigest(id), 'live catalog unavailable');
        if (pending.has(id)) { dirty.add(id); return; }
        if (local.has(id)) return;
        const offers = await events.list();
        guard();
        const offer = offers.find(item => item.id === id);
        if (!offer || local.has(id)) return;
        if (pending.has(id)) { dirty.add(id); return; }
        check(offers.length <= 128 && local.size + pending.size < 128 && validName(offer.name), 'offer');
        local.set(id, offer);
        await session.send(['available', id, offer.name]);
    }
    const session = connect(transport, address, me, 'catalog-v1', peer.key, {
        check: guard,
        deviceName: events.deviceName,
        named: events.named,
        liveCatalog: !!(backup?.offered || backup?.stored),
        interactiveCatalog: interactive,
        negotiating: lifecycle.negotiating,
        unreachable: events.unreachable,
        connected: lifecycle.negotiating,
        async ready() {
            const offers = await events.list();
            guard();
            check(offers.length <= 128, 'catalog size');
            for (const offer of offers) {
                check(isDigest(offer.id) && validName(offer.name) && !local.has(offer.id), 'offer');
                local.set(offer.id, offer);
                await session.send(['offer', offer.id, offer.name]);
            }
            await session.send(['listed']);
        },
        async message(fields, bytes) {
            const [kind, id, name] = fields;
            if (!lifecycle.ready) {
                check(!bytes, 'unsolicited copy');
                if (kind === 'listed' && fields.length === 1) {
                    if (lifecycle.listed(session.ping)) notify();
                    return;
                }
                check(kind === 'offer' && fields.length === 3 && remote.size < 128 &&
                    isDigest(id) && validName(name) && !remote.has(id), 'offer');
                remote.set(id, { id, name });
                return;
            }
            if (live() && kind === 'available') {
                check(!bytes && fields.length === 3 && (interactive || backup?.offered) && isDigest(id) && validName(name) &&
                    remote.size < 128 && !remote.has(id) && received?.id !== id, 'offer');
                const offer = { id, name };
                remote.set(id, offer);
                if (backup?.offered) backup.offered(offer);
                else notify();
                return;
            }
            if (live() && kind === 'stored') {
                const sent = pending.get(id);
                check(!bytes && fields.length === 3 && backup?.stored && sent && isDigest(name) &&
                    sent.head === name, 'unexpected receipt');
                // A suspended browser may resume delivery before running overdue timers.
                if (Date.now() >= sent.expiresAt) return interrupt();
                clearTimeout(sent.timer);
                pending.delete(id);
                backup.stored(sent.offer, name);
                if (dirty.delete(id)) await refresh(id);
                return;
            }
            check(fields.length === 2 && isDigest(id), 'invalid action');
            if (kind === 'request') {
                const offer = local.get(id);
                check(!bytes && offer, 'not offered');
                // Consume this offer before the asynchronous read. Retrying
                // requires a fresh authenticated listing and grant check.
                local.delete(id);
                // Bound the whole read, transfer and receipt. Transport pongs and
                // subsequent saves cannot extend an outstanding storage request.
                if (live() && backup?.stored) pending.set(id, {
                    offer, expiresAt: Date.now() + catalogTransferTimeoutMs,
                    timer: setTimeout(interrupt, catalogTransferTimeoutMs)
                });
                const snapshot = await events.read(offer);
                guard();
                validate(snapshot);
                const sent = pending.get(id);
                if (sent) sent.head = await hash(snapshot);
                guard();
                if (sent && Date.now() >= sent.expiresAt) return interrupt();
                await session.send(['copy', id], snapshot);
                return;
            }
            check(requested && requested.offer.id === id, 'unsolicited');
            // A queued response may beat the caller's timeout callback on wake.
            if (Date.now() >= requested.expiresAt) {
                try { events.requestTimeout?.(); }
                finally { interrupt(); }
                return;
            }
            // Older senders can still decline an individual transfer.
            if (kind === 'decline' && !bytes) {
                requested = undefined;
                notify(true);
                return;
            }
            check(kind === 'copy' && bytes, 'copy');
            validate(bytes);
            const { offer } = requested;
            requested = undefined;
            if (live() && (interactive || backup?.offered)) {
                remote.delete(id);
                if (backup?.offered) received = offer;
            }
            notify();
            events.received(offer, bytes);
        },
        closed() { finish('closed'); }
    });
    return {
        get waitingForPeer() { return lifecycle.waitingForPeer; },
        get streaming() { return active && live(); },
        probe: lifecycle.probe,
        async rename(name: string) {
            guard();
            await session.rename?.(name);
        },
        refresh,
        async confirm(offer: Offer, bytes: ArrayBuffer) {
            guard();
            check(live() && received === offer, 'unexpected copy');
            const head = await hash(bytes);
            guard();
            check(received === offer, 'stale copy');
            received = undefined;
            await session.send(['stored', offer.id, head]);
        },
        async request(offer: Offer) {
            guard();
            check(lifecycle.ready && !requested && !received && remote.get(offer.id) === offer, 'stale offer');
            requested = { offer, expiresAt: Date.now() + catalogTransferTimeoutMs };
            notify();
            await session.send(['request', offer.id]);
        },
        stop() { finish('stopped'); }
    };
}
