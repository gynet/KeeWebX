import { check, encode, isDigest, verify } from '@keewebx/crypto';
import { exact, type FillGrant } from './delegation';

export interface LiveRequest {
    readonly id: string;
    readonly expires: number;
    readonly publicKey: string;
    readonly signature: string;
}

export interface LiveReply {
    readonly publicKey: string;
    readonly nonce: string;
    readonly ciphertext: string;
    readonly signature: string;
}

export const requestMs = 60_000;
export const replyBlock = 1024;
const tagBytes = 16;
const maxBodyBytes = 65_536;

export function checkLifetime(grant: FillGrant, expires: number) {
    const now = Date.now();
    check(Number.isSafeInteger(expires) && grant.issued <= now && now < expires &&
        expires <= grant.expires && expires <= now + requestMs, 'Expired Connect request');
}

/** Bind both signatures to this particular owner grant and disposable response key. */
export function requestScope(grant: FillGrant, request: Omit<LiveRequest, 'signature'>) {
    return ['kwx/connect-live/request/1', grant.id, grant.signature, grant.site, grant.clientKey, grant.memberKey,
        request.id, request.expires, request.publicKey] as const;
}

/** The host verifies owner authorization and tracks used request IDs separately. */
export async function verifyRequest(grant: FillGrant, request: LiveRequest): Promise<void> {
    exact(request, ['id', 'expires', 'publicKey', 'signature']);
    const message = { ...request };
    check(isDigest(message.id) && isDigest(message.publicKey) && typeof message.signature === 'string',
        'Invalid Connect request');
    checkLifetime(grant, message.expires);
    await verify(grant.clientKey, encode(...requestScope(grant, message)), message.signature);
    checkLifetime(grant, message.expires);
}

export function replyBytes(grant: FillGrant, request: LiveRequest, reply: Omit<LiveReply, 'signature'>) {
    return encode('kwx/connect-live/reply/1', ...requestScope(grant, request), request.signature,
        reply.publicKey, reply.nonce, reply.ciphertext);
}

/** Relay and client apply the same wire checks. Forward only the immutable
 * snapshot whose member signature binds it to the verified client request.
 */
export async function verifyReply(grant: FillGrant, request: LiveRequest, reply: LiveReply): Promise<LiveReply> {
    exact(reply, ['publicKey', 'nonce', 'ciphertext', 'signature']);
    const packet = Object.freeze({ ...reply });
    const { publicKey, nonce, ciphertext, signature } = packet;
    check(isDigest(publicKey) && typeof nonce === 'string' && /^[0-9a-f]{48}$/.test(nonce) &&
        typeof signature === 'string' && /^[0-9a-f]{128}$/.test(signature) &&
        typeof ciphertext === 'string', 'Invalid Connect reply');
    const size = ciphertext.length / 2 - tagBytes;
    check(size > 0 && size <= maxBodyBytes && size % replyBlock === 0 && /^[0-9a-f]+$/.test(ciphertext),
        'Invalid Connect ciphertext');
    const { expires } = request;
    checkLifetime(grant, expires);
    await verify(grant.memberKey, replyBytes(grant, request, packet), signature);
    checkLifetime(grant, expires);
    return packet;
}
