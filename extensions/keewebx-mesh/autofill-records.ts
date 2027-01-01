// Restricted browsers never enter devices, introductions, sync peers or backup grants.
// A network signature admits a client. A separate decision by each vault owner
// specifies exactly which of its two-way copies can serve that client.
import { check, encode, hash, isDigest, verify, type Identity } from '@keewebx/crypto';
import { verifyConnectMember, type ConnectMember } from '@keewebx/mesh/connect';
import { browserScope, isConnectLoginSite } from '@keewebx/p2p/pairing';
import { cacheDb, autofillNamespace as namespace, localAutofillKey as localKey, state,
    storeAutofillAccess, type Device } from './store';

export const maxConnectBrowsers = 8;
export const autofillChanged = 'keewebx-mesh-autofill-changed';
export const testOrigin = 'https://beta.keewebx.app';
export const allowedSite = (scope: string) => scope === browserScope || scope === testOrigin || isConnectLoginSite(scope);
export const lookupProtocol = 'connect.lookup.v1';
export interface Registration {
    member: ConnectMember;
    secret: string;
    providers: { key: string; binding: string; secret: string; admission?: string }[];
}
export interface Permission {
    decision: string;
    admission: string;
    fileId: string;
    vaultId: string;
    copies: { key: string; binding: string; offer: string }[];
    /** Absent on all pre-lookup grants. The local proof never leaves the vault owner. */
    lookup?: { audience: string; signature: string };
}
export interface LocalAccess {
    revision: number;
    clients: Registration[];
    permissions: Permission[];
    outgoing: Record<string, Packet>;
}
interface Packet {
    revision: number;
    binding: string;
    clients: { member: ConnectMember; secret: string }[];
    permissions: { decision: string; admission: string; offer: string; lookup?: string }[];
    signature: string;
}
interface Incoming extends Packet {
    // Local only. A stable offer ID may be reused after withdrawal, but a
    // new two-way pairing must not silently inherit the earlier decision.
    copies: Record<string, string>;
}

export const contact = (peer: Device) => hash(encode('kwx/connect/binding/1', peer.secret).buffer);
const channel = (peer: Device, local: string) =>
    [namespace, peer.networkId!, peer.ownerKey!, local, peer.key];
export { localKey };

// Bind the version to this exact restricted identity without disclosing file names or IDs to peers.
export function lookupAudience(link: Pick<ConnectMember, 'networkId' | 'ownerKey' | 'clientKey' | 'admission' | 'origin'>) {
    return hash(encode(lookupProtocol, link.networkId, link.ownerKey, link.clientKey, link.admission, link.origin).buffer);
}

function decisionBody(permission: Permission, audience: string) {
    const { fileId, vaultId, admission, decision, copies } = permission;
    return encode('kwx/mesh/connect-lookup-grant/1', audience, admission, decision, fileId, vaultId, copies);
}

export async function signLookup(me: Identity, permission: Permission, audience: string) {
    return { audience, signature: await me.sign(decisionBody(permission, audience)) };
}

export async function verifyLookup(key: string, permission: Permission) {
    const { lookup } = permission;
    check(lookup && isDigest(lookup.audience) && isDigest(permission.decision), 'Invalid lookup permission');
    await verify(key, decisionBody(permission, lookup.audience), lookup.signature);
}

async function record<T>(key: string[], edit?: (value: T | undefined) => T | undefined): Promise<T | undefined> {
    const db = await cacheDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction('files', edit ? 'readwrite' : 'readonly');
        const store = tx.objectStore('files');
        const request = store.get(key);
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = tx.onerror = () => reject(Error('Connect permissions unavailable'));
        if (edit) request.onsuccess = () => {
            try {
                const next = edit(request.result);
                if (next) store.put(next, key);
            } catch { tx.abort(); }
        };
    });
}

export async function localState(key: string[]): Promise<LocalAccess> {
    return await record<LocalAccess>(key) ?? { revision: 0, clients: [], permissions: [], outgoing: {} };
}

function transcript(network: string, owner: string, issuer: string, recipient: string, packet: Packet) {
    return encode('kwx/mesh/connect-access/1', network, owner, issuer, recipient, packet.binding,
        packet.revision, packet.clients, packet.permissions);
}

