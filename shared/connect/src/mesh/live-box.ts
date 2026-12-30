import { check, decode, encode, hex, isDigest, nonce, verify, type Identity } from '@keewebx/crypto';
import { box, scalarMult } from 'tweetnacl';
import { exact, siteTag, validUntil, type FillGrant } from './delegation';
import { checkLifetime, requestMs, requestScope, verifyRequest, type LiveRequest } from './live-request';
import { encodeBody, isMeshFillOrigin, readBody, values, type MeshFillValues } from './protocol';

export { verifyRequest, type LiveRequest } from './live-request';

export interface LiveReply {
    readonly publicKey: string;
    readonly nonce: string;
    readonly ciphertext: string;
    readonly signature: string;
}

const block = 1024;
const toHex = (bytes: Uint8Array) => hex(bytes.slice().buffer);

function replyBytes(grant: FillGrant, request: LiveRequest, reply: Omit<LiveReply, 'signature'>) {
    return encode('kwx/connect-live/reply/1', ...requestScope(grant, request), request.signature,
        reply.publicKey, reply.nonce, reply.ciphertext);
}

// Enforce the X25519 all-zero check before accepting a peer's disposable key.
function peerKey(key: string, secret: Uint8Array) {
    const peer = decode(key, box.publicKeyLength);
    const probe = scalarMult(secret, peer);
    try {
        check(probe.some(byte => byte !== 0), 'Invalid Connect key');
        return peer;
    } finally { probe.fill(0); }
}

async function checkSite(grant: FillGrant, origin: string) {
    check(isMeshFillOrigin(origin) && await siteTag(grant.id, origin) === grant.site, 'Site unavailable');
}

// Hide common login lengths and represent denial inside the encrypted response.
// JSON escapes embedded NULs, so trailing zero padding is unambiguous.
function padded(origin: string, login: MeshFillValues | null) {
    const raw = new Uint8Array(encodeBody([origin, login?.username ?? '', login?.password ?? '']));
    try {
        const data = new Uint8Array(Math.ceil(raw.length / block) * block);
        data.set(raw);
        return data;
    } finally { raw.fill(0); }
}

function readLogin(origin: string, raw: Uint8Array | null): MeshFillValues | null {
    check(raw, 'Invalid Connect reply');
    try {
        let end = raw.length;
        while (end && raw[end - 1] === 0) --end;
        const [site, username, password] = readBody(raw.slice(0, end).buffer, 3);
        check(site === origin, 'Site unavailable');
        return !username && !password ? null : values({ username, password });
    } finally { raw.fill(0); }
}

/** Only the companion retains the one-time response key. Close on navigation,
 * cancellation, timeout, or the first attempt to open a reply.
 */
export async function makeRequest(grant: FillGrant, client: Identity, origin: string) {
    const scope = { ...grant };
    check(client.publicKey === scope.clientKey, 'Unexpected Connect client');
    await checkSite(scope, origin);
    const start = Date.now();
    const expires = Math.min(start + requestMs, scope.expires);
    checkLifetime(scope, expires);
    const valid = validUntil(expires);
    const keys = box.keyPair();
    let closed = false, opened = false;
    const timer = setTimeout(close, expires - start);
    function close() {
        clearTimeout(timer);
        closed = true;
        keys.secretKey.fill(0);
    }
    function current() {
        check(!closed && valid(), 'Connect request ended');
        checkLifetime(scope, expires);
    }
    try {
        const header = { id: nonce(), expires, publicKey: toHex(keys.publicKey) };
        const signature = await client.sign(encode(...requestScope(scope, header)));
        current();
        const request = Object.freeze({ ...header, signature });
        async function open(reply: LiveReply) {
            check(!opened, 'Connect reply already used');
            opened = true;
            try {
                current();
                exact(reply, ['publicKey', 'nonce', 'ciphertext', 'signature']);
                const packet = { ...reply };
                const { publicKey, nonce: iv, ciphertext } = packet;
                check(isDigest(publicKey) && typeof iv === 'string' && iv.length === box.nonceLength * 2 &&
                    typeof packet.signature === 'string' && packet.signature.length === 128 &&
                    typeof ciphertext === 'string' && ciphertext.length <= 131104, 'Invalid Connect reply');
                const size = ciphertext.length / 2 - box.overheadLength;
                check(size > 0 && size % block === 0, 'Invalid Connect length');
                await verify(scope.memberKey, replyBytes(scope, request, packet), packet.signature);
                current();
                return readLogin(origin, box.open(decode(ciphertext, ciphertext.length / 2), decode(iv, box.nonceLength),
                    peerKey(publicKey, keys.secretKey), keys.secretKey));
            } finally { close(); }
        }
        return { request, open, close };
    } catch (error) {
        close();
        throw error;
    }
}

export async function makeReply(grant: FillGrant, member: Identity, origin: string, request: LiveRequest,
    login: MeshFillValues | null): Promise<LiveReply> {
    const scope = { ...grant };
    check(member.publicKey === scope.memberKey, 'Unexpected Connect provider');
    exact(request, ['id', 'expires', 'publicKey', 'signature']);
    const pending = { ...request };
    const fields = login === null ? null : values(login);
    await checkSite(scope, origin);
    await verifyRequest(scope, pending);
    const keys = box.keyPair();
    const iv = crypto.getRandomValues(new Uint8Array(box.nonceLength));
    const raw = padded(origin, fields);
    let ciphertext: string;
    try {
        ciphertext = toHex(box(raw, iv, peerKey(pending.publicKey, keys.secretKey), keys.secretKey));
    } finally {
        keys.secretKey.fill(0);
        raw.fill(0);
    }
    const body = { publicKey: toHex(keys.publicKey), nonce: toHex(iv), ciphertext };
    const signature = await member.sign(replyBytes(scope, pending, body));
    checkLifetime(scope, pending.expires);
    return Object.freeze({ ...body, signature });
}
