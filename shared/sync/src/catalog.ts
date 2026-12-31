import { check, hash, encode, isDigest, nonce, type Identity } from '@keewebx/crypto';
import { type Pair, route } from '@keewebx/p2p/pairing';
import { connect, type DeviceNameEvents } from '@keewebx/p2p/session';
import { maxBytes, type Network, type PairTransport } from '@keewebx/p2p/transport';
import { peerSession, type PeerSessionEvents } from './peer-session';
export type { DiscoveryRecovery } from './peer-session';
export { presenceStaleMs, type HeartbeatEvent, type PeerRole } from './heartbeat';

export interface Offer { id: string; name: string }
export interface CatalogState {
    available: Offer[];
    requested?: Offer;
    declined?: boolean;
    ready: boolean;
}

export interface CatalogRoster {
    /** Protocol support only. The host still validates identity, authority and contents. */
    ownerTransfer?: boolean;
    send(canTransferOwnership: boolean): Promise<string | undefined>;
    /** Optional independently bounded update for the same authenticated roster channel. */
    supplement?(): string | undefined;
    /** A new roster was dispatched on this channel. This is not an acknowledgement. */
    sent?(): void;
    receive(message: string, canTransferOwnership: boolean): Promise<void>;
}

// The picker consumes an offer on download. Reports about the same vault
// continue for the lifetime of this channel. The host checks the audience
// and saved version independently of the picker's transient offer list.
export interface VaultReportEvents {
    ready(send: (id: string, payload: ArrayBuffer, signal?: AbortSignal) => Promise<void>): void;
    message(id: string, payload: ArrayBuffer): void;
    closed(): void;
}

function validateReport(id: string, payload?: ArrayBuffer): asserts payload is ArrayBuffer {
    check(isDigest(id) && payload instanceof ArrayBuffer && payload.byteLength > 0 &&
        payload.byteLength <= 32 * 1024, 'invalid vault report');
}

export type OfflineSend = (fields: string[], bytes?: ArrayBuffer, signal?: AbortSignal) => Promise<void>;
export interface OfflineEvents {
    ready(send: OfflineSend): void;
    message(fields: string[], bytes?: ArrayBuffer): Promise<void>;
    closed(): void;
}

// Three session fields and the offline namespace leave six application
// fields within the ten-field wire limit.
function validateOffline(fields: string[], bytes?: ArrayBuffer) {
    check(Array.isArray(fields) && fields.length > 0 && fields.length <= 6, 'invalid offline message');
    for (const field of fields) check(typeof field === 'string' && field.length <= 160, 'invalid offline message');
    check(bytes === undefined || (bytes instanceof ArrayBuffer && bytes.byteLength > 0 && bytes.byteLength <= maxBytes),
        'invalid offline payload');
}

const maxRosterBytes = 64 * 1024;
const rosterDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// The receiver starts this budget when requesting a copy. The sender starts
// its own budget when the request arrives, inclusive of the storage receipt.
export const catalogTransferTimeoutMs = 90_000;
interface PendingCopy {
    head?: string;
    expiresAt: number;
    timer: ReturnType<typeof setTimeout>;
}