// Signed snapshots replace earlier decisions, including withdrawals. A device
// sees only its own route secret and pair-specific offer IDs, never vault names.
export async function commitAccess(key: string[], me: Identity, peers: readonly Device[], value: LocalAccess,
    current: () => void) {
    const [, network, owner, local] = key;
    const revision = value.revision + 1;
    check(local === me.publicKey && Number.isSafeInteger(revision) && value.clients.length <= maxConnectBrowsers &&
        value.permissions.length <= 64, 'Connect capacity reached');
    const outgoing: Record<string, Packet> = {};
    for (const permission of value.permissions) {
        if (permission.lookup) await verifyLookup(local, permission);
    }
    for (const peer of peers) {
        const binding = await contact(peer);
        const clients = value.clients.flatMap(({ member, providers }) => {
            const route = providers.find(p => p.key === peer.key && p.binding === binding &&
                (p.admission === undefined || p.admission === peer.admission));
            return route ? [{ member, secret: route.secret }] : [];
        });
        const permissions = value.permissions.flatMap(({ decision, admission, copies, lookup }) => {
            const copy = copies.find(c => c.key === peer.key && c.binding === binding);
            return copy ? [{ decision, admission, offer: copy.offer, ...(lookup && { lookup: lookup.audience }) }] : [];
        });
        const packet = { binding, revision, clients, permissions, signature: '' };
        packet.signature = await me.sign(transcript(network, owner, local, peer.key, packet));
        outgoing[peer.key] = packet;
    }
    current();
    await storeAutofillAccess(key, peers, { ...value, revision, outgoing }, current);
    notifyAccess();
}

export function notifyAccess() {
    window.dispatchEvent(new Event(autofillChanged));
    // Cross-tab invalidation only. No permissions or identities in the message.
    try { localStorage.setItem(autofillChanged, crypto.randomUUID()); } catch { /* Rechecked at every approval. */ }
}

export async function sendAccess(me: string, peer: Device) {
    if (peer.kind === 'headless' || !peer.networkId || !peer.ownerKey) return;
    const value = await localState(localKey(peer.networkId, peer.ownerKey, me));
    const packet = value.outgoing[peer.key];
    if (!packet || packet.binding !== await contact(peer)) return;
    // A cached, already-signed packet can predate a removal. Do not forward
    // the old browser routes to a different admission of the same key.
    if (packet.clients.some(({ member }) => {
        const client = value.clients.find(c => c.member.admission === member.admission);
        const pin = client?.providers.find(p => p.key === peer.key);
        return !pin || (pin.admission !== undefined && pin.admission !== peer.admission);
    })) return;
    return packet;
}

export async function validateAccess(me: string, peer: Device, packet: Packet) {
    const { networkId, ownerKey } = peer;
    check(networkId && ownerKey && peer.kind !== 'headless' && packet.binding === await contact(peer) &&
        Number.isSafeInteger(packet.revision) && packet.revision > 0 && Array.isArray(packet.clients) &&
        packet.clients.length <= maxConnectBrowsers && (peer.key === ownerKey || !packet.clients.length) &&
        Array.isArray(packet.permissions) && packet.permissions.length <= 64 &&
        packet.permissions.every(p => isDigest(p.decision) && isDigest(p.admission) && isDigest(p.offer) &&
            (p.lookup === undefined || isDigest(p.lookup))), 'Invalid Connect policy');
    await verify(peer.key, transcript(networkId, ownerKey, peer.key, me, packet), packet.signature);
    for (const { member, secret } of packet.clients) {
        check(isDigest(secret) && allowedSite(member.origin) && member.clientKey !== me, 'Invalid Connect route');
        await verifyConnectMember(member, { ...member, networkId, ownerKey });
    }
}

export async function receiveAccess(me: string, peer: Device, packet: Packet, current: () => boolean,
    fileForOffer: (offer: string) => string | undefined) {
    packet = structuredClone(packet);
    await validateAccess(me, peer, packet);
    const key = channel(peer, me);
    const seen = await record<Incoming>(key);
    if (seen?.binding === packet.binding && seen.revision >= packet.revision) return;
    const pins = new Map<string, string>();
    for (const { offer, decision } of packet.permissions) {
        const id = fileForOffer(offer);
        if (!id) continue;
        const copy = (await state(id)).peers.find(p => p.key === peer.key && p.source?.id === offer);
        if (copy?.grantId) pins.set(decision, copy.grantId);
    }
    let changed = false;
    await record<Incoming>(key, before => {
        if (!current() || (before?.binding === packet.binding && before.revision >= packet.revision)) return;
        const copies: Record<string, string> = {};
        for (const { decision } of packet.permissions) {
            const previous = before?.binding === packet.binding && before.copies[decision];
            const pin = previous || pins.get(decision);
            if (pin) copies[decision] = pin;
        }
        changed = true;
        return { ...packet, copies };
    });
    if (changed) notifyAccess();
}

export async function remoteState(me: string, peer: Device) {
    const packet = await record<Incoming>(channel(peer, me));
    if (!packet || packet.binding !== await contact(peer)) return;
    await validateAccess(me, peer, packet);
    return packet;
}

// Consent can arrive before the first download. Pin exactly one local
// authorization, even if two tabs open a newly imported copy at once.
export async function permitsCopy(me: string, peer: Device, packet: Incoming, decision: string, grantId: string) {
    if (packet.copies[decision]) return packet.copies[decision] === grantId;
    let accepted = false;
    await record<Incoming>(channel(peer, me), latest => {
        if (!latest || latest.signature !== packet.signature) return;
        latest.copies[decision] ??= grantId;
        accepted = latest.copies[decision] === grantId;
        return latest;
    });
    return accepted;
}
