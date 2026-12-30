import { check, decode, encode, hex, isDigest, nonce } from '@keewebx/crypto';
import type { ConnectLink } from './pair';
import { encodeBody, isMeshFillOrigin, readBody, values, type MeshFillValues } from './protocol';
import {
    backupBinding, maxQueryMs, queryKey, validateSealed, validateTicket, type QueryTarget, type QueryTicket, type SealedLogin
} from './ticket';

const ivBytes = 12;
const tagBytes = 16;
const block = 1024;

function context(link: ConnectLink, nodeKey: string) {
    const { networkId, ownerKey, clientKey, admission, origin, secret } = link;
    check(isDigest(networkId) && isDigest(admission) && isDigest(secret) && isMeshFillOrigin(origin) &&
        queryKey(ownerKey) && queryKey(clientKey) && queryKey(nodeKey) && new Set([ownerKey, clientKey, nodeKey]).size === 3,
        'Invalid Connect link');
    return [networkId, ownerKey, clientKey, nodeKey, admission, origin];
}

async function material(secret: string) {
    const bytes = decode(secret, 32);
    try {
        return await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveBits', 'deriveKey']);
    } finally { bytes.fill(0); }
}

/** Only this rendezvous output is disclosed to the node. The Connect pairing secret
 * is shared by the approving device and the companion, separate from the node pairing.
 */
export async function querySeed(link: ConnectLink, nodeKey: string): Promise<string> {
    const info = encode('kwx/connect-query/route/1', ...context(link, nodeKey));
    const salt = decode(link.admission, 32);
    return hex(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, await material(link.secret), 256));
}

type Header = Omit<SealedLogin, 'ciphertext'>;

async function envelope(link: ConnectLink, nodeKey: string, header: Header, usage: 'encrypt' | 'decrypt') {
    const scope = context(link, nodeKey);
    const { id, issued, expires, binding } = header;
    const info = encode('kwx/connect-query/key/1', ...scope);
    const additionalData = encode('kwx/connect-query/login/1', ...scope, id, issued, expires, binding);
    const key = await crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: decode(id, 32), info }, await material(link.secret),
        { name: 'AES-GCM', length: 256 }, false, [usage]
    );
    return { key, additionalData };
}

/** Pad common logins to the same ciphertext length. JSON escapes embedded NULs. */
function padded(origin: string, login: MeshFillValues) {
    const raw = new Uint8Array(encodeBody([origin, login.username, login.password]));
    try {
        const data = new Uint8Array(Math.ceil(raw.length / block) * block);
        data.set(raw);
        return data;
    } finally { raw.fill(0); }
}

export async function sealLogin(link: ConnectLink, target: QueryTarget, login: MeshFillValues,
    ttlMs: number): Promise<QueryTicket> {
    const pair = { ...link };
    // Explicitly project fields. An object supplied by the host can also hold a
    // private pairing secret, user-facing site, or a handle to the selected vault.
    const { networkId, ownerKey, clientKey, nodeKey, admission, sourceId, head } = target;
    check(pair.networkId === networkId && pair.ownerKey === ownerKey && pair.clientKey === clientKey &&
        pair.admission === admission && Number.isSafeInteger(ttlMs) && ttlMs > 0 && ttlMs <= maxQueryMs,
        'Invalid Connect grant');
    const scope = { networkId, ownerKey, clientKey, nodeKey, admission, sourceId, head };
    const fields = values(login);
    const id = nonce(), issued = Date.now(), expires = issued + ttlMs;
    const routeSeed = await querySeed(pair, nodeKey);
    const binding = await backupBinding(scope);
    const { key, additionalData } = await envelope(pair, nodeKey, { id, issued, expires, binding }, 'encrypt');
    const iv = crypto.getRandomValues(new Uint8Array(ivBytes));
    const plaintext = padded(pair.origin, fields);
    try {
        const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, plaintext);
        const ciphertext = hex(iv.buffer) + hex(encrypted);
        const ticket = Object.freeze({ ...scope, id, issued, expires, routeSeed, ciphertext });
        validateTicket(ticket);
        return ticket;
    } finally { plaintext.fill(0); }
}

export async function openLogin(link: ConnectLink, nodeKey: string, login: SealedLogin): Promise<MeshFillValues> {
    validateSealed(login);
    const pair = { ...link }, sealed = { ...login };
    const { issued, expires, ciphertext } = sealed;
    const now = Date.now(), start = performance.now();
    const size = ciphertext.length / 2 - ivBytes - tagBytes;
    check(issued <= now && now < expires && size > 0 && size <= 65536 && size % block === 0,
        'Invalid Connect response');
    const { key, additionalData } = await envelope(pair, nodeKey, sealed, 'decrypt');
    const packet = decode(ciphertext, ciphertext.length / 2);
    const iv = packet.subarray(0, ivBytes);
    const plaintext = new Uint8Array(await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData }, key, packet.subarray(ivBytes)
    ));
    try {
        let end = plaintext.length;
        while (end && plaintext[end - 1] === 0) --end;
        const [origin, username, password] = readBody(plaintext.buffer.slice(0, end), 3);
        const finished = Date.now();
        check(origin === pair.origin && finished >= now && finished < expires && performance.now() - start < expires - now,
            'Expired Connect response');
        return values({ username, password });
    } finally { plaintext.fill(0); }
}