interface Publication {
    offer: Offer;
    version?: string;
    cancel?: AbortController;
    requested?: boolean;
    dirty?: boolean;
    receipt?: PendingCopy;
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
export function validateCatalogCopy(bytes: ArrayBuffer) {
    check(bytes.byteLength >= 12 && bytes.byteLength <= maxBytes, 'size');
    const header = new DataView(bytes);
    check(header.getUint32(0, true) === 0x9aa2d903 && header.getUint32(4, true) === 0xb54bfb67, 'KDBX');
}

// Only list vaults the owner has explicitly authorized this peer to copy.
// The host rechecks the grant and the vault before releasing encrypted bytes.
export async function catalog(transport: PairTransport, me: Identity, network: Network, peer: Pair,
    events: DeviceNameEvents & PeerSessionEvents & {
        current(): boolean;
        /** This peer recently used a verified relay on this device. */
        recentRelay?: () => boolean;
        /** The host validates membership and supplies snapshots only for opted-in pairings. */
        roster?: CatalogRoster;
        vaultReports?: VaultReportEvents;
        editorPolicies?: VaultReportEvents;
        offline?: OfflineEvents;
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
    if (events.recentRelay && address.relayRoute) address.recentRelay = events.recentRelay;
    let active = true;
    const guard = () => check(active && events.current(), 'inactive');
    guard();
    const local = new Map<string, Publication>(), remote = new Map<string, Offer>();
    // Only a mutually opted-in pairing understands versioned offers. The
    // persistent vault id stays identical when a user shares it again.
    const revocable = peer.roster === true;
    const versions = new WeakMap<Offer, string>();
    const withdrawn = new WeakSet<Offer>();
    const listing = new Map<string, symbol>();
    let initial: Set<string> | undefined = new Set();
    const interactive = events.interactive === true;
    const backup = interactive ? undefined : events;
    const roster = peer.roster === true ? events.roster : undefined;
    const interactiveMember = revocable && interactive && events.role === 'browser';
    const reports = interactiveMember ? events.vaultReports : undefined;
    const policies = interactiveMember ? events.editorPolicies : undefined;
    let reportsReady = false, policiesReady = false;
    const offline = revocable && !interactive && (events.role === 'browser' || events.role === 'headless') ?
        events.offline : undefined;
    let offlineReady = false;
    const canTransferOwnership = () => active && session.ownerTransfer === true && events.current();
    let rosterReady = false;
    let lastRoster: string | undefined;
    let lastSupplement: string | undefined;
    let rosterQueue = Promise.resolve();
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
        for (const item of local.values()) {
            clearTimeout(item.receipt?.timer);
            item.cancel?.abort();
        }
        local.clear();
        listing.clear();
        if (reason !== 'closed') void session.close().catch(() => {});
        try {
            try {
                if (reportsReady) reports?.closed();
            } finally {
                if (policiesReady) policies?.closed();
            }
            if (offlineReady) offline?.closed();
        } finally {
            if (reason !== 'stopped') events.closed();
        }
    }
    // Read and send snapshots in order. A delayed read must never publish
    // an older roster after a newer one. Before proof, ready will read it.
    async function sendRosterFrame(message: string) {
        check(message.length <= maxRosterBytes, 'roster size');
        const bytes = new TextEncoder().encode(message);
        check(bytes.byteLength <= maxRosterBytes, 'roster size');
        await session.send(['roster'], bytes.buffer);
    }
    function refreshRoster(): Promise<void> {
        if (!roster || !rosterReady) return Promise.resolve();
        const sent = rosterQueue.then(async () => {
            guard();
            const message = await roster.send(canTransferOwnership());
            guard();
            if (!message) return;
            const supplement = roster.supplement?.();
            if (message !== lastRoster) {
                await sendRosterFrame(message);
                lastRoster = message;
                roster.sent?.();
            }
            if (supplement && supplement !== lastSupplement) {
                guard();
                await sendRosterFrame(supplement);
            }
            lastSupplement = supplement;
        });
        // Report failures to the caller while permitting a new snapshot
        // after a transient local read failure.
        rosterQueue = sent.catch(() => {});
        return sent;
    }
    function publish(kind: 'offer' | 'available', offer: Offer) {
        const { id, name } = offer;
        check(isDigest(id) && validName(name) && local.size < 128 && !local.has(id), 'offer');
        const item: Publication = { offer };
        const fields = [kind, id, name];
        if (revocable) {
            item.cancel = new AbortController();
            item.version = nonce();
            fields.push(item.version);
        }
        local.set(id, item);
        return session.send(fields, undefined, undefined, item.cancel?.signal);
    }
    async function withdraw(id: string) {
        guard();
        check(revocable && isDigest(id), 'withdraw unavailable');
        initial?.add(id);
        listing.delete(id);
        const item = local.get(id);
        if (!item) return;
        local.delete(id);
        clearTimeout(item.receipt?.timer);
        item.cancel?.abort();
        await session.send(['withdraw', id]);
    }
    // A save during a transfer is coalesced until its exact predecessor has
    // been acknowledged. Revocation also invalidates any in-flight list read.
    async function refresh(id: string) {
        guard();
        check(live() && (interactive || backup?.stored) && isDigest(id), 'live catalog unavailable');
        const item = local.get(id);
        if (item?.requested) item.dirty = true;
        if (item) return;
        const attempt = Symbol();
        listing.set(id, attempt);
        try {
            const offers = await events.list().catch(error => {
                if (listing.get(id) === attempt) throw error;
                return [];
            });
            guard();
            if (listing.get(id) !== attempt || local.has(id)) return;
            check(offers.length <= 128, 'catalog size');
            const offer = offers.find(item => item.id === id);
            if (offer) await publish('available', offer);
        } finally {
            if (listing.get(id) === attempt) listing.delete(id);
        }
    }
    function acceptOffer(fields: string[], bytes?: ArrayBuffer) {
        const [, id, name, version] = fields;
        check(!bytes && (revocable ? fields.length === 4 && isDigest(version) : fields.length === 3) &&
            remote.size < 128 && isDigest(id) && validName(name) && !remote.has(id) &&
            (received?.id !== id || withdrawn.has(received)), 'offer');
        const offer = { id, name };
        if (revocable) versions.set(offer, version);
        remote.set(id, offer);
        return offer;
    }
    function response(kind: 'request' | 'stored', offer: Offer, head?: string) {
        const fields = [kind, offer.id];
        if (head) fields.push(head);
        const version = versions.get(offer);
        if (version) fields.push(version);
        return session.send(fields);
    }
    async function sendCopy(item: Publication) {
        const { offer, cancel } = item;
        const { id } = offer;
        item.requested = true;
        if (live() && backup?.stored) item.receipt = {
            expiresAt: Date.now() + catalogTransferTimeoutMs,
            timer: setTimeout(interrupt, catalogTransferTimeoutMs)
        };
        // Revocation can invalidate an outstanding host read. Let the
        // channel handle other requests without waiting for that read.
        const cancelled = cancel && new Promise<undefined>(resolve =>
            cancel.signal.addEventListener('abort', () => resolve(undefined), { once: true }));
        const read = events.read(offer).catch(error => {
            if (!cancel?.signal.aborted) throw error;
        });
        const snapshot = await (cancelled ? Promise.race([read, cancelled]) : read);
        guard();
        if (cancel?.signal.aborted) return;
        check(snapshot, 'copy');
        validateCatalogCopy(snapshot);
        const sent = item.receipt;
        if (sent) sent.head = await hash(snapshot);
        guard();
        if (cancel?.signal.aborted) return;
        if (sent && Date.now() >= sent.expiresAt) return interrupt();
        await session.send(['copy', id], snapshot, undefined, cancel?.signal);
        if (!sent && local.get(id) === item) {
            local.delete(id);
            if (item.dirty) await refresh(id);
        }
    }
    const session = connect(transport, address, me, 'catalog-v1', peer.key, {
        check: guard,
        deviceName: events.deviceName,
        named: events.named,
        deviceVersion: events.deviceVersion,
        componentVersion: events.componentVersion,
        versioned: events.versioned,
        ownerTransfer: roster?.ownerTransfer === true,
        vaultReports: !!reports,
        editorPolicies: !!policies,
        offlineVaults: !!offline,
        offlineRole: offline && events.role,
        liveCatalog: !!(backup?.offered || backup?.stored),
        interactiveCatalog: interactive,
        negotiating: lifecycle.negotiating,
        unreachable: events.unreachable,
        connected: lifecycle.negotiating,
        async ready() {
            if (offline && session.offlineVaults) {
                offlineReady = true;
                offline.ready(async (fields, bytes, signal) => {
                    guard();
                    validateOffline(fields, bytes);
                    await session.send(['offline-v1', ...fields], bytes, undefined, signal);
                });
                guard();
            }
            if (roster) {
                rosterReady = true;
                await refreshRoster();
                guard();
            }
            function open(events: VaultReportEvents, kind: string) {
                events.ready(async (id, payload, signal) => {
                    guard();
                    validateReport(id, payload);
                    await session.send([kind, id], payload, undefined, signal);
                });
                guard();
            }
            if (reports && session.vaultReports && session.interactiveCatalog) {
                reportsReady = true;
                open(reports, 'vault-report-v1');
            }
            if (policies && session.editorPolicies && session.interactiveCatalog) {
                policiesReady = true;
                open(policies, 'editor-policy-v1');
            }
            const offers = await events.list();
            guard();
            check(offers.length <= 128, 'catalog size');
            for (const offer of offers) {
                if (!initial?.has(offer.id)) await publish('offer', offer);
            }
            initial = undefined;
            await session.send(['listed']);
        },
        async message(fields, bytes) {
            const [kind, id, name] = fields;
            if (kind === 'vault-report-v1' || kind === 'editor-policy-v1') {
                const policy = kind === 'editor-policy-v1';
                const handler = policy ? policiesReady && policies : reportsReady && reports;
                check(handler, policy ? 'editor policies unavailable' : 'vault reports unavailable');
                check(fields.length === 2, 'invalid vault report');
                validateReport(id, bytes);
                handler.message(id, bytes);
                return;
            }
            if (kind === 'offline-v1') {
                check(offlineReady && offline, 'offline vaults unavailable');
                const content = fields.slice(1);
                validateOffline(content, bytes);
                return offline.message(content, bytes);
            }
            if (kind === 'roster') {
                check(roster && fields.length === 1 && bytes && bytes.byteLength > 0 &&
                    bytes.byteLength <= maxRosterBytes, 'invalid roster');
                await roster.receive(rosterDecoder.decode(bytes), canTransferOwnership());
                return;
            }
            if (kind === 'withdraw') {
                check(revocable && !bytes && fields.length === 2 && isDigest(id), 'invalid withdrawal');
                const offer = remote.get(id);
                if (offer) withdrawn.add(offer);
                remote.delete(id);
                if (received?.id === id) withdrawn.add(received);
                const declined = requested?.offer.id === id;
                if (declined) requested = undefined;
                if (lifecycle.ready && (offer || declined)) notify(declined);
                return;
            }
            if (!lifecycle.ready) {
                check(!bytes, 'unsolicited copy');
                if (kind === 'listed' && fields.length === 1) {
                    if (lifecycle.listed(session.ping)) notify();
                    return;
                }
                check(kind === 'offer', 'offer');
                acceptOffer(fields);
                return;
            }
            if (live() && kind === 'available') {
                check(interactive || backup?.offered, 'offer');
                const offer = acceptOffer(fields, bytes);
                if (backup?.offered) backup.offered(offer);
                else notify();
                return;
            }
            if (live() && kind === 'stored') {
                check(!bytes && backup?.stored && isDigest(id) && isDigest(name) &&
                    (revocable ? fields.length === 4 && isDigest(fields[3]) : fields.length === 3), 'unexpected receipt');
                const item = local.get(id);
                if (revocable && item?.version !== fields[3]) return;
                const sent = item?.receipt;
                check(item && sent && sent.head === name, 'unexpected receipt');
                // A suspended browser may resume delivery before running overdue timers.
                if (Date.now() >= sent.expiresAt) return interrupt();
                clearTimeout(sent.timer);
                local.delete(id);
                backup.stored(item.offer, name);
                if (item.dirty) await refresh(id);
                return;
            }
            if (kind === 'request') {
                check(!bytes && isDigest(id) &&
                    (revocable ? fields.length === 3 && isDigest(name) : fields.length === 2), 'not offered');
                const item = local.get(id);
                // A request sent before withdrawal may arrive after the same
                // id was re-shared. It cannot consume the replacement offer.
                if (revocable && item?.version !== name) return;
                check(item && !item.requested, 'not offered');
                return sendCopy(item);
            }
            check(fields.length === 2 && isDigest(id), 'invalid action');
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
            validateCatalogCopy(bytes);
            const { offer } = requested;
            requested = undefined;
            if (revocable || (live() && (interactive || backup?.offered))) {
                remote.delete(id);
                if (live() && backup?.offered) received = offer;
            }
            notify();
            events.received(offer, bytes);
        },
        closed() { finish('closed'); }
    });
    lifecycle.watchDiscovery(transport.discovery, session);
    return {
        get connectionPath() { return lifecycle.ready && events.current() ? session.connectionPath : undefined; },
        get waitingForPeer() { return lifecycle.waitingForPeer; },
        get pendingLocalOffer() { return session.pendingLocalOffer === true; },
        get streaming() { return active && live(); },
        get canWithdraw() { return active && revocable; },
        get canTransferOwnership() { return canTransferOwnership(); },
        pause: lifecycle.pause,
        probe: lifecycle.probe,
        async rename(name: string) {
            guard();
            await session.rename?.(name);
        },
        refresh, refreshRoster, withdraw,
        async confirm(offer: Offer, bytes: ArrayBuffer) {
            guard();
            check(live() && received === offer, 'unexpected copy');
            const head = await hash(bytes);
            guard();
            check(received === offer, 'stale copy');
            received = undefined;
            await response('stored', offer, head);
        },
        async request(offer: Offer) {
            guard();
            // Headless may already have queued this exact offer behind a
            // different vault. Release that queue item without a stale request.
            if (!requested && !received && withdrawn.has(offer)) return notify(true);
            check(lifecycle.ready && !requested && !received && remote.get(offer.id) === offer, 'stale offer');
            requested = { offer, expiresAt: Date.now() + catalogTransferTimeoutMs };
            notify();
            await response('request', offer);
        },
        stop() { finish('stopped'); }
    };
}
